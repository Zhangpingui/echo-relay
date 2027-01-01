import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { SyntheticAx, bubble, chat } from "./synthetic-ax.js";

type Conflict = "duplicate" | "subtitle" | "context";

// Only the indicated sidebar sample changes. The other sample, displayed
// conversation and every subsequent poll all agree with the original row.
function fixture(t: TestContext) {
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 0, true)];
  ax.messages = [bubble("头"), bubble("旧")];
  const view = {
    minimized: false,
    scans: 0,
    conflictAt: 0,
    conflict: "duplicate" as Conflict,
    failPassive: false,
    failScan: false,
    recent: false,
    interruptOn: "",
  };
  const transport = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    dryRun: false,
    ownerMode: () => "standalone",
    execRunner: async (args, timeout, input) => {
      if (args[0] === view.interruptOn) transport.interruptConnection();
      if (args[0] === "status") {
        return {
          ok: true,
          running: true,
          ax_trusted: true,
          window_found: true,
          window_minimized: view.minimized,
        };
      }
      if (args[0] === "chats" && args.includes("--watch")) {
        if (view.failScan) throw new Error("synthetic AX sidebar timeout");
        const conflict = ++view.scans === view.conflictAt ? view.conflict : null;
        const context = conflict === "context" ? "fixture-process-B" : ax.context;
        const rows = structuredClone(ax.chats);
        if (conflict === "duplicate") rows.push(chat("小甲", 0, false, "二组"));
        if (conflict === "subtitle") rows[0].subtitle = "二组";
        if (view.minimized) {
          return {
            ok: true,
            observe_only: true,
            window_minimized: true,
            probe_context_id: context,
            chat_list_found: true,
            chats: rows.map(({ preview, ...rest }) => rest),
          };
        }
        return { ok: true, context_id: context, chats: rows, anchor_state: "ready" };
      }
      if (args[0] === "read-passive" && view.minimized) {
        if (view.failPassive) throw new Error("synthetic passive read interrupted");
        return {
          ok: true,
          observe_only: true,
          window_minimized: true,
          probe_context_id: ax.context,
          chat_name: "小甲",
          active_header: "小甲",
          subtitle: "一组",
          verified: true,
          at_bottom: true,
          partial_window: false,
          recent_window: view.recent,
          messages: structuredClone(ax.messages),
        };
      }
      assert.equal(view.minimized, false, "a minimized window cannot receive an active command");
      const result = await ax.runner(args, timeout, input);
      if (args[0] === "read-verified") result.recent_window = view.recent;
      return result;
    },
  });
  t.after(() => transport.close());
  const poll = async () => {
    const frames = await transport.pollNewMessages();
    for (const frame of frames) transport.confirmInbound(frame.event_id);
    return frames;
  };
  const send = (externalId: string, trigger: string, key: string) =>
    transport.sendText(
      { externalId, displayName: "小甲", disambiguationHint: "一组" },
      "合成回复",
      "auto_whitelist",
      {
        idempotencyKey: key,
        triggerExternalMsgId: trigger,
        deadlineMs: Date.now() + 2000,
        isCurrent: () => true,
      },
    );
  return { ax, view, transport, poll, send };
}

for (const [stage, sample, conflict] of [
  ["passive", 2, "duplicate"],
  ["passive", 2, "subtitle"],
  ["passive", 2, "context"],
  ["resume", 1, "duplicate"],
  ["resume", 2, "duplicate"],
  ["resume", 1, "context"],
] as const) {
  it(`a transient ${conflict} on ${stage} sample ${sample} retires the old binding`, async (t) => {
    const { ax, view, transport, poll, send } = fixture(t);
    await poll();
    ax.arrive("原来信");
    const [before] = await poll();
    const old = before.contact.external_id;
    view.minimized = true;
    if (stage === "resume") {
      assert.deepEqual(await poll(), []);
      view.minimized = false;
    }
    ax.arrive("变更期间");
    view.conflict = conflict;
    view.conflictAt = view.scans + sample;
    assert.deepEqual(await poll(), []);
    assert.ok(view.scans >= view.conflictAt);
    assert.deepEqual(transport.pendingInbound(), []);
    view.minimized = false;
    const restored = await poll();
    const current = (await transport.listLiveBindings(false)).contacts[0]?.external_id;
    assert.ok(current);
    assert.notEqual(current, old);
    assert.ok(restored.every((row) => row.contact.external_id !== old && row.meta.wecom_recovered === true));
    ax.arrive("后续新消息");
    const [fresh] = await poll();
    assert.equal(fresh.contact.external_id, current);
    assert.equal((await send(old, before.external_msg_id, "old-attempt")).deliveryState, "not_attempted");
    assert.deepEqual(ax.writes, []);
  });
}

