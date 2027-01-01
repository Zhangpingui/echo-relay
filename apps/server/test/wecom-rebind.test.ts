import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { BridgeLiveWeComContact, Contact } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import type { EchoRelayRepository, CreatePendingActionInput } from "../src/db/repository.js";
import { deferCleanup } from "./cleanup.js";

const channelId = "wecom-local";
const base = "/api/v1/channels/wecom-local";
const identity = { displayName: "合成甲", disambiguationHint: "研发组" };
const auto = { replyMode: "auto", autoWhitelist: true };
const health = { status: "observing", pendingReads: 0, pendingAck: 0 };
function row(externalId: string, patch: Partial<BridgeLiveWeComContact> = {}): BridgeLiveWeComContact {
  return {
    external_id: externalId,
    display_name: "合成甲",
    disambiguation_hint: "研发组",
    chat_type: "direct",
    selected: false,
    unread_count: 0,
    ...patch,
  };
}

// Use Fastify's in-memory socket pair so the gateway still owns authentication,
// snapshot validation, cache invalidation and command correlation.
async function fixture(t: TestContext, dbPath = ":memory:") {
  const server = await buildServer({
    dbPath,
    seedDemoData: false,
    bridgeToken: "rebind-test",
    bridgeSendTimeoutMs: 1000,
    wecomBinPath: "/dev/null/missing",
    wecomArchiveDbPath: "/dev/null/missing",
  });
  deferCleanup(t, () => server.close());
  const { app } = server;
  await app.ready();
  const ws = await app.injectWS("/ws/bridge/wecom-local", {
    headers: { authorization: "Bearer rebind-test" },
  });
  deferCleanup(t, () => ws.terminate());
  async function postFrame(frame: object) {
    const ack = once(ws, "message", { signal: AbortSignal.timeout(2000) });
    ws.send(JSON.stringify(frame));
    assert.equal(JSON.parse(String((await ack)[0])).ok, true);
  }
  await postFrame({
    type: "bridge.hello",
    protocol_version: "1.0",
    bridge_name: "test-ax",
    platform: "wecom",
    capabilities: {
      send_text: false,
      dry_run: true,
      fetch_history: false,
      supports_disambiguation: true,
      ax_guard: true,
    },
  });
  await postFrame({ type: "bridge.heartbeat", ts: new Date().toISOString(), stats: { ax_health: health } });
  const snapshot = { contacts: [row("ax2_old")], ok: true, conflict_count: 0 };
  ws.on("message", (data) => {
    const frame = JSON.parse(String(data));
    if (frame.type !== "contacts.list") return;
    ws.send(
      JSON.stringify({
        type: "contacts.snapshot",
        command_id: frame.command_id,
        ...snapshot,
        ok: frame.refresh === true && snapshot.ok,
      }),
    );
  });
  const list = async () => (await app.inject({ method: "GET", url: base + "/live-chats" })).json();
  const bind = (externalId: string, patch: object = {}) =>
    app.inject({
      method: "POST",
      url: base + "/bind",
      payload: { ...identity, externalId, ...patch },
    });
  const rebind = (old: Contact, externalId = "ax2_new", patch: object = {}) =>
    bind(externalId, { rebindFromContactId: old.id, confirmIdentity: true, ...patch });
  async function initial() {
    assert.equal((await list()).ok, true);
    const res = await bind("ax2_old", auto);
    assert.equal(res.statusCode, 200, res.body);
    return res.json().contact as Contact;
  }
  return { ...server, ws, snapshot, list, bind, rebind, initial };
}

it("an open contact editor cannot enable automation on a vanished or changed binding", async (t) => {
  const s = await fixture(t);
  const current = await s.initial();
  const patch = (payload: object) =>
    s.app.inject({ method: "PATCH", url: "/api/v1/contacts/" + current.id, payload });
  const off = { replyMode: "draft", autoWhitelist: false };
  s.snapshot.contacts = [row("ax2_new")];
  // Revocation stays available even when the old ID has left the sidebar.
  assert.equal((await patch(off)).statusCode, 200);
  const baseline = s.repo.getContactById(current.id);
  for (const candidate of [
    row("ax2_new"),
    row(current.externalId, { disambiguation_hint: "其他组" }),
    row(current.externalId, { chat_type: "group" }),
  ]) {
    s.snapshot.contacts = [candidate];
    const denied = await patch({ ...auto, customInstructions: "不可部分生效" });
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().errorCode, "AX_BINDING_STALE");
    assert.deepEqual(s.repo.getContactById(current.id), baseline);
  }
  s.snapshot.contacts = [row(current.externalId)];
  assert.equal((await patch(auto)).statusCode, 200);
  assert.equal(s.repo.getContactById(current.id)?.autoWhitelist, true);
  s.snapshot.ok = false;
  assert.equal((await patch(off)).statusCode, 200);
  assert.equal((await patch({ autoWhitelist: true })).statusCode, 409);
  assert.equal(s.repo.getContactById(current.id)?.autoWhitelist, false);
});

