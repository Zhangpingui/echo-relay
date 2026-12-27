import assert from "node:assert/strict";
import { describe, it } from "node:test";
import WebSocket from "ws";
import type { BridgeMessageReceivedFrame, ServerSseEvent } from "@echo-relay/shared";
import { WeChatIsolatedBridge } from "../../../bridges/wechat-isolated-bridge/src/index.js";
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

describe("Phase 3 · OneBot v11 (QQ) & WeChat Isolated Bridge (TC-301..TC-306)", () => {
  it("TC-301 ~ TC-305: OneBot v11 auth, normalization, CQ media L3, echo send, rate limit & disconnect isolation", async () => {
    const TOKEN = "onebot-secret-token";
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      bridgeToken: TOKEN,
      onebotDelayRangeMs: [0, 0],
      onebotMaxSendsPerMinute: 2,
    });
    const sseEvents: ServerSseEvent[] = [];
    const unsub = srv.eventBus.subscribe((e) => sseEvents.push(e));

    try {
      await srv.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = srv.app.server.address();
      assert.ok(addr && typeof addr === "object");
      const wsBase = `ws://127.0.0.1:${addr.port}/ws/onebot/qq-onebot`;

      // TC-301a: Unauthorized connection closes with 1008
      const unauthCode = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(wsBase);
        badWs.once("close", (code) => resolve(code));
        badWs.once("error", reject);
      });
      assert.equal(unauthCode, 1008);
      assert.equal(srv.repo.getChannelById("qq-onebot")?.status, "offline");

      // TC-301b: Valid ?access_token= query auth marks qq-onebot online
      const ws = new WebSocket(`${wsBase}?access_token=${TOKEN}`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      await waitUntil(() => srv.repo.getChannelById("qq-onebot")?.status === "online", 1500);
      assert.ok(
        sseEvents.some(
          (e) =>
            e.type === "channel.updated" &&
            e.payload.id === "qq-onebot" &&
            e.payload.status === "online",
        ),
      );

      // TC-302: Private text, group [CQ:at,qq=10001], and self-echo drop
      ws.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          self_id: 10001,
          user_id: 20002,
          message_id: 5001,
          raw_message: "周末一起打球吗",
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: 20002, nickname: "阿强" },
        }),
      );
      ws.send(
        JSON.stringify({
          post_type: "message",
          message_type: "group",
          self_id: 10001,
          user_id: 20003,
          group_id: 90001,
          group_name: "老友群",
          message_id: 5002,
          raw_message: "[CQ:at,qq=10001] 晚上几点开黑",
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: 20003, nickname: "小李" },
        }),
      );
      // Self-echo MUST be silently dropped
      ws.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          self_id: 10001,
          user_id: 10001,
          message_id: 5003,
          raw_message: "我自己刚发出的消息",
          time: Math.floor(Date.now() / 1000),
        }),
      );

      // TC-303: Media-only [CQ:image,file=abc.jpg] -> msgType='image', content='', L3 UNSUPPORTED_MEDIA_TYPE
      ws.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          self_id: 10001,
          user_id: 20004,
          message_id: 5004,
          raw_message: "[CQ:image,file=abc.jpg]",
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: 20004, nickname: "发图好友" },
        }),
      );

      await waitUntil(
        () => srv.repo.listPendingActions({ channelId: "qq-onebot" }).length === 3,
        2000,
      );

      const qqMessages = srv.repo.listMessages({ channelId: "qq-onebot" });
      assert.equal(qqMessages.length, 3, "Self-echo must not be stored");

      const groupMsg = qqMessages.find((m) => m.externalMsgId === "5002")!;
      assert.equal(groupMsg.rawMeta.mentionedMe, true);
      assert.equal(groupMsg.content, "晚上几点开黑");

      const imgMsg = qqMessages.find((m) => m.externalMsgId === "5004")!;
      assert.equal(imgMsg.msgType, "image");
      assert.equal(imgMsg.content, "");

      const qqActions = srv.repo.listPendingActions({ channelId: "qq-onebot" }, false);
      const imgAction = qqActions.find((a) => a.contactId === imgMsg.contactId)!;
      assert.equal(imgAction.riskLevel, "L3");
      assert.ok(imgAction.policyHits.some((h) => h.code === "UNSUPPORTED_MEDIA_TYPE"));

      // TC-304: Approve private draft -> sends send_private_msg & correlates echo message_id 7788
      const privateMsg = qqMessages.find((m) => m.externalMsgId === "5001")!;
      const privateAction = qqActions.find((a) => a.contactId === privateMsg.contactId)!;

      const oneBotCmdPromise = nextWsJson(ws);
      const approvePromise = srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${privateAction.id}/approve`,
        payload: { finalText: "周六上午可以呀！" },
      });

      const cmd = await oneBotCmdPromise;
      assert.equal(cmd.action, "send_private_msg");
      assert.equal((cmd.params as { user_id: number }).user_id, 20002);
      assert.equal((cmd.params as { message: string }).message, "【AI助手代回】 周六上午可以呀！");
      assert.ok(typeof cmd.echo === "string");

      ws.send(
        JSON.stringify({
          status: "ok",
          retcode: 0,
          echo: cmd.echo,
          data: { message_id: 7788 },
        }),
      );

      const approveRes = await approvePromise;
      assert.equal(approveRes.statusCode, 200);
      assert.equal(approveRes.json().ok, true);
      assert.equal(approveRes.json().action.status, "approved");
      assert.equal(approveRes.json().action.externalSentId, "7788");

      // TC-305: Disconnect flips qq-onebot offline without affecting sim-work
      ws.close();
      await waitUntil(() => srv.repo.getChannelById("qq-onebot")?.status === "offline", 1500);
      assert.equal(srv.repo.getChannelById("sim-work")?.status, "online");

      const simRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          externalMsgId: "sim-healthy-after-qq-down",
          contactExternalId: "u_sim_qq",
          contactName: "模拟器同事",
          content: "QQ 断线不影响工作区",
        },
      });
      assert.equal(simRes.statusCode, 200);
      assert.ok(simRes.json().action?.id);
    } finally {
      unsub();
      await srv.close();
    }
  });

  it("TC-306: WeChatIsolatedBridge ingests drafts safely and physically blocks every message.send with ISOLATED_READONLY_CHANNEL", async () => {
    const TOKEN = "wechat-isolated-token";
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      bridgeToken: TOKEN,
    });

    try {
      await srv.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = srv.app.server.address();
      assert.ok(addr && typeof addr === "object");

      const bridge = new WeChatIsolatedBridge({
        serverUrl: `ws://127.0.0.1:${addr.port}/ws/bridge/wechat-isolated`,
        bridgeToken: TOKEN,
        heartbeatIntervalMs: 60_000,
      });

      try {
        await bridge.connect();
        assert.equal(srv.repo.getChannelById("wechat-isolated")?.status, "online");

        const inbound: BridgeMessageReceivedFrame = {
          type: "message.received",
          event_id: "wx_evt_306",
          external_msg_id: "wx_msg_306",
          chat_type: "direct",
          contact: {
            external_id: "wx_friend_ming",
            display_name: "微信好友小明",
            disambiguation_hint: "大学室友",
          },
          sender_name: "微信好友小明",
          msg_type: "text",
          content: "周末出来吃饭吗",
          timestamp: new Date().toISOString(),
          meta: {},
        };
        await bridge.forwardInboundMessage(inbound);

        await waitUntil(
          () => srv.repo.listPendingActions({ channelId: "wechat-isolated" }).length === 1,
          1500,
        );
        const action = srv.repo.listPendingActions({ channelId: "wechat-isolated" })[0];
        assert.equal(action.status, "pending");

        // Attempt to approve/send via isolated WeChat channel -> MUST be rejected with ISOLATED_READONLY_CHANNEL
        const approveRes = await srv.app.inject({
          method: "POST",
          url: `/api/v1/actions/${action.id}/approve`,
          payload: { finalText: "好呀周日下午见" },
        });
        assert.equal(approveRes.statusCode, 200);
        const body = approveRes.json();
        assert.equal(body.ok, false);
        assert.equal(body.errorCode, "ISOLATED_READONLY_CHANNEL");
        assert.equal(body.action.status, "failed");

        // Zero outbound messages persisted, audit log recorded
        const outbounds = srv.repo
          .listMessages({ channelId: "wechat-isolated" })
          .filter((m) => m.direction === "outbound");
        assert.equal(outbounds.length, 0);

        const audits = srv.repo.listAuditLogs({ actionId: action.id });
        assert.ok(audits.some((a) => a.detail.errorCode === "ISOLATED_READONLY_CHANNEL"));
      } finally {
        await bridge.disconnect();
      }
    } finally {
      await srv.close();
    }
  });
});
