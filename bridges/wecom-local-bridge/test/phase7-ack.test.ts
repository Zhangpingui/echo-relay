import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { WebSocketServer } from "ws";
import { createHash } from "node:crypto";
import {
  axRequestMaterial,
  type ServerMessageSendFrame,
  type BridgeMessageReceivedFrame,
} from "@echo-relay/shared";
import { WeComLocalBridge, type WeComTransport } from "../src/index.js";

const frame: BridgeMessageReceivedFrame = {
  type: "message.received",
  event_id: "evt-A",
  external_msg_id: "msg-A",
  direction: "inbound",
  contact: { external_id: "ax2_fixture", display_name: "小甲", disambiguation_hint: "一组" },
  chat_type: "direct",
  msg_type: "text",
  content: "收到",
  timestamp: new Date().toISOString(),
  sender_name: "小甲",
  meta: { source: "wecom_native_ax" },
};

async function fixture(
  negotiate: boolean,
  replies: string[],
  run: (ctx: {
    bridge: WeComLocalBridge;
    transport: WeComTransport;
    received: string[];
    cleared: string[];
    polls: () => number;
    attempts: () => number;
  }) => Promise<void>,
) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const received: string[] = [],
    cleared: string[] = [];
  server.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "bridge.hello") {
        ws.send(
          JSON.stringify({
            type: "server.ack",
            ref_id: "bridge.hello",
            ok: true,
            ...(negotiate && msg.capabilities.ax_guard ? { ax_guard: true } : {}),
          }),
        );
      } else if (msg.type === "message.received") {
        received.push(msg.event_id);
        const reply = replies.shift();
        if (reply === "close") return ws.close();
        if (reply === "timeout") return;
        ws.send(
          JSON.stringify({
            type: "server.ack",
            ref_id: reply === "wrong" ? "other" : msg.event_id,
            ok: reply !== "nack",
          }),
        );
      }
    });
  });
  let count = 0,
    attempts = 0;
  const transport: WeComTransport = {
    axGuard: true,
    isDryRun: false,
    async pollNewMessages() {
      return ++count === 1 ? [frame] : [];
    },
    pendingInbound() {
      return cleared.length ? [] : [frame];
    },
    confirmInbound(id) {
      cleared.push(id);
    },
    async findMatchingContacts() {
      return [];
    },
    async sendText(_target, _text, _mode, guard) {
      attempts++;
      assert(guard && guard.isCurrent());
      assert.equal(guard.triggerExternalMsgId, "msg-A");
      return {
        ok: true,
        externalSentId: "observed",
        deliveryState: "local_visible",
        errorCode: null,
        errorMessage: null,
      };
    },
  };
  const bridge = new WeComLocalBridge({
    transport,
    serverUrl: "ws://127.0.0.1:" + addr.port,
    bridgeToken: "test-only",
    ackTimeoutMs: 200,
  });
  try {
    await bridge.connect();
    await run({ bridge, transport, received, cleared, polls: () => count, attempts: () => attempts });
  } finally {
    await bridge.disconnect();
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

it("TC-707 does not poll or disclose AX messages without a mutually selected capability", async () => {
  await fixture(false, ["ok"], async ({ bridge, received, polls }) => {
    assert.equal(await bridge.pollOnce(), 0);
    assert.equal(polls(), 0);
    assert.deepEqual(received, []);
    await assert.rejects(bridge.forwardInboundMessage(frame));
  });
});

for (const failure of ["nack", "wrong", "timeout", "close"]) {
  it(
    "TC-707 keeps the original event on " + failure + " and clears it exactly once on a positive ACK",
    async () => {
      await fixture(true, [failure, "ok"], async ({ bridge, received, cleared }) => {
        assert.equal(await bridge.pollOnce(), 0);
        assert.deepEqual(cleared, []);
        if (failure === "close") await bridge.connect();
        assert.equal(await bridge.pollOnce(), 1);
        assert.deepEqual(received, ["evt-A", "evt-A"]);
        assert.deepEqual(cleared, ["evt-A"]);
        assert.equal(await bridge.pollOnce(), 0);
      });
    },
  );
}

it("TC-709 an unnegotiated guarded command must not reach the UI transport", async () => {
  let touched = false;
  const bridge = new WeComLocalBridge({
    transport: {
      axGuard: true,
      isDryRun: false,
      async findMatchingContacts() {
        touched = true;
        return [];
      },
      async sendText() {
        touched = true;
        return { ok: true, externalSentId: "bad", errorCode: null, errorMessage: null };
      },
    },
  });
  const result = await bridge.handleSendCommand({
    type: "message.send",
    command_id: "cmd",
    idempotency_key: "action",
    target: frame.contact,
    text: "收到",
    mode: "human_approved",
  });
  assert.equal(touched, false);
  assert.equal(result.delivery_state, "not_attempted");
  assert.equal(result.ok, false);
});

it("TC-712 checks the guarded payload and deadline before entering the transport", async () => {
  await fixture(true, [], async ({ bridge, attempts }) => {
    const cmd: ServerMessageSendFrame = {
      type: "message.send",
      command_id: "c",
      idempotency_key: "a",
      target: frame.contact,
      text: "收到",
      mode: "human_approved",
      trigger_external_msg_id: "msg-A",
      deadline_ms: Date.now() + 5000,
    };
    cmd.request_digest = createHash("sha256").update(axRequestMaterial(cmd)).digest("hex");
    for (const bad of [
      { text: "改" },
      { deadline_ms: Date.now() - 1 },
      { trigger_external_msg_id: undefined },
      { request_digest: undefined },
      { target: { ...cmd.target, external_id: "x" } },
    ]) {
      assert.equal((await bridge.handleSendCommand({ ...cmd, ...bad })).delivery_state, "not_attempted");
    }
    assert.equal(attempts(), 0);
    const ok = await bridge.handleSendCommand(cmd);
    assert.equal(ok.delivery_state, "local_visible");
    assert.equal(ok.request_digest, cmd.request_digest);
    assert.equal(attempts(), 1);
  });
});

it("guarded receipts never erase contradictory evidence when converting a transport response", async () => {
  await fixture(true, [], async ({ bridge, transport }) => {
    const cmd: ServerMessageSendFrame = {
      type: "message.send", command_id: "c", idempotency_key: "a", target: frame.contact,
      text: "收到", mode: "human_approved", trigger_external_msg_id: "msg-A", deadline_ms: Date.now() + 5000,
    };
    cmd.request_digest = createHash("sha256").update(axRequestMaterial(cmd)).digest("hex");
    const refusal = {
      ok: false, deliveryState: "not_attempted" as const, errorCode: "AX_PREWRITE_HOLD",
      errorMessage: "private fixture", externalSentId: null,
    };
    for (const conflicting of [
      { ...refusal, ok: true },
      { ...refusal, externalSentId: "local-receipt" },
      { ...refusal, deliveryState: "local_visible" as const, ok: true, externalSentId: "local-receipt" },
    ]) {
      transport.sendText = async () => conflicting;
      const receipt = await bridge.handleSendCommand(cmd);
      assert.equal(receipt.delivery_state, "unknown");
      assert.equal(receipt.error_code, "SEND_OUTCOME_UNKNOWN");
      assert.doesNotMatch(JSON.stringify(receipt), /private fixture/);
    }
  });
});
