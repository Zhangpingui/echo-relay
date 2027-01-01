import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";
import { deferCleanup } from "./cleanup.js";
import type { DraftReplyInput } from "@echo-relay/agent-runtime";
import { buildServer, type BuiltServer } from "../src/app.js";
import { acceptLearningSuggestion, analyzeStyleFeedback } from "../src/pipeline/distiller.js";
import type { SendMessageParams, SendMessageResult } from "../src/adapters/base.js";

const channelId = "wecom-local";
const origin = {
  channelId,
  contactExternalId: "ax2_fixture",
  contactName: "合成甲",
  disambiguationHint: "一组",
  meta: { source: "wecom_native_ax" },
  content: "下午好",
};
const legacy = { channelId, externalId: "合成甲", displayName: "合成甲", disambiguationHint: "一组" };
const confirm = { finalText: "你好，收到", l3Confirmed: true };
const ok: SendMessageResult = { ok: true, externalSentId: "local-1", errorCode: null, errorMessage: null };

async function setup(t: TestContext, dbPath?: string) {
  const inputs: DraftReplyInput[] = [];
  const sends: SendMessageParams[] = [];
  const srv = await buildServer({
    dbPath,
    seedDemoData: false,
    debounceMs: 0,
    l1BufferMsOverride: 60_000,
    orchestratorOptions: {
      drafter: async (input) => {
        inputs.push(input);
        return {
          executionPath: "workflow",
          toolTrace: [],
          draftCandidates: ["收到"],
          confidence: 0.99,
          uncertaintyReason: "",
          citations: [],
          maxTurnsExceeded: false,
        };
      },
    },
  });
  srv.repo.updateSettings({ globalKillSwitch: false, quietHoursEnabled: false, presenceMode: "away" });
  srv.bridgeGateway.sendMessage = async (params) => {
    sends.push(params);
    return ok;
  };
  deferCleanup(t, () => srv.close());
  const ingest = (externalMsgId: string) => srv.orchestrator.ingestMessage({ ...origin, externalMsgId });
  return { ...srv, ingest, inputs, sends };
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ax-server-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "fixture.db");
}

function feedback(s: BuiltServer, contactId: string, actionId: string) {
  s.repo.createStyleFeedback({
    contactId,
    actionId,
    relationTag: "unknown",
    incomingText: "原来信",
    humanFinalText: "仅原用户知道的回复范例",
    aiOriginalDraft: "草稿",
    editDistanceRatio: 0.9,
    polishTag: "manual_edit",
    userInstruction: "原会话私有偏好",
  });
}

it("TC-705 same name keeps history and rights on old record, new contact requires both explicit switches", async (t) => {
  const { repo, ingest, orchestrator, sends, db } = await setup(t);
  repo.updateChannelConfig(channelId, { defaultMode: "auto" });
  const old = repo.upsertContact({
    ...legacy,
    replyMode: "auto",
    autoWhitelist: true,
    customInstructions: "私有",
  });
  db.prepare("UPDATE contacts SET allowed_project_ids_json=? WHERE id=?").run(
    '["private-project"]',
    old.id,
  );
  repo.createMessage({
    channelId,
    contactId: old.id,
    externalMsgId: "legacy-in",
    direction: "inbound",
    senderName: "甲",
    msgType: "text",
    content: "旧档案",
  });
  const { contact, action } = await ingest("one");
  assert.notEqual(contact.id, old.id);
  assert.equal(contact.replyMode, "draft");
  assert.equal(contact.autoWhitelist, false);
  assert.equal(contact.customInstructions, "");
  assert.deepEqual(contact.allowedProjectIds, []);
  assert.equal(repo.getContactById(old.id)?.autoWhitelist, true);
  assert.deepEqual(
    repo.listMessages({ contactId: old.id }).map((m) => m.content),
    ["旧档案"],
  );
  assert.equal(action?.status, "pending");
  repo.updateContact(contact.id, { autoWhitelist: true });
  assert.equal((await ingest("two")).action?.status, "pending");
  repo.updateContact(contact.id, { replyMode: "auto", autoWhitelist: false });
  assert.equal((await ingest("three")).action?.status, "pending");
  repo.updateContact(contact.id, { autoWhitelist: true });
  const automatic = (await ingest("four")).action!;
  assert.equal(automatic.status, "buffering");
  await orchestrator.autoSendBufferedAction(automatic.id);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].mode, "auto_whitelist");
  assert.equal(sends[0].triggerExternalMsgId, "four");
  assert(sends[0].text.includes("助手代回"));
});

