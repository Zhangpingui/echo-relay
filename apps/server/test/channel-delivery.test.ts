import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyRequest } from "fastify";
import WebSocket, { WebSocketServer } from "ws";
import type { SendMessageParams, SendMessageResult } from "../src/adapters/base.js";
import { BridgeGateway } from "../src/adapters/bridge-gateway.js";
import { FeishuAdapter, type FeishuCardActionOrchestrator, type FeishuWSClientFactory } from "../src/adapters/feishu-ws.js";
import { OneBotV11Adapter, parseOneBotEvent, type OneBotNormalizedInbound } from "../src/adapters/onebot-v11.js";
import { WeComAppAdapter } from "../src/adapters/wecom-app.js";
import { openDatabase } from "../src/db/database.js";
import { EchoRelayRepository } from "../src/db/repository.js";
import { EventBus } from "../src/pipeline/event-bus.js";

function fixture(t: TestContext, pauseMs = 0) {
  const db = openDatabase(":memory:");
  const repo = new EchoRelayRepository(db);
  const bus = new EventBus();
  const inbound: OneBotNormalizedInbound[] = [];
  const onebot = new OneBotV11Adapter(repo, bus, {
    accessToken: "fixture", sendTimeoutMs: 500, reconnectBaseMs: 50, delayRangeMs: [pauseMs, pauseMs],
    onInboundMessage: async (event) => { inbound.push(event); },
  });
  const bridge = new BridgeGateway(repo, bus, {
    bridgeToken: "fixture", sendTimeoutMs: 100, onInboundMessage: async () => {},
  });
  t.after(() => {
    onebot.closeAll();
    bridge.closeAll();
    db.close();
  });
  function params(channelId: string, externalId = "20002"): SendMessageParams {
    return {
      actionId: "act_fixture", idempotencyKey: "act_fixture", mode: "auto_whitelist",
      channel: repo.getChannelById(channelId)!,
      contact: repo.upsertContact({ channelId, externalId, displayName: "合成联系人" }),
      text: "收到 [CQ:at,qq=all]",
    };
  }
  return { repo, onebot, bridge, params, inbound };
}

const req = { headers: { authorization: "Bearer fixture", "x-self-id": "10001" } } as unknown as FastifyRequest;
class Peer extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  frames: Record<string, any>[] = [];
  socket() { return this as unknown as WebSocket; }
  send(raw: string) { this.frames.push(JSON.parse(raw)); }
  receive(data: unknown) { this.emit("message", Buffer.from(JSON.stringify(data))); }
  close() { this.readyState = WebSocket.CLOSED; this.emit("close"); }
}

function unknown(result: SendMessageResult) {
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
  assert.equal(result.externalSentId, null);
}

it("OneBot accepts only the issuing socket's matching echo and sends literal text", async (t) => {
  const { onebot, params } = fixture(t);
  const peer = new Peer(), other = new Peer();
  onebot.handleConnection("qq-onebot", peer.socket(), req);
  onebot.handleConnection("qq-other", other.socket(), req);
  const result = onebot.sendMessage(params("qq-onebot"));
  const [frame] = peer.frames;
  other.receive({ echo: frame.echo, retcode: 0, status: "ok", data: { message_id: 999 } });
  peer.receive({ echo: frame.echo, retcode: 0, status: "ok", data: { message_id: 42 } });
  assert.equal((await result).externalSentId, "42");
  assert.equal(frame.params.auto_escape, true);
});

it("OneBot missing, contradictory or lost receipts never mint message IDs or retry", async (t) => {
  const { onebot, params } = fixture(t);
  const peer = new Peer();
  onebot.handleConnection("qq-onebot", peer.socket(), req);
  for (const response of [
    { retcode: 0, status: "ok", data: {} },
    { retcode: 7, status: "ok", data: { message_id: 1 } },
    { retcode: 0, status: "failed", data: { message_id: 1 } },
    { retcode: 1, status: "async" },
  ]) {
    const result = onebot.sendMessage(params("qq-onebot"));
    peer.receive({ echo: peer.frames.at(-1)!.echo, ...response });
    unknown(await result);
  }
  const pending = onebot.sendMessage(params("qq-onebot"));
  peer.close();
  unknown(await pending);
  assert.equal(peer.frames.length, 5);
});

