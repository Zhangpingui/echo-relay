import assert from "node:assert/strict";
import { once } from "node:events";
import { it, type TestContext } from "node:test";
import { AX_PREWRITE_HOLD } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import { deferCleanup } from "./cleanup.js";

const code = "AX_BUTTON_UNAVAILABLE";
const reason = "企微当前会话未检测到可核验的发送按钮，未发送，待人工确认";
const prewrite = { error_code: AX_PREWRITE_HOLD.code };
const marker = { code: AX_PREWRITE_HOLD.code, severity: "L2", reason: AX_PREWRITE_HOLD.message };
const success = {
  ok: true,
  delivery_state: "local_visible",
  external_sent_id: "fixture-echo",
  error_code: null,
  error_message: null,
};

// Only an in-memory WebSocket peer. No TCP listener, UI helper or chat client.
async function fixture(t: TestContext, channelId = "wecom-local") {
  const s = await buildServer({
    dbPath: ":memory:",
    seedDemoData: false,
    debounceMs: 0,
    l1BufferMsOverride: 60_000,
    bridgeToken: "button-fixture",
    desktopSessionToken: "desktop-fixture",
    bridgeSendTimeoutMs: 1500,
    wecomBinPath: "/dev/null/disabled",
    wecomArchiveDbPath: "/dev/null/disabled",
    orchestratorOptions: {
      drafter: async () => ({
        executionPath: "workflow",
        toolTrace: [],
        draftCandidates: ["合成草稿"],
        confidence: 0.99,
        uncertaintyReason: "",
        citations: [],
        maxTurnsExceeded: false,
      }),
    },
  });
  deferCleanup(t, () => s.close());
  s.repo.updateSettings({ presenceMode: "away", quietHoursEnabled: false, globalKillSwitch: false });
  await s.app.ready();
  const ws = await s.app.injectWS("/ws/bridge/" + channelId, {
    headers: { authorization: "Bearer button-fixture" },
  });
  deferCleanup(t, () => {
    ws.terminate();
    for (const peer of s.app.websocketServer.clients) peer.terminate();
  });
  const next = async () => {
    const [data] = await once(ws, "message", { signal: AbortSignal.timeout(2500) });
    return JSON.parse(String(data));
  };
  const exchange = (frame: object) => {
    const ack = next();
    ws.send(JSON.stringify(frame));
    return ack;
  };
  const guarded = channelId === "wecom-local";
  const hello = await exchange({
    type: "bridge.hello",
    protocol_version: "1.0",
    bridge_name: "button-test",
    platform: "wecom",
    capabilities: {
      ax_guard: true,
      send_text: true,
      dry_run: false,
      fetch_history: false,
      supports_disambiguation: true,
    },
  });
  assert.equal(hello.ok, true);
  const target = s.repo.upsertContact({ channelId, externalId: "ax2_button", displayName: "合成甲" });
  s.repo.updateContact(target.id, { replyMode: "auto", autoWhitelist: true });
  const trigger = "axm_button_1";
  const inbound = await exchange({
    type: "message.received",
    event_id: "evt_" + trigger,
    external_msg_id: trigger,
    contact: { external_id: target.externalId, display_name: target.displayName },
    direction: "inbound",
    sender_name: target.displayName,
    content: "你好",
    timestamp: new Date().toISOString(),
    meta: { source: guarded ? "wecom_native_ax" : "fixture" },
  });
  assert.equal(inbound.ok, true);
  const [action] = s.repo.listBufferingActions(target.id);
  assert.ok(action);
  const current = () => s.repo.getPendingActionById(action.id, false)!;
  const claimed = () => s.repo.hasDispatchClaim(target.id, trigger);
  const approve = (expectedUpdatedAt?: string) =>
    s.orchestrator.approveAction(action.id, { finalText: "保留人工改稿", expectedUpdatedAt });
  const post = async (payload: object) => s.app.inject({
    method: "POST",
    url: "/api/v1/actions/" + action.id + "/approve",
    headers: { authorization: "Bearer desktop-fixture" },
    payload,
  });
  const auto = () => s.orchestrator.autoSendBufferedAction(action.id);
  const begin = async <T>(operation: () => Promise<T>, key = action.id) => {
    const sent = next();
    const pending = operation();
    const cmd = await sent;
    assert.equal(cmd.type, "message.send");
    assert.equal(cmd.idempotency_key, key);
    assert.equal(Boolean(cmd.request_digest), guarded);
    assert.equal(claimed(), true);
    const refusal = {
      type: "delivery.receipt",
      command_id: cmd.command_id,
      idempotency_key: cmd.idempotency_key,
      request_digest: cmd.request_digest,
      ok: false,
      external_sent_id: null,
      delivery_state: "not_attempted",
      error_code: code,
      error_message: "synthetic private text",
    };
    return { pending, cmd, replay: (patch: object = {}) => exchange({ ...refusal, ...patch }) };
  };
  const dispatch = async <T>(operation: () => Promise<T>, patch: object = {}) => {
    const { updatedAt, createdAt } = current();
    const attempt = await begin(operation, guarded && updatedAt !== createdAt ? action.id + ":" + updatedAt : action.id);
    await attempt.replay(patch);
    return attempt;
  };
  const arrive = (direction: "inbound" | "outbound") => exchange({
    type: "message.received",
    event_id: "evt_axm_button_2",
    external_msg_id: "axm_button_2",
    contact: { external_id: target.externalId, display_name: target.displayName },
    direction,
    sender_name: direction === "inbound" ? target.displayName : "Me",
    content: direction === "inbound" ? "新来信" : "我已回复",
    // Delayed capture must be ordered by local insertion, not remote time.
    timestamp: new Date(Date.now() - 60_000).toISOString(),
    meta: { source: "wecom_native_ax" },
  });
  return { ...s, current, claimed, approve, auto, dispatch, begin, post, arrive };
}

