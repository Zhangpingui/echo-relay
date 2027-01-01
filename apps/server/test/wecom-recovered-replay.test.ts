import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { it, type TestContext } from "node:test";
import type { DraftReplyOutput } from "@echo-relay/agent-runtime";
import type { PendingAction } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import { deferCleanup } from "./cleanup.js";

const draft: DraftReplyOutput = {
  executionPath: "workflow",
  toolTrace: [],
  draftCandidates: ["收到"],
  confidence: 0.99,
  uncertaintyReason: "",
  citations: [],
  maxTurnsExceeded: false,
};

// The only peer is an in-memory Fastify WebSocket. No native helper or TCP listener.
async function fixture(t: TestContext, drafter = async () => draft, dbPath = ":memory:") {
  const s = await buildServer({
    dbPath,
    seedDemoData: false,
    debounceMs: 0,
    l1BufferMsOverride: 60_000,
    bridgeToken: "synthetic-replay",
    orchestratorOptions: { drafter },
    wecomArchiveDbPath: "/dev/null/missing",
    wecomBinPath: "/dev/null/missing",
  });
  deferCleanup(t, () => s.close());
  const contact = s.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "ax2_replay",
    displayName: "合成甲",
  });
  s.repo.updateContact(contact.id, { replyMode: "auto", autoWhitelist: true });
  await s.app.ready();
  deferCleanup(t, () => {
    for (const peer of s.app.websocketServer.clients) peer.terminate();
  });
  async function connect() {
    const ws = await s.app.injectWS("/ws/bridge/wecom-local", {
      headers: { authorization: "Bearer synthetic-replay" },
    });
    deferCleanup(t, () => ws.terminate());
    return ws;
  }
  let ws = await connect();
  async function transmit(frame: object) {
    const next = once(ws, "message", { signal: AbortSignal.timeout(2000) });
    ws.send(JSON.stringify(frame));
    const ack = JSON.parse(String((await next)[0]));
    assert.equal(ack.type, "server.ack");
    return ack;
  }
  const hello = {
    type: "bridge.hello",
    protocol_version: "1.0",
    bridge_name: "replay-test",
    platform: "wecom",
    capabilities: {
      ax_guard: true,
      send_text: false,
      dry_run: true,
      fetch_history: false,
      supports_disambiguation: true,
    },
  };
  assert.equal((await transmit(hello)).ok, true);
  async function reconnect(drop = true) {
    if (drop) {
      const [active] = s.app.websocketServer.clients;
      const closed = once(active, "close", { signal: AbortSignal.timeout(1000) });
      active.terminate();
      await closed;
    }
    ws = await connect();
    assert.equal((await transmit(hello)).ok, true);
  }
  const frame = (n: number, recovered: boolean, direction = "inbound", content = "合成来信") => ({
    type: "message.received",
    event_id: "evt_axm_replay_" + n,
    external_msg_id: "axm_replay_" + n,
    contact: { external_id: contact.externalId, display_name: contact.displayName },
    direction,
    sender_name: direction === "inbound" ? contact.displayName : "Me",
    msg_type: "text",
    content,
    timestamp: new Date().toISOString(),
    meta: { source: "wecom_native_ax", wecom_recovered: recovered },
  });
  async function receive(...args: Parameters<typeof frame>) {
    assert.equal((await transmit(frame(...args))).ok, true);
  }
  return { ...s, contact, receive, frame, transmit, reconnect };
}

function assertManual(action: PendingAction) {
  assert.equal(action.status, "pending");
  assert.equal(action.riskLevel, "L2");
  assert.equal(action.bufferSendAt, null);
  assert.equal(action.policyHits.filter((h) => h.code === "WECOM_RECOVERED").length, 1);
}

for (const reason of ["disconnect", "replacement"]) {
  it(reason + " revokes a prior AX countdown even without an outbox replay", async (t) => {
    const s = await fixture(t);
    const states: unknown[] = [];
    t.after(s.eventBus.subscribe((e) => {
      if (e.type === "wecom.observation.changed") states.push(e.payload);
    }));
    await s.receive(1, false);
    const [original] = s.repo.listBufferingActions();
    assert.ok(original);
    await s.reconnect(reason === "disconnect");
    assert.deepEqual(states, [{ phase: null }], "old picker consent must be withdrawn on the old socket");
    assertManual(s.repo.getPendingActionById(original.id)!);
    await s.orchestrator.autoSendBufferedAction(original.id);
    assertManual(s.repo.getPendingActionById(original.id)!);
    await s.receive(1, false);
    assert.equal(s.repo.listMessages().length, 1);
    assert.equal(s.repo.listMessages()[0].rawMeta.wecom_recovered, true);
    await s.receive(2, false);
    assert.deepEqual(
      s.repo.listBufferingActions().map((a) => a.triggerExternalMsgId),
      ["axm_replay_2"],
    );
  });
}

