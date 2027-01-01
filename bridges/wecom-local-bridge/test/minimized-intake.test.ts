import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { bubble, chat, SyntheticAx } from "./synthetic-ax.js";

function rig(t: TestContext) {
  const ax = new SyntheticAx();
  ax.context = "a".repeat(64);
  ax.chats = [chat("小甲", 0, true)];
  ax.messages = [bubble("头"), bubble("原文")];
  const calls: string[][] = [];
  const test = { minimized: false, patch: {} as Record<string, unknown>, restore: false };
  const tr = new NativeAxWeComTransport({
    dryRun: false,
    stateDbPath: ":memory:",
    ownerMode: () => "standalone",
    execRunner: async (args, timeout, input) => {
      calls.push(args);
      if (args[0] === "status")
        return {
          ok: true,
          running: true,
          ax_trusted: true,
          window_found: true,
          window_minimized: test.minimized,
        };
      if (args[0] === "read-passive" && test.minimized) {
        assert.deepEqual(args, [
          "read-passive",
          "小甲",
          "--subtitle",
          "一组",
          "--probe-context",
          ax.context,
          "--limit",
          "20",
        ]);
        if (test.restore) test.minimized = false;
        return {
          ok: true,
          observe_only: true,
          window_minimized: true,
          verified: true,
          at_bottom: true,
          probe_context_id: ax.context,
          chat_name: "小甲",
          active_header: "小甲",
          subtitle: "一组",
          messages: structuredClone(ax.messages),
          partial_window: false,
          recent_window: false,
          ...test.patch,
        };
      }
      if (test.minimized) {
        if (args[0] !== "chats" || !args.includes("--watch"))
          throw Error("attempted mutation or normal sample");
        return {
          ok: true,
          observe_only: true,
          window_minimized: true,
          probe_context_id: ax.context,
          chat_list_found: true,
          chats: ax.chats.map(({ preview, ...rest }) => rest),
        };
      }
      return { ...(await ax.runner(args, timeout, input)), anchor_state: "ready" };
    },
  });
  const sample = async () => {
    const rows = await tr.pollNewMessages();
    for (const x of rows) tr.confirmInbound(x.event_id);
    return rows;
  };
  const pause = async () => {
    await sample();
    calls.length = 0;
    test.minimized = true;
  };
  const send = (id: string, binding: string, auto = false, revision = "") =>
    tr.sendText(
      { externalId: binding, displayName: "小甲", disambiguationHint: "一组" },
      "测试",
      auto ? "auto_whitelist" : "human_approved",
      {
        triggerExternalMsgId: id,
        idempotencyKey: String(auto) + id + revision,
        deadlineMs: Date.now() + 5000,
        isCurrent: () => true,
      },
    );
  t.after(() => tr.close());
  return { ax, tr, test, calls, pause, sample, send };
}

it("an already selected bound chat can receive while minimized without switching, writing or receiving a send token", async (t) => {
  const { ax, test, tr, pause, sample, calls, send } = rig(t);
  await pause();
  ax.arrive("新消息");
  const [frame] = await sample();
  assert.ok(frame);
  assert.equal(frame.meta.wecom_recovered, true);
  assert.equal(frame.content, "新消息");
  const id = frame.external_msg_id,
    binding = frame.contact.external_id;
  assert.equal((await send(id, binding)).deliveryState, "not_attempted");
  assert.deepEqual(await sample(), []);
  assert.equal(tr.getAxHealth().continuity?.reason, "minimized");
  assert.ok(tr.getAxHealth().continuity?.passiveVerifiedAt);
  assert.equal(tr.getAxHealth().continuity?.pendingHints, 0);
  assert.ok(
    calls.every(
      (c) => c[0] === "status" || c[0] === "read-passive" || (c[0] === "chats" && c.includes("--watch")),
    ),
  );
  test.minimized = false;
  assert.deepEqual(await sample(), []);
  assert.equal(tr.getAxHealth().continuity?.passiveVerifiedAt, undefined);
  assert.equal((await send(id, binding, true)).deliveryState, "not_attempted");
  assert.equal((await send(id, binding)).deliveryState, "not_attempted");
  assert.equal((await send(id, binding, false, ":review-2")).deliveryState, "local_visible");
  assert.equal(ax.writes.length, 1);
});

for (const reason of ["new", "different", "duplicate", "changed", "lost"]) {
  it("a passive view cannot start a conversation or adopt a changed target: " + reason, async (t) => {
    const { ax, test, pause, sample, calls } = rig(t);
    if (reason === "new") test.minimized = true;
    else await pause();
    ax.arrive("甲");
    if (reason === "different") ax.chats = [chat("小乙", 1, true)];
    if (reason === "duplicate") ax.chats.push(chat());
    if (reason === "changed") ax.chats[0].subtitle = "二组";
    if (reason === "lost") ax.chats[0].selected = false;
    assert.deepEqual(await sample(), []);
    assert.ok(!calls.some((c) => c[0] === "read-passive"));
    assert.deepEqual(ax.writes, []);
  });
}

