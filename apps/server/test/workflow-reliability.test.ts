import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { deferCleanup } from "./cleanup.js";
import { backup } from "node:sqlite";
import type { DraftReplyOutput } from "@echo-relay/agent-runtime";
import { ChannelAdapterRegistry, type SendMessageParams, type SendMessageResult } from "../src/adapters/base.js";
import { openDatabase } from "../src/db/database.js";
import { EchoRelayRepository } from "../src/db/repository.js";
import { EventBus } from "../src/pipeline/event-bus.js";
import { EchoRelayOrchestrator, type OrchestratorOptions } from "../src/pipeline/orchestrator.js";

const draft: DraftReplyOutput = {
  executionPath: "workflow", toolTrace: [], draftCandidates: ["收到"], confidence: 0.97,
  uncertaintyReason: "", citations: [], maxTurnsExceeded: false,
};
const success: SendMessageResult = {
  ok: true, externalSentId: "sent-1", errorCode: null, errorMessage: null,
};
const confirm = { finalText: "明白了" };

function scratch(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "echorelay-workflow-"));
  deferCleanup(t, () => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "test.db");
}

function setup(t: TestContext, options: OrchestratorOptions = {}, channelId = "sim-work", path = ":memory:") {
  const db = openDatabase(path);
  const repo = new EchoRelayRepository(db);
  const events = new EventBus();
  const adapters = new ChannelAdapterRegistry();
  const sent: SendMessageParams[] = [];
  const adapter = {
    id: channelId,
    async sendMessage(request: SendMessageParams) {
      sent.push(request);
      return success;
    },
  };
  adapters.register(channelId, adapter);
  const workflow = new EchoRelayOrchestrator(repo, adapters, events, {
    drafter: async () => draft, l1BufferMsOverride: 60_000, ...options,
  });
  workflow.recoverOnStartup();
  repo.updateSettings({ debounceMs: 0 });
  const contact = repo.upsertContact({
    channelId, externalId: "fixture", displayName: "合成联系人", replyMode: "auto", autoWhitelist: true,
  });
  const ingest = (externalMsgId = "incoming") => workflow.ingestMessage({
    channelId, externalMsgId, contactExternalId: contact.externalId, contactName: contact.displayName,
    content: "收到谢谢",
  });
  const close = async () => {
    if (!db.isOpen) return;
    await workflow.shutdown();
    db.close();
  };
  deferCleanup(t, close);
  return { db, repo, events, workflow, adapter, sent, contact, ingest, close };
}

it("replayed inbound cannot schedule a second reply or reset a human cancellation", async (t) => {
  const s = setup(t);
  const [first, replay] = await Promise.all([s.ingest(), s.ingest()]);
  assert.equal(replay.deduplicated, true);
  assert.equal(first.message.id, replay.message.id);
  assert.equal(s.repo.listPendingActions().length, 1);
  await s.workflow.cancelBuffer(first.action!.id);
  assert.equal((await s.ingest()).deduplicated, true);
  await s.workflow.autoSendBufferedAction(first.action!.id);
  assert.equal(s.repo.getPendingActionById(first.action!.id)?.status, "pending");
  assert.equal(s.sent.length, 0);
});

it("manual redrafting disarms the original timer before inference and never publishes a new L1", async (t) => {
  const s = setup(t);
  const { action, contact } = await s.ingest();
  const published: string[] = [];
  s.events.subscribe((e) => { if (e.type === "action.created") published.push(e.payload.status); });
  const manual = s.workflow.draftLatestForContact(contact.id);
  await s.workflow.autoSendBufferedAction(action!.id);
  const replacement = await manual;
  assert.equal(s.sent.length, 0);
  assert.deepEqual(published, ["pending"]);
  assert.equal(replacement.riskLevel, "L2");
  assert.equal(s.repo.listBufferingActions(contact.id).length, 0);
});

it("manual takeover during debounce blocks an older queued automatic draft", async (t) => {
  const s = setup(t);
  s.repo.updateSettings({ debounceMs: 10_000 });
  const { contact } = await s.ingest();
  const manual = await s.workflow.draftLatestForContact(contact.id);
  await s.workflow.flushPendingBatches();
  assert.equal(manual.status, "pending");
  assert.equal(s.repo.getMessagesByBatchId(manual.triggerBatchId).length, 1);
  assert.equal(s.repo.listBufferingActions().length, 0);
});

