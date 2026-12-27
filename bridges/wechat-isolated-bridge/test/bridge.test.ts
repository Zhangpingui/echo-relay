import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import type {
  BridgeDeliveryReceiptFrame,
  BridgeMessageReceivedFrame,
  ServerMessageSendFrame,
} from "@echo-relay/shared";
import {
  ISOLATED_READONLY_ERROR_CODE,
  WeChatIsolatedBridge,
} from "../src/index.js";

describe("WeChatIsolatedBridge (FR-31, TC-306)", () => {
  it("unconditionally rejects handleSendCommand with ISOLATED_READONLY_CHANNEL", () => {
    const bridge = new WeChatIsolatedBridge();
    const receipt = bridge.handleSendCommand({
      type: "message.send",
      command_id: "cmd_wx_1",
      idempotency_key: "act_wx_1",
      target: {
        external_id: "wx_user_1",
        display_name: "小明",
        disambiguation_hint: "",
      },
      text: "绝对不能自动发",
      mode: "human_approved",
    });

    assert.equal(receipt.type, "delivery.receipt");
    assert.equal(receipt.ok, false);
    assert.equal(receipt.external_sent_id, null);
    assert.equal(receipt.error_code, ISOLATED_READONLY_ERROR_CODE);
    assert.ok(receipt.error_message?.includes("只读隔离模式"));
    assert.deepEqual(bridge.rejectedSendCommandIds, ["cmd_wx_1"]);
  });

  it("declares send_text=false in hello, forwards inbound messages, and rejects WS message.send", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    let helloFrame: Record<string, unknown> | null = null;
    let receivedInbound: BridgeMessageReceivedFrame | null = null;
    let resolveReceipt!: (r: BridgeDeliveryReceiptFrame) => void;
    const receiptPromise = new Promise<BridgeDeliveryReceiptFrame>((resolve) => {
      resolveReceipt = resolve;
    });

    wss.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (frame.type === "bridge.hello") {
          helloFrame = frame;
          socket.send(JSON.stringify({ type: "server.ack", ref_id: "bridge.hello", ok: true }));
        } else if (frame.type === "message.received") {
          receivedInbound = frame as unknown as BridgeMessageReceivedFrame;
          socket.send(
            JSON.stringify({ type: "server.ack", ref_id: String(frame.event_id), ok: true }),
          );
          // Immediately attempt a server message.send -> bridge must reject it
          const cmd: ServerMessageSendFrame = {
            type: "message.send",
            command_id: "cmd_wx_ws_1",
            idempotency_key: "act_wx_ws_1",
            target: { external_id: "wx_u1", display_name: "小明", disambiguation_hint: "" },
            text: "测试外发拦截",
            mode: "auto_whitelist",
          };
          socket.send(JSON.stringify(cmd));
        } else if (frame.type === "delivery.receipt") {
          resolveReceipt(frame as unknown as BridgeDeliveryReceiptFrame);
        }
      });
    });

    const bridge = new WeChatIsolatedBridge({
      serverUrl: `ws://127.0.0.1:${addr.port}/ws/bridge/wechat-isolated`,
      bridgeToken: "wx-test-token",
      heartbeatIntervalMs: 60_000,
    });

    try {
      await bridge.connect();
      assert.ok(helloFrame);
      assert.equal((helloFrame as Record<string, unknown>).platform, "wechat");
      assert.equal(
        ((helloFrame as Record<string, unknown>).capabilities as Record<string, unknown>).send_text,
        false,
      );

      await bridge.forwardInboundMessage({
        type: "message.received",
        event_id: "evt_wx_1",
        external_msg_id: "msg_wx_1",
        chat_type: "direct",
        contact: { external_id: "wx_u1", display_name: "小明", disambiguation_hint: "" },
        sender_name: "小明",
        msg_type: "text",
        content: "周末吃火锅吗",
        timestamp: new Date().toISOString(),
        meta: {},
      });

      const receipt = await receiptPromise;
      assert.ok(receivedInbound);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error_code, ISOLATED_READONLY_ERROR_CODE);
      assert.equal(receipt.command_id, "cmd_wx_ws_1");
    } finally {
      await bridge.disconnect();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
