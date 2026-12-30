import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { deferCleanup } from "./cleanup.js";
import { NativeAxWeComTransport, WeComLocalBridge } from "../../../bridges/wecom-local-bridge/src/index.js";
import { SyntheticAx } from "../../../bridges/wecom-local-bridge/test/synthetic-ax.js";
import { buildServer } from "../src/app.js";

it("TC-713 real HTTP/WS and two local databases, synthetic AX: replay, approval, whitelist, unknown, restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ax-loopback-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "server.db");
  const bridgeToken = randomUUID();
  const token = randomUUID();
  const modelInputs: unknown[] = [];
  const events: unknown[] = [];
  const srv = await buildServer({
    dbPath,
    seedDemoData: false,
    desktopSessionToken: token,
    debounceMs: 0,
    bridgeToken,
    l1BufferMsOverride: 60_000,
    orchestratorOptions: {
      drafter: async (input) => {
        modelInputs.push([input.incomingMessages, input.contact, input.combinedText]);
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
  deferCleanup(t, () => srv.close());
  srv.repo.updateSettings({ presenceMode: "away", quietHoursEnabled: false, globalKillSwitch: false });
  srv.repo.updateChannelConfig("wecom-local", { defaultMode: "auto" });
  const historic = srv.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "小甲",
    displayName: "小甲",
    disambiguationHint: "一组",
    replyMode: "auto",
    autoWhitelist: true,
    customInstructions: "old-record-private",
  });
  const unsubscribe = srv.eventBus.subscribe((event) => events.push(event));
  deferCleanup(t, unsubscribe);
  const base = await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const api = async (path: string, body: unknown, method = "POST") => {
    const response = await fetch(base + "/api/v1/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };
  const ax = new SyntheticAx();
  const driver = new NativeAxWeComTransport({
    stateDbPath: join(dir, "bridge.db"),
    execRunner: ax.runner,
    dryRun: false,
  });
  deferCleanup(t, () => driver.close());
  const ws = new WeComLocalBridge({
    bridgeToken,
    serverUrl: base.replace("http://", "ws://") + "/ws/bridge/wecom-local",
    transport: driver,
    ackTimeoutMs: 2000,
  });
  deferCleanup(t, () => ws.disconnect());
  await ws.connect();
  assert.equal(await ws.pollOnce(), 0);
  ax.arrive("下午好");
  // A crash after server ACK but before local deletion must dedup on replay.
  const ack = driver.confirmInbound.bind(driver);
  driver.confirmInbound = () => {
    throw new Error("interrupted before delete");
  };
  assert.equal(await ws.pollOnce(), 0);
  const [pending] = driver.pendingInbound();
  assert(pending);
  driver.confirmInbound = ack;
  assert.equal(await ws.pollOnce(), 1);
  assert.deepEqual(driver.pendingInbound(), []);
  assert.equal(srv.repo.listMessages().length, 1);
  const [first] = srv.repo.listPendingActions();
  assert(first?.contact);
  assert.equal(first.triggerExternalMsgId, pending.external_msg_id);
  assert.equal(first.contact.replyMode, "draft");
  assert.equal(first.status, "pending");
  assert.equal(first.contact.autoWhitelist, false);
  assert.equal(srv.repo.getContactById(historic.id)?.autoWhitelist, true);
  assert.equal(ax.writes.length, 0);
  const approved = await api(`actions/${first.id}/approve`, { finalText: "好的" });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.ok, true);
  assert.equal(approved.json.action.status, "approved");
  assert.equal(approved.json.action.externalSentId, "local-receipt");
  assert.equal(ax.writes.length, 1);
  assert(ax.writes[0].includes("助手代回") && ax.writes[0].includes("好的"));
  assert.equal(approved.json.outboundMessage.content, ax.writes[0]);
  assert.equal(srv.repo.listStyleFeedback().length, 1);
  assert.equal((await api(`actions/${first.id}/approve`, { finalText: "再次" })).status, 409);

  const permission = await api(
    "contacts/" + first.contact.id,
    { replyMode: "auto", autoWhitelist: true },
    "PATCH",
  );
  assert.equal(permission.status, 200);
  ax.arrive("明天见");
  assert.equal(await ws.pollOnce(), 1);
  const auto = srv.repo.listBufferingActions(first.contact.id)[0];
  assert(auto);
  ax.onSend = async () => ({
    ok: true,
    delivery_state: "local_visible",
    external_sent_id: "second-receipt",
  });
  await srv.orchestrator.autoSendBufferedAction(auto.id);
  assert.equal(srv.repo.getPendingActionById(auto.id)?.status, "auto_sent");
  assert.equal(ax.writes.length, 2);
  assert(ax.writes[1].includes("助手代回"));

  ax.arrive("早上好");
  assert.equal(await ws.pollOnce(), 1);
  const uncertain = srv.repo.listBufferingActions(first.contact.id)[0];
  assert(uncertain);
  ax.onSend = async () => ({ ok: false, delivery_state: "unknown", error_message: "private-tail-secret" });
  await srv.orchestrator.autoSendBufferedAction(uncertain.id);
  const failed = srv.repo.getPendingActionById(uncertain.id)!;
  assert.equal(failed.status, "failed");
  assert(failed.policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN"));
  assert.equal(ax.writes.length, 3);
  assert.equal(srv.repo.listStyleFeedback().length, 1);
  assert.equal(srv.repo.listRecentOutboundMessages("wecom-local", first.contact.id, 20).length, 2);
  assert.equal((await api(`contacts/${first.contact.id}/draft-latest`, {})).status, 409);
  assert(!JSON.stringify(modelInputs).includes("old-record-private"));
  assert(
    !JSON.stringify([
      modelInputs,
      events,
      approved.json,
      srv.repo.listMessages(),
      srv.repo.listAuditLogs(),
    ]).includes("private-tail-secret"),
  );
  assert.equal(modelInputs.length, 3);
  await ws.disconnect();
  await srv.close();
  const after = await buildServer({ dbPath, seedDemoData: false, desktopSessionToken: token });
  try {
    assert.equal(after.repo.getPendingActionById(uncertain.id)?.status, "failed");
    await assert.rejects(after.orchestrator.draftLatestForContact(first.contact.id), { statusCode: 409 });
    assert.equal(ax.writes.length, 3);
  } finally {
    await after.close();
  }
});

it("TC-714 additive migration from the pre-guard pending_actions shape preserves history without inventing a trigger", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ax-migrate-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "server.db");
  const before = await buildServer({ dbPath, seedDemoData: false, debounceMs: 0 });
  const { contact, action } = await before.orchestrator.ingestMessage({
    channelId: "wecom-local",
    contactName: "合成旧记录",
    contactExternalId: "合成旧记录",
    externalMsgId: "old",
    content: "资料留存",
  });
  assert(action);
  await before.close();
  const db = new DatabaseSync(dbPath);
  // Drop only columns in this freshly generated scratch copy.
  db.exec("DROP INDEX IF EXISTS idx_ax_trigger_once");
  const cols = db.prepare("PRAGMA table_info(pending_actions)").all();
  for (const name of ["ax_claimed", "trigger_external_msg_id"]) {
    if (cols.some((c) => c.name === name)) db.exec("ALTER TABLE pending_actions DROP COLUMN " + name);
  }
  db.close();
  const after = await buildServer({ dbPath, seedDemoData: false });
  try {
    assert.equal(after.repo.listMessages({ contactId: contact.id })[0].content, "资料留存");
    assert.equal(after.repo.getPendingActionById(action.id)?.triggerExternalMsgId, null);
    assert.equal(
      after.db.prepare("SELECT ax_claimed FROM pending_actions WHERE id=?").get(action.id)?.ax_claimed,
      0,
    );
  } finally {
    await after.close();
  }
});