it("a verified button refusal stops the countdown and preserves the manual edit", async (t) => {
  const s = await fixture(t);
  const initial = s.current();
  const contact = s.repo.getContactById(initial.contactId);
  const first = await s.dispatch(s.auto);
  assert.equal(first.cmd.mode, "auto_whitelist");
  await first.pending;
  const stopped = s.current();
  assert.equal(stopped.status, "pending");
  assert.equal(stopped.riskLevel, "L2");
  assert.equal(stopped.bufferSendAt, null);
  assert.equal(stopped.uncertaintyReason, reason);
  assert.equal(stopped.selectedDraft, initial.selectedDraft);
  assert.equal(s.claimed(), false);
  await s.auto();
  assert.deepEqual(s.current(), stopped);

  await assert.rejects(s.approve(), { statusCode: 409, errorCode: "ACTION_STALE" });
  const second = await s.dispatch(() => s.approve(stopped.updatedAt));
  assert.notEqual(second.cmd.idempotency_key, first.cmd.idempotency_key);
  const result = await second.pending;
  assert.equal(result.errorCode, code);
  assert.equal(result.errorMessage, reason);
  assert.equal(result.action.status, "pending");
  assert.equal(s.current().selectedDraft, "保留人工改稿");
  assert.deepEqual(s.current().draftCandidates, initial.draftCandidates);
  assert.equal(s.claimed(), false);
  assert.equal(s.repo.listMessages().length, 1);
  assert.deepEqual(s.repo.listStyleFeedback(), []);
  assert.deepEqual(s.repo.getContactById(initial.contactId), contact);
  const logs = s.repo.listAuditLogs({ actionId: initial.id, eventType: "bridge_error" });
  assert.equal(logs.length, 2);
  assert.ok(logs.every((log) => log.detail.errorCode === code && log.detail.errorMessage === reason));
  assert.doesNotMatch(JSON.stringify(logs), /synthetic private text/);
  assert.equal((await first.replay()).ok, false);
  await assert.rejects(s.approve(stopped.updatedAt), { statusCode: 409, errorCode: "ACTION_STALE" });
  const approved = await s.dispatch(() => s.approve(s.current().updatedAt), success);
  assert.notEqual(approved.cmd.idempotency_key, second.cmd.idempotency_key);
  assert.equal((await approved.pending).action.status, "approved");
  assert.equal(s.current().uncertaintyReason, "");
  assert.deepEqual(s.repo.listAuditLogs({ actionId: initial.id, eventType: "bridge_error" }), logs);
  assert.equal((await second.replay()).ok, false);
  assert.equal(s.claimed(), true);
  await assert.rejects(s.approve(), { statusCode: 409 });
  assert.equal(s.repo.listMessages().length, 2);
});

it("an explicitly approved L3 edit stays manual and still needs a second confirmation", async (t) => {
  const s = await fixture(t);
  const { id } = s.current();
  s.repo.updatePendingAction(id, { status: "pending", bufferSendAt: null, riskLevel: "L3" });
  const attempt = await s.dispatch(() => s.post({
    finalText: "合成高风险改稿", l3Confirmed: true, expectedUpdatedAt: s.current().updatedAt,
  }));
  const response = await attempt.pending;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().errorCode, code);
  assert.equal(response.json().action.status, "pending");
  assert.equal(s.current().selectedDraft, "合成高风险改稿");
  assert.equal(s.current().riskLevel, "L3");
  assert.equal(s.claimed(), false);
  await assert.rejects(s.approve(), { statusCode: 409, errorCode: "ACTION_STALE" });
  await assert.rejects(s.approve(s.current().updatedAt), { statusCode: 400, errorCode: "L3_CONFIRMATION_REQUIRED" });
});