it("an explicit revocation during a pending grant wins over the delayed sidebar reply", async (t) => {
  const s = await fixture(t);
  const current = await s.initial();
  const revoke = () => s.repo.updateContact(current.id, { replyMode: "draft", autoWhitelist: false })!;
  const previous = revoke();
  let revoked: Contact | undefined;
  s.ws.prependListener("message", (data) => {
    if (JSON.parse(String(data)).type === "contacts.list") revoked = revoke();
  });
  const delayed = await s.app.inject({ method: "PATCH", url: "/api/v1/contacts/" + current.id, payload: auto });
  assert.equal(delayed.statusCode, 409);
  assert.ok(revoked && revoked.updatedAt > previous.updatedAt);
  assert.deepEqual(s.repo.getContactById(current.id), revoked);
});

it("a revocation while verifying an automatic rebind keeps the profile and new chat separate", async (t) => {
  const s = await fixture(t);
  const current = await s.initial();
  const profile = (await s.list()).profileIdByContactId[current.id];
  s.snapshot.contacts = [row("ax2_new")];
  s.ws.prependOnceListener("message", () => {
    s.repo.updateContact(current.id, { replyMode: "draft", autoWhitelist: false });
  });
  const delayed = await s.rebind(current, "ax2_new", auto);
  assert.equal(delayed.statusCode, 409);
  assert.equal(delayed.json().errorCode, "AX_BINDING_STALE");
  assert.equal(s.repo.getContactById(current.id)?.autoWhitelist, false);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  assert.equal((await s.list()).currentContactIdByProfileId[profile], current.id);
});

it("explicit rebind keeps a durable profile across restarts without transferring history or grants", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ax-profile-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.db");
  const s = await fixture(t, path);
  const old = await s.initial();
  s.repo.updateContact(old.id, {
    customInstructions: "仅旧会话可见",
    relationTag: "boss",
    tonePreset: "formal",
  });
  s.db.prepare("UPDATE contacts SET allowed_project_ids_json=? WHERE id=?").run('["private"]', old.id);
  s.repo.createMessage({
    channelId,
    contactId: old.id,
    externalMsgId: "old-in",
    direction: "inbound",
    senderName: identity.displayName,
    msgType: "text",
    content: "旧会话正文",
  });
  const before = await s.list();
  assert.deepEqual(before.axHealth, health);
  const profile = before.profileIdByContactId[old.id];
  assert.ok(profile && profile !== old.id && profile !== old.externalId);
  s.snapshot.contacts = [row("ax2_new")];
  const res = await s.rebind(old);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().profileId, profile);
  const current = res.json().contact;
  assert.notEqual(current.id, old.id);
  assert.equal(current.replyMode, "draft");
  assert.equal(current.autoWhitelist, false);
  assert.equal(current.customInstructions, "");
  assert.equal(current.relationTag, "unknown");
  assert.equal(current.tonePreset, "natural");
  assert.deepEqual(current.allowedProjectIds, []);
  assert.deepEqual(s.repo.listAuditLogs({ eventType: "wecom_contact_rebound" })[0].detail, {
    profileId: profile,
    contactId: current.id,
    previousContactId: old.id,
    chatType: "direct",
    replyMode: "draft",
    autoWhitelist: false,
    expiredCount: 0,
  });
  assert.deepEqual(s.repo.listMessages({ contactId: current.id }), []);
  assert.equal(s.repo.listMessages({ contactId: old.id })[0].content, "旧会话正文");
  const retired = s.repo.getContactById(old.id)!;
  assert.equal(retired.autoWhitelist, false);
  assert.notEqual(retired.replyMode, "auto");
  assert.equal(retired.customInstructions, "仅旧会话可见");
  assert.deepEqual(retired.allowedProjectIds, ["private"]);
  s.ws.terminate();
  await s.close();
  const restarted = await fixture(t, path);
  restarted.snapshot.contacts = [row("ax2_third")];
  const after = await restarted.list();
  assert.deepEqual(after.profileIdByContactId, { [old.id]: profile, [current.id]: profile });
  assert.deepEqual(after.currentContactIdByProfileId, { [profile]: current.id });
  assert.deepEqual(after.suggestedRulesByProfileId[profile], auto);
  assert.equal((await restarted.rebind(old, "ax2_third", auto)).statusCode, 409);
  const third = await restarted.rebind(current, "ax2_third", auto);
  assert.equal(third.statusCode, 200, third.body);
  assert.equal(third.json().profileId, profile);
  assert.equal(third.json().contact.autoWhitelist, true);
  assert.equal(third.json().contact.replyMode, "auto");
});