it("a rejected preflight and a failed passive read preserve the unread hint", async (t) => {
  const { ax, view, transport, poll, send } = fixture(t);
  await poll();
  ax.arrive("原来信");
  const [before] = await poll();
  view.minimized = true;
  view.failPassive = true;
  ax.arrive("手机稍后已读");
  ax.chats[0].unread_count = 1;
  assert.deepEqual(await poll(), []);
  assert.equal(transport.getAxHealth().continuity?.pendingHints, 1);
  const rejected = await send(before.contact.external_id, before.external_msg_id, "old");
  assert.equal(rejected.deliveryState, "not_attempted");
  ax.chats[0].unread_count = 0;
  assert.equal((await transport.listLiveBindings(true)).ok, false);
  assert.equal(transport.getAxHealth().continuity?.pendingHints, 1);
  assert.deepEqual(transport.pendingInbound(), []);
  view.minimized = false;
  const rows = await poll();
  assert.deepEqual(
    rows.map((m) => [m.content, m.meta.wecom_recovered]),
    [["手机稍后已读", true]],
  );
  assert.equal(transport.getAxHealth().continuity?.pendingHints, 0);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(ax.writes, []);
});

it("a WS drop during a passive read cannot commit its stale result or swallow the outstanding badge", async (t) => {
  const { ax, view, transport, poll } = fixture(t);
  await poll();
  view.minimized = true;
  ax.arrive("断线时的新消息");
  ax.chats[0].unread_count = 1;
  view.interruptOn = "read-passive";
  assert.deepEqual(await poll(), []);
  assert.deepEqual(transport.pendingInbound(), []);
  assert.equal(transport.getAxHealth().continuity?.pendingHints, 1);
  view.interruptOn = "";
  view.minimized = false;
  ax.chats[0].unread_count = 0;
  const rows = await poll();
  assert.deepEqual(
    rows.map((m) => [m.content, m.meta.wecom_recovered]),
    [["断线时的新消息", true]],
  );
  assert.deepEqual(await poll(), []);
  assert.deepEqual(ax.writes, []);
});

for (const boundary of ["lock", "permission"]) {
  it(`a poll started before a WS drop cannot end the pause after awaiting the ${boundary}`, async (t) => {
    const { ax, view, transport, poll, send } = fixture(t);
    if (boundary === "lock") {
      await poll();
      const stale = transport.pollNewMessages();
      transport.interruptConnection();
      assert.deepEqual(await stale, []);
    } else {
      // Establish a checked window without consuming the first periodic probe.
      const externalId = (await transport.listLiveBindings(true)).contacts[0].external_id;
      assert.equal((await transport.review({ kind: "latest", externalId }, () => true)).ok, true);
      transport.confirmInbound(transport.pendingInbound()[0].event_id);
      view.interruptOn = "status";
      assert.deepEqual(await poll(), []);
      view.interruptOn = "";
    }
    assert.equal(transport.getAxHealth().continuity?.phase, "paused");
    ax.arrive("断线后才到的来信");
    const [after] = await poll();
    assert.equal(after.meta.wecom_recovered, true);
    const rejected = await send(after.contact.external_id, after.external_msg_id, "stale");
    assert.equal(rejected.deliveryState, "not_attempted");
    assert.deepEqual(ax.writes, []);
  });
}

it("disconnect during a read prevents the next queued chat switch", async (t) => {
  const { ax, view, transport, poll } = fixture(t);
  ax.chats.push(chat("小乙"));
  await poll();
  ax.arrive("新");
  ax.chats[1].unread_count = 1;
  ax.chats[1].preview = "新";
  ax.calls.length = 0;
  view.interruptOn = "read-verified";
  assert.deepEqual(await poll(), []);
  assert.deepEqual(
    ax.calls.filter((args) => args[0] === "read-verified").map((args) => args[1]),
    ["小甲"],
  );
  assert.deepEqual(transport.pendingInbound(), []);
  assert.equal(transport.getAxHealth().continuity?.phase, "paused");
});

for (const interruption of ["minimize", "reconnect"]) {
  it(`one shared phrase after a send and ${interruption} cannot replay the trigger`, async (t) => {
    const { ax, view, transport, poll, send } = fixture(t);
    view.recent = true;
    ax.messages.unshift(bubble("更早"));
    await poll();
    ax.arrive("问候");
    ax.messages = ax.messages.slice(-3);
    const [before] = await poll();
    const id = before.contact.external_id;
    assert.equal((await send(id, before.external_msg_id, "first")).deliveryState, "local_visible");
    // [头, 旧, 问候] -> [问候, 合成回复, 新来信] has only one common row.
    ax.arrive("合成回复", "outbound");
    ax.arrive("新来信");
    ax.messages = ax.messages.slice(-3);
    if (interruption === "minimize") {
      view.minimized = true;
      assert.deepEqual(await poll(), []);
      view.minimized = false;
    } else {
      transport.interruptConnection();
    }
    assert.deepEqual(await poll(), []);
    assert.equal(transport.getAxHealth().continuity?.unresolved, 1);
    assert.deepEqual(await poll(), []);
    assert.deepEqual(transport.pendingInbound(), []);
    assert.equal((await send(id, before.external_msg_id, "retry")).errorCode, "AX_ALREADY_ATTEMPTED");
    assert.deepEqual(ax.writes, ["合成回复"]);
  });
}