it("a pre-write hold requires a new versioned human decision, never reusing a reserved key", async (t) => {
  const s = await fixture(t);
  const initial = s.current();
  const first = await s.dispatch(s.auto, prewrite);
  await first.pending;
  const held = s.current();
  assert.equal(held.status, "pending");
  assert.equal(held.riskLevel, "L2");
  assert.equal(held.bufferSendAt, null);
  assert.equal(held.selectedDraft, initial.selectedDraft);
  assert.equal(held.uncertaintyReason, AX_PREWRITE_HOLD.message);
  assert.deepEqual(held.policyHits, [marker]);
  assert.equal(s.claimed(), false);
  await s.auto();
  const stale = async (expectedUpdatedAt?: string) => {
    const res = await s.post({ finalText: "迟到的点击", expectedUpdatedAt });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().errorCode, "ACTION_STALE");
  };
  await stale();
  await stale(initial.updatedAt);
  assert.deepEqual(s.current(), held);
  const retry = await s.begin(
    () => s.post({ finalText: "人工改稿", expectedUpdatedAt: held.updatedAt }),
    held.id + ":" + held.updatedAt,
  );
  assert.equal(retry.cmd.mode, "human_approved");
  assert.match(retry.cmd.text, /人工改稿/);
  await stale(held.updatedAt);
  assert.equal((await first.replay(prewrite)).ok, false);
  assert.equal((await retry.replay({ ...prewrite, idempotency_key: first.cmd.idempotency_key })).ok, false);
  assert.equal(s.claimed(), true);
  assert.equal((await retry.replay(prewrite)).ok, true);
  const response = await retry.pending;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().errorCode, AX_PREWRITE_HOLD.code);
  const again = s.current();
  assert.equal(again.selectedDraft, "人工改稿");
  assert.deepEqual(again.policyHits, [marker]);
  assert.notEqual(again.updatedAt, held.updatedAt);
  await stale(held.updatedAt);
  const { action: refreshed } = await s.orchestrator.refreshWorkForAction(held.id);
  assert.deepEqual(refreshed.policyHits.filter((hit) => hit.code === marker.code), [marker]);
  await stale(again.updatedAt);
  const last = await s.begin(
    () => s.post({ finalText: "再次改稿", expectedUpdatedAt: refreshed.updatedAt }),
    held.id + ":" + refreshed.updatedAt,
  );
  assert.notEqual(last.cmd.idempotency_key, retry.cmd.idempotency_key);
  assert.match(last.cmd.text, /再次改稿/);
  assert.equal((await retry.replay(success)).ok, false);
  assert.equal((await last.replay(success)).ok, true);
  assert.equal((await last.pending).json().action.status, "approved");
  assert.equal((await last.replay(prewrite)).ok, false);
  await stale(refreshed.updatedAt);
  assert.equal(s.claimed(), true);
  assert.equal(s.repo.listMessages().length, 2);
  assert.equal(s.repo.listStyleFeedback().length, 1);
});

it("a pre-write hold retains L3 and a new version cannot replace explicit L3 confirmation", async (t) => {
  const s = await fixture(t);
  const { id } = s.current();
  s.repo.updatePendingAction(id, { status: "pending", bufferSendAt: null, riskLevel: "L3" });
  const attempt = await s.dispatch(() => s.post({
    finalText: "人工高风险改稿", l3Confirmed: true, expectedUpdatedAt: s.current().updatedAt,
  }), prewrite);
  assert.equal((await attempt.pending).json().action.status, "pending");
  const held = s.current();
  assert.equal(held.riskLevel, "L3");
  assert.deepEqual(held.policyHits, [marker]);
  await assert.rejects(s.approve(), { statusCode: 409, errorCode: "ACTION_STALE" });
  await assert.rejects(s.approve(held.updatedAt), { statusCode: 400, errorCode: "L3_CONFIRMATION_REQUIRED" });
});

for (const direction of ["inbound", "outbound"] as const) {
  it("a delayed hold after a new " + direction + " expires only the old approval and keeps its edit", async (t) => {
    const s = await fixture(t);
    const attempt = await s.begin(s.approve);
    assert.equal((await s.arrive(direction)).ok, true);
    assert.equal(s.current().status, "sending");
    const other = () => s.repo.listPendingActions().filter((a) => a.triggerExternalMsgId === "axm_button_2");
    const next = other();
    assert.equal(next.length, direction === "inbound" ? 1 : 0);
    assert.equal((await attempt.replay(prewrite)).ok, true);
    const result = await attempt.pending;
    assert.equal(result.action.status, "expired");
    assert.equal(s.current().selectedDraft, "保留人工改稿");
    assert.match(s.current().uncertaintyReason, /失效/);
    assert.equal(s.claimed(), false);
    assert.deepEqual(other(), next);
    assert.equal(s.repo.listMessages().length, 2);
    assert.deepEqual(s.repo.listStyleFeedback(), []);
    await assert.rejects(s.approve(s.current().updatedAt), { statusCode: 409 });
  });
}