it("OneBot ignores events without a stable ID, unknown chat types and self echoes", () => {
  const event = { post_type: "message", message_type: "private", user_id: 20002, self_id: 10001, message: "你好" };
  assert.equal(parseOneBotEvent(event), null);
  assert.equal(parseOneBotEvent({ ...event, message_id: 1, message_type: "other" }), null);
  assert.equal(parseOneBotEvent({ ...event, message_id: 2, user_id: 10001 }), null);
});

async function forwardServer(t: TestContext, userId: () => number | null) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  const addr = wss.address();
  assert(addr && typeof addr !== "string");
  const attempts: string[] = [];
  let sends = 0;
  wss.on("connection", (ws, request) => {
    attempts.push(request.headers.authorization ?? "");
    ws.on("message", raw => {
      const frame = JSON.parse(String(raw));
      if (frame.action !== "get_login_info") {
        sends++;
        ws.close();
        return;
      }
      const id = userId();
      if (id === null) ws.close();
      else {
        ws.send(JSON.stringify({
          post_type: "message", message_type: "private", message_id: attempts.length,
          self_id: id, user_id: 20002, message: "握手期间的合成消息",
        }));
        ws.send(JSON.stringify({ echo: frame.echo, status: "ok", retcode: 0, data: { user_id: id } }));
      }
    });
  });
  return { attempts, sendCount: () => sends, wsUrl: "ws://127.0.0.1:" + addr.port };
}

it("OneBot failed login handshake cannot leave a phantom online channel", async (t) => {
  const { onebot, repo } = fixture(t);
  const { wsUrl } = await forwardServer(t, () => null);
  await assert.rejects(onebot.connectForward("qq-onebot", { wsUrl }));
  assert.equal(repo.getChannelById("qq-onebot")!.status, "offline");
  assert.equal(onebot.isConnected("qq-onebot"), false);
});

it("OneBot binds the verified account, restores after loss and cancels on disconnect", async (t) => {
  const { onebot, repo, params, inbound } = fixture(t);
  let id = 10001;
  const { wsUrl, sendCount, attempts } = await forwardServer(t, () => id);
  const { channel } = await onebot.connectForward("qq-onebot", { wsUrl: wsUrl + "?access_token=fixture" });
  assert.equal(channel.config.autoConnect, true);
  assert.equal(String(channel.config.wsUrl).includes("fixture"), false);
  assert.deepEqual(attempts, ["Bearer fixture"]);
  assert.equal(inbound.length, 1);
  unknown(await onebot.sendMessage(params("qq-onebot")));
  const deadline = Date.now() + 5000;
  while ((attempts.length < 2 || !onebot.isConnected("qq-onebot")) && Date.now() < deadline) await delay(20);
  assert.deepEqual(attempts, ["Bearer fixture", "Bearer fixture"]);
  assert.equal(sendCount(), 1);
  assert.equal(repo.getChannelById("qq-onebot")!.status, "online");
  const disconnected = onebot.disconnectForward("qq-onebot");
  assert.equal(disconnected?.config.autoConnect, false);
  id = 30003;
  await assert.rejects(onebot.connectForward("qq-onebot", { wsUrl }));
  assert.equal(repo.getChannelById("qq-onebot")!.config.selfId, "10001");
  assert.equal(onebot.isConnected("qq-onebot"), false);
  assert.equal(inbound.length, 2, "No events from the mismatched account");
});

it("A bridge cannot displace another adapter and a read-only bridge receives no send command", async (t) => {
  const { bridge, params, repo } = fixture(t);
  const hello = {
    type: "bridge.hello", bridge_name: "fixture", platform: "wecom", protocol_version: "1.0",
    capabilities: { send_text: true, dry_run: true, fetch_history: false, supports_disambiguation: true },
  };
  const mismatch = new Peer();
  bridge.handleConnection("wecom-app", mismatch.socket(), req);
  mismatch.receive(hello);
  assert.equal(repo.getChannelById("wecom-app")!.status, "offline");
  const peer = new Peer();
  bridge.handleConnection("fixture-bridge", peer.socket(), req);
  peer.receive(hello);
  const result = await bridge.sendMessage(params("fixture-bridge"));
  assert.equal(result.errorCode, "BRIDGE_READ_ONLY");
  assert.equal(peer.frames.some(f => f.type === "message.send"), false);
});