function action(repo: EchoRelayRepository, contactId: string, status: CreatePendingActionInput["status"]) {
  return repo.createPendingAction({
    channelId,
    contactId,
    triggerBatchId: "batch-" + status,
    triggerExternalMsgId: "msg-" + status,
    triggerSummary: "合成来信",
    executionPath: "workflow",
    toolTrace: [],
    riskLevel: "L2",
    confidence: 0.9,
    uncertaintyReason: "",
    policyHits: [],
    citations: [],
    draftCandidates: ["原草稿"],
    selectedDraft: "原草稿",
    status,
    bufferSendAt: status === "buffering" ? "2032-01-01T00:00:00.000Z" : null,
  });
}

it("rebind accepts a captured draft, expires old approvals only, and cannot resurrect a retired ID", async (t) => {
  const s = await fixture(t);
  const captured = s.repo.upsertContact({ channelId, externalId: "ax2_new", ...identity });
  const old = await s.initial();
  const pending = action(s.repo, old.id, "pending");
  const buffering = action(s.repo, old.id, "buffering");
  const sent = action(s.repo, old.id, "auto_sent");
  const receipt = s.repo.getPendingActionById(sent.id, false);
  const draft = action(s.repo, captured.id, "pending");
  s.snapshot.contacts = [row("ax2_new")];
  const res = await s.rebind(old, "ax2_new", { replyMode: "auto" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().contact.id, captured.id);
  assert.equal(res.json().contact.replyMode, "draft");
  assert.equal(res.json().contact.autoWhitelist, false);
  assert.equal(s.repo.hasAmbiguousTarget(channelId, "合成甲", "研发组", captured.externalId), false);
  assert.equal(s.repo.getPendingActionById(draft.id)?.status, "pending");
  assert.deepEqual(s.repo.getPendingActionById(sent.id, false), receipt);
  for (const id of [pending.id, buffering.id]) {
    const archived = s.repo.getPendingActionById(id)!;
    assert.equal(archived.contactId, old.id);
    assert.equal(archived.status, "expired");
    assert.equal(archived.bufferSendAt, null);
    assert.equal(archived.selectedDraft, "原草稿");
  }
  s.snapshot.contacts = [row("ax2_old")];
  await s.list();
  assert.equal((await s.bind("ax2_old", auto)).statusCode, 409);
  const patch = await s.app.inject({ method: "PATCH", url: "/api/v1/contacts/" + old.id, payload: auto });
  assert.ok([400, 409].includes(patch.statusCode), patch.body);
  assert.equal(s.repo.getContactById(old.id)?.autoWhitelist, false);
  const delayed = action(s.repo, old.id, "pending");
  assert.equal(delayed.status, "expired");
  // Even a stale caller that has restored a pending status cannot acquire
  // the old dispatch claim with a valid matching trigger.
  s.repo.createMessage({
    channelId,
    contactId: old.id,
    externalMsgId: "msg-pending",
    direction: "inbound",
    senderName: identity.displayName,
    msgType: "text",
    content: "合成来信",
  });
  s.repo.updatePendingAction(delayed.id, { status: "pending" });
  assert.equal(s.repo.claimActionForDispatch(delayed.id, ["pending"]), false);
});

it("rebind never consumes a non-local source, legacy name, or unresolved send", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  const other = s.repo.upsertContact({ channelId: "wecom-app", externalId: "ax2_old", ...identity });
  const legacy = s.repo.upsertContact({
    channelId,
    externalId: "合成甲",
    ...identity,
    customInstructions: "隐私",
  });
  const target = s.repo.upsertContact({ channelId, externalId: "ax2_new", ...identity });
  s.snapshot.contacts = [row("ax2_new")];
  await s.list();
  for (const source of [other, legacy]) {
    assert.equal((await s.rebind(source)).statusCode, 409);
  }
  const unresolved = action(s.repo, target.id, "sending");
  assert.equal((await s.rebind(old)).statusCode, 409);
  assert.equal(s.repo.getPendingActionById(unresolved.id)?.status, "sending");
  s.repo.updatePendingAction(unresolved.id, { status: "failed" });
  s.db.prepare("UPDATE pending_actions SET ax_claimed=1 WHERE id=?").run(unresolved.id);
  const original = s.repo.getPendingActionById(unresolved.id, false);
  assert.equal((await s.rebind(old)).statusCode, 409);
  assert.deepEqual(s.repo.getPendingActionById(unresolved.id, false), original);
  s.snapshot.contacts = [row("ax2_third")];
  const inFlight = action(s.repo, old.id, "sending");
  assert.equal((await s.rebind(old, "ax2_third")).statusCode, 409);
  assert.equal(s.repo.getPendingActionById(inFlight.id)?.status, "sending");
  assert.deepEqual(s.repo.getContactById(legacy.id), legacy);
  assert.deepEqual(s.repo.getContactById(old.id), old);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_third"), null);
});