it("TC-705 AX binding creation, profile edits and historical records cannot smuggle an old authorization", async (t) => {
  const { repo, app, ingest } = await setup(t);
  const { contact } = await ingest("one");
  assert.throws(() =>
    repo.upsertContact({ ...legacy, externalId: contact.externalId, disambiguationHint: "另一部门" }),
  );
  const edited = await app.inject({
    method: "PATCH",
    url: "/api/v1/contacts/" + contact.id,
    payload: { displayName: "乙", replyMode: "auto", autoWhitelist: true },
  });
  assert(edited.statusCode >= 400 && edited.statusCode < 500);
  assert.equal(repo.getContactById(contact.id)?.replyMode, "draft");
  const post = await app.inject({
    method: "POST",
    url: "/api/v1/contacts",
    payload: { ...legacy, externalId: "ax2_forged", replyMode: "auto", autoWhitelist: true },
  });
  assert.equal(post.statusCode, 400);
  assert.equal(repo.getContactByExternalId(channelId, "ax2_forged"), null);
});

it("TC-705 only current contact history, profile and exemplars can enter AX drafts and learned suggestions", async (t) => {
  const s = await setup(t);
  const { repo, orchestrator, inputs } = s;
  const old = await orchestrator.ingestMessage({
    ...origin,
    externalMsgId: "old",
    contactExternalId: "合成甲",
    content: "原会话私有记录",
  });
  feedback(s, old.contact.id, old.action!.id);
  const another = await orchestrator.draftLatestForContact(old.contact.id);
  feedback(s, old.contact.id, another.id);
  const { contact } = await s.ingest("one");
  const p = inputs.at(-1)!.dataProvider;
  assert.deepEqual(await repo.searchStyleFeedback("unknown", "work", contact.id), []);
  assert.deepEqual(await p.searchStyleFeedback("unknown", "work", old.contact.id), []);
  assert.deepEqual(await p.searchStyleFeedback("unknown", "work"), []);
  assert((await p.getRecentThread(old.contact.id, "work", 6)).every((m) => m.contactId === contact.id));
  assert((await p.searchChatHistory("原会话私有记录", "work")).every((m) => m.contactId === contact.id));
  assert.notEqual((await p.getContactProfile(old.contact.id, "work"))?.id, old.contact.id);
  const learned = analyzeStyleFeedback(repo).suggestions;
  assert(learned.length > 0);
  assert(learned.every((l) => l.scope === "contact:" + old.contact.id));
});

it("TC-705 archive imports neither overwrite a colliding contact nor attach to a reserved AX identity", async (t) => {
  const dbPath = scratch(t);
  const archive = new DatabaseSync(dbPath);
  archive.exec(
    "CREATE TABLE chats(chat_name,subtitle,is_group,category);" +
      "CREATE TABLE messages(id INTEGER PRIMARY KEY,chat_name,direction,sender,msg_type,text,msg_time,msg_epoch,msg_fp,captured_at);" +
      "INSERT INTO chats VALUES ('合成甲','二组',0,'direct'),('ax2_fixture','一组',0,'direct');" +
      "INSERT INTO messages VALUES (1,'合成甲','in','甲','text','私有','','','his','2025-10-10')," +
      "(2,'ax2_fixture','in','甲','text','另一条','','','his2','2025-10-10');",
  );
  archive.close();
  const { repo, app, ingest } = await setup(t);
  const old = repo.upsertContact({ ...legacy, autoWhitelist: true });
  const { contact } = await ingest("one");
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/import-history",
    payload: { archiveDbPath: dbPath },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().skippedIdentityConflicts, 2);
  assert.equal(res.json().importedMessages, 0);
  assert.equal(repo.getContactById(old.id)?.disambiguationHint, "一组");
  assert.equal(repo.getContactById(contact.id)?.displayName, origin.contactName);
});