it("turning the kill switch off cannot rearm a draft in flight when it was enabled", async (t) => {
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<DraftReplyOutput>();
  const s = setup(t, { drafter: async () => { started.resolve(); return proceed.promise; } });
  const incoming = s.ingest();
  await started.promise;
  s.workflow.setKillSwitch(true);
  s.workflow.setKillSwitch(false);
  proceed.resolve(draft);
  const { action } = await incoming;
  assert.equal(action?.status, "pending");
  assert(action.policyHits.some((h) => h.code === "GLOBAL_KILL_SWITCH"));
  assert.equal((await s.ingest("after")).action?.status, "buffering");
});

for (const code of ["LOW_CONFIDENCE", "RATE_LIMIT_EXCEEDED"] as const) {
  it("rechecks " + code + " before the timer dispatches", async (t) => {
    const s = setup(t);
    const { action, contact } = await s.ingest();
    if (code === "LOW_CONFIDENCE") {
      s.repo.updateSettings({ l1ConfidenceThreshold: 0.99 });
    } else {
      s.repo.updateSettings({ maxSendsPerContactPerHour: 1 });
      s.repo.createMessage({
        channelId: contact.channelId, contactId: contact.id, externalMsgId: "recent",
        direction: "outbound", senderName: "Me", msgType: "text", content: "另一条回复",
      });
    }
    await s.workflow.autoSendBufferedAction(action!.id);
    const after = s.repo.getPendingActionById(action!.id)!;
    assert.equal(after.status, "pending");
    assert(after.policyHits.some((hit) => hit.code === code));
    assert.equal(s.sent.length, 0);
  });
}

it("built-in Mock is review-only for real adapters even at a permissive threshold", async (t) => {
  for (const channelId of ["sim-work", "qq-onebot"]) {
    const s = setup(t, { drafter: undefined }, channelId);
    s.repo.updateSettings({ l1ConfidenceThreshold: 0.1 });
    const { action } = await s.ingest();
    assert.equal(action?.status, channelId === "sim-work" ? "buffering" : "pending");
    if (channelId === "qq-onebot") {
      assert.match(action!.uncertaintyReason, /Mock|模拟模型/i);
      await s.workflow.autoSendBufferedAction(action!.id);
      assert.equal(s.sent.length, 0);
    }
  }
});

it("a manual edit introducing a payment requires explicit L3 confirmation and disarms the timer", async (t) => {
  const s = setup(t);
  const { action } = await s.ingest();
  const edit = { finalText: "我会转账 100 元" };
  await assert.rejects(s.workflow.approveAction(action!.id, edit), {
    statusCode: 400, errorCode: "L3_CONFIRMATION_REQUIRED",
  });
  await s.workflow.autoSendBufferedAction(action!.id);
  assert.equal(s.sent.length, 0);
  const updated = s.repo.getPendingActionById(action!.id)!;
  assert.equal(updated.status, "pending");
  assert.equal(updated.riskLevel, "L3");
  assert.equal(updated.selectedDraft, edit.finalText);
  assert(updated.policyHits.some((h) => h.code === "MONEY_OR_PAYMENT_RISK"));
  assert((await s.workflow.approveAction(action!.id, { ...edit, l3Confirmed: true })).ok);
  assert.equal(s.sent.length, 1);
});

it("approval refuses whitespace or a bare disclosure tag without sending an empty reply", async (t) => {
  const s = setup(t);
  const { action } = await s.ingest();
  for (const finalText of ["   ", "【AI助手代回】"]) {
    await assert.rejects(s.workflow.approveAction(action!.id, { finalText }), { statusCode: 400 });
  }
  await s.workflow.autoSendBufferedAction(action!.id);
  assert.equal(s.sent.length, 0);
});