it("a native outbox event created before the handshake is manual even without its recovery flag", async (t) => {
  const s = await fixture(t);
  const old = { ...s.frame(1, false), timestamp: new Date(Date.now() - 30_000).toISOString() };
  await s.reconnect();
  assert.equal((await s.transmit(old)).ok, true);
  assertManual(s.repo.listPendingActions()[0]);
  assert.equal(
    (
      await s.transmit({
        ...s.frame(2, false, "outbound", "重连之前的旧回复"),
        timestamp: old.timestamp,
      })
    ).ok,
    true,
  );
  assert.deepEqual(s.repo.listStyleFeedback(), []);
});

it("an AX timer firing while the socket is closing returns to review before the close callback", async (t) => {
  const s = await fixture(t);
  await s.receive(1, false);
  const [original] = s.repo.listBufferingActions();
  const [peer] = s.app.websocketServer.clients;
  peer.close();
  assert.equal(peer.readyState, peer.CLOSING);
  await s.orchestrator.autoSendBufferedAction(original.id);
  assertManual(s.repo.getPendingActionById(original.id)!);
  assert.equal(s.repo.hasDispatchClaim(s.contact.id, original.triggerExternalMsgId!), false);
});

it("service restart preserves the old trigger as manual across a missing-ACK replay", async (t) => {
  const s = await fixture(t);
  await s.receive(1, false);
  const [original] = s.repo.listBufferingActions();
  const directory = mkdtempSync(join(tmpdir(), "wecom-replay-"));
  deferCleanup(t, () => rmSync(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "server.db");
  await backup(s.db, dbPath);
  const restarted = await fixture(t, undefined, dbPath);
  assertManual(restarted.repo.getPendingActionById(original.id)!);
  await restarted.receive(1, true);
  assertManual(restarted.repo.getPendingActionById(original.id)!);
  assert.equal(restarted.repo.listMessages().length, 1);
  assert.equal(restarted.repo.listPendingActions().length, 1);
  await restarted.receive(2, false);
  assert.equal(restarted.repo.listBufferingActions().length, 1);
});

for (const stage of ["inference", "handoff"] as const) {
  it("a revoked grant during " + stage + " cannot be revived by an immediate new grant", async (t) => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const s = await fixture(t, async () => {
      if (stage === "inference") {
        started.resolve();
        await finish.promise;
      }
      return draft;
    });
    deferCleanup(t, () => finish.resolve());
    let dispatched = false;
    s.bridgeGateway.sendMessage = async (request) => {
      started.resolve();
      await finish.promise;
      const cancelled = request.beforeDispatch?.();
      if (cancelled) return cancelled;
      dispatched = true;
      return { ok: true, externalSentId: "simulated", errorCode: null, errorMessage: null };
    };
    const pending = (async () => {
      await s.receive(1, false);
      if (stage === "handoff") await s.orchestrator.autoSendBufferedAction(s.repo.listBufferingActions()[0].id);
    })();
    await started.promise;
    const revoke = await s.app.inject({
      method: "PATCH", url: "/api/v1/contacts/" + s.contact.id, payload: { autoWhitelist: false },
    });
    assert.equal(revoke.statusCode, 200);
    // Simulate a second, newly verified grant before the original awaits settle.
    s.repo.updateContact(s.contact.id, { autoWhitelist: true });
    finish.resolve();
    await pending;
    assert.equal(dispatched, false);
    const [action] = s.repo.listPendingActions();
    assert.equal(action.status, "pending");
    assert.equal(s.repo.hasDispatchClaim(s.contact.id, "axm_replay_1"), false);
  });
}

it("a disconnect during inference keeps the unfinished batch manual after reconnection", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const s = await fixture(t, async () => {
    started.resolve();
    await finish.promise;
    return draft;
  });
  deferCleanup(t, () => finish.resolve());
  const incoming = s.orchestrator.ingestMessage({
    channelId: "wecom-local",
    contactExternalId: s.contact.externalId,
    contactName: s.contact.displayName,
    content: "合成来信",
    externalMsgId: "axm_replay_1",
    meta: { source: "wecom_native_ax" },
  });
  await started.promise;
  await s.reconnect();
  finish.resolve();
  assertManual((await incoming).action!);
});