it("TC-709 freezes trigger despite manual redrafting and rejects a stale approval after a new inbound", async (t) => {
  const { ingest, repo, orchestrator, sends } = await setup(t);
  const { action, contact } = await ingest("one");
  const draft = await orchestrator.draftLatestForContact(contact.id);
  assert.equal(repo.getMessagesByBatchId(action!.triggerBatchId).length, 0);
  assert.equal(repo.getPendingActionById(action!.id)?.triggerExternalMsgId, "one");
  assert.equal(draft.triggerExternalMsgId, "one");
  const newer = await ingest("two");
  await assert.rejects(orchestrator.approveAction(action!.id, confirm), { statusCode: 409 });
  assert.equal(sends.length, 0);
  const r = await orchestrator.approveAction(newer.action!.id, confirm);
  assert(r.ok);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].triggerExternalMsgId, "two");
  assert(sends[0].text.includes("助手代回"));
});

it("TC-711 competing redrafts cannot both dispatch, unknown outcome is terminal across restart", async (t) => {
  const dbPath = scratch(t);
  const s = await setup(t, dbPath);
  const { orchestrator, repo, bridgeGateway, sends } = s;
  const { contact, action } = await s.ingest("one");
  const duplicate = await orchestrator.draftLatestForContact(contact.id);
  const attempt = Promise.withResolvers<SendMessageResult>();
  bridgeGateway.sendMessage = async (params) => {
    sends.push(params);
    return attempt.promise;
  };
  const first = orchestrator.approveAction(action!.id, confirm);
  const second = orchestrator.approveAction(duplicate.id, confirm);
  attempt.resolve({
    ok: false,
    externalSentId: null,
    errorCode: "SEND_OUTCOME_UNKNOWN",
    errorMessage: "待核对",
  });
  const [one, two] = await Promise.allSettled([first, second]);
  assert.equal(sends.length, 1);
  assert.equal(one.status, "fulfilled");
  assert.equal(two.status, "rejected");
  const failed = repo.getPendingActionById(action!.id)!;
  assert.equal(failed.status, "failed");
  assert.equal(failed.riskLevel, "L3");
  assert(failed.policyHits.some((h) => h.code === "SEND_OUTCOME_UNKNOWN"));
  assert.equal(repo.listStyleFeedback().length, 0);
  assert.equal(repo.listRecentOutboundMessages(channelId, contact.id, 10).length, 0);
  await s.close();
  const after = await setup(t, dbPath);
  await assert.rejects(after.orchestrator.draftLatestForContact(contact.id), { statusCode: 409 });
  assert.equal(after.sends.length, 0);
});