it("a polish that introduces a quotation is L3 and an older polish cannot overwrite it", async (t) => {
  const wait = Promise.withResolvers<void>();
  const s = setup(t, {
    polisher: async (input) => {
      if (input.currentText === "old") await wait.promise;
      return { polishedText: input.currentText, presetUsed: "polite", note: "" };
    },
  });
  const { action } = await s.ingest();
  const older = s.workflow.polishAction(action!.id, { currentText: "old", preset: "polite" });
  const newer = await s.workflow.polishAction(action!.id, { currentText: "正式报价已确认", preset: "polite" });
  wait.resolve();
  const [result] = await Promise.allSettled([older]);
  assert.equal(newer.action.riskLevel, "L3");
  assert(newer.action.policyHits.some((hit) => hit.code === "CONTRACT_OR_QUOTE_RISK"));
  assert.equal(result.status, "rejected");
  assert.equal(s.repo.getPendingActionById(action!.id)?.selectedDraft, "正式报价已确认");
  assert.equal(s.sent.length, 0);
});

it("two approvals for the same trigger cannot double-send on a non-AX channel", async (t) => {
  const s = setup(t, {}, "qq-onebot");
  const { action, contact } = await s.ingest();
  await s.workflow.cancelBuffer(action!.id);
  const other = await s.workflow.draftLatestForContact(contact.id);
  const attempts = await Promise.allSettled([
    s.workflow.approveAction(action!.id, confirm), s.workflow.approveAction(other.id, confirm),
  ]);
  assert.equal(s.sent.length, 1);
  assert.equal(attempts[1].status, "rejected");
  assert.equal(s.repo.getPendingActionById(other.id)?.status, "expired");
  assert.equal(s.repo.listStyleFeedback().length, 1);
});

it("an unknown receipt blocks other drafts and survives restart on non-AX channels", async (t) => {
  const path = scratch(t);
  const s = setup(t, {}, "qq-onebot", path);
  const { action, contact } = await s.ingest();
  await s.workflow.cancelBuffer(action!.id);
  const other = await s.workflow.draftLatestForContact(contact.id);
  s.adapter.sendMessage = async () => ({
    ok: false, externalSentId: null, errorCode: "SEND_OUTCOME_UNKNOWN", errorMessage: "unknown",
  });
  const result = await s.workflow.approveAction(action!.id, confirm);
  assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
  assert.equal(result.action.selectedDraft, confirm.finalText);
  assert.doesNotMatch(result.action.uncertaintyReason, /企业微信|企微/);
  assert.equal(s.repo.getPendingActionById(other.id)?.status, "expired");
  await s.close();
  const again = setup(t, {}, "qq-onebot", path);
  await assert.rejects(again.workflow.draftLatestForContact(contact.id), { statusCode: 409 });
  assert.equal(again.repo.listStyleFeedback().length, 0);
  assert.equal(again.repo.listRecentOutboundMessages("qq-onebot", contact.id).length, 0);
  assert.equal((await again.ingest("fresh")).action!.status, "buffering");
});

it("a crash during manual dispatch leaves the actual edited draft available for receipt checks", async (t) => {
  const path = scratch(t);
  const s = setup(t, {}, "feishu-main");
  const { action } = await s.ingest();
  const response = Promise.withResolvers<SendMessageResult>();
  s.adapter.sendMessage = async () => response.promise;
  const flight = s.workflow.approveAction(action!.id, confirm);
  // Capture the committed claim before the adapter can return a receipt.
  await backup(s.db, path);
  response.resolve(success);
  await flight;
  const after = setup(t, {}, "feishu-main", path);
  const recovered = after.repo.getPendingActionById(action!.id)!;
  assert.equal(recovered.status, "failed");
  assert.equal(recovered.selectedDraft, confirm.finalText);
  assert.deepEqual(recovered.draftCandidates, ["收到"]);
  assert.equal(recovered.finalSentText, null);
  assert.equal(after.repo.listStyleFeedback().length, 0);
  assert.equal(after.sent.length, 0);
});

it("restart quarantines a real adapter send interrupted before receipt", async (t) => {
  const path = scratch(t);
  const s = setup(t, {}, "feishu-main", path);
  const { action, contact } = await s.ingest();
  assert(s.repo.claimActionForDispatch(action!.id, ["buffering"]));
  await s.close();
  const again = setup(t, {}, "feishu-main", path);
  const recovered = again.repo.getPendingActionById(action!.id)!;
  assert.equal(recovered.status, "failed");
  assert(recovered.policyHits.some((h) => h.code === "SEND_OUTCOME_UNKNOWN"));
  await assert.rejects(again.workflow.draftLatestForContact(contact.id), { statusCode: 409 });
});

