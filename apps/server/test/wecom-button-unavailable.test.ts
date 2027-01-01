import assert from "node:assert/strict";
import { once } from "node:events";
import { it, type TestContext } from "node:test";
import { buildServer } from "../src/app.js";
import { deferCleanup } from "./cleanup.js";

const code = "AX_BUTTON_UNAVAILABLE";
const reason = "企微当前会话未检测到可核验的发送按钮，未发送，待人工确认";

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
  const approve = () => s.orchestrator.approveAction(action.id, { finalText: "保留人工改稿" });
  const auto = () => s.orchestrator.autoSendBufferedAction(action.id);
  const dispatch = async <T>(operation: () => Promise<T>, patch: object = {}) => {
    const sent = next();
    const pending = operation();
    const cmd = await sent;
    assert.equal(cmd.type, "message.send");
    assert.equal(cmd.idempotency_key, action.id);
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
    await exchange({ ...refusal, ...patch });
    return { pending, cmd, replay: () => exchange(refusal) };
  };
  return { ...s, current, claimed, approve, auto, dispatch };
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

  const second = await s.dispatch(s.approve);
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
  const approved = await s.dispatch(s.approve, {
    ok: true,
    delivery_state: "local_visible",
    external_sent_id: "fixture-echo",
    error_code: null,
    error_message: null,
  });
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
  const attempt = await s.dispatch(async () =>
    s.app.inject({
      method: "POST",
      url: "/api/v1/actions/" + id + "/approve",
      headers: { authorization: "Bearer desktop-fixture" },
      payload: { finalText: "合成高风险改稿", l3Confirmed: true },
    }),
  );
  const response = await attempt.pending;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().errorCode, code);
  assert.equal(response.json().action.status, "pending");
  assert.equal(s.current().selectedDraft, "合成高风险改稿");
  assert.equal(s.current().riskLevel, "L3");
  assert.equal(s.claimed(), false);
  await assert.rejects(s.approve(), { statusCode: 400 });
});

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

it("an automatic refusal without verified delivery evidence keeps the unknown-outcome lock", async (t) => {
  const s = await fixture(t);
  s.bridgeGateway.sendMessage = async () => ({
    ok: false, errorCode: code, errorMessage: reason, externalSentId: null,
  });
  await s.auto();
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
  it("button receipt with " + state + " evidence cannot release the dispatch claim", async (t) => {
    const s = await fixture(t);
    const attempt = await s.dispatch(s.approve, patch);
    assert.equal((await attempt.replay()).ok, false);
    const result = await attempt.pending;
    assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
    assert.equal(s.current().status, "failed");
    assert.equal(s.current().riskLevel, "L3");
    assert.equal(s.claimed(), true);
    await assert.rejects(s.approve(), { statusCode: 409 });
  });
}

it("a matching refusal string from another bridge cannot reopen an approval", async (t) => {
  const s = await fixture(t, "other-bridge");
  const attempt = await s.dispatch(s.approve);
  assert.equal((await attempt.pending).action.status, "failed");
  await assert.rejects(s.approve(), { statusCode: 409 });
});
