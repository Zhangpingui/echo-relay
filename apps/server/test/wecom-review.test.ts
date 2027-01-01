import assert from "node:assert/strict";
import { once } from "node:events";
import { it, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import type { BridgeLiveWeComContact, ServerWeComReviewFrame } from "@echo-relay/shared";
import type WebSocket from "ws";
import { NativeAxWeComTransport, WeComLocalBridge } from "../../../bridges/wecom-local-bridge/src/index.js";
import { SyntheticAx, bubble, chat } from "../../../bridges/wecom-local-bridge/test/synthetic-ax.js";
import { buildServer } from "../src/app.js";
import { deferCleanup } from "./cleanup.js";

const base = "/api/v1/channels/wecom-local";
const identity = { externalId: "ax2_review", displayName: "合成甲", disambiguationHint: "研发组" };
const selected: BridgeLiveWeComContact = {
  external_id: "ax2_review",
  display_name: "合成甲",
  disambiguation_hint: "研发组",
  chat_type: "direct",
  selected: true,
  unread_count: 0,
};
const latest = { kind: "latest", externalId: "ax2_review" };
const acknowledge = { kind: "acknowledge", reviewId: "1".repeat(64) };
const health = {
  status: "observing",
  pendingReads: 0,
  pendingAck: 0,
  ownerMode: "standalone",
  continuity: {
    phase: "review",
    reason: "window_gap",
    pendingHints: 0,
    offscreen: 0,
    unresolved: 1,
    visible: 1,
    since: null,
    lastVerifiedAt: null,
    reviewId: acknowledge.reviewId,
  },
};

async function transmit(socket: WebSocket, frame: object) {
  const ack = once(socket, "message", { signal: AbortSignal.timeout(1500) });
  socket.send(JSON.stringify(frame));
  return JSON.parse(String((await ack)[0]));
}

async function fixture(t: TestContext, timeout = 1000) {
  const s = await buildServer({
    dbPath: ":memory:",
    seedDemoData: false,
    debounceMs: 0,
    bridgeToken: "review-test",
    bridgeSendTimeoutMs: timeout,
    l1BufferMsOverride: 60_000,
    wecomArchiveDbPath: "/dev/null/missing",
    wecomBinPath: "/dev/null/missing",
    orchestratorOptions: {
      drafter: async () => ({
        executionPath: "workflow",
        toolTrace: [],
        draftCandidates: ["收到"],
        confidence: 0.99,
        uncertaintyReason: "",
        citations: [],
        maxTurnsExceeded: false,
      }),
    },
  });
  deferCleanup(t, () => s.close());
  await s.app.ready();
  // injectWS uses two PassThrough streams. Terminate the server endpoint
  // explicitly so its close event does not wait for a TCP close handshake.
  deferCleanup(t, () => {
    for (const peer of s.app.websocketServer.clients) peer.terminate();
  });
  const state = {
    contacts: [{ ...selected }],
    available: true,
    respond: true,
    refreshes: 0,
    commands: [] as ServerWeComReviewFrame[],
    sends: 0,
  };
  const heartbeat = (ws: WebSocket, value: object) =>
    transmit(ws, { type: "bridge.heartbeat", ts: new Date().toISOString(), stats: { ax_health: value } });
  async function connect(channel = "wecom-local", handshake = true, guarded = true) {
    const ws = await s.app.injectWS("/ws/bridge/" + channel, {
      headers: { authorization: "Bearer review-test" },
    });
    deferCleanup(t, () => ws.terminate());
    if (!handshake) return ws;
    const hello = await transmit(ws, {
      type: "bridge.hello",
      protocol_version: "1.0",
      bridge_name: "synthetic-review",
      platform: "wecom",
      capabilities: {
        ax_guard: guarded,
        send_text: false,
        dry_run: true,
        fetch_history: false,
        supports_disambiguation: true,
      },
    });
    assert.equal(hello.ok, true);
    assert.equal((await heartbeat(ws, health)).ok, true);
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === "contacts.list") {
        if (frame.refresh) state.refreshes++;
        ws.send(
          JSON.stringify({
            type: "contacts.snapshot",
            command_id: frame.command_id,
            ok: state.available,
            contacts: state.available ? state.contacts : [],
            error_code: state.available ? null : "AX_WINDOW_MINIMIZED",
          }),
        );
      } else if (frame.type === "wecom.review") {
        state.commands.push(frame);
        if (state.respond)
          ws.send(
            JSON.stringify({
              type: "wecom.review.result",
              command_id: frame.command_id,
              ok: true,
            }),
          );
      } else if (frame.type === "message.send") state.sends++;
    });
    return ws;
  }
  const list = () => s.app.inject({ method: "GET", url: base + "/live-chats" });
  const bind = (payload: object = {}) =>
    s.app.inject({
      method: "POST",
      url: base + "/bind",
      payload: { ...identity, ...payload },
    });
  const review = (payload: object) => s.app.inject({ method: "POST", url: base + "/review", payload });
  async function hold(ws: WebSocket, payload: object = acknowledge) {
    state.respond = false;
    const seen = Promise.withResolvers<ServerWeComReviewFrame>();
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === "wecom.review") seen.resolve(frame);
    });
    const response = review(payload).then((r) => r);
    const command = await Promise.race([seen.promise, response.then(() => undefined)]);
    assert.ok(command, "expected a review command before the HTTP response");
    return { command, response };
  }
  const start = async () => {
    const ws = await connect();
    await list();
    const bound = await bind({ replyMode: "auto", autoWhitelist: true });
    assert.equal(bound.statusCode, 200, bound.body);
    return ws;
  };
  return { ...s, state, list, bind, review, start, connect, heartbeat, hold };
}