it("shutdown waits for a claimed auto-send to commit its receipt", async (t) => {
  const s = setup(t);
  const { action } = await s.ingest();
  const response = Promise.withResolvers<SendMessageResult>();
  s.adapter.sendMessage = async () => response.promise;
  const flight = s.workflow.autoSendBufferedAction(action!.id);
  let stopped = false;
  const stop = s.workflow.shutdown().then(() => { stopped = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const premature = stopped;
  response.resolve(success);
  await Promise.all([flight, stop]);
  assert.equal(premature, false);
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "auto_sent");
});

it("webhook ingestion with zero debounce returns after persistence while inference is blocked", async (t) => {
  const response = Promise.withResolvers<DraftReplyOutput>();
  const s = setup(t, { drafter: () => response.promise });
  const accepted = s.workflow.ingestMessage({
    channelId: s.contact.channelId, contactExternalId: s.contact.externalId,
    contactName: s.contact.displayName, externalMsgId: "callback", content: "你好",
  }, { waitForAction: false });
  const early = await Promise.race([accepted, new Promise<null>((resolve) => setImmediate(resolve, null))]);
  const stored = s.repo.getMessageByExternalId("sim-work", "callback");
  const beforeDraft = s.repo.listPendingActions().length;
  response.resolve(draft);
  await accepted;
  await s.workflow.waitForIdle();
  assert.equal(early?.queued, true);
  assert.equal(early?.action, null);
  assert.equal(early?.message.id, stored?.id);
  assert.equal(beforeDraft, 0);
  assert.equal(s.repo.listPendingActions().length, 1);
  assert.equal((await s.ingest("callback")).deduplicated, true);
});

it("normal shutdown retains a debounced batch for manual review without starting inference or sending", async (t) => {
  const path = scratch(t);
  let invoked = false;
  const s = setup(t, { drafter: async () => { invoked = true; return draft; } }, "sim-work", path);
  s.repo.updateSettings({ debounceMs: 30_000 });
  await s.ingest("before-stop-1");
  await s.ingest("before-stop-2");
  await s.close();
  const after = setup(t, {}, "sim-work", path);
  const actions = after.repo.listPendingActions();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].status, "pending");
  assert.equal(actions[0].triggerExternalMsgId, "before-stop-2");
  assert.equal(actions[0].selectedDraft, "");
  assert.equal(after.repo.getMessagesByBatchId(actions[0].triggerBatchId).length, 2);
  assert.equal(invoked, false);
  assert.equal(s.sent.length, 0);
});

it("a thrown inference error leaves a reviewable action without raw errors or an auto-send", async (t) => {
  const s = setup(t, { drafter: async () => { throw new Error("sensitive-provider-detail"); } });
  const { action } = await s.ingest();
  assert.equal(action?.status, "pending");
  assert.equal(action.selectedDraft, "");
  assert.doesNotMatch(JSON.stringify(action), /sensitive-provider-detail/);
  assert.equal(s.sent.length, 0);
});

it("ingestion rejects new work during shutdown before persisting a misleading acceptance", async (t) => {
  const s = setup(t);
  await s.workflow.shutdown();
  await assert.rejects(s.ingest(), { statusCode: 503 });
  assert.equal(s.repo.listMessages().length, 0);
});