for (const [name, patch] of Object.entries({
  context: { probe_context_id: "other" },
  token: { tail_token: "do not accept" },
  privilege: { context_id: "anything" },
  normal: { observe_only: false },
  visible: { window_minimized: false },
  title: { active_header: "小乙" },
  hint: { subtitle: "二组" },
  notVerified: { verified: false },
  partial: { partial_window: true },
  history: { at_bottom: false },
  unknown: { messages: [bubble("尾部", "unknown")] },
  disjoint: { messages: [bubble("单行")] },
  restore: {},
  stale: { ok: false },
})) {
  it("unverified passive view never consumes a pending badge: " + name, async (t) => {
    const { ax, tr, test, pause, sample } = rig(t);
    await pause();
    ax.arrive("未读");
    ax.chats[0].unread_count = 1;
    test.patch = patch;
    test.restore = name === "restore";
    assert.deepEqual(await sample(), []);
    assert.equal(tr.getAxHealth().continuity?.pendingHints, 1);
    assert.equal(tr.getAxHealth().continuity?.passiveVerifiedAt, undefined);
    test.minimized = false;
    ax.chats[0].unread_count = 0;
    const rows = await sample();
    assert.deepEqual(
      rows.map((x) => x.content),
      ["未读"],
    );
    assert.ok(rows[0].meta.wecom_recovered);
    assert.deepEqual(await sample(), []);
    assert.deepEqual(ax.writes, []);
  });
}

it("passive owner takeover supersedes a captured manual response, restoration emits no duplicates", async (t) => {
  const { ax, tr, test, pause, sample, send } = rig(t);
  await pause();
  ax.arrive("一");
  ax.chats[0].unread_count = 1;
  const [m] = await sample();
  assert.ok(m);
  ax.arrive("二");
  ax.chats[0].unread_count = 2;
  const [n] = await sample();
  assert.ok(n);
  assert.equal(tr.getAxHealth().continuity?.pendingHints, 0);
  ax.arrive("本人已回复", "outbound");
  const [reply] = await sample();
  assert.equal(reply?.direction, "outbound");
  test.minimized = false;
  ax.chats[0].unread_count = 0;
  assert.deepEqual(await sample(), []);
  assert.equal((await send(n.external_msg_id, n.contact.external_id)).deliveryState, "not_attempted");
  assert.deepEqual(ax.writes, []);
});

for (const badge of ["count", "dot", "multiple"]) {
  it("a delayed " + badge + " on the exact observed passive tail cannot authorize a duplicate", async (t) => {
    const { ax, test, tr, pause, sample, send } = rig(t);
    await pause();
    ax.arrive("被动读取的来信");
    const [m] = await sample();
    const id = m.contact.external_id;
    if (badge === "dot") ax.chats[0].has_unread_dot = true;
    else ax.chats[0].unread_count = badge === "multiple" ? 2 : 1;
    assert.deepEqual(await sample(), []);
    test.minimized = false;
    ax.chats[0].unread_count = 0;
    ax.chats[0].has_unread_dot = false;
    assert.deepEqual(await sample(), []);
    const same = (await tr.listLiveBindings(false)).contacts[0]?.external_id === id;
    assert.equal((await send(m.external_msg_id, id, true)).deliveryState, "not_attempted");
    assert.deepEqual(ax.writes, []);
    if (badge === "multiple") {
      assert.equal(tr.getAxHealth().continuity?.unresolved, 1);
      assert.equal((await send(m.external_msg_id, id)).deliveryState, "not_attempted");
    } else {
      assert.equal(same, true);
      assert.equal((await send(m.external_msg_id, id)).deliveryState, "local_visible");
    }
  });
}

for (const issue of ["late-preview", "partial", "narrow"]) {
  it("a transient " + issue + " does not consume the first pending manual review", async (t) => {
    const { ax, test, pause, sample, send } = rig(t);
    await pause();
    ax.arrive("可复核的确认");
    const [fresh] = await sample();
    assert.ok(fresh);
    test.minimized = false;
    const all = ax.messages;
    if (issue === "late-preview") ax.chats[0].preview = "原文";
    if (issue === "partial")
      ax.readPatch = () => ({ partial_window: true, recent_window: false, tail_token: "" });
    if (issue === "narrow") ax.messages = all.slice(-2);
    assert.deepEqual(await sample(), []);
    assert.equal(
      (await send(fresh.external_msg_id, fresh.contact.external_id)).deliveryState,
      "not_attempted",
    );
    ax.messages = all;
    ax.chats[0].preview = "可复核的确认";
    ax.readPatch = () => ({});
    assert.deepEqual(await sample(), []);
    assert.deepEqual(await sample(), []);
    assert.equal(
      (await send(fresh.external_msg_id, fresh.contact.external_id, true)).deliveryState,
      "not_attempted",
    );
    assert.equal((await send(fresh.external_msg_id, fresh.contact.external_id)).deliveryState, "not_attempted");
    assert.equal((await send(fresh.external_msg_id, fresh.contact.external_id, false, ":review-2")).deliveryState,
      "local_visible");
    assert.equal(ax.writes.length, 1);
  });
}
