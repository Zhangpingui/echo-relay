#!/usr/bin/env node
// Exercise the compiled product over its public interfaces. Use no operator
// environment, account, provider, database, desktop bridge or production port.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";

const root = resolve(import.meta.dirname, "..");
const local = "127.0.0.1";
const key = () => randomBytes(24).toString("hex");
const admin = key();
const peerToken = key();
const dir = await mkdtemp(join(tmpdir(), "echorelay-smoke-"));
let launcher, peer, model, exited, conflict;
const reservations = [createServer(), createServer()];
const stream = new AbortController();
const webLogs = [];

async function listen(server, port = 0) {
  server.listen(port, local);
  await once(server, "listening");
  return server.address().port;
}

async function until(label, get, timeout = 15000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    if (launcher?.exitCode != null) throw new Error("Launcher exited during " + label);
    const value = await get();
    if (value) return value;
    await wait(80);
  }
  throw new Error("Timeout waiting for " + label);
}

async function exercise() {
  let completions = 0;
  model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    if (req.url !== "/v1/chat/completions" || body.model !== "fixture" || !Array.isArray(body.messages)) {
      res.writeHead(400).end();
      return;
    }
    completions++;
    const content = JSON.stringify({
      draftCandidates: ["收到，谢谢。"], confidence: 0.98, citations: [],
      uncertaintyReason: "", detectedNegativeEmotion: false,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ model: "fixture", choices: [
      { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
    ] }));
  });
  const modelPort = await listen(model);
  const [apiPort, webPort] = await Promise.all(reservations.map((s) => listen(s)));
  const api = "http://" + local + ":" + apiPort;
  const base = api + "/api/v1";
  const web = "http://" + local + ":" + webPort;
  const headers = { Authorization: "Bearer " + admin, Origin: web };
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG)$/i.test(key))),
    HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir, NEXT_TELEMETRY_DISABLED: "1",
    HOST: local, PORT: String(apiPort), WEB_HOST: local, WEB_PORT: String(webPort),
    ECHORELAY_DB_PATH: join(dir, "test.db"), ECHORELAY_SKIP_DOTENV: "true",
    ECHORELAY_SEED_DEMO: "false", ECHORELAY_ADMIN_TOKEN: admin, ECHORELAY_ONEBOT_TOKEN: peerToken,
  };
  const start = () => fork(join(root, "scripts/start-prod.mjs"), [], {
    env, cwd: root, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
  });
  conflict = start();
  let reason = "";
  conflict.stderr.on("data", (chunk) => { reason += chunk; });
  const [status] = await once(conflict, "close", { signal: AbortSignal.timeout(10000) });
  assert.equal(status, 1, "occupied ports must prevent startup");
  assert.match(reason, /EADDRINUSE/);
  await Promise.all(reservations.map((s) => new Promise((resolve) => s.close(resolve))));
  launcher = start();
  exited = once(launcher, "exit");
  for (const pipe of [launcher.stdout, launcher.stderr]) {
    pipe.on("data", (data) => {
      webLogs.push(data.toString());
      if (webLogs.length > 14) webLogs.shift();
    });
  }
  const request = async (method, path, body, expected = 200) => {
    const response = await fetch(base + path, {
      method, headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    assert.equal(response.status, expected, method + " " + path + ": " + (data.error || response.status));
    return data;
  };
  const get = (path) => request("GET", path);
  const post = (path, data, code) => request("POST", path, data, code);
  const patch = (path, data) => request("PATCH", path, data);
  const ready = async (url) => {
    try { return (await fetch(url, { signal: AbortSignal.timeout(2500) })).ok; }
    catch { return false; }
  };
  await until("Web and API startup", async () => (await ready(base + "/health")) && (await ready(web)), 45000);
  assert.equal((await get("/health")).authRequired, true);
  assert.equal((await fetch(base + "/contacts")).status, 401);
  assert.deepEqual((await get("/contacts")).contacts, []);
  for (const path of ["/", "/overlay"]) {
    const html = await (await fetch(web + path)).text();
    assert(html.includes('name="echorelay-api" content="' + api + '"'), "runtime API origin missing in " + path);
    assert(!html.includes(admin) && !html.includes(peerToken));
  }
  const sse = await fetch(base + "/events/stream", { headers, signal: stream.signal });
  assert.equal(sse.status, 200);
  assert.equal(sse.headers.get("access-control-allow-origin"), web);
  let events = "";
  const watch = (async () => {
    try {
      for await (const data of sse.body.pipeThrough(new TextDecoderStream())) events += data;
    } catch (err) {
      if (!stream.signal.aborted) events += String(err);
    }
  })();
  await until("SSE heartbeat", () => events.includes('"type":"heartbeat"'));
  console.log("PASS startup, occupied ports, dynamic Web origin, overlay, API auth, SSE heartbeat");

  const settings = (await patch("/settings", { debounceMs: 0, l1BufferSeconds: 1 })).settings;
  const quick = await post("/quick-draft", { incomingText: "你好" });
  assert.equal(quick.resolvedProfileId, "default");
  assert(quick.draftCandidates[0]);
  assert.deepEqual((await get("/contacts")).contacts, []);
  const profile = { channelId: "sim-work", externalId: "smoke-a", displayName: "演练甲", replyMode: "auto", autoWhitelist: true };
  const { contact } = await post("/contacts", profile, 201);
  const inject = (externalMsgId, content = "你好") => post("/simulator/inject", {
    externalMsgId, content, channelId: contact.channelId, contactExternalId: contact.externalId,
    contactName: contact.displayName,
  });
  const actionPath = (action) => "/actions/" + action.id;
  const approval = (action, payload, code) => post(actionPath(action) + "/approve", payload, code);
  const state = async (action, status) => until(status, async () => {
    const current = (await get(actionPath(action))).action;
    return current.status === status && current;
  });
  const messages = async (id) => (await get("/messages?contactId=" + encodeURIComponent(id))).messages;
  const sent = async (id) => (await messages(id)).filter((m) => m.direction === "outbound");
  const first = (await inject("event-1")).action;
  assert.equal(first.riskLevel, "L1");
  assert.equal(first.status, "buffering");
  assert.equal((await inject("event-1")).deduplicated, true);
  const auto = await state(first, "auto_sent");
  assert.match(auto.externalSentId, /^sim_sent_/);
  assert.equal((await sent(contact.id)).length, 1);
  assert.match((await sent(contact.id))[0].content, /^【AI助手代回】/);
  await until("SSE delivery update", () => events.includes('"status":"auto_sent"') && events.includes(first.id));
  console.log("PASS zero-key quick draft, white-listed auto-reply, disclosure, replay deduplication, SSE delivery");

  const buffered = (await inject("event-2")).action;
  assert.equal(buffered.status, "buffering");
  assert.equal((await post(actionPath(buffered) + "/cancel-buffer", {})).action.status, "pending");
  const polish = await post(actionPath(buffered) + "/polish", { currentText: buffered.selectedDraft, preset: "polite" });
  assert(polish.polishedText);
  const edit = { finalText: "收到，我先核对安排。", polishTag: "manual_edit" };
  const confirmed = await approval(buffered, edit);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.action.status, "approved");
  assert(confirmed.outboundMessage.content.endsWith(edit.finalText));
  await approval(buffered, edit, 409);
  const high = (await inject("event-3", "能否先垫付 3000 元？")).action;
  assert.equal(high.riskLevel, "L3");
  assert.equal((await approval(high, edit, 400)).errorCode, "L3_CONFIRMATION_REQUIRED");
  assert.equal((await post(actionPath(high) + "/reject", {})).action.status, "rejected");
  const held = (await inject("event-4")).action;
  assert.equal(held.status, "buffering");
  await post("/system/kill-switch", { enabled: true });
  await post("/system/kill-switch", { enabled: false });
  await wait(1150);
  assert.equal((await get(actionPath(held))).action.status, "pending");
  assert.equal((await sent(contact.id)).length, 2);
  console.log("PASS cancel countdown, polish, edited approval, duplicate approval refusal, high-risk rejection, pause/resume");

  // An actual local reverse WebSocket peer exercises the same adapter as a
  // deployed OneBot client. No real messaging account is contacted.
  const wire = [];
  peer = new WebSocket("ws://" + local + ":" + apiPort + "/ws/onebot/qq-onebot", {
    headers: { Authorization: "Bearer " + peerToken, "X-Self-ID": "10001" },
    handshakeTimeout: 5000,
  });
  peer.on("message", (raw) => {
    const frame = JSON.parse(String(raw));
    wire.push(frame);
    if (wire.length > 2) {
      peer.close(); // after request, before ACK
      return;
    }
    peer.send(JSON.stringify({
      echo: frame.echo, status: "ok", retcode: 0, data: { message_id: 40000 + wire.length },
    }));
  });
  await once(peer, "open");
  const publish = (id) => peer.send(JSON.stringify({
    post_type: "message", message_type: "private", self_id: 10001, user_id: 20002,
    message_id: id, message: "你好", sender: { nickname: "协议演练" },
  }));
  const actionFor = (id) => until("OneBot event " + id, async () =>
    (await get("/actions?channelId=qq-onebot")).actions.find((a) => a.triggerExternalMsgId === String(id)));
  const qq = (await post("/contacts", {
    ...profile, channelId: "qq-onebot", externalId: "20002", displayName: "协议演练",
  }, 201)).contact;
  publish(30001);
  const mock = await actionFor(30001);
  assert.equal(mock.status, "pending");
  assert.equal(wire.length, 0, "mock drafts on a live transport must wait for approval");
  assert.equal((await approval(mock, edit)).action.externalSentId, "40001");
  assert.equal(wire[0].action, "send_private_msg");
  assert.equal(String(wire[0].params.user_id), "20002");
  assert.equal(wire[0].params.auto_escape, true);
  assert(wire[0].params.message.endsWith(edit.finalText));
  assert.match(wire[0].params.message, /^【AI助手代回】/);

  await patch("/settings", { llmProfiles: [...settings.llmProfiles, {
    id: "local-fixture", name: "Loopback fixture", provider: "ollama",
    baseUrl: "http://" + local + ":" + modelPort + "/v1",
    fastModel: "fixture", strongModel: "fixture", allowedDomains: ["personal"],
  }] });
  await patch("/channels/qq-onebot", { llmProfileId: "local-fixture" });
  publish(30002);
  publish(30002);
  const second = await actionFor(30002);
  assert.equal(second.riskLevel, "L1", second.uncertaintyReason);
  assert.equal((await state(second, "auto_sent")).externalSentId, "40002");
  assert(wire[1].params.message.endsWith("收到，谢谢。"));
  assert.equal((await sent(qq.id)).length, 2);
  assert(completions > 0);
  console.log("PASS OneBot reverse WebSocket, mock held for approval, local model HTTP, auto-send and verified ACK");

  publish(30003);
  const last = await actionFor(30003);
  const unresolved = await state(last, "failed");
  assert(unresolved.policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN"));
  assert.equal(unresolved.externalSentId, null);
  await approval(unresolved, edit, 409);
  assert.equal(wire.length, 3);
  assert.equal((await sent(qq.id)).length, 2, "an unacknowledged send cannot be declared delivered");
  assert(!events.includes(admin) && !events.includes(peerToken));
  stream.abort();
  await watch;
  console.log("PASS disconnected before ACK, unresolved outcome retained, no resend or false delivery");
}

try {
  await exercise();
} catch (error) {
  console.error(webLogs.join("").replaceAll(admin, "[redacted]").replaceAll(peerToken, "[redacted]"));
  throw error;
} finally {
  stream.abort();
  if (conflict?.connected) conflict.disconnect();
  for (const server of reservations) {
    if (server.listening) server.close();
  }
  peer?.terminate();
  model?.closeAllConnections();
  model?.close();
  if (launcher?.connected) launcher.disconnect();
  if (exited) {
    const [code] = await exited;
    if (code !== 0) process.exitCode = 1;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}