it("concurrent confirmations can advance a profile only once", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  s.snapshot.contacts = [row("ax2_new")];
  await s.list();
  const results = await Promise.all([s.rebind(old), s.rebind(old)]);
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
  const current = s.repo.getContactByExternalId(channelId, "ax2_new")!;
  const after = await s.list();
  assert.equal(after.currentContactIdByProfileId[after.profileIdByContactId[old.id]], current.id);
});

it("a reserved but unfinished approval cannot be orphaned by rebind", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  const pending = action(s.repo, old.id, "pending");
  s.db.prepare("UPDATE pending_actions SET ax_claimed=1 WHERE id=?").run(pending.id);
  s.snapshot.contacts = [row("ax2_new")];
  assert.equal((await s.rebind(old)).statusCode, 409);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  assert.deepEqual(s.repo.getPendingActionById(pending.id), pending);
  assert.deepEqual(s.repo.getContactById(old.id), old);
});

it("a failed rebind audit rolls back all rule, contact, approval and profile changes", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  const previous = await s.list();
  const pending = action(s.repo, old.id, "pending");
  s.snapshot.contacts = [row("ax2_new")];
  s.db.exec(`
    CREATE TRIGGER reject_rebind BEFORE INSERT ON audit_logs
    WHEN NEW.event_type='wecom_contact_rebound'
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;
  `);
  const result = await s.rebind(old, "ax2_new", auto);
  assert.equal(result.statusCode, 500);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  assert.deepEqual(s.repo.getContactById(old.id), old);
  assert.deepEqual(s.repo.getPendingActionById(pending.id), pending);
  const after = await s.list();
  assert.deepEqual(after.currentContactIdByProfileId, previous.currentContactIdByProfileId);
  assert.deepEqual(after.profileIdByContactId, previous.profileIdByContactId);
  s.db.exec("DROP TRIGGER reject_rebind");
  assert.equal((await s.rebind(old)).statusCode, 200);
});

it("submitting a changed name or department matching the bridge cannot override the old identity", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  for (const patch of [{ displayName: "合成乙" }, { disambiguationHint: "管理组" }]) {
    const target = { ...identity, ...patch };
    s.snapshot.contacts = [
      row("ax2_new", {
        display_name: target.displayName,
        disambiguation_hint: target.disambiguationHint,
      }),
    ];
    assert.equal((await s.rebind(old, "ax2_new", patch)).statusCode, 409);
    assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  }
  s.snapshot.contacts = [row("ax2_old", { display_name: "另一个人" }), row("ax2_new")];
  assert.equal((await s.rebind(old)).statusCode, 409);
  assert.deepEqual(s.repo.getContactById(old.id), old);
});