it("AX interruption leaves an unrelated channel countdown with identical message IDs untouched", async (t) => {
  const s = await fixture(t);
  const peer = s.repo.upsertContact({
    channelId: "sim-work",
    externalId: s.contact.externalId,
    displayName: s.contact.displayName,
    replyMode: "auto",
    autoWhitelist: true,
  });
  const { action } = await s.orchestrator.ingestMessage({
    channelId: peer.channelId,
    contactName: peer.displayName,
    contactExternalId: peer.externalId,
    content: "其他通道",
    externalMsgId: "axm_replay_1",
  });
  assert.ok(action && action.status === "buffering");
  const original = s.repo.getPendingActionById(action.id, false);
  await s.receive(1, false);
  await s.reconnect();
  assert.deepEqual(s.repo.getPendingActionById(action.id, false), original);
  assert.deepEqual(
    s.repo.listBufferingActions().map((a) => a.id),
    [action.id],
  );
});

it("recovered replay cancels only its own countdown without duplicating a message or approval", async (t) => {
  const s = await fixture(t);
  await s.receive(1, false);
  const [original] = s.repo.listPendingActions();
  assert.equal(original.status, "buffering");
  await s.receive(1, true);
  await s.receive(1, true);
  await s.receive(1, false);
  assert.equal(s.repo.listMessages().length, 1);
  assert.equal(s.repo.listMessages()[0].rawMeta.wecom_recovered, true);
  assert.equal(s.repo.listPendingActions().length, 1);
  assertManual(s.repo.getPendingActionById(original.id)!);
  await s.orchestrator.autoSendBufferedAction(original.id);
  assertManual(s.repo.getPendingActionById(original.id)!);
  await s.receive(2, false);
  await s.receive(1, true);
  assert.deepEqual(
    s.repo.listBufferingActions().map((a) => a.triggerExternalMsgId),
    ["axm_replay_2"],
  );
});

it("recovery during inference is applied before the first draft is published", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const s = await fixture(t, async () => {
    started.resolve();
    await finish.promise;
    return draft;
  });
  deferCleanup(t, () => finish.resolve());
  const published: string[] = [];
  s.eventBus.subscribe((e) => {
    if (e.type === "action.created") published.push(e.payload.status);
  });
  const incoming = s.orchestrator.ingestMessage({
    channelId: "wecom-local",
    contactExternalId: s.contact.externalId,
    contactName: s.contact.displayName,
    content: "合成来信",
    externalMsgId: "axm_replay_1",
    meta: { source: "wecom_native_ax" },
  });
  await started.promise;
  await s.receive(1, true);
  finish.resolve();
  const { action } = await incoming;
  assert.deepEqual(published, ["pending"]);
  assertManual(action!);
});

for (const stage of ["debounce", "buffering"] as const) {
  it("a recovered non-last member of a combined batch blocks auto-reply during " + stage, async (t) => {
    const s = await fixture(t);
    s.repo.updateSettings({ debounceMs: 60_000 });
    await s.receive(1, false);
    await s.receive(2, false);
    if (stage === "debounce") await s.receive(1, true);
    await s.orchestrator.flushPendingBatches();
    if (stage === "buffering") await s.receive(1, true);
    const [only] = s.repo.listPendingActions();
    assert.equal(only.triggerExternalMsgId, "axm_replay_2");
    assertManual(only);
  });
}

for (const mode of ["automatic", "manual"]) {
  it(
    "a replay during " + mode + " preparation blocks handoff and allows a newly reviewed approval",
    async (t) => {
      const s = await fixture(t);
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      deferCleanup(t, () => finish.resolve());
      let handedOff = false;
      s.bridgeGateway.sendMessage = async (request) => {
        started.resolve();
        await finish.promise;
        const cancelled = request.beforeDispatch?.();
        if (cancelled) return cancelled;
        handedOff = true;
        return { ok: true, externalSentId: "simulated", errorCode: null, errorMessage: null };
      };
      await s.receive(1, false);
      const [original] = s.repo.listPendingActions();
      const attempt =
        mode === "automatic"
          ? s.orchestrator.autoSendBufferedAction(original.id)
          : s.orchestrator.approveAction(original.id, { finalText: "先前确认" });
      await started.promise;
      await s.receive(1, true);
      finish.resolve();
      await attempt;
      assert.equal(handedOff, false);
      assertManual(s.repo.getPendingActionById(original.id)!);
      assert.equal(s.repo.hasDispatchClaim(s.contact.id, "axm_replay_1"), false);
      for (const expectedUpdatedAt of [undefined, original.updatedAt]) {
        await assert.rejects(s.orchestrator.approveAction(original.id, {
          finalText: "迟到的确认", expectedUpdatedAt,
        }), { statusCode: 409, errorCode: "ACTION_STALE" });
        assert.equal(handedOff, false);
      }
      const reviewed = await s.orchestrator.approveAction(original.id, {
        finalText: "重新核对后确认",
        expectedUpdatedAt: s.repo.getPendingActionById(original.id)!.updatedAt,
      });
      assert.equal(reviewed.action.status, "approved");
      assert.equal(handedOff, true);
    },
  );
}