it("continuity-aware bind rejects a stale picker after a duplicate, minimized window or changed process", async (t) => {
  const s = await fixture(t);
  const ws = await s.connect();
  for (const contacts of [
    [selected, { ...selected, external_id: "ax2_copy", disambiguation_hint: "另一组" }],
    [{ ...selected, external_id: "ax2_restarted" }],
    [{ ...selected, chat_type: "group" as const }],
    [],
  ]) {
    s.state.contacts = [selected];
    s.state.available = true;
    await s.list();
    s.state.contacts = contacts;
    s.state.available = contacts.length > 0;
    const result = await s.bind({ replyMode: "auto", autoWhitelist: true });
    assert.equal(result.statusCode, 409, result.body);
    assert.deepEqual(s.repo.listContacts("wecom-local"), []);
  }
  s.state.available = true;
  s.state.contacts = [selected];
  await s.list();
  const { continuity, ...oldHealth } = health;
  await s.heartbeat(ws, oldHealth);
  s.state.contacts = [];
  assert.equal((await s.bind()).statusCode, 409);
});

it("latest requires a live unique selected direct chat and an explicit current profile", async (t) => {
  const s = await fixture(t);
  await s.connect();
  await s.list();
  assert.equal((await s.review(latest)).statusCode, 409);
  const captured = s.repo.upsertContact({ channelId: "wecom-local", ...identity });
  assert.equal((await s.review(latest)).statusCode, 409);
  assert.equal((await s.bind()).statusCode, 200);
  for (const contacts of [
    [{ ...selected, selected: false }],
    [{ ...selected, chat_type: "group" as const }],
    [{ ...selected, disambiguation_hint: "其他部门" }],
    [{ ...selected, display_name: "陌生人" }],
    [selected, { ...selected, external_id: "ax2_b", display_name: "合成乙" }],
    [selected, { ...selected, external_id: "ax2_b", selected: false }],
    [],
  ]) {
    s.state.contacts = contacts;
    const result = await s.review(latest);
    assert.equal(result.statusCode, 409, result.body);
  }
  assert.equal(s.state.commands.length, 0);
  s.state.contacts = [selected];
  const before = s.state.refreshes;
  const ok = await s.review(latest);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), { ok: true });
  assert.equal(s.state.refreshes, before + 1);
  assert.deepEqual(
    s.state.commands.map((c) => c.request),
    [latest],
  );
  assert.deepEqual(s.repo.listMessages(), []);
  assert.deepEqual(s.repo.listPendingActions(), []);
  assert.equal(s.state.sends, 0);
  s.state.contacts = [{ ...selected, external_id: "ax2_new" }];
  assert.equal(
    (
      await s.bind({
        externalId: "ax2_new",
        rebindFromContactId: captured.id,
        confirmIdentity: true,
      })
    ).statusCode,
    200,
  );
  s.state.contacts = [selected];
  assert.equal((await s.review(latest)).statusCode, 409);
  assert.equal(s.state.commands.length, 1);
});

