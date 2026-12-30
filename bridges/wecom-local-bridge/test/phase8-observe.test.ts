import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { SyntheticAx, chat, bubble } from "./synthetic-ax.js";

function rig(t: TestContext, dryRun = false) {
  const ax = new SyntheticAx();
  ax.chats = [chat("甲", 0, true), chat("乙")];
  const tr = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    dryRun,
    execRunner: async (args, ms, input) => {
      if (args[0] !== "status") return ax.runner(args, ms, input);
      ax.calls.push(args);
      return {
        ok: true,
        running: true,
        ax_trusted: true,
        window_found: true,
        active_chat: "甲",
        chat_rows_loaded: 2,
        unread_total: 1,
        raw: "unfiltered",
      };
    },
  });
  t.after(() => tr.close());
  return { ax, tr };
}

it("TC-801 status, legacy read and polling cannot interleave a verified send", async (t) => {
  const { ax, tr } = rig(t);
  await tr.pollNewMessages();
  ax.arrive();
  const [inbound] = await tr.pollNewMessages();
  assert(inbound);
  tr.confirmInbound(inbound.event_id);
  ax.calls.length = 0;
  const hold = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  ax.beforeScan = async () => {
    entered.resolve();
    await hold.promise;
  };
  const sending = tr.sendText(
    { displayName: "甲", externalId: inbound.contact.external_id, disambiguationHint: "一组" },
    "助手代回 收到",
    "human_approved",
    {
      triggerExternalMsgId: inbound.external_msg_id,
      idempotencyKey: "only",
      deadlineMs: Date.now() + 5000,
      isCurrent: () => true,
    },
  );
  await entered.promise;
  const status = tr.getStatus();
  const before = ax.calls.map((a) => a[0]);
  hold.resolve();
  assert.deepEqual(before, ["chats"]);
  const other = tr.observe({ op: "read", target: "乙", limit: 10 });
  const poll = tr.pollNewMessages();
  assert.equal((await sending).ok, true);
  assert.equal((await status).ok, true);
  assert.equal((await other).ok, true);
  await poll;
  assert.deepEqual(ax.calls.map((a) => a[0]).slice(0, 6), [
    "chats",
    "send-verified",
    "status",
    "chats",
    "read-verified",
    "chats",
  ]);
  assert.equal(ax.writes.length, 1);
});

it("TC-801 queued expiry, exception and disconnect between probes do not access the next window", async (t) => {
  const { ax, tr } = rig(t);
  const hold = Promise.withResolvers<void>();
  ax.beforeScan = async () => {
    await hold.promise;
    throw Error("private detail");
  };
  const failure = tr.observe({ op: "chats" });
  let active = true;
  const expired = tr.observe({ op: "read", target: "乙" }, () => active);
  active = false;
  hold.resolve();
  const result = await failure;
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /private detail/);
  assert.equal((await expired).ok, false);
  assert.equal(ax.calls.length, 1);
  active = true;
  ax.beforeScan = async () => {
    active = false;
  };
  assert.equal((await tr.observe({ op: "read", target: "甲" }, () => active)).ok, false);
  assert.deepEqual(
    ax.calls.map((a) => a[0]),
    ["chats", "chats"],
  );
  assert.equal((await tr.observe({ op: "status" })).ok, true);
});