it("a supplied stale version stops even the first approval", async (t) => {
  const s = await fixture(t);
  const initial = s.current();
  const response = await s.post({ finalText: "过期改稿", expectedUpdatedAt: "stale" });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().errorCode, "ACTION_STALE");
  assert.deepEqual(s.current(), initial);
  assert.equal(s.claimed(), false);
});

for (const refusal of ["AX_APPROVAL_WAITING", "AX_APPROVAL_BUSY"]) {
  it(refusal + " retains edits and accepts only a fresh decision under a different key", async (t) => {
    const s = await fixture(t);
    const attempt = await s.dispatch(s.approve, { error_code: refusal });
    assert.equal((await attempt.pending).action.status, "pending");
    assert.equal(s.current().selectedDraft, "保留人工改稿");
    assert.deepEqual(s.current().policyHits, []);
    assert.equal(s.claimed(), false);
    await assert.rejects(s.approve(), { statusCode: 409, errorCode: "ACTION_STALE" });
    const resumed = await s.dispatch(() => s.approve(s.current().updatedAt), success);
    assert.notEqual(resumed.cmd.idempotency_key, attempt.cmd.idempotency_key);
    assert.equal((await resumed.pending).action.status, "approved");
    assert.equal(s.current().uncertaintyReason, "");
  });

  it(refusal + " is not valid evidence for an automatic attempt", async (t) => {
    const s = await fixture(t);
    const attempt = await s.dispatch(s.auto, { error_code: refusal });
    await attempt.pending;
    assert.equal(s.current().status, "failed");
    assert.equal(s.claimed(), true);
  });
}

for (const refusal of ["AX_RECHECK_FAILED", "AX_CHECK_DRAFT"]) {
  it(refusal + " never grants a new decision", async (t) => {
    const s = await fixture(t);
    const attempt = await s.dispatch(s.approve, { error_code: refusal });
    assert.equal((await attempt.pending).action.status, "failed");
    assert.deepEqual(s.current().policyHits, []);
    await assert.rejects(s.approve(), { statusCode: 409 });
  });
}

it("a mismatched digest cannot restore an approval or consume the matching command", async (t) => {
  const s = await fixture(t);
  const attempt = await s.dispatch(s.approve, { request_digest: "0".repeat(64) });
  assert.equal(s.current().status, "sending");
  assert.equal(s.claimed(), true);
  await assert.rejects(s.approve(), { statusCode: 409 });
  assert.equal((await attempt.replay()).ok, true);
  assert.equal((await attempt.pending).action.status, "pending");
  assert.equal(s.claimed(), false);
});

for (const refusal of [code, AX_PREWRITE_HOLD.code, "AX_APPROVAL_WAITING", "AX_APPROVAL_BUSY"]) {
  it(refusal + " without verified delivery evidence keeps the unknown-outcome lock", async (t) => {
    const s = await fixture(t);
    s.bridgeGateway.sendMessage = async () => ({
      ok: false, errorCode: refusal, errorMessage: reason, externalSentId: null,
    });
    await s.approve();
    assert.equal(s.current().status, "failed");
    assert.ok(s.current().policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN"));
    assert.equal(s.claimed(), true);
    await assert.rejects(s.approve(), { statusCode: 409 });
  });

  for (const [state, patch] of Object.entries({
    unknown: { delivery_state: "unknown" },
    dry_run: { delivery_state: "dry_run" },
    missing: { delivery_state: undefined },
    conflicting: { external_sent_id: "conflicting-echo" },
    success: { ok: true, delivery_state: "local_visible", external_sent_id: "contradictory-success" },
  })) {
    it(refusal + " with " + state + " evidence cannot release the dispatch claim", async (t) => {
      const s = await fixture(t);
      const attempt = await s.dispatch(s.approve, { error_code: refusal, ...patch });
      assert.equal((await attempt.replay({ error_code: refusal })).ok, false);
      const result = await attempt.pending;
      assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
      assert.equal(s.current().status, "failed");
      assert.equal(s.current().riskLevel, "L3");
      assert.ok(!s.current().policyHits.some((hit) => hit.code === marker.code));
      assert.equal(s.claimed(), true);
      await assert.rejects(s.approve(), { statusCode: 409 });
    });
  }

  it(refusal + " from another bridge cannot reopen an approval", async (t) => {
    const s = await fixture(t, "other-bridge");
    const attempt = await s.dispatch(s.approve, { error_code: refusal });
    assert.equal((await attempt.pending).action.status, "failed");
    assert.deepEqual(s.current().policyHits, []);
    await assert.rejects(s.approve(), { statusCode: 409 });
  });
}
