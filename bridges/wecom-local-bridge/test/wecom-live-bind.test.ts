import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { NativeAxWeComTransport } from "../src/index.js";
import { bubble, chat, SyntheticAx } from "./synthetic-ax.js";

function rig(t: TestContext, dryRun = true) {
  const ax = new SyntheticAx();
  const dir = mkdtempSync(join(tmpdir(), "ax-live-bind-"));
  const path = join(dir, "state.db");
  const tr = new NativeAxWeComTransport({
    stateDbPath: path,
    dryRun,
    execRunner: ax.runner,
  });
  t.after(() => {
    tr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ax, tr };
}

it("the roster revision tracks visible binding identities without exposing the roster or watching previews", async (t) => {
  const { ax, tr } = rig(t);
  assert.equal(tr.getBindingRevision(), undefined);
  ax.chats = [chat("甲", 0, true), chat("乙")];
  const initial = await tr.listLiveBindings();
  const rev = tr.getBindingRevision()!;
  assert.match(rev, /^[a-f0-9-]{36}$/);
  assert.ok(initial.contacts.every((item) => !item.external_id.includes(rev)));
  const before = ax.calls.length;
  assert.equal(tr.getBindingRevision(), rev);
  assert.equal(ax.calls.length, before);
  ax.chats[0].selected = false;
  ax.chats[1].selected = true;
  ax.chats[1].preview = "private-preview";
  ax.chats[1].unread_count = 3;
  ax.chats.reverse();
  await tr.listLiveBindings();
  assert.equal(tr.getBindingRevision(), rev);
  ax.chats[0].subtitle = "新部门";
  await tr.listLiveBindings();
  const changed = tr.getBindingRevision()!;
  assert.notEqual(changed, rev);
  ax.chats.pop();
  await tr.listLiveBindings();
  assert.notEqual(tr.getBindingRevision(), changed);
  assert.deepEqual(ax.writes, []);
  assert.ok(ax.calls.every(([op]) => op === "chats"));
});

it("proactive live bindings list visible unambiguous chats without switching UI or consuming unreads", async (t) => {
  const { ax, tr } = rig(t, false);
  ax.chats = [
    chat("张三", 0, true, "研发部"),
    chat("李四", 0, false, "产品部"),
    chat("项目研发群", 0, false, ""),
    chat("王重名", 0, false, "一部"),
    chat("王重名", 0, false, "二部"),
  ];

  const live = await tr.listLiveBindings(true);
  assert.equal(live.ok, true);
  assert.equal(live.conflictCount, 1);
  assert.equal(live.contacts.length, 3);
  assert(live.contacts.every((c) => /^ax2_[a-zA-Z0-9_-]+$/.test(c.external_id)));
  assert.equal(live.contacts[0].display_name, "张三");
  assert.equal(live.contacts[0].selected, true);
  assert.equal(live.contacts[0].disambiguation_hint, "研发部");
  assert.equal(live.contacts[0].chat_type, "direct");
  assert.equal(
    live.contacts.find((c) => c.display_name === "项目研发群")?.chat_type,
    "group",
  );
  // Strictly read-only sidebar scan: no chat switch, no read-verified, no send-verified
  assert.deepEqual(
    ax.calls.map((c) => c[0]),
    ["chats"],
  );

  // Subsequent new message for an already-listed chat reuses the exact same ax2_ ID
  ax.chats[1] = { ...chat("李四", 1, false, "产品部"), preview: "新消息来了" };
  ax.messages = [bubble("旧消息"), bubble("新消息来了")];
  const frames = await tr.pollNewMessages();
  assert.equal(frames.length, 1);
  const liSiBinding = live.contacts.find((c) => c.display_name === "李四")!;
  assert.equal(frames[0].contact.external_id, liSiBinding.external_id);
});

it("proactive live bindings respect owner conflict and sidebar unavailability", async (t) => {
  const ax = new SyntheticAx();
  let mode: "paired" | "conflict" = "conflict";
  const tr = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    dryRun: true,
    ownerMode: () => mode,
    execRunner: ax.runner,
  });
  t.after(() => tr.close());

  const conflicted = await tr.listLiveBindings(true);
  assert.equal(conflicted.ok, false);
  assert.equal(conflicted.errorCode, "AX_OWNER_BUSY");
  assert.deepEqual(ax.calls, []);

  mode = "paired";
  ax.beforeScan = async () => {
    throw new Error("window closed");
  };
  const unavailable = await tr.listLiveBindings(true);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.errorCode, "AX_SIDEBAR_UNAVAILABLE");
});

it("a minimized window hides earlier bindings until a fresh sidebar scan succeeds", async (t) => {
  const ax = new SyntheticAx();
  let minimized = false;
  const commands: string[] = [];
  const tr = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    execRunner: async (args) => {
      commands.push(args[0]);
      if (args[0] === "status") return {
        ok: true, running: true, ax_trusted: true, window_found: true,
        window_minimized: minimized, chat_list_found: true, chat_rows_loaded: 2,
        active_chat: "private status header",
      };
      if (minimized) return { ok: false, error_code: "WECOM_AX_EXEC_ERROR" };
      return ax.runner(args);
    },
  });
  t.after(() => tr.close());
  const first = await tr.listLiveBindings();
  assert.equal(first.contacts.length, 1);
  minimized = true;
  await tr.pollNewMessages();
  assert.equal(tr.getAxHealth().status, "sidebar_unavailable");
  assert.deepEqual(commands, ["chats", "chats"]);
  for (const refresh of [false, true]) {
    const result = await tr.listLiveBindings(refresh);
    assert.deepEqual(result, { ok: false, contacts: [], conflictCount: 0, errorCode: "AX_WINDOW_MINIMIZED" });
  }
  minimized = false;
  const restored = await tr.listLiveBindings(true);
  assert.deepEqual(restored, first);
  assert.ok(commands.every((cmd) => cmd === "chats" || cmd === "status"));
});

it("picker reports only confirmed causes, never chat headers or raw driver errors", async (t) => {
  let status: Record<string, unknown> = {};
  const tr = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    execRunner: async ([cmd]) => cmd === "status"
      ? { active_chat: "private header", ...status }
      : { ok: false, error_code: "private data" },
  });
  t.after(() => tr.close());
  for (const [probe, expected] of [
    [{ ok: true, running: false }, "WECOM_NOT_RUNNING"],
    [{ ok: true, running: true, ax_trusted: false }, "AX_NOT_TRUSTED"],
    [{ ok: true, running: true, ax_trusted: true, window_found: false }, "WINDOW_NOT_FOUND"],
    [{ ok: true, running: true, ax_trusted: true, window_found: true, window_minimized: false, chat_list_found: false }, "CHAT_LIST_NOT_FOUND"],
    [{ ok: false, error_code: "private data", window_minimized: true }, "AX_SIDEBAR_UNAVAILABLE"],
    [{ ok: true, running: true, window_minimized: true }, "AX_SIDEBAR_UNAVAILABLE"],
  ] as const) {
    status = probe;
    assert.deepEqual(await tr.listLiveBindings(), { ok: false, contacts: [], conflictCount: 0, errorCode: expected });
  }
});