it("partial indexing failure rolls back the inbound so a callback retry can create its action", async (t) => {
  const s = setup(t);
  s.db.exec("CREATE TRIGGER fail_embed BEFORE INSERT ON message_embeddings BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await assert.rejects(s.ingest(), /fixture/);
  s.db.exec("DROP TRIGGER fail_embed");
  const retried = await s.ingest();
  assert.equal(retried.deduplicated, false);
  assert.equal(retried.action?.status, "buffering");
  assert.equal(s.db.prepare("SELECT count(*) n FROM messages_fts").get()?.n, 1);
  assert.equal(s.db.prepare("SELECT count(*) n FROM message_embeddings").get()?.n, 1);
});

it("crash snapshot restores only unfinished inbound work once, applying L3 without re-running a model", async (t) => {
  const path = scratch(t);
  const s = setup(t);
  s.repo.updateSettings({ debounceMs: 60_000 });
  const input = {
    channelId: "sim-work", contactName: s.contact.displayName, contactExternalId: s.contact.externalId,
    content: "请确认正式报价", externalMsgId: "last",
  };
  await s.ingest("first");
  const queued = await s.workflow.ingestMessage(input, { waitForAction: false });
  assert(queued.queued);
  await s.workflow.ingestMessage({
    ...input, chatType: "group", contactExternalId: "group", contactName: "群", externalMsgId: "chatter",
  });
  // Capture only committed state before any timers, models or shutdown hooks run.
  await backup(s.db, path);
  await s.close();
  const after = setup(t, {}, "sim-work", path);
  const pending = after.repo.listPendingActions();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "pending");
  assert.equal(pending[0].riskLevel, "L3");
  assert.equal(pending[0].triggerExternalMsgId, "last");
  assert.equal(pending[0].selectedDraft, "");
  assert.equal(after.repo.getMessagesByBatchId(pending[0].triggerBatchId).length, 2);
  assert.equal((await after.workflow.ingestMessage(input)).deduplicated, true);
  await after.close();
  const twice = setup(t, {}, "sim-work", path);
  assert.equal(twice.repo.listPendingActions().length, 1);
  assert.equal(twice.sent.length, 0);
});

it("the crash recovery queue ignores a batch already answered by the owner", async (t) => {
  const path = scratch(t);
  const s = setup(t);
  s.repo.updateSettings({ debounceMs: 60_000 });
  await s.ingest();
  await s.workflow.handleNativeOutbound({
    channelId: "sim-work", contactExternalId: s.contact.externalId, contactName: s.contact.displayName,
    chatType: "direct", externalMsgId: "owner", content: "我已回复",
  });
  await backup(s.db, path);
  await s.close();
  const after = setup(t, {}, "sim-work", path);
  assert.equal(after.repo.listOpenActionsForContact(s.contact.id).length, 0);
});

for (const reason of ["kill", "permission", "incoming", "owner", "shutdown"] as const) {
  it("adapter preparation cannot bypass " + reason + " before handing off a send", async (t) => {
    const s = setup(t, {}, "qq-onebot");
    const { action } = await s.ingest();
    const proceed = Promise.withResolvers<void>();
    const send = s.adapter.sendMessage;
    s.adapter.sendMessage = async (request) => {
      await proceed.promise;
      return request.beforeDispatch?.() ?? send(request);
    };
    const flight = reason === "owner"
      ? s.workflow.approveAction(action!.id, confirm)
      : s.workflow.autoSendBufferedAction(action!.id);
    const shutdown = reason === "shutdown" ? s.workflow.shutdown() : undefined;
    if (reason === "kill") {
      s.workflow.setKillSwitch(true);
      s.workflow.setKillSwitch(false);
    } else if (reason === "permission") {
      s.repo.updateContact(s.contact.id, { autoWhitelist: false });
    } else if (reason === "incoming") {
      await s.ingest("new");
    } else if (reason === "owner") {
      await s.workflow.handleNativeOutbound({
        channelId: "qq-onebot", contactExternalId: s.contact.externalId, contactName: s.contact.displayName,
        chatType: "direct", externalMsgId: "owner", content: "本人已回复",
      });
    }
    proceed.resolve();
    await Promise.all([flight, shutdown]);
    assert.equal(s.sent.length, 0);
    const status = s.repo.getPendingActionById(action!.id)?.status;
    assert.equal(status, reason === "incoming" || reason === "owner" ? "expired" : "pending");
    assert.equal(s.repo.listStyleFeedback().length, 0);
    if (reason === "kill") {
      assert((await s.workflow.approveAction(action!.id, confirm)).ok);
      assert.equal(s.sent.length, 1);
    }
  });
}