it("TC-803 converts only verified rows without changing outbox or exposing capabilities", async (t) => {
  const { ax, tr } = rig(t);
  ax.chats.push({ ...chat("丙群", 1), time_text: "09:00" });
  const list = (await tr.observe({ op: "chats", unreadOnly: true, limit: 2 })) as any;
  assert.deepEqual(
    list.chats.map((c: any) => [c.name, c.time, c.unread_count]),
    [["丙群", "09:00", 1]],
  );
  assert.equal(list.active_chat, "甲");
  assert.equal(list.scope, "visible");
  const st = (await tr.observe({ op: "status" })) as any;
  assert.equal(st.active_chat.title, "甲");
  assert.equal(st.loaded_chat_rows, 2);
  assert.equal(st.window_open, true);
  assert.equal((await tr.observe({ op: "window-state" })).window_open, true);
  ax.messages = [
    { ...bubble("好"), sender: "甲", time_text: "昨天 15:00" },
    bubble("好"),
    { ...bubble("[图]", "outbound"), msg_type: "image" },
  ];
  const result = (await tr.observe({ op: "read", target: "甲", limit: 5 })) as any;
  assert.equal(result.chat_title, "甲");
  assert.deepEqual(
    result.messages.map((m: any) => [m.direction, m.text, m.type]),
    [
      ["in", "好", "text"],
      ["in", "好", "text"],
      ["out", "[图]", "image"],
    ],
  );
  assert.equal(result.messages[0].time_context, "昨天 15:00");
  assert.equal(result.messages[0].sender, "甲");
  assert.deepEqual(tr.pendingInbound(), []);
  assert.doesNotMatch(
    JSON.stringify([list, st, result]),
    /tail_token|context_id|private-tail|fixture-process|unfiltered|ax2_/,
  );
  assert.ok(ax.calls.at(-1)?.includes("--current-only"));
  assert.equal((await tr.observe({ op: "read", target: "乙" })).ok, true);
  assert.ok(ax.calls.at(-1)?.includes("--restore"));
});

it("TC-804 only visible unique exact targets, no badge consumption or UI actions on dry run", async (t) => {
  const { ax, tr } = rig(t);
  ax.chats.push(chat("丙", 1), chat("乙", 0, false, "二组"), { ...chat("丁"), has_unread_dot: true } as any);
  for (const target of ["乙", "未找到", "丙", "丁"]) {
    assert.equal((await tr.observe({ op: "read", target })).ok, false, target);
  }
  assert.deepEqual(
    ax.calls.map((a) => a[0]),
    Array(4).fill("chats"),
  );
  const dry = rig(t, true);
  assert.equal((await dry.tr.observe({ op: "read", target: "乙" })).ok, false);
  assert.equal((await dry.tr.observe({ op: "read", target: "甲" })).ok, true);
  assert.ok(dry.ax.calls.at(-1)?.includes("--current-only"));
});

for (const patch of [
  { active_header: "丙" },
  { context_id: "other" },
  { at_bottom: false },
  { verified: false },
  { subtitle: "二组" },
  { chat_name: "丙" },
  { messages: [bubble("错", "unknown")] },
  { messages: [] },
]) {
  it("TC-804 refuse inconsistent history " + JSON.stringify(patch), async (t) => {
    const { ax, tr } = rig(t);
    ax.readPatch = () => patch;
    const res = await tr.observe({ op: "read", target: "甲" });
    assert.equal(res.ok, false);
    assert.equal(res.messages, undefined);
  });
}

it("TC-806 draft check has no write path, including when an untyped caller supplies send flags", async (t) => {
  const { ax, tr } = rig(t);
  assert.equal((await tr.observe({ op: "check", target: "甲", subtitle: "一组" })).ok, true);
  assert.equal((await tr.observe({ op: "check", target: "甲", subtitle: "二组" })).ok, false);
  assert.equal((await tr.observe({ op: "check", target: "甲", isGroup: true })).ok, false);
  const before = ax.calls.length;
  for (const op of ["send", "send-verified", "set-minimized", "read", "check"]) {
    assert.equal((await tr.observe({ op, target: "甲", text: "secret" } as any)).ok, false);
  }
  assert.equal(ax.calls.length, before);
  assert.deepEqual(ax.writes, []);
});

it("TC-822 an explicitly empty subtitle cannot match a different current label", async (t) => {
  const { tr } = rig(t);
  assert.equal((await tr.observe({ op: "check", target: "甲", subtitle: "" })).ok, false);
  assert.equal((await tr.observe({ op: "check", target: "甲" })).ok, true);
});
