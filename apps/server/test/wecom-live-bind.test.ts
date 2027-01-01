import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { deferCleanup } from "./cleanup.js";
import WebSocket from "ws";
import { NativeAxWeComTransport, WeComLocalBridge } from "../../../bridges/wecom-local-bridge/src/index.js";
import { chat, SyntheticAx } from "../../../bridges/wecom-local-bridge/test/synthetic-ax.js";
import { buildServer } from "../src/app.js";

async function nextFrame(ws: WebSocket) {
  const [data] = await once(ws, "message", { signal: AbortSignal.timeout(3000) });
  return JSON.parse(String(data));
}

async function setupWithBridge(t: TestContext, dryRun = false) {
  const srv = await buildServer({
    seedDemoData: false,
    debounceMs: 0,
    bridgeToken: "live-bind-token",
    bridgeSendTimeoutMs: 2000,
    wecomBinPath: "/dev/null/missing",
    wecomArchiveDbPath: "/dev/null/missing",
  });
  deferCleanup(t, () => srv.close());
  await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const addr = srv.app.server.address();
  assert(addr && typeof addr !== "string");

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/bridge/wecom-local`, {
    headers: { authorization: "Bearer live-bind-token" },
  });
  deferCleanup(t, () => ws.terminate());
  await once(ws, "open");

  const helloAckPromise = nextFrame(ws);
  ws.send(
    JSON.stringify({
      type: "bridge.hello",
      protocol_version: "1.0",
      bridge_name: "wecom-local-ax-bridge",
      platform: "wecom",
      capabilities: {
        send_text: !dryRun,
        fetch_history: false,
        supports_disambiguation: true,
        ax_guard: true,
        dry_run: dryRun,
      },
    }),
  );
  const ack = await helloAckPromise;
  assert.equal(ack.ok, true);
  assert.equal(ack.ax_guard, true);

  return { srv, ws };
}

it("proactive WeCom bind lists live chats, binds with auto-whitelist, isolates legacy history, and detects stale bindings", async (t) => {
  const { srv, ws } = await setupWithBridge(t, true);

  // Seed a legacy same-name historical record + a stale ax2 binding
  const legacy = srv.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "张三",
    displayName: "张三",
    disambiguationHint: "旧部门",
    replyMode: "auto",
    autoWhitelist: true,
    customInstructions: "旧私有备注",
  });
  const stale = srv.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "ax2_retired_old",
    displayName: "王五",
    disambiguationHint: "财务部",
  });

  // Respond to contacts.list from bridge
  const cmdPromise = nextFrame(ws);
  const liveReq = srv.app.inject({
    method: "GET",
    url: "/api/v1/channels/wecom-local/live-chats?refresh=true",
  });
  const cmd = await cmdPromise;
  assert.equal(cmd.type, "contacts.list");
  assert.equal(cmd.refresh, true);

  const snapshotAckPromise = nextFrame(ws);
  ws.send(
    JSON.stringify({
      type: "contacts.snapshot",
      command_id: cmd.command_id,
      ok: true,
      conflict_count: 1,
      contacts: [
        {
          external_id: "ax2_live_zhangsan",
          display_name: "张三",
          disambiguation_hint: "研发部",
          chat_type: "direct",
          selected: true,
          unread_count: 0,
        },
        {
          external_id: "ax2_live_group",
          display_name: "产品研发群",
          disambiguation_hint: "",
          chat_type: "group",
          selected: false,
          unread_count: 2,
        },
      ],
    }),
  );
  const snapAck = await snapshotAckPromise;
  assert.equal(snapAck.ok, true);

  const liveRes = await liveReq;
  assert.equal(liveRes.statusCode, 200);
  const body = liveRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.bridgeOnline, true);
  assert.equal(body.bridgeDryRun, true);
  assert.equal(body.conflictCount, 1);
  assert.equal(body.chats.length, 2);
  assert.equal(body.chats[0].externalId, "ax2_live_zhangsan");
  assert.equal(body.chats[0].hasLegacyHistory, true);
  assert.equal(body.chats[0].boundContactId, null);
  assert.deepEqual(body.activeExternalIds, ["ax2_live_zhangsan", "ax2_live_group"]);
  assert.deepEqual(body.staleBoundContactIds, [stale.id]);

  // Forged or unattested externalId is rejected
  const forged = await srv.app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/bind",
    payload: {
      externalId: "ax2_forged",
      displayName: "张三",
      disambiguationHint: "研发部",
      replyMode: "auto",
      autoWhitelist: true,
    },
  });
  assert.equal(forged.statusCode, 409);

  // Mismatched department hint is rejected
  const mismatch = await srv.app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/bind",
    payload: {
      externalId: "ax2_live_zhangsan",
      displayName: "张三",
      disambiguationHint: "错误部门",
      replyMode: "auto",
      autoWhitelist: true,
    },
  });
  assert.equal(mismatch.statusCode, 409);

  // Valid explicit bind with auto-reply enabled
  const boundRes = await srv.app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/bind",
    payload: {
      externalId: "ax2_live_zhangsan",
      displayName: "张三",
      disambiguationHint: "研发部",
      replyMode: "auto",
      autoWhitelist: true,
    },
  });
  assert.equal(boundRes.statusCode, 200);
  const boundContact = boundRes.json().contact;
  assert.notEqual(boundContact.id, legacy.id);
  assert.equal(boundContact.externalId, "ax2_live_zhangsan");
  assert.equal(boundContact.displayName, "张三");
  assert.equal(boundContact.disambiguationHint, "研发部");
  assert.equal(boundContact.replyMode, "auto");
  assert.equal(boundContact.autoWhitelist, true);
  // Legacy history and customInstructions remain isolated
  assert.equal(boundContact.customInstructions, "");
  assert.equal(srv.repo.getContactById(legacy.id)?.customInstructions, "旧私有备注");

  // Disconnecting bridge invalidates live bindings immediately
  const closed = once(ws, "close");
  ws.close();
  await closed;

  const afterDisconnect = await srv.app.inject({
    method: "POST",
    url: "/api/v1/channels/wecom-local/bind",
    payload: {
      externalId: "ax2_live_group",
      displayName: "产品研发群",
      disambiguationHint: "",
      replyMode: "draft",
      autoWhitelist: false,
    },
  });
  assert.equal(afterDisconnect.statusCode, 409);
});

it("a failed picker refresh invalidates old choices without changing saved contacts", async (t) => {
  const { srv, ws } = await setupWithBridge(t, true);
  const path = "/api/v1/channels/wecom-local";
  const refresh = async (ok: boolean) => {
    const frame = nextFrame(ws);
    const response = srv.app.inject({ method: "GET", url: path + "/live-chats?refresh=true" });
    const { command_id } = await frame;
    const ack = nextFrame(ws);
    ws.send(JSON.stringify({
      type: "contacts.snapshot", command_id, ok, conflict_count: 0,
      contacts: ok ? [{
        external_id: "ax2_visible", display_name: "小甲", disambiguation_hint: "",
        chat_type: "direct", selected: false, unread_count: 0,
      }] : [],
      error_code: ok ? null : "AX_WINDOW_MINIMIZED",
    }));
    assert.equal((await ack).ok, true);
    return (await response).json();
  };
  const bind = (auto: boolean) => srv.app.inject({
    method: "POST", url: path + "/bind",
    payload: { externalId: "ax2_visible", displayName: "小甲", replyMode: auto ? "auto" : "draft", autoWhitelist: auto },
  });
  assert.deepEqual((await refresh(true)).activeExternalIds, ["ax2_visible"]);
  const id = (await bind(false)).json().contact.id;
  const unavailable = await refresh(false);
  assert.equal(unavailable.errorCode, "AX_WINDOW_MINIMIZED");
  assert.equal(unavailable.activeExternalIds, null);
  assert.deepEqual(unavailable.staleBoundContactIds, []);
  assert.equal((await bind(true)).statusCode, 409);
  assert.equal(srv.repo.getContactById(id)?.autoWhitelist, false);
  assert.equal((await refresh(true)).chats[0].boundContactId, id);
  assert.equal((await bind(false)).statusCode, 200);
});

it("E2E loopback: proactively bound WeCom contact auto-replies on first incoming message without waiting beforehand", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ax-proactive-e2e-"));
  deferCleanup(t, () => rmSync(dir, { recursive: true, force: true }));
  const bridgeToken = randomUUID();
  const srv = await buildServer({
    dbPath: join(dir, "server.db"),
    seedDemoData: false,
    debounceMs: 0,
    bridgeToken,
    l1BufferMsOverride: 60_000,
    orchestratorOptions: {
      drafter: async () => ({
        executionPath: "workflow",
        toolTrace: [],
        draftCandidates: ["收到，我稍后处理"],
        confidence: 0.99,
        uncertaintyReason: "",
        citations: [],
        maxTurnsExceeded: false,
      }),
    },
  });
  deferCleanup(t, () => srv.close());
  srv.repo.updateSettings({ presenceMode: "away", quietHoursEnabled: false, globalKillSwitch: false });

  const base = await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 0, false, "研发部")];
  const transport = new NativeAxWeComTransport({
    stateDbPath: join(dir, "bridge.db"),
    execRunner: ax.runner,
    dryRun: false,
  });
  deferCleanup(t, () => transport.close());
  const bridge = new WeComLocalBridge({
    bridgeToken,
    serverUrl: base.replace("http://", "ws://") + "/ws/bridge/wecom-local",
    transport,
    ackTimeoutMs: 2000,
  });
  deferCleanup(t, () => bridge.disconnect());
  await bridge.connect();

  // Step 1: Query live WeCom sidebar BEFORE any message arrives
  const liveResp = await fetch(`${base}/api/v1/channels/wecom-local/live-chats?refresh=true`);
  assert.equal(liveResp.status, 200);
  const live = (await liveResp.json()) as Record<string, any>;
  assert.equal(live.ok, true);
  assert.equal(live.bridgeDryRun, false);
  assert.equal(live.chats.length, 1);
  assert.equal(live.chats[0].displayName, "小甲");
  assert.equal(live.chats[0].disambiguationHint, "研发部");
  assert.equal(live.chats[0].boundContactId, null);

  // Step 2: Proactively bind and enable auto-reply + whitelist
  const bindResp = await fetch(`${base}/api/v1/channels/wecom-local/bind`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      externalId: live.chats[0].externalId,
      displayName: "小甲",
      disambiguationHint: "研发部",
      replyMode: "auto",
      autoWhitelist: true,
    }),
  });
  assert.equal(bindResp.status, 200);
  const bound = (await bindResp.json()) as Record<string, any>;
  assert.equal(bound.ok, true);
  assert.equal(bound.contact.replyMode, "auto");
  assert.equal(bound.contact.autoWhitelist, true);

  // Step 3: Now the first message arrives from 小甲 -> immediately enters L1 buffering & auto-sends!
  ax.arrive("下午好");
  assert.equal(await bridge.pollOnce(), 1);
  const [action] = srv.repo.listPendingActions();
  assert(action);
  assert.equal(action.contactId, bound.contact.id);
  assert.equal(action.status, "buffering");

  await srv.orchestrator.autoSendBufferedAction(action.id);
  assert.equal(ax.writes.length, 1);
  assert(ax.writes[0].includes("收到，我稍后处理"));
  assert.equal(srv.repo.getPendingActionById(action.id)?.status, "auto_sent");
});