it("explicit PATCH rules start an independent profile and only deliberate rule edits change its suggestion", async (t) => {
  const s = await fixture(t);
  const old = s.repo.upsertContact({ channelId, externalId: "ax2_old", ...identity });
  assert.deepEqual((await s.list()).profileIdByContactId, {});
  s.repo.updateContact(old.id, { replyMode: "auto", autoWhitelist: true });
  s.snapshot.contacts = [row("ax2_new")];
  const result = await s.rebind(old, "ax2_new", { autoWhitelist: true });
  assert.equal(result.statusCode, 200, result.body);
  const { contact, profileId } = result.json();
  assert.equal(contact.autoWhitelist, false);
  assert.equal(contact.replyMode, "draft");
  s.repo.updateContact(contact.id, { tonePreset: "formal" });
  assert.deepEqual((await s.list()).suggestedRulesByProfileId[profileId], auto);
  s.repo.updateContact(contact.id, { replyMode: "observe" });
  assert.deepEqual((await s.list()).suggestedRulesByProfileId[profileId], {
    replyMode: "observe",
    autoWhitelist: false,
  });
});

it("failed fresh snapshots override a previously valid cached choice", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  s.snapshot.contacts = [row("ax2_new")];
  await s.list();
  s.snapshot.ok = false;
  assert.equal((await s.rebind(old)).statusCode, 409);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  assert.deepEqual(s.repo.getContactById(old.id), old);
  s.snapshot.ok = true;
  s.snapshot.conflict_count = 1; // a different name was filtered by the native bridge
  assert.equal((await s.rebind(old)).statusCode, 200);
});

it("a fresh snapshot must rule out duplicate names, active old IDs and identity drift", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  for (const contacts of [
    [row("ax2_new"), row("ax2_new", { display_name: "乙" })],
    [row("ax2_new"), row("ax2_duplicate", { disambiguation_hint: "另一部门" })],
    [row("ax2_new"), row("ax2_old")],
    [row("ax2_new", { chat_type: "group" })],
    [row("ax2_new", { disambiguation_hint: "另一部门" })],
    [row("ax2_new", { display_name: "合成乙" })],
    [],
  ]) {
    s.snapshot.contacts = [row("ax2_new")];
    await s.list();
    s.snapshot.contacts = contacts;
    const result = await s.rebind(old, "ax2_new", auto);
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
    assert.deepEqual(s.repo.getContactById(old.id), old);
  }
});

it("migration restores each legacy AX rule or prior explicit draft bind separately, never by name", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ax-migrate-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "old.db");
  const s = await fixture(t, path);
  const previous = await s.initial();
  const draft = s.repo.upsertContact({ channelId, externalId: "ax2_draft", ...identity });
  s.repo.createAuditLog({ eventType: "wecom_contact_bound", channelId, detail: { contactId: draft.id } });
  const patched = s.repo.upsertContact({ channelId, externalId: "ax2_patched", ...identity });
  s.repo.updateContact(patched.id, { replyMode: "auto", autoWhitelist: true });
  const capture = s.repo.upsertContact({ channelId, externalId: "ax2_capture", ...identity });
  const legacy = s.repo.upsertContact({ channelId, externalId: "合成甲", ...identity, autoWhitelist: true });
  s.db.exec("DROP TABLE IF EXISTS wecom_local_profile_bindings; DROP TABLE IF EXISTS wecom_local_profiles");
  s.ws.terminate();
  await s.close();
  const restarted = await fixture(t, path);
  const { profileIdByContactId: profiles } = await restarted.list();
  assert.deepEqual(Object.keys(profiles).sort(), [previous.id, draft.id, patched.id].sort());
  assert.equal(new Set(Object.values(profiles)).size, 3);
  assert.deepEqual(restarted.repo.getContactById(legacy.id), legacy);
  assert.deepEqual(restarted.repo.getContactById(capture.id), capture);
  assert.deepEqual(restarted.repo.getContactById(previous.id), previous);
});

it("an explicit identity confirmation is required and independently bound profiles never merge", async (t) => {
  const s = await fixture(t);
  const old = await s.initial();
  s.snapshot.contacts = [row("ax2_new")];
  await s.list();
  const invalid = await s.bind("ax2_new", { rebindFromContactId: old.id, ...auto });
  assert.ok([400, 409].includes(invalid.statusCode), invalid.body);
  assert.equal(s.repo.getContactByExternalId(channelId, "ax2_new"), null);
  const other = (await s.bind("ax2_new")).json();
  assert.ok(other.profileId);
  assert.equal((await s.rebind(old, "ax2_new", auto)).statusCode, 409);
  assert.equal(s.repo.getContactById(other.contact.id)?.autoWhitelist, false);
  const map = (await s.list()).profileIdByContactId;
  assert.notEqual(map[old.id], map[other.contact.id]);
});