it("acknowledgement forwards only the displayed alert revision, leaving grants, queue and history intact", async (t) => {
  const s = await fixture(t);
  await s.start();
  const before = s.repo.listContacts("wecom-local");
  for (const request of [
    { ...latest, text: "禁止发送" },
    { ...acknowledge, autoWhitelist: true },
    { kind: "latest", externalId: "合成甲" },
    { kind: "acknowledge" },
    { kind: "send" },
  ])
    assert.equal((await s.review(request)).statusCode, 400);
  assert.equal((await s.review({ ...acknowledge, reviewId: "2".repeat(64) })).statusCode, 409);
  const count = s.state.refreshes;
  assert.deepEqual((await s.review(acknowledge)).json(), { ok: true });
  assert.deepEqual(
    s.state.commands.map((c) => c.request),
    [acknowledge],
  );
  assert.equal(s.state.refreshes, count);
  assert.deepEqual(s.repo.listContacts("wecom-local"), before);
  assert.deepEqual(s.repo.listMessages(), []);
  assert.deepEqual(s.repo.listQueuedDraftMessages(), []);
  assert.equal(s.state.sends, 0);
});

async function loopback(t: TestContext) {
  const s = await fixture(t, 2000);
  const url = await s.app.listen({ host: "127.0.0.1", port: 0 });
  const ax = new SyntheticAx();
  ax.chats = [chat(identity.displayName, 0, true, identity.disambiguationHint)];
  const transport = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    dryRun: false,
    ownerMode: () => "standalone",
    execRunner: async (args, ms, stdin) => {
      if (args[0] === "status") return { ok: true, running: true, ax_trusted: true, window_minimized: false };
      const response = await ax.runner(args, ms, stdin);
      if (args[0] === "chats" && args.includes("--watch")) response.anchor_state = "ready";
      return response;
    },
  });
  deferCleanup(t, () => transport.close());
  const bridge = new WeComLocalBridge({
    transport,
    bridgeToken: "review-test",
    serverUrl: url.replace("http:", "ws:") + "/ws/bridge/wecom-local",
  });
  deferCleanup(t, () => bridge.disconnect());
  async function until(ready: () => boolean) {
    const deadline = Date.now() + 2000;
    while (!ready()) {
      assert.ok(Date.now() < deadline, "timed out waiting for the synthetic loopback");
      await pause(5);
    }
  }
  await bridge.connect();
  const { externalId } = (await s.list()).json().chats[0];
  const bound = await s.bind({ externalId, replyMode: "auto", autoWhitelist: true });
  assert.equal(bound.statusCode, 200, bound.body);
  assert.equal((await s.list()).json().chats[0].hasMessages, false);
  return { s, bridge, ax, transport, externalId, until };
}

it("loopback review queues one synthetic bubble for approval and acknowledges only the gap", async (t) => {
  const { s, bridge, ax, transport, externalId, until } = await loopback(t);
  assert.deepEqual((await s.review({ kind: "latest", externalId })).json(), { ok: true });
  await until(() => s.repo.listPendingActions().length > 0 && transport.pendingInbound().length === 0);
  const [action] = s.repo.listPendingActions();
  assert.equal(action.status, "pending");
  assert.equal(action.riskLevel, "L2");
  assert.ok(action.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
  const beforeAcknowledgement = s.repo.getPendingActionById(action.id, false);
  assert.equal((await s.list()).json().chats[0].hasMessages, true);
  const duplicate = await s.review({ kind: "latest", externalId });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().errorCode, "AX_REVIEW_EXISTS");
  ax.messages = [bubble("不连续的合成会话")];
  ax.chats[0].preview = "不连续的合成会话";
  await bridge.pollOnce();
  await until(() => !!s.bridgeGateway.getAxHealth()?.continuity?.reviewId);
  const reviewId = s.bridgeGateway.getAxHealth()?.continuity?.reviewId;
  assert.deepEqual((await s.review({ kind: "acknowledge", reviewId })).json(), { ok: true });
  await until(() => s.bridgeGateway.getAxHealth()?.continuity?.unresolved === 0);
  assert.deepEqual(
    s.repo.listPendingActions().map((a) => a.id),
    [action.id],
  );
  assert.deepEqual(s.repo.getPendingActionById(action.id, false), beforeAcknowledgement);
  assert.deepEqual(
    s.repo.listMessages().map((m) => m.content),
    ["旧"],
  );
  assert.deepEqual(ax.writes, []);
});