it("manual approval and timer racing on the same action obtain one receipt", async (t) => {
  const s = setup(t);
  const { action } = await s.ingest();
  const outcomes = await Promise.allSettled([
    s.workflow.autoSendBufferedAction(action!.id),
    s.workflow.approveAction(action!.id, confirm),
  ]);
  assert.equal(outcomes[1].status, "rejected");
  assert.equal(s.sent.length, 1);
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "auto_sent");
  assert.equal(s.repo.listRecentOutboundMessages("sim-work", s.contact.id).length, 1);
});

it("an explicit model fallback cannot be released by lowering the automatic confidence threshold", async (t) => {
  const s = setup(t, { drafter: async () => ({ ...draft, requiresReview: true }) });
  s.repo.updateSettings({ l1ConfidenceThreshold: 0.1 });
  const { action } = await s.ingest();
  assert.equal(action?.status, "pending");
  assert.equal(action.riskLevel, "L2");
  assert(action.uncertaintyReason);
});

it("a low-confidence inability to verify facts remains manual without blocking confident replies", async (t) => {
  const s = setup(t, {
    drafter: async (input) => input.incomingMessages[0].externalMsgId === "uncertain"
      ? { ...draft, confidence: 0.73, uncertaintyReason: "无法确认这项结论，请人工核实。" }
      : draft,
  });
  s.repo.updateSettings({ l1ConfidenceThreshold: 0.6 });
  assert.equal((await s.ingest("uncertain")).action?.status, "pending");
  assert.equal((await s.ingest("certain")).action?.status, "buffering");
});

it("granting automatic permission during debounce cannot authorize an earlier draft retroactively", async (t) => {
  const s = setup(t);
  s.repo.updateSettings({ debounceMs: 60_000 });
  s.repo.updateContact(s.contact.id, { replyMode: "draft", autoWhitelist: false });
  await s.ingest();
  s.repo.updateContact(s.contact.id, { replyMode: "auto", autoWhitelist: true });
  await s.workflow.flushPendingBatches();
  assert.equal(s.repo.listOpenActionsForContact(s.contact.id)[0].status, "pending");
  s.repo.updateSettings({ debounceMs: 0 });
  assert.equal((await s.ingest("allowed")).action?.status, "buffering");
});

it("a real channel cannot record or learn an apparent success without a receipt ID", async (t) => {
  const s = setup(t, {}, "qq-onebot");
  const { action } = await s.ingest();
  s.adapter.sendMessage = async () => ({ ...success, externalSentId: " " });
  const result = await s.workflow.approveAction(action!.id, confirm);
  assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
  assert.equal(s.repo.listRecentOutboundMessages("qq-onebot", s.contact.id).length, 0);
  assert.equal(s.repo.listStyleFeedback().length, 0);
});

it("an AX disclosure refusal during manual takeover cannot leave the old auto reply armed", async (t) => {
  const s = setup(t, {}, "wecom-local");
  const contact = s.repo.upsertContact({
    channelId: "wecom-local", externalId: "ax2_new_fixture", displayName: "本机合成会话",
  });
  s.repo.updateContact(contact.id, { replyMode: "auto", autoWhitelist: true });
  s.repo.updateSettings({ replyDisclosureMode: "auto_only" });
  const { action } = await s.workflow.ingestMessage({
    channelId: contact.channelId, contactExternalId: contact.externalId,
    contactName: contact.displayName, externalMsgId: "ax-incoming", content: "你好",
  });
  assert.equal(action?.status, "buffering");
  await assert.rejects(s.workflow.approveAction(action.id, confirm), { errorCode: "AX_DISCLOSURE_REQUIRED" });
  await s.workflow.autoSendBufferedAction(action.id);
  assert.equal(s.sent.length, 0);
  assert.equal(s.repo.getPendingActionById(action.id)?.status, "pending");
});

it("a muted follow-up invalidates an earlier timer even if auto mode is restored", async (t) => {
  const s = setup(t);
  const { action } = await s.ingest();
  s.repo.updateContact(s.contact.id, { replyMode: "mute" });
  assert.equal((await s.ingest("muted")).skippedReason, "mute");
  s.repo.updateContact(s.contact.id, { replyMode: "auto" });
  await s.workflow.autoSendBufferedAction(action!.id);
  assert.equal(s.sent.length, 0);
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "expired");
});