it("TC-711 startup quarantines a sending AX action while buffering still falls back to review", async (t) => {
  const dbPath = scratch(t);
  const s = await setup(t, dbPath);
  const { action, contact } = await s.ingest("one");
  const other = await s.orchestrator.draftLatestForContact(contact.id);
  const independent = await s.orchestrator.ingestMessage({
    ...origin,
    contactName: "另一个人",
    contactExternalId: "ax2_another",
    externalMsgId: "separate",
  });
  s.repo.updatePendingAction(independent.action!.id, { status: "buffering" });
  s.repo.updatePendingAction(other.id, { status: "buffering" });
  assert(s.repo.claimActionForDispatch(action!.id, ["pending"]));
  await s.close();
  const restart = await setup(t, dbPath);
  const failed = restart.repo.getPendingActionById(action!.id)!;
  assert.equal(failed.status, "failed");
  assert(failed.policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN"));
  assert.equal(restart.repo.getPendingActionById(other.id)?.status, "expired");
  assert.equal(restart.repo.getPendingActionById(independent.action!.id)?.status, "pending");
  await assert.rejects(restart.orchestrator.approveAction(other.id, confirm), { statusCode: 409 });
  assert.equal(restart.sends.length, 0);
});

it("TC-711 explicit preflight refusal permits a fresh human decision, thrown dispatch does not", async (t) => {
  const s = await setup(t);
  const { action, contact } = await s.ingest("one");
  s.bridgeGateway.sendMessage = async () => ({
    ok: false,
    externalSentId: null,
    errorCode: "AX_RECHECK_FAILED",
    errorMessage: "未操作",
  });
  const refused = await s.orchestrator.approveAction(action!.id, confirm);
  assert(!refused.ok);
  assert.equal(refused.action.selectedDraft, confirm.finalText);
  assert(!refused.action.policyHits.some((h) => h.code === "SEND_OUTCOME_UNKNOWN"));
  const retry = await s.orchestrator.draftLatestForContact(contact.id);
  s.bridgeGateway.sendMessage = async () => {
    throw new Error("private-tail-secret");
  };
  const unknown = await s.orchestrator.approveAction(retry.id, confirm);
  assert.equal(unknown.errorCode, "SEND_OUTCOME_UNKNOWN");
  assert.equal(unknown.action.selectedDraft, confirm.finalText);
  assert.equal(unknown.action.finalSentText, null);
  assert(!JSON.stringify(unknown).includes("private-tail-secret"));
  await assert.rejects(s.orchestrator.draftLatestForContact(contact.id), { statusCode: 409 });
});

it("TC-705 manual POSTs and batches cannot reserve native identity or message namespaces", async (t) => {
  const s = await setup(t);
  const generic = { ...origin, contactExternalId: "independent", meta: {}, externalMsgId: "plain" };
  for (const entry of [
    { ...generic, contactExternalId: "ax2_synthetic" },
    { ...generic, externalMsgId: " axm_synthetic_1 " },
    { ...generic, meta: { source: "wecom_native_ax", tail_token: "secret" } },
  ]) {
    for (const endpoint of ["simulator/inject", "simulator/batch", "messages/outbound-sync"]) {
      const payload = endpoint.endsWith("batch") ? { messages: [generic, entry] } : entry;
      const res = await s.app.inject({ method: "POST", url: "/api/v1/" + endpoint, payload });
      assert.equal(res.statusCode, 400, endpoint);
    }
  }
  assert.equal(s.repo.listMessages().length, 0);
  assert.equal(s.repo.listContacts().length, 0);
});

it("TC-711 a delayed AX outbound after an unknown attempt is not an owner edit or a success", async (t) => {
  const s = await setup(t);
  const { action, contact } = await s.ingest("one");
  const duplicate = await s.orchestrator.draftLatestForContact(contact.id);
  s.bridgeGateway.sendMessage = async () => ({
    ok: false,
    externalSentId: null,
    errorCode: "SEND_OUTCOME_UNKNOWN",
    errorMessage: null,
  });
  await s.orchestrator.approveAction(action!.id, confirm);
  assert.equal(s.repo.getPendingActionById(duplicate.id)?.status, "expired");
  const later = await s.ingest("two");
  const late = "【AI助手代回】很晚才回显的示例";
  await s.orchestrator.handleNativeOutbound({
    ...origin,
    chatType: "direct",
    content: late,
    externalMsgId: "late",
  });
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "failed");
  assert.equal(s.repo.getPendingActionById(later.action!.id)?.status, "expired");
  assert.equal(s.repo.listStyleFeedback().length, 0);
  assert(!JSON.stringify(s.repo.listAuditLogs()).includes(late));
});