it("loopback reconnect confirms an outstanding AX event once and cannot resume its previous timer", async (t) => {
  const { s, bridge, ax, transport, until } = await loopback(t);
  assert.equal(await bridge.pollOnce(), 0);
  ax.arrive("合成未确认事件");
  const confirm = transport.confirmInbound.bind(transport);
  transport.confirmInbound = () => {
    throw new Error("synthetic ACK lost before outbox deletion");
  };
  assert.equal(await bridge.pollOnce(), 0);
  const [old] = s.repo.listBufferingActions();
  assert.ok(old);
  assert.equal(transport.pendingInbound()[0].external_msg_id, old.triggerExternalMsgId);
  await bridge.disconnect();
  await until(() => s.repo.getChannelById("wecom-local")?.status === "offline");
  assert.equal(s.repo.getPendingActionById(old.id)?.status, "pending");
  transport.confirmInbound = confirm;
  await bridge.connect();
  assert.equal(await bridge.pollOnce(), 1);
  await s.orchestrator.autoSendBufferedAction(old.id);
  assert.equal(transport.pendingInbound().length, 0);
  assert.equal(s.repo.listMessages().length, 1);
  assert.deepEqual(
    s.repo.listPendingActions().map((a) => a.id),
    [old.id],
  );
  const reviewed = s.repo.getPendingActionById(old.id)!;
  assert.equal(reviewed.status, "pending");
  assert.equal(reviewed.riskLevel, "L2");
  assert.equal(reviewed.policyHits.filter((hit) => hit.code === "WECOM_RECOVERED").length, 1);
  assert.deepEqual(ax.writes, []);
});

it("loopback first capture after a short WS gap treats an already-read bubble as manual", async (t) => {
  const { s, bridge, ax, transport, until } = await loopback(t);
  assert.equal(await bridge.pollOnce(), 0);
  await bridge.disconnect();
  await until(() => s.repo.getChannelById("wecom-local")?.status === "offline");
  ax.arrive("断线时手机已读");
  ax.chats[0].unread_count = 0;
  await bridge.connect();
  assert.equal(await bridge.pollOnce(), 1);
  assert.equal(transport.pendingInbound().length, 0);
  assert.deepEqual(
    s.repo.listMessages().map((m) => [m.content, m.rawMeta.wecom_recovered]),
    [["断线时手机已读", true]],
  );
  const [action] = s.repo.listPendingActions();
  assert.equal(action.status, "pending");
  assert.equal(action.riskLevel, "L2");
  assert.ok(action.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
  ax.arrive("新的实时来信");
  assert.equal(await bridge.pollOnce(), 1);
  assert.deepEqual(
    s.repo.listBufferingActions().map((a) => a.triggerSummary),
    ["新的实时来信"],
  );
  assert.deepEqual(ax.writes, []);
});

it("unavailable, unguarded and unhandshaken peers cannot process a review", async (t) => {
  const s = await fixture(t);
  assert.equal((await s.review(acknowledge)).statusCode, 409);
  await s.connect("wecom-local", false);
  assert.equal((await s.review(acknowledge)).statusCode, 409);
  await s.connect("wecom-local", true, false);
  assert.equal((await s.review(acknowledge)).statusCode, 409);
  assert.equal(s.state.commands.length, 0);
});

it("review results require the original socket, current command and a consistent receipt", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  const other = await s.connect("synthetic-other");
  const { command, response } = await s.hold(ws);
  const result = { type: "wecom.review.result", command_id: command.command_id, ok: true };
  assert.equal((await transmit(other, result)).ok, false);
  assert.equal((await transmit(ws, { ...result, command_id: "different" })).ok, false);
  assert.equal((await transmit(ws, { ...result, error_code: "AX_UNAVAILABLE" })).ok, false);
  assert.equal((await transmit(ws, result)).ok, true);
  assert.deepEqual((await response).json(), { ok: true });
  assert.equal((await transmit(ws, result)).ok, false);
});

it("late results after timeout or connection replacement cannot complete the request", async (t) => {
  const s = await fixture(t, 120);
  const ws = await s.start();
  const first = await s.hold(ws);
  const expired = await first.response;
  assert.equal(expired.statusCode, 409);
  assert.equal(expired.json().errorCode, "BRIDGE_TIMEOUT");
  assert.equal(
    (
      await transmit(ws, {
        type: "wecom.review.result",
        command_id: first.command.command_id,
        ok: true,
      })
    ).ok,
    false,
  );
  const second = await s.hold(ws);
  const replacement = await s.connect();
  const lost = await second.response;
  assert.equal(lost.statusCode, 409);
  assert.equal(lost.json().errorCode, "BRIDGE_DISCONNECTED");
  assert.equal(
    (
      await transmit(replacement, {
        type: "wecom.review.result",
        command_id: second.command.command_id,
        ok: true,
      })
    ).ok,
    false,
  );
  const third = await s.hold(replacement);
  for (const peer of s.app.websocketServer.clients) peer.terminate();
  assert.equal((await third.response).json().errorCode, "BRIDGE_DISCONNECTED");
});

