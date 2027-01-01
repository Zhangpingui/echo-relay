import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { bubble, chat, SyntheticAx } from "./synthetic-ax.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "er-partial-identity-"));
  const ax = new SyntheticAx();
  ax.chats.push(chat("小乙"));
  const view = { minimized: false, found: true, rows: ax.chats };
  const open = () => new NativeAxWeComTransport({
    stateDbPath: join(dir, "fixture.db"),
    dryRun: false,
    ownerMode: () => "standalone",
    execRunner: async (args, timeout, input) => {
      assert(!args[0].startsWith("send"));
      if (args[0] === "status")
        return { ok: true, running: true, window_found: true, ax_trusted: true, window_minimized: view.minimized };
      if (view.minimized) {
        if (args[0] !== "chats" || !args.includes("--watch")) return { ok: false };
        return {
          ok: true, observe_only: true, window_minimized: true, probe_context_id: ax.context,
          chat_list_found: view.found, chats: view.rows.map(({ preview, ...meta }) => meta),
        };
      }
      const result = await ax.runner(args, timeout, input);
      if (args[0] === "chats") result.anchor_state = "ready";
      return result;
    },
  });
  let tr = open();
  t.after(() => {
    tr.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(ax.writes, []);
  });
  const poll = async () => {
    const frames = await tr.pollNewMessages();
    for (const frame of frames) tr.confirmInbound(frame.event_id);
    return frames;
  };
  const id = async (name = "小甲") =>
    (await tr.listLiveBindings(true)).contacts.find((c) => c.display_name === name)?.external_id;
  const minimize = async (rows = ax.chats.slice(1)) => {
    view.minimized = true;
    view.rows = rows;
    assert.deepEqual(await poll(), []);
    assert.equal(tr.getAxHealth().continuity?.phase, "paused");
  };
  const restart = () => { tr.close(); tr = open(); };
  const canApprove = (id: string, trigger: string) => tr.canApprove(id, trigger);
  return { ax, view, poll, id, minimize, restart, canApprove, recovery: () => tr.getAxHealth().continuity };
}

for (const kind of ["no history", "restart", "passive return", "one phrase", "repeated phrase"]) {
  it("a row missing from minimized metadata cannot inherit its old grant: " + kind, async (t) => {
    const { ax, view, poll, id, minimize, restart } = fixture(t);
    const old = await id(), other = await id("小乙");
    assert(old && other);
    if (kind.includes("phrase")) {
      ax.chats[0].selected = true;
      ax.messages = [bubble("嗯")];
      ax.chats[0].preview = "嗯";
      await poll();
      if (kind === "repeated phrase") {
        ax.arrive("嗯");
        assert.equal((await poll()).length, 1);
      }
    }
    await minimize();
    if (kind === "restart") restart();
    if (kind === "passive return") await minimize(ax.chats);
    view.minimized = false;
    ax.chats[0].selected = true;
    assert.deepEqual(await poll(), []);
    const current = await id();
    assert(current && current !== old);
    assert.equal(await id("小乙"), other);
    ax.arrive("你好");
    const [inbound] = await poll();
    assert.equal(inbound.contact.external_id, current);
  });
}

for (const kind of ["unreadable", "empty", "partial", "replacement"]) {
  it("a suspended approval needs an uninterrupted identity and fresh proof: " + kind, async (t) => {
    const { ax, view, poll, id, minimize, restart, canApprove } = fixture(t);
    ax.chats[0].selected = true;
    await poll();
    ax.arrive("原待审");
    const [before] = await poll();
    const old = before.contact.external_id, trigger = before.external_msg_id;
    assert(canApprove(old, trigger));
    if (kind === "unreadable") view.found = false;
    await minimize(kind === "empty" ? [] : kind === "replacement" ? [chat("小丙"), chat("小乙")] : undefined);
    assert(!canApprove(old, trigger));
    restart();
    view.minimized = false;
    const visible = await id(); // A picker refresh supplies no proof of message continuity.
    if (kind === "partial") assert.equal(visible, undefined);
    assert(!canApprove(old, trigger));
    assert.deepEqual(await poll(), []);
    assert.equal((await id()) === old, kind !== "replacement");
    assert.equal(canApprove(old, trigger), kind !== "replacement");
  });
}

it("a new row after only a shared suffix cannot use a missing contact's authorization", async (t) => {
  const { ax, view, poll, id, minimize, canApprove } = fixture(t);
  ax.chats[0].selected = true;
  ax.messages = [bubble("原历史"), bubble("好")];
  await poll();
  ax.arrive("嗯");
  const [before] = await poll();
  const old = before.contact.external_id;
  await minimize();
  // Same preview, name and department, but the new window has another
  // incoming bubble after the overlap. It cannot inherit the old grant.
  ax.messages = [bubble("好"), bubble("嗯"), bubble("嗯")];
  view.minimized = false;
  assert.deepEqual(await poll(), []);
  assert(!canApprove(old, before.external_msg_id));
  const current = await id();
  assert(current && current !== old);
  ax.arrive("后续来信");
  const [fresh] = await poll();
  assert.equal(fresh.contact.external_id, current);
});

for (const issue of ["different-history", "changed-preview", "narrow-conflict"]) {
  it("a proven contradiction after a minimized omission leaves a visible replacement and a gap: " + issue, async (t) => {
    const { ax, view, poll, id, minimize, canApprove, restart, recovery } = fixture(t);
    ax.chats[0].selected = true;
    ax.messages = ["最早", "早", "原历史", "好"].map((text) => bubble(text));
    await poll();
    ax.arrive("嗯");
    const [before] = await poll();
    await minimize();
    restart();
    if (issue === "changed-preview") ax.arrive("没有未读数的来信");
    else {
      if (issue === "narrow-conflict") ax.messages = ax.messages.slice(-3);
      ax.messages[0] = bubble("另一段历史");
    }
    view.minimized = false;
    assert.deepEqual(await poll(), []);
    assert.deepEqual(await poll(), []);
    const current = await id();
    assert(current && current !== before.contact.external_id);
    assert(!canApprove(before.contact.external_id, before.external_msg_id));
    assert.equal(recovery()?.reason, "window_gap");
    assert.equal(recovery()?.unresolved, 1);
    const revision = recovery()?.reviewId;
    assert.deepEqual(await poll(), []);
    assert.equal(recovery()?.reviewId, revision);
    assert.deepEqual(ax.writes, []);
  });
}