it("A v1 bridge needs a non-empty receipt and a lost connection means delivery is unknown", async (t) => {
  const { bridge, params } = fixture(t);
  const peer = new Peer();
  bridge.handleConnection("fixture-bridge", peer.socket(), req);
  peer.receive({
    type: "bridge.hello", bridge_name: "fixture", platform: "wecom", protocol_version: "1.0",
    capabilities: { send_text: true, fetch_history: false, supports_disambiguation: true },
  });
  const result = bridge.sendMessage(params("fixture-bridge"));
  const command = peer.frames.at(-1)!;
  peer.receive({
    type: "delivery.receipt", command_id: command.command_id, idempotency_key: command.idempotency_key,
    ok: true, external_sent_id: null, error_code: null, error_message: null,
  });
  assert.equal(peer.frames.at(-1)!.ok, false);
  peer.close();
  unknown(await result);
});

const corp = { corpId: "ww_fixture", corpSecret: "fixture", agentId: "1000002", validateRemote: false };
const app = { appId: "cli_fixture", appSecret: "fixture", domain: "feishu" as const, validateRemote: false };
const hooks = {
  onInbound: async () => {},
  onCardAction: async () => ({ statusCode: 200, body: { ok: true } }),
};
function mockHttp(replies: unknown[]) {
  const sent: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    if (String(url).includes("gettoken")) return Response.json({ errcode: 0, access_token: "fixture" });
    if (String(url).includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "fixture" });
    sent.push(String(init?.body));
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return Response.json(reply);
  };
  return { sent, fetchFn };
}

it("Official HTTP channels mark missing IDs and interrupted dispatches unknown without replay", async (t) => {
  const { params } = fixture(t);
  const wc = mockHttp([{ errcode: 0 }, new Error("socket closed")]);
  const fs = mockHttp([{ code: 0 }, new Error("socket closed")]);
  const wecom = new WeComAppAdapter({ fetchFn: wc.fetchFn });
  const feishu = new FeishuAdapter({ fetchFn: fs.fetchFn, wsClientFactory: () => ({ async start() {}, close() {} }) });
  await wecom.verifyAndConnect(corp);
  await feishu.connectLongConnection(app, hooks);
  for (let i = 0; i < 2; i++) {
    unknown(await wecom.sendMessage(params("wecom-app")));
    unknown(await feishu.sendMessage(params("feishu-main", "ou_fixture")));
  }
  assert.equal(wc.sent.length, 2);
  assert.equal(fs.sent.length, 2);
});

it("WeCom rejects invalid single recipients and never passes a group ID to touser", async (t) => {
  const { params } = fixture(t);
  const { sent, fetchFn } = mockHttp([{ errcode: 0, invaliduser: "user", msgid: "unused" }]);
  const wecom = new WeComAppAdapter({ fetchFn });
  await wecom.verifyAndConnect(corp);
  const direct = params("wecom-app", "user");
  assert.equal((await wecom.sendMessage(direct)).ok, false);
  assert.equal((await wecom.sendMessage({ ...direct, contact: { ...direct.contact, chatType: "group" } })).ok, false);
  assert.equal((await wecom.sendMessage(params("wecom-app", "@all"))).ok, false);
  assert.equal((await wecom.sendMessage(params("wecom-app", "user|other"))).ok, false);
  assert.equal(sent.length, 1);
});

it("Explicit disconnect blocks both official send APIs even when credentials remain configured", async (t) => {
  const { params } = fixture(t);
  const { sent, fetchFn } = mockHttp([{ errcode: 0, msgid: "unused" }, { code: 0, data: { message_id: "unused" } }]);
  const wecom = new WeComAppAdapter({ fetchFn });
  const feishu = new FeishuAdapter({ fetchFn, wsClientFactory: () => ({ async start() {}, close() {} }) });
  await wecom.verifyAndConnect(corp);
  await feishu.connectLongConnection(app, hooks);
  wecom.disconnect();
  feishu.stopLongConnection();
  assert.equal((await wecom.sendMessage(params("wecom-app"))).ok, false);
  assert.equal((await feishu.sendMessage(params("feishu-main", "ou_fixture"))).ok, false);
  assert.equal(sent.length, 0);
});