for (const interruption of ["disconnect", "picker", "minimize", "scan-error"]) {
  it(`an earlier partial window cannot suppress manual review after ${interruption}`, async (t) => {
    const { ax, view, transport, poll, send } = fixture(t);
    await poll();
    ax.arrive("部分窗口中的来信");
    ax.readPatch = () => ({ partial_window: true, tail_token: "" });
    const [partial] = await poll();
    assert.equal(partial.meta.wecom_recovered, true);
    ax.readPatch = () => ({});
    assert.deepEqual(await poll(), []);
    assert.equal(transport.getAxHealth().continuity?.unresolved, 1);
    ax.arrive("中断期间的来信");
    if (interruption === "minimize" || interruption === "scan-error") {
      view.minimized = interruption === "minimize";
      view.failScan = !view.minimized;
      view.failPassive = true;
      assert.deepEqual(await poll(), []);
      view.minimized = false;
      view.failScan = false;
    } else {
      transport.interruptConnection();
      if (interruption === "picker") assert.equal((await transport.listLiveBindings(true)).ok, true);
    }
    const rows = await poll();
    assert.deepEqual(
      rows.map((m) => m.content),
      ["中断期间的来信"],
    );
    assert.equal(rows[0].meta.wecom_recovered, true);
    assert.equal(transport.getAxHealth().continuity?.unresolved, 1);
    const rejected = await send(rows[0].contact.external_id, rows[0].external_msg_id, "automatic");
    assert.equal(rejected.deliveryState, "not_attempted");
    assert.deepEqual(ax.writes, []);
    assert.deepEqual(await poll(), []);
  });
}

for (const mode of ["active", "minimized", "partial"]) {
  it(`an equal-size older ${mode} window cannot replay the previous page on a repeated suffix`, async (t) => {
    const { ax, view, transport, poll } = fixture(t);
    ax.messages = ["头", "甲", "乙"].map((text) => bubble(text));
    ax.chats[0].preview = "乙";
    await poll();
    for (const text of ["丙", "甲", "乙"]) ax.arrive(text);
    assert.deepEqual(
      (await poll()).map((m) => m.content),
      ["丙", "甲", "乙"],
    );
    const latest = ax.messages;
    // The final 甲,乙 appears earlier too. Returning to an older page
    // exposes five rows of the previous prefix, not two new arrivals.
    ax.messages = [bubble("更早"), ...latest.slice(0, -1)];
    ax.chats[0].preview = "甲";
    view.minimized = mode === "minimized";
    if (mode === "partial") ax.readPatch = () => ({ partial_window: true, tail_token: "" });
    assert.deepEqual(
      (await poll()).map((m) => m.content),
      [],
    );
    view.minimized = false;
    ax.readPatch = () => ({});
    ax.messages = latest;
    ax.chats[0].preview = "乙";
    assert.deepEqual(
      (await poll()).map((m) => m.content),
      [],
    );
    assert.deepEqual(transport.pendingInbound(), []);
    assert.deepEqual(ax.writes, []);
  });
}

it("revealing older history around an intact transcript preserves a genuine appended message", async (t) => {
  const { ax, poll } = fixture(t);
  await poll();
  ax.messages.unshift(bubble("更早"));
  ax.arrive("真正的新来信");
  assert.deepEqual(
    (await poll()).map((m) => m.content),
    ["真正的新来信"],
  );
  assert.deepEqual(await poll(), []);
});

it("acknowledging an unresolvable badge does not recreate the same alert on an unchanged sidebar", async (t) => {
  const { ax, view, transport, poll } = fixture(t);
  ax.chats[0].selected = false;
  await poll();
  view.minimized = true;
  ax.chats[0].unread_count = 1;
  await poll();
  ax.chats[0].unread_count = 0;
  view.minimized = false;
  assert.deepEqual(await poll(), []);
  const reviewId = transport.getAxHealth().continuity?.reviewId;
  assert.ok(reviewId);
  assert.equal((await transport.review({ kind: "acknowledge", reviewId }, () => true)).ok, true);
  assert.deepEqual(await poll(), []);
  assert.equal(transport.getAxHealth().continuity?.unresolved, 0);
  assert.equal(transport.getAxHealth().continuity?.pendingHints, 0);
  assert.deepEqual(ax.writes, []);
});