it("a native owner reply matching an older assistant reply stops L1 even before its echo arrives", async (t) => {
  const s = await setup(t);
  const { action, contact } = await s.ingest("one");
  const sent = await s.orchestrator.approveAction(action!.id, { ...confirm, expectedUpdatedAt: action!.updatedAt });
  assert(sent.ok);
  assert.notEqual(sent.outboundMessage!.content, confirm.finalText);
  s.repo.updateContact(contact.id, { replyMode: "auto", autoWhitelist: true });
  const second = (await s.ingest("two")).action!;
  assert.equal(second.status, "buffering");
  const native = (externalMsgId: string, content: string) => s.orchestrator.handleNativeOutbound({
    ...origin, externalMsgId, content, chatType: "direct",
  });
  const owner = await native("owner", confirm.finalText);
  assert.equal(owner.deduplicated, false);
  assert.equal(owner.message.content, confirm.finalText);
  assert.equal(s.repo.getPendingActionById(second.id)?.status, "resolved_by_owner");
  await s.orchestrator.autoSendBufferedAction(second.id);
  assert.equal(s.sends.length, 1);
  const echo = await native("late-echo", sent.outboundMessage!.content);
  assert.equal(echo.deduplicated, true);
  assert.equal(echo.message.id, sent.outboundMessage!.id);
  assert.equal(s.repo.listRecentOutboundMessages(channelId, contact.id).length, 2);
});

it("TC-713 an unmarked genuine manual AX reply can teach once without copying the body to audit", async (t) => {
  const s = await setup(t);
  const { action } = await s.ingest("one");
  const content = "机主手写内容只留聊天和授权学习";
  await s.orchestrator.handleNativeOutbound({
    ...origin,
    chatType: "direct",
    content,
    externalMsgId: "native",
  });
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "resolved_by_owner");
  assert.equal(s.repo.listStyleFeedback().length, 1);
  assert(!JSON.stringify(s.repo.listAuditLogs()).includes(content));
});

it("TC-705 archive collision is skipped as a whole even with a one-message import limit", async (t) => {
  const dbPath = scratch(t);
  const archive = new DatabaseSync(dbPath);
  archive.exec(
    "CREATE TABLE chats(chat_name,subtitle,is_group,category);" +
      "CREATE TABLE messages(id INTEGER PRIMARY KEY,chat_name,direction,sender,msg_type,text,msg_time,msg_epoch,msg_fp,captured_at);" +
      "INSERT INTO chats VALUES ('同名','一组',0,'direct'),('同名','二组',0,'direct');" +
      "INSERT INTO messages VALUES (1,'同名','in','甲','text','私有','','','his','2025-10-10');",
  );
  archive.close();
  const { repo, app } = await setup(t);
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/import-history",
    payload: { archiveDbPath: dbPath, limit: 1 },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().skippedIdentityConflicts, 1);
  assert.equal(repo.listContacts().length, 0);
});

it("TC-705 an already accepted legacy domain suggestion is excluded, owner-written global rules still work", async (t) => {
  const { repo, ingest, inputs } = await setup(t);
  const old = repo.upsertContact(legacy);
  const { suggestion } = repo.upsertPendingLearningSuggestion({
    fingerprint: "old",
    suggestionType: "faq_template",
    contactId: old.id,
    relationTag: "unknown",
    title: "原定稿",
    content: "特定用户原定稿内容",
    scope: "domain:work",
    evidenceCount: 2,
    evidenceActionIds: [],
    proposedTone: null,
  });
  const applied = acceptLearningSuggestion(repo, suggestion.id).appliedMemory!;
  // Simulate a pre-guard database whose original suggestion was domain-wide.
  repo.updateMemory(applied.id, { scope: "domain:work" });
  const general = repo.createMemory({
    scope: "global",
    enabled: true,
    memoryType: "rule",
    title: "通用规定",
    content: "普通规则",
    priority: 90,
    expiresAt: null,
  });
  await ingest("one");
  const provider = inputs.at(-1)!.dataProvider;
  for (const q of ["", "定稿", "特定用户原定稿内容"]) {
    assert(!(await provider.searchMemories(q, "work", old.id)).some((m) => m.id === applied.id));
  }
  assert((await provider.searchMemories("", "work")).some((m) => m.id === general.id));
  assert.equal(repo.getMemoryById(applied.id)?.content, "特定用户原定稿内容");
});