it("Feishu follows the SDK handshake and reconnect lifecycle, ignoring stale callbacks", async () => {
  let callbacks!: Parameters<FeishuWSClientFactory>[0];
  const statuses: string[] = [];
  const feishu = new FeishuAdapter({
    wsClientFactory: options => {
      callbacks = options;
      return { async start() {}, close() {}, getConnectionStatus: () => ({ state: "connecting" }) };
    },
  });
  const start = feishu.connectLongConnection(app, { ...hooks, onStatusChange: s => statuses.push(s) });
  await delay(0);
  assert.equal(feishu.isLongConnectionActive(), false);
  callbacks.onReady();
  await start;
  assert.equal(feishu.isLongConnectionActive(), true);
  callbacks.onReconnecting();
  assert.equal(feishu.isLongConnectionActive(), false);
  callbacks.onReconnected();
  assert.equal(feishu.isLongConnectionActive(), true);
  feishu.stopLongConnection();
  callbacks.onReconnected();
  assert.deepEqual(statuses, ["online", "degraded", "online", "offline"]);
});

it("OneBot cannot take over a built-in channel or reuse a private whitelist for a same-number group", async (t) => {
  const { onebot, params, repo, inbound } = fixture(t);
  const mismatch = new Peer();
  onebot.handleConnection("feishu-main", mismatch.socket(), req);
  assert.equal(mismatch.readyState, WebSocket.CLOSED);
  assert.equal(repo.getChannelById("feishu-main")!.status, "offline");
  const peer = new Peer();
  onebot.handleConnection("qq-onebot", peer.socket(), req);
  params("qq-onebot", "500");
  peer.receive({
    post_type: "message", message_type: "group", user_id: 501, group_id: 500,
    message_id: 600, message: "你好",
  });
  assert.equal(inbound[0].contactExternalId, "group:500");
  assert.equal(repo.getContactByExternalId("qq-onebot", "500")!.chatType, "direct");
  const p = params("qq-onebot", inbound[0].contactExternalId);
  const result = onebot.sendMessage({ ...p, contact: { ...p.contact, chatType: "group" } });
  const [command] = peer.frames;
  assert.equal(command.action, "send_group_msg");
  assert.equal(command.params.group_id, 500);
  peer.receive({ echo: command.echo, status: "failed", retcode: 1404 });
  assert.equal((await result).errorCode, "ONEBOT_ERR_1404");
});

it("OneBot does not transfer a delayed reply to a replacement socket or a changed account", async (t) => {
  const { onebot, params, inbound } = fixture(t, 15);
  const original = new Peer(), replacement = new Peer();
  onebot.handleConnection("qq-onebot", original.socket(), req);
  const result = onebot.sendMessage(params("qq-onebot"));
  onebot.handleConnection("qq-onebot", replacement.socket(), req);
  assert.equal((await result).errorCode, "ONEBOT_OFFLINE");
  assert.equal(original.frames.length + replacement.frames.length, 0);
  replacement.receive({ post_type: "message", message_type: "private", self_id: 1234, user_id: 20002, message_id: 333, message: "新账号" });
  assert.equal(inbound.length, 0);
  assert.equal(replacement.readyState, WebSocket.CLOSED);
});