it("recovered outbound is stored once and expires open drafts without learning an edit", async (t) => {
  const s = await fixture(t);
  await s.receive(1, true);
  await s.receive(2, false);
  await s.receive(3, true, "outbound", "中断期间的一条历史发言");
  await s.receive(3, true, "outbound", "中断期间的一条历史发言");
  const outbound = s.repo.listMessages().filter((m) => m.direction === "outbound");
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].rawMeta.wecom_recovered, true);
  assert.deepEqual(
    s.repo.listPendingActions().map((a) => a.status),
    ["expired", "expired"],
  );
  assert.equal(s.repo.listStyleFeedback().length, 0);
  await s.receive(4, false);
  await s.receive(5, false, "outbound", "本轮人工回复");
  assert.deepEqual(
    s.repo.listStyleFeedback().map((f) => f.humanFinalText),
    ["本轮人工回复"],
  );
});

it("recovered history cannot count as a recent owner message and wake up a group reply", async (t) => {
  const s = await fixture(t);
  const group = s.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "ax2_group",
    displayName: "合成群",
    chatType: "group",
  });
  s.repo.updateContact(group.id, { replyMode: "auto", autoWhitelist: true });
  async function groupFrame(n: number, direction: string, recovered: boolean) {
    const ack = await s.transmit({
      ...s.frame(n, recovered, direction, direction === "inbound" ? "你觉得呢？" : "群内旧发言"),
      contact: { external_id: group.externalId, display_name: group.displayName },
      chat_type: "group",
      event_id: "evt_axm_group_" + n,
      external_msg_id: "axm_group_" + n,
    });
    assert.equal(ack.ok, true);
  }
  await groupFrame(1, "outbound", true);
  await groupFrame(2, "inbound", false);
  assert.deepEqual(s.repo.listPendingActions(), []);
  await groupFrame(3, "outbound", false);
  await groupFrame(4, "inbound", false);
  assert.deepEqual(
    s.repo.listBufferingActions().map((a) => a.triggerExternalMsgId),
    ["axm_group_4"],
  );
});

it("a conflicting retransmission cannot downgrade a different message and L3 never drops to L2", async (t) => {
  const s = await fixture(t);
  await s.receive(1, false, "inbound", "请转账");
  const [original] = s.repo.listPendingActions();
  assert.equal(original.riskLevel, "L3");
  assert.equal((await s.transmit(s.frame(1, true, "inbound", "另一条消息"))).ok, false);
  assert.equal(s.repo.listMessages()[0].rawMeta.wecom_recovered, undefined);
  await s.receive(1, true, "inbound", "请转账");
  const updated = s.repo.getPendingActionById(original.id)!;
  assert.equal(updated.riskLevel, "L3");
  assert.equal(updated.status, "pending");
  assert.ok(updated.policyHits.some((h) => h.code === "MONEY_OR_PAYMENT_RISK"));
  assert.ok(updated.policyHits.some((h) => h.code === "WECOM_RECOVERED"));
});

for (const result of ["auto_sent", "failed"]) {
  it("recovery after handoff cannot overwrite a receipt or release a claim for " + result, async (t) => {
    const s = await fixture(t);
    const sent = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    deferCleanup(t, () => finish.resolve());
    s.bridgeGateway.sendMessage = async (request) => {
      const cancelled = request.beforeDispatch?.();
      if (cancelled) return cancelled;
      sent.resolve();
      await finish.promise;
      return result === "auto_sent"
        ? { ok: true, externalSentId: "simulated", errorCode: null, errorMessage: null }
        : { ok: false, externalSentId: null, errorCode: "SEND_OUTCOME_UNKNOWN", errorMessage: "待核对" };
    };
    await s.receive(1, false);
    const [original] = s.repo.listPendingActions();
    const attempt = s.orchestrator.autoSendBufferedAction(original.id);
    await sent.promise;
    await s.receive(1, true);
    assert.equal(s.repo.getPendingActionById(original.id)?.status, "sending");
    finish.resolve();
    await attempt;
    const receipt = s.repo.getPendingActionById(original.id, false)!;
    assert.equal(receipt.status, result);
    await s.reconnect();
    await s.receive(1, true);
    assert.deepEqual(s.repo.getPendingActionById(original.id, false), receipt);
    assert.equal(s.repo.hasDispatchClaim(s.contact.id, "axm_replay_1"), true);
  });
}