it("TC-711 a failed learning insert does not turn a verified local receipt into an unknown", async (t) => {
  const s = await setup(t);
  const { action, contact } = await s.ingest("one");
  const other = await s.orchestrator.draftLatestForContact(contact.id);
  s.db.exec(
    "CREATE TRIGGER reject_sample BEFORE INSERT ON style_feedback BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  const result = await s.orchestrator.approveAction(action!.id, confirm);
  assert(result.ok);
  assert.equal(result.feedback, undefined);
  assert.equal(result.action.status, "approved");
  assert.equal(s.repo.getPendingActionById(other.id)?.status, "expired");
  assert.equal(s.repo.listRecentOutboundMessages(channelId, contact.id, 10).length, 1);
  assert.equal(s.repo.listStyleFeedback().length, 0);
  assert.equal(s.sends.length, 1);
});

it("TC-713 missing disclosure blocks both AX modes without changing settings", async (t) => {
  const s = await setup(t);
  const { contact, action } = await s.ingest("one");
  s.repo.updateSettings({ replyDisclosureMode: "auto_only" });
  await assert.rejects(s.orchestrator.approveAction(action!.id, confirm), {
    statusCode: 409,
    errorCode: "AX_DISCLOSURE_REQUIRED",
  });
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "pending");
  s.repo.updateContact(contact.id, { replyMode: "auto", autoWhitelist: true });
  s.repo.updateSettings({ replyDisclosureEnabled: false });
  const auto = (await s.ingest("two")).action!;
  await s.orchestrator.autoSendBufferedAction(auto.id);
  assert.equal(s.sends.length, 0);
  assert.equal(s.repo.getPendingActionById(auto.id)?.status, "pending");
  assert.equal(s.repo.getSettings().replyDisclosureEnabled, false);
});

it("TC-711 a single owner reply can teach only one sample after redrafting", async (t) => {
  const s = await setup(t);
  const { action, contact } = await s.ingest("one");
  const newer = await s.orchestrator.draftLatestForContact(contact.id);
  const out = await s.orchestrator.handleNativeOutbound({
    ...origin,
    chatType: "direct",
    content: "人工回复只有一次",
    externalMsgId: "native",
  });
  assert.deepEqual(out.resolvedActionIds, [newer.id]);
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "expired");
  assert.equal(s.repo.listStyleFeedback().length, 1);
  assert.equal(analyzeStyleFeedback(s.repo).createdCount, 0);
});

it("TC-705 contact creation cannot edit a historical identity or occupy a padded namespace", async (t) => {
  const { app, repo } = await setup(t);
  const historical = repo.upsertContact({ ...legacy, replyMode: "auto", autoWhitelist: true });
  for (const patch of [
    { displayName: "乙" },
    { disambiguationHint: "新部门" },
    { externalId: " ax2_test" },
  ]) {
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/contacts",
      payload: { ...legacy, ...patch },
    });
    assert.equal(result.statusCode, 400);
    assert.deepEqual(repo.getContactById(historical.id), historical);
  }
});

it("TC-711 sibling cleanup failure cannot invalidate a durable receipt, restart expires the sibling", async (t) => {
  const dbPath = scratch(t);
  const s = await setup(t, dbPath);
  const { action, contact } = await s.ingest("one");
  const sibling = await s.orchestrator.draftLatestForContact(contact.id);
  s.db.exec(
    "CREATE TRIGGER reject_expiry BEFORE UPDATE ON pending_actions WHEN NEW.status='expired' BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  const res = await s.orchestrator.approveAction(action!.id, confirm);
  assert.equal(res.ok, true);
  assert.equal(s.repo.getPendingActionById(action!.id)?.status, "approved");
  assert.equal(s.repo.listRecentOutboundMessages(channelId, contact.id, 10).length, 1);
  await assert.rejects(s.orchestrator.approveAction(sibling.id, confirm), { statusCode: 409 });
  assert.equal(s.sends.length, 1);
  s.db.exec("DROP TRIGGER reject_expiry");
  await s.close();
  const after = await setup(t, dbPath);
  assert.equal(after.repo.getPendingActionById(action!.id)?.status, "approved");
  assert.equal(after.repo.getPendingActionById(sibling.id)?.status, "expired");
  assert.equal(after.sends.length, 0);
});
