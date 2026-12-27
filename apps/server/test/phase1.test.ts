import assert from "node:assert/strict";
import { describe, it } from "node:test";
import WebSocket from "ws";
import type {
  BridgeDeliveryReceiptFrame,
  BridgeHelloFrame,
  BridgeMessageReceivedFrame,
  ServerMessageSendFrame,
  ServerSseEvent,
} from "@echo-relay/shared";
import {
  buildFeishuApprovalCard,
  parseFeishuReceiveEvent,
} from "../src/adapters/feishu-ws.js";
import { buildServer } from "../src/app.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number = 3000,
  intervalMs: number = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function nextWsJson(ws: WebSocket, timeoutMs = 2000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS frame")), timeoutMs);
    ws.once("message", (raw) => {
      clearTimeout(timer);
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      resolve(JSON.parse(text) as Record<string, unknown>);
    });
  });
}

describe("Phase 1 · Bridge WS Gateway & Feishu Adapter", () => {
  it("TC-101 ~ TC-106: Bridge WS auth, hello, inbound, delivery receipt, AMBIGUOUS_TARGET, and disconnect isolation", async () => {
    const BRIDGE_TOKEN = "secret-phase1-token";
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      bridgeToken: BRIDGE_TOKEN,
    });
    const sseEvents: ServerSseEvent[] = [];
    const unsubscribe = srv.eventBus.subscribe((ev) => sseEvents.push(ev));

    try {
      await srv.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = srv.app.server.address();
      assert.ok(addr && typeof addr === "object");
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws/bridge/wecom-local`;

      // TC-101: Reject missing or invalid Bearer token with WS close code 1008
      const unauthCloseCode = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(wsUrl);
        badWs.once("close", (code) => resolve(code));
        badWs.once("error", reject);
      });
      assert.equal(unauthCloseCode, 1008);
      assert.equal(srv.repo.getChannelById("wecom-local")?.status, "offline");

      const wrongTokenCloseCode = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(wsUrl, {
          headers: { Authorization: "Bearer wrong-token" },
        });
        badWs.once("close", (code) => resolve(code));
        badWs.once("error", reject);
      });
      assert.equal(wrongTokenCloseCode, 1008);
      assert.equal(srv.repo.getChannelById("wecom-local")?.status, "offline");

      // TC-102: Valid Bearer token + bridge.hello marks channel online and emits channel.updated
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const hello: BridgeHelloFrame = {
        type: "bridge.hello",
        protocol_version: "1.0",
        bridge_name: "wecom-local-ax-bridge",
        platform: "wecom",
        capabilities: {
          send_text: true,
          fetch_history: true,
          supports_disambiguation: true,
          max_rate_per_minute: 10,
        },
      };
      const helloAckPromise = nextWsJson(ws);
      ws.send(JSON.stringify(hello));
      const helloAck = await helloAckPromise;
      assert.equal(helloAck.type, "server.ack");
      assert.equal(helloAck.ok, true);
      assert.equal(srv.repo.getChannelById("wecom-local")?.status, "online");
      assert.ok(
        sseEvents.some(
          (e) =>
            e.type === "channel.updated" &&
            e.payload.id === "wecom-local" &&
            e.payload.status === "online",
        ),
      );

      // TC-103: Bridge sends message.received -> ingested into pipeline, pending_action created + SSE emitted
      const inboundFrame: BridgeMessageReceivedFrame = {
        type: "message.received",
        event_id: "evt_phase1_001",
        external_msg_id: "wc_msg_99812",
        chat_type: "direct",
        contact: {
          external_id: "wecom_zhangsan_rd",
          display_name: "张三",
          disambiguation_hint: "研发部-算法组",
        },
        sender_name: "张三",
        msg_type: "text",
        content: "明早 10 点评审材料发我一份？",
        timestamp: "2026-12-25T01:25:00Z",
        meta: { mentioned_me: false },
      };
      const msgAckPromise = nextWsJson(ws);
      ws.send(JSON.stringify(inboundFrame));
      const msgAck = await msgAckPromise;
      assert.equal(msgAck.type, "server.ack");
      assert.equal(msgAck.ref_id, "evt_phase1_001");
      assert.equal(msgAck.ok, true);

      await waitUntil(
        () => srv.repo.listPendingActions({ channelId: "wecom-local" }).length === 1,
        1500,
      );
      const action1 = srv.repo.listPendingActions({ channelId: "wecom-local" })[0];
      assert.ok(
        sseEvents.some((e) => e.type === "action.created" && e.payload.id === action1.id),
      );

      // TC-104: Approve action -> server dispatches message.send, bridge replies delivery.receipt(ok=true)
      const sendFramePromise = nextWsJson(ws);
      const approvePromise = srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action1.id}/approve`,
        payload: { finalText: "收到，我马上发你链接。" },
      });

      const sendFrame = (await sendFramePromise) as unknown as ServerMessageSendFrame;
      assert.equal(sendFrame.type, "message.send");
      assert.equal(sendFrame.idempotency_key, action1.id);
      assert.equal(sendFrame.target.disambiguation_hint, "研发部-算法组");

      const receiptAckPromise = nextWsJson(ws);
      const receipt: BridgeDeliveryReceiptFrame = {
        type: "delivery.receipt",
        command_id: sendFrame.command_id,
        idempotency_key: sendFrame.idempotency_key,
        ok: true,
        external_sent_id: "wc_sent_4421",
        error_code: null,
        error_message: null,
      };
      ws.send(JSON.stringify(receipt));
      await receiptAckPromise;

      const approveRes = await approvePromise;
      assert.equal(approveRes.statusCode, 200);
      const approveBody = approveRes.json();
      assert.equal(approveBody.ok, true);
      assert.equal(approveBody.action.status, "approved");
      assert.equal(approveBody.action.externalSentId, "wc_sent_4421");
      assert.equal(approveBody.outboundMessage.direction, "outbound");
      assert.ok(approveBody.feedback.id);

      // TC-105: Bridge returns AMBIGUOUS_TARGET -> action marked failed, audit logged, NO retry
      const inbound2: BridgeMessageReceivedFrame = {
        type: "message.received",
        event_id: "evt_phase1_002",
        external_msg_id: "wc_msg_99813",
        chat_type: "direct",
        contact: {
          external_id: "wecom_lisi_dup",
          display_name: "李四",
          disambiguation_hint: "",
        },
        sender_name: "李四",
        msg_type: "text",
        content: "帮我确认下会议室",
        timestamp: "2026-12-25T01:30:00Z",
        meta: {},
      };
      const ack2 = nextWsJson(ws);
      ws.send(JSON.stringify(inbound2));
      await ack2;

      await waitUntil(
        () => srv.repo.listPendingActions({ channelId: "wecom-local" }).length === 2,
        1500,
      );
      const action2 = srv.repo
        .listPendingActions({ channelId: "wecom-local" })
        .find((a) => a.id !== action1.id)!;

      let sendCommandCount = 0;
      const sendFrame2Promise = new Promise<ServerMessageSendFrame>((resolve) => {
        const handler = (raw: WebSocket.RawData) => {
          const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
          if (parsed.type === "message.send") {
            sendCommandCount += 1;
            ws.off("message", handler);
            resolve(parsed as unknown as ServerMessageSendFrame);
          }
        };
        ws.on("message", handler);
      });

      const approve2Promise = srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action2.id}/approve`,
        payload: { finalText: "在三楼 302 会议室。" },
      });

      const sendFrame2 = await sendFrame2Promise;
      const failReceipt: BridgeDeliveryReceiptFrame = {
        type: "delivery.receipt",
        command_id: sendFrame2.command_id,
        idempotency_key: sendFrame2.idempotency_key,
        ok: false,
        external_sent_id: null,
        error_code: "AMBIGUOUS_TARGET",
        error_message: "发现多个重名联系人「李四」",
      };
      ws.send(JSON.stringify(failReceipt));

      const approve2Res = await approve2Promise;
      assert.equal(approve2Res.statusCode, 200);
      assert.equal(approve2Res.json().ok, false);
      assert.equal(approve2Res.json().action.status, "failed");
      assert.equal(sendCommandCount, 1);

      const audits = srv.repo.listAuditLogs({ actionId: action2.id });
      assert.ok(audits.some((a) => a.detail.errorCode === "AMBIGUOUS_TARGET"));

      // TC-106: Disconnect bridge -> channel turns offline, simulator stays 100% healthy
      ws.close();
      await waitUntil(() => srv.repo.getChannelById("wecom-local")?.status === "offline", 1500);

      const simRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          externalMsgId: "sim-after-bridge-down",
          contactExternalId: "u_sim_ok",
          contactName: "模拟器同事",
          content: "Bridge 断开后模拟器正常吗",
        },
      });
      assert.equal(simRes.statusCode, 200);
      assert.ok(simRes.json().action?.id);
    } finally {
      unsubscribe();
      await srv.close();
    }
  });

  it("TC-108: Feishu event normalization handles direct text, group @mention, and drops self-echoes", () => {
    const direct = parseFeishuReceiveEvent(
      {
        schema: "2.0",
        header: { event_id: "fe_1", event_type: "im.message.receive_v1" },
        event: {
          sender: {
            sender_id: { open_id: "ou_user_123" },
            sender_type: "user",
            sender_name: "王经理",
          },
          message: {
            message_id: "om_1001",
            chat_id: "oc_p2p_1",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "明天 10 点开会确认一下" }),
            create_time: String(Date.now()),
          },
        },
      },
      { botOpenId: "ou_bot_999" },
    );
    assert.ok(direct);
    assert.equal(direct.chatType, "direct");
    assert.equal(direct.content, "明天 10 点开会确认一下");
    assert.equal(direct.contactExternalId, "ou_user_123");

    const groupMention = parseFeishuReceiveEvent(
      {
        schema: "2.0",
        header: { event_id: "fe_2", event_type: "im.message.receive_v1" },
        event: {
          sender: {
            sender_id: { open_id: "ou_user_456" },
            sender_type: "user",
            sender_name: "李同学",
          },
          message: {
            message_id: "om_1002",
            chat_id: "oc_group_88",
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "@_user_1 测试环境链接发一下" }),
            mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_999" }, name: "EchoRelay" }],
          },
        },
      },
      { botOpenId: "ou_bot_999" },
    );
    assert.ok(groupMention);
    assert.equal(groupMention.chatType, "group");
    assert.equal(groupMention.meta.mentionedMe, true);
    assert.equal(groupMention.content, "测试环境链接发一下");
    assert.equal(groupMention.contactExternalId, "oc_group_88");

    // SEC-13: Bot/app self-echo MUST be discarded
    const botEchoByType = parseFeishuReceiveEvent({
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_other" }, sender_type: "app" },
        message: {
          message_id: "om_echo_1",
          chat_id: "oc_p2p_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "我是机器人刚发的回复" }),
        },
      },
    });
    assert.equal(botEchoByType, null);

    const botEchoById = parseFeishuReceiveEvent(
      {
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_bot_999" }, sender_type: "user" },
          message: {
            message_id: "om_echo_2",
            chat_id: "oc_p2p_1",
            chat_type: "p2p",
            message_type: "text",
            content: JSON.stringify({ text: "回声测试" }),
          },
        },
      },
      { botOpenId: "ou_bot_999" },
    );
    assert.equal(botEchoById, null);
  });

  it("TC-109 & TC-110: builds L2/L3 Feishu approval cards and processes polish + approve callbacks", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      feishuOptions: { allowOfflineMock: true },
    });
    try {
      // Create an L2 action and an L3 action
      const l2Ingest = await srv.orchestrator.ingestMessage({
        channelId: "feishu-main",
        externalMsgId: "fs-l2-1",
        contactExternalId: "ou_wang",
        contactName: "王经理",
        content: "周四联调预演可以准时开始吗",
      });
      assert.ok(l2Ingest.action);
      assert.equal(l2Ingest.action.riskLevel, "L2");

      const l3Ingest = await srv.orchestrator.ingestMessage({
        channelId: "feishu-main",
        externalMsgId: "fs-l3-1",
        contactExternalId: "ou_chen",
        contactName: "陈总",
        content: "先垫付 5000 元定金签合同",
      });
      assert.ok(l3Ingest.action);
      assert.equal(l3Ingest.action.riskLevel, "L3");

      // TC-109: Verify Feishu approval card structure for L2 and L3
      const l2Card = buildFeishuApprovalCard(l2Ingest.action);
      const l3Card = buildFeishuApprovalCard(l3Ingest.action);
      assert.equal(l2Card.header.template, "orange");
      assert.equal(l3Card.header.template, "red");

      const actionBlock = l2Card.elements.find((el) => el.tag === "action") as {
        actions: Array<{ value: { op: string; actionId: string } }>;
      };
      assert.ok(actionBlock);
      const ops = actionBlock.actions.map((b) => b.value.op);
      assert.deepEqual(ops, ["approve", "polish", "reject"]);

      // TC-110: Card callback URL challenge
      const challengeRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/adapters/feishu/card-action",
        payload: { challenge: "verify-me-123" },
      });
      assert.equal(challengeRes.statusCode, 200);
      assert.equal(challengeRes.json().challenge, "verify-me-123");

      // TC-110: Card callback -> polish
      const polishRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/adapters/feishu/card-action",
        payload: {
          action: {
            value: {
              op: "polish",
              actionId: l2Ingest.action.id,
              preset: "polite",
            },
          },
        },
      });
      assert.equal(polishRes.statusCode, 200);
      const polishBody = polishRes.json();
      assert.equal(polishBody.ok, true);
      assert.equal(polishBody.op, "polish");
      assert.ok(polishBody.polishedText);
      assert.ok(polishBody.card.header);

      // TC-110: Card callback -> approve
      const approveRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/adapters/feishu/card-action",
        payload: {
          action: {
            value: {
              op: "approve",
              actionId: l2Ingest.action.id,
              finalText: polishBody.polishedText,
            },
          },
        },
      });
      assert.equal(approveRes.statusCode, 200);
      const approveBody = approveRes.json();
      assert.equal(approveBody.ok, true);
      assert.equal(approveBody.op, "approve");
      assert.equal(approveBody.action.status, "approved");
      assert.equal(approveBody.card.header.template, "green");
    } finally {
      await srv.close();
    }
  });
});