it("A revoked dispatch is checked after preparation and before each outgoing request", async (t) => {
  const { onebot, params } = fixture(t, 5);
  const { sent, fetchFn } = mockHttp([{ errcode: 42001 }]);
  const wecom = new WeComAppAdapter({ fetchFn });
  const feishu = new FeishuAdapter({ fetchFn, wsClientFactory: () => ({ async start() {}, close() {} }) });
  await wecom.verifyAndConnect(corp);
  await feishu.connectLongConnection(app, hooks);
  const peer = new Peer();
  onebot.handleConnection("qq-onebot", peer.socket(), req);
  const denial: SendMessageResult = { ok: false, errorCode: "DISPATCH_CANCELLED", externalSentId: null, errorMessage: "撤回授权" };
  let cancelled = false;
  const beforeDispatch = () => cancelled ? denial : null;
  const pending = [
    wecom.sendMessage({ ...params("wecom-app"), beforeDispatch }),
    feishu.sendMessage({ ...params("feishu-main"), beforeDispatch }),
    onebot.sendMessage({ ...params("qq-onebot"), beforeDispatch }),
  ];
  cancelled = true;
  for (const result of await Promise.all(pending)) assert.equal(result, denial);
  assert.equal(sent.length + peer.frames.length, 0);
  // A known-expired token may be refreshed once, but authorization can change during refresh.
  let checks = 0;
  const retry = await wecom.sendMessage({
    ...params("wecom-app"), beforeDispatch: () => ++checks === 2 ? denial : null,
  });
  assert.equal(retry, denial);
  assert.equal(sent.length, 1);
  assert.equal(checks, 2);
});

it("Feishu verifies the designated operator before looking up any approval", async () => {
  const feishu = new FeishuAdapter({ ownerOpenId: "ou_owner", verificationToken: "verify" });
  let lookups = 0;
  const unexpected = async () => assert.fail("A missing action must not run any operation");
  const orchestrator: FeishuCardActionOrchestrator = {
    getAction() { lookups++; return null; },
    approveAction: unexpected, polishAction: unexpected, rejectAction: unexpected,
  };
  const action = { value: { op: "approve", actionId: "fixture" } };
  const noOwner = new FeishuAdapter({ ownerOpenId: "", verificationToken: "verify" });
  const blocked = await noOwner.handleCardAction({
    header: { token: "verify" }, event: { operator: { open_id: "ou_other" }, action },
  }, orchestrator);
  assert.equal(blocked.statusCode, 403);
  for (const operator of [undefined, { open_id: "ou_other" }]) {
    const result = await feishu.handleCardAction({ header: { token: "verify" }, event: { operator, action } }, orchestrator);
    assert.equal(result.statusCode, 403);
  }
  assert.equal(lookups, 0);
  const accepted = await feishu.handleCardAction({
    header: { token: "verify" }, event: { operator: { open_id: "ou_owner" }, action },
  }, orchestrator);
  assert.equal(accepted.statusCode, 404);
  assert.equal(lookups, 1);
});

it("Feishu does not mark failed or cancelled starts online, even after a late ready event", async () => {
  let options!: Parameters<FeishuWSClientFactory>[0];
  let closed = 0;
  const feishu = new FeishuAdapter({ wsClientFactory: p => {
    options = p;
    return { async start() {}, close() { closed++; }, getConnectionStatus: () => ({ state: "connecting" }) };
  } });
  const first = feishu.connectLongConnection(app, hooks);
  await delay(0);
  options.onError(new Error("failed"));
  await assert.rejects(first, /握手失败/);
  options.onReady();
  assert.equal(feishu.isLongConnectionActive(), false);
  const second = feishu.connectLongConnection(app, hooks);
  await delay(0);
  feishu.stopLongConnection();
  await assert.rejects(second, /取消/);
  options.onReady();
  assert.equal(feishu.isLongConnectionActive(), false);
  assert.equal(closed, 2);
});

it("Feishu identifies only mentions of this bot, including topic groups", async () => {
  const feishu = new FeishuAdapter({
    botOpenId: "",
    wsClientFactory: () => ({ async start() {}, close() {} }),
    fetchFn: async input => String(input).endsWith("/bot/v3/info")
      ? Response.json({ code: 0, bot: { open_id: "ou_bot" } })
      : Response.json({ code: 0, tenant_access_token: "tenant" }),
  });
  await feishu.connectLongConnection({ ...app, validateRemote: true }, hooks);
  for (const id of ["ou_bot", "ou_colleague"]) {
    const parsed = feishu.parseReceiveEvent({ event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_synthetic" } },
      message: {
        chat_id: "oc_topic", message_id: "m1", message_type: "text", chat_type: "topic",
        content: JSON.stringify({ text: "@_user_1 确认一下" }),
        mentions: [{ key: "@_user_1", id: { open_id: id } }],
      },
    } });
    assert.equal(parsed?.meta.mentionedMe, id === "ou_bot");
    assert.equal(parsed?.chatType, "group");
    assert.equal(parsed?.contactExternalId, "oc_topic");
  }
  feishu.stopLongConnection();
});