it("review refusal returns a controlled error and never leaks a native string", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  for (const error_code of ["AX_REVIEW_STALE", "私有内容"]) {
    const { command, response } = await s.hold(ws);
    await transmit(ws, {
      type: "wecom.review.result",
      command_id: command.command_id,
      ok: false,
      error_code,
    });
    const result = await response;
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().errorCode, error_code === "AX_REVIEW_STALE" ? error_code : "AX_UNAVAILABLE");
    assert.doesNotMatch(result.body, /私有内容/);
  }
});

it("a successful review receipt protects the first event if it follows the receipt without a marker", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  assert.equal((await s.review(latest)).statusCode, 200);
  assert.deepEqual(s.repo.listMessages(), []);
  const incoming = (seq: number) =>
    transmit(ws, {
      type: "message.received",
      event_id: "evt_axm_review_" + seq,
      external_msg_id: "axm_review_" + seq,
      contact: {
        external_id: selected.external_id,
        display_name: selected.display_name,
        disambiguation_hint: selected.disambiguation_hint,
      },
      direction: "inbound",
      sender_name: selected.display_name,
      msg_type: "text",
      content: "合成来信",
      timestamp: new Date().toISOString(),
      meta: { source: "wecom_native_ax" },
    });
  assert.equal((await incoming(1)).ok, true);
  const [action] = s.repo.listPendingActions();
  assert.equal(action.status, "pending");
  assert.ok(action.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
  assert.equal((await incoming(2)).ok, true);
  assert.deepEqual(
    s.repo.listBufferingActions().map((a) => a.triggerExternalMsgId),
    ["axm_review_2"],
  );
  assert.equal(s.state.sends, 0);
});

it("only one review command may wait for a first inbound, including after bridge acceptance", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  const { command, response } = await s.hold(ws, latest);
  s.state.respond = true;
  assert.equal((await s.review(latest)).json().errorCode, "AX_REVIEW_EXISTS");
  await transmit(ws, { type: "wecom.review.result", command_id: command.command_id, ok: true });
  assert.equal((await response).statusCode, 200);
  assert.equal((await s.review(latest)).json().errorCode, "AX_REVIEW_EXISTS");
  assert.equal(s.state.commands.length, 1);
  assert.deepEqual(s.repo.listMessages(), []);
  assert.deepEqual(s.repo.listPendingActions(), []);
});

it("an explicit refusal releases a review request without changing the contact or history", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  const contact = s.repo.listContacts("wecom-local");
  const { command, response } = await s.hold(ws, latest);
  await transmit(ws, {
    type: "wecom.review.result",
    command_id: command.command_id,
    ok: false,
    error_code: "AX_REVIEW_UNAVAILABLE",
  });
  assert.equal((await response).json().errorCode, "AX_REVIEW_UNAVAILABLE");
  s.state.respond = true;
  assert.equal((await s.review(latest)).statusCode, 200);
  assert.equal(s.state.commands.length, 2);
  assert.deepEqual(s.repo.listContacts("wecom-local"), contact);
  assert.deepEqual(s.repo.listMessages(), []);
  assert.deepEqual(s.repo.listPendingActions(), []);
});

it("a reviewed input requires a real event and is always manual, even if a peer omits the marker", async (t) => {
  const s = await fixture(t);
  const ws = await s.start();
  assert.equal((await s.list()).json().chats[0].hasMessages, false);
  const { command, response } = await s.hold(ws, latest);
  assert.deepEqual(s.repo.listMessages(), []);
  const inbound = {
    type: "message.received",
    event_id: "evt_axm_review_1",
    external_msg_id: "axm_review_1",
    contact: {
      external_id: selected.external_id,
      display_name: selected.display_name,
      disambiguation_hint: selected.disambiguation_hint,
    },
    direction: "inbound",
    sender_name: selected.display_name,
    msg_type: "text",
    content: "合成来信",
    timestamp: new Date().toISOString(),
    meta: { source: "wecom_native_ax" },
  };
  assert.equal((await transmit(ws, inbound)).ok, true);
  await transmit(ws, { type: "wecom.review.result", command_id: command.command_id, ok: true });
  assert.equal((await response).statusCode, 200);
  assert.equal((await transmit(ws, inbound)).ok, true);
  assert.equal(s.repo.listMessages().length, 1);
  assert.equal((await s.list()).json().chats[0].hasMessages, true);
  s.state.contacts = [{ ...selected, selected: false }];
  assert.equal("hasMessages" in (await s.list()).json().chats[0], false);
  s.state.contacts = [selected];
  const [action] = s.repo.listPendingActions();
  assert.equal(action.status, "pending");
  assert.ok(action.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
  assert.equal((await s.review(latest)).json().errorCode, "AX_REVIEW_EXISTS");
  assert.equal(s.state.commands.length, 1);
  assert.equal(s.state.sends, 0);
});