it("A saved OneBot session survives delayed peer readiness and manual disconnect cancels the next retry", async (t) => {
  const { repo, onebot, params } = fixture(t);
  let id: number | null = null;
  const { wsUrl, attempts } = await forwardServer(t, () => id);
  const cfg = { wsUrl, selfId: "10001", accessToken: "fixture" };
  repo.updateChannelStatus("qq-onebot", "offline", null, { ...cfg, autoConnect: true, connectionMode: "forward" });
  await assert.rejects(onebot.connectForward("qq-onebot", { ...cfg, restore: true }));
  assert.equal(onebot.isConnected("qq-onebot"), false);
  id = 10001;
  const deadline = Date.now() + 5000;
  while (!onebot.isConnected("qq-onebot") && Date.now() < deadline) await delay(20);
  assert.equal(onebot.isConnected("qq-onebot"), true);
  assert.equal(attempts.length, 2);
  unknown(await onebot.sendMessage(params("qq-onebot")));
  const errors = repo.listAuditLogs({ eventType: "onebot_error" });
  assert.equal(errors.filter(row => row.detail.reason === "reconnect_scheduled").length, 2);
  onebot.disconnectForward("qq-onebot");
  assert.equal(repo.getChannelById("qq-onebot")!.config.autoConnect, false);
  await delay(120);
  assert.equal(attempts.length, 2);
});

it("An incompatible bridge handshake cannot interrupt another peer's delivery receipt", async (t) => {
  const { bridge, params, repo } = fixture(t);
  const original = new Peer(), candidate = new Peer();
  const hello = {
    type: "bridge.hello", bridge_name: "fixture", platform: "wecom", protocol_version: "1.0",
    capabilities: { send_text: true, fetch_history: false, supports_disambiguation: true },
  };
  bridge.handleConnection("fixture-bridge", original.socket(), req);
  original.receive(hello);
  const result = bridge.sendMessage(params("fixture-bridge"));
  const command = original.frames.at(-1)!;
  bridge.handleConnection("fixture-bridge", candidate.socket(), req);
  candidate.receive({ ...hello, platform: "qq" });
  assert.equal(candidate.readyState, WebSocket.CLOSED);
  assert.equal(original.readyState, WebSocket.OPEN);
  assert.equal(repo.getChannelById("fixture-bridge")!.status, "online");
  original.receive({
    type: "delivery.receipt", command_id: command.command_id, idempotency_key: command.idempotency_key,
    ok: true, external_sent_id: "fixture-id", error_code: null, error_message: null,
  });
  assert.equal((await result).externalSentId, "fixture-id");
});

it("WeCom refreshes only a rejected token and reports exactly the platform's confirmed ID", async (t) => {
  const { params } = fixture(t);
  const { sent, fetchFn } = mockHttp([{ errcode: 40014 }, { errcode: 0, msgid: "wc_confirmed" }]);
  const wecom = new WeComAppAdapter({ fetchFn });
  await wecom.verifyAndConnect(corp);
  const result = await wecom.sendMessage(params("wecom-app"));
  assert.equal(result.ok, true);
  assert.equal(result.externalSentId, "wc_confirmed");
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
});

it("Older OneBot histories retain the account observed in their inbound messages", (t) => {
  const { onebot, params, repo } = fixture(t);
  const { contact } = params("qq-onebot");
  repo.createMessage({
    channelId: contact.channelId, contactId: contact.id, externalMsgId: "before-upgrade",
    direction: "inbound", senderName: contact.displayName, msgType: "text", content: "历史合成消息",
    rawMeta: { selfId: "10001" },
  });
  const other = new Peer();
  onebot.handleConnection("qq-onebot", other.socket(), {
    ...req, headers: { ...req.headers, "x-self-id": "20002" },
  });
  assert.equal(other.readyState, WebSocket.CLOSED);
  const original = new Peer();
  onebot.handleConnection("qq-onebot", original.socket(), req);
  assert.equal(repo.getChannelById("qq-onebot")!.config.selfId, "10001");
});
