import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type * as lark from "@larksuiteoapi/node-sdk";
import { WebSocketServer } from "ws";
import {
  MASKED_API_KEY_PLACEHOLDER,
  type ServerSseEvent,
} from "@echo-relay/shared";
import { callbackFixture, callbackKey, callbackToken } from "./wecom-callback.fixture.js";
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

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Real Channels & Deterministic Assistant Disclosure Tag", () => {
  it("Disclosure Tag: prefix/suffix, all/auto_only, dedup, L1 auto-send, L2 approve & clean style_feedback stripping", async () => {
    const sentPayloads: Array<{ text: string; mode: string }> = [];
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferMsOverride: 80,
      feishuOptions: {
        sendFn: async (params) => {
          sentPayloads.push({ text: params.text, mode: params.mode });
          return {
            ok: true,
            externalSentId: `fs_sent_${sentPayloads.length}`,
            errorCode: null,
            errorMessage: null,
          };
        },
      },
    });

    try {
      // Default settings include deterministic disclosure defaults
      const initialSettingsRes = await srv.app.inject({ method: "GET", url: "/api/v1/settings" });
      assert.equal(initialSettingsRes.statusCode, 200);
      const initialSettings = initialSettingsRes.json().settings;
      assert.equal(initialSettings.replyDisclosureEnabled, true);
      assert.equal(initialSettings.replyDisclosureTag, "【AI助手代回】");
      assert.equal(initialSettings.replyDisclosureMode, "all");
      assert.equal(initialSettings.replyDisclosurePosition, "prefix");

      // 1. L2 human approve: default prefix applied + style_feedback strips boilerplate tag (editDistanceRatio === 0 for verbatim draft)
      const injL2 = await srv.orchestrator.ingestMessage({
        channelId: "feishu-main",
        externalMsgId: "disc-l2-1",
        contactExternalId: "ou_disc_1",
        contactName: "王经理",
        content: "下午三点开会可以吗",
      });
      assert.ok(injL2.action);
      const aiDraft = injL2.action.draftCandidates[0];

      const appRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${injL2.action.id}/approve`,
        payload: { finalText: aiDraft },
      });
      assert.equal(appRes.statusCode, 200);
      const appBody = appRes.json();
      assert.equal(appBody.ok, true);
      assert.equal(sentPayloads[0].text, `【AI助手代回】 ${aiDraft}`);
      assert.equal(appBody.action.finalSentText, `【AI助手代回】 ${aiDraft}`);
      assert.equal(appBody.outboundMessage.content, `【AI助手代回】 ${aiDraft}`);
      // style_feedback MUST store stripped humanFinalText with 0 edit distance!
      assert.equal(appBody.feedback.humanFinalText, aiDraft);
      assert.equal(appBody.feedback.editDistanceRatio, 0);

      const approveAudit = srv.repo.listAuditLogs({
        actionId: injL2.action.id,
        eventType: "human_approve",
      })[0];
      assert.equal(approveAudit.detail.disclosureApplied, true);
      assert.equal(approveAudit.detail.disclosureTag, "【AI助手代回】");

      // 2. Deduplication: already prefixed text must NOT double-tag
      const injDedup = await srv.orchestrator.ingestMessage({
        channelId: "feishu-main",
        externalMsgId: "disc-dedup-1",
        contactExternalId: "ou_disc_1",
        contactName: "王经理",
        content: "顺便带一下纪要",
      });
      const dedupApprove = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${injDedup.action!.id}/approve`,
        payload: { finalText: "【AI助手代回】 好的，我带上。" },
      });
      assert.equal(dedupApprove.statusCode, 200);
      assert.equal(sentPayloads[1].text, "【AI助手代回】 好的，我带上。");
      assert.equal(dedupApprove.json().feedback.humanFinalText, "好的，我带上。");

      // 3. Suffix position + auto_only mode: human approve skips tag, L1 auto-send attaches suffix tag!
      const patchRes = await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: {
          replyDisclosureMode: "auto_only",
          replyDisclosurePosition: "suffix",
        },
      });
      assert.equal(patchRes.statusCode, 200);
      assert.equal(patchRes.json().settings.replyDisclosureMode, "auto_only");
      assert.equal(patchRes.json().settings.replyDisclosurePosition, "suffix");

      // Human approve under auto_only -> NO tag attached
      const injManual = await srv.orchestrator.ingestMessage({
        channelId: "feishu-main",
        externalMsgId: "disc-auto-only-human",
        contactExternalId: "ou_disc_1",
        contactName: "王经理",
        content: "明天早上确认一下",
      });
      const manualRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${injManual.action!.id}/approve`,
        payload: { finalText: "明白，明早确认。" },
      });
      assert.equal(manualRes.statusCode, 200);
      assert.equal(sentPayloads[2].text, "明白，明早确认。");
      assert.equal(manualRes.json().action.finalSentText, "明白，明早确认。");
      const manualAudit = srv.repo.listAuditLogs({
        actionId: injManual.action!.id,
        eventType: "human_approve",
      })[0];
      assert.equal(manualAudit.detail.disclosureApplied, false);

      // L1 auto-send under auto_only + suffix -> attaches suffix tag!
      const wlContact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_disc_wl",
        displayName: "白名单同事",
        replyMode: "auto",
        autoWhitelist: true,
        relationTag: "colleague",
      });
      const injL1 = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "disc-l1-suffix",
        contactExternalId: wlContact.externalId,
        contactName: wlContact.displayName,
        content: "收到谢谢",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(injL1.action?.status, "buffering");

      await waitUntil(
        () => srv.repo.getPendingActionById(injL1.action!.id, false)?.status === "auto_sent",
        1500,
      );
      const sentL1 = srv.repo.getPendingActionById(injL1.action!.id, false)!;
      assert.ok(
        sentL1.finalSentText?.endsWith(" 【AI助手代回】"),
        `Expected suffix disclosure tag on L1 auto-send, got: ${sentL1.finalSentText}`,
      );
      const l1Outbound = srv.repo
        .listMessages({ contactId: wlContact.id })
        .find((m) => m.direction === "outbound")!;
      assert.equal(l1Outbound.content, sentL1.finalSentText);

      const autoAudit = srv.repo.listAuditLogs({
        actionId: sentL1.id,
        eventType: "auto_send",
      })[0];
      assert.equal(autoAudit.detail.disclosureApplied, true);
      assert.equal(autoAudit.detail.disclosureTag, "【AI助手代回】");
    } finally {
      await srv.close();
    }
  });

  it("OneBot v11 Forward WS Client: get_login_info handshake, inbound ingestion, disclosed outbound send_private_msg & clean disconnect", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    const receivedAuthHeaders: string[] = [];
    const receivedActions: Array<{ action: string; params: Record<string, unknown>; echo?: string }> = [];
    let connectedSocket: import("ws").WebSocket | null = null;

    wss.on("connection", (socket, req) => {
      connectedSocket = socket;
      if (typeof req.headers.authorization === "string") {
        receivedAuthHeaders.push(req.headers.authorization);
      }

      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as {
          action?: string;
          params?: Record<string, unknown>;
          echo?: string;
        };
        if (frame.action) {
          receivedActions.push({
            action: frame.action,
            params: frame.params ?? {},
            echo: frame.echo,
          });
        }

        if (frame.action === "get_login_info") {
          socket.send(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              echo: frame.echo,
              data: { user_id: 888001, nickname: "QQBot" },
            }),
          );
        } else if (frame.action === "send_private_msg") {
          socket.send(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              echo: frame.echo,
              data: { message_id: 991122 },
            }),
          );
        }
      });
    });

    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      onebotDelayRangeMs: [0, 0],
    });
    const sseEvents: ServerSseEvent[] = [];
    const unsub = srv.eventBus.subscribe((e) => sseEvents.push(e));

    try {
      const connectRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/onebot/connect",
        payload: {
          wsUrl: `ws://127.0.0.1:${addr.port}`,
          accessToken: "forward-secret-token",
        },
      });
      assert.equal(connectRes.statusCode, 200);
      const connectBody = connectRes.json();
      assert.equal(connectBody.ok, true);
      assert.equal(connectBody.selfId, "888001");
      assert.equal(connectBody.channel.status, "online");
      assert.equal(connectBody.channel.config.accessToken, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(receivedAuthHeaders[0], "Bearer forward-secret-token");
      assert.ok(receivedActions.some((a) => a.action === "get_login_info"));

      // Verify secret masked in GET /api/v1/channels
      const channelsRes = await srv.app.inject({ method: "GET", url: "/api/v1/channels" });
      const qqChannel = channelsRes
        .json()
        .channels.find((c: { id: string }) => c.id === "qq-onebot");
      assert.equal(qqChannel.status, "online");
      assert.equal(qqChannel.config.accessToken, MASKED_API_KEY_PLACEHOLDER);

      // Push inbound messages from simulated NapCat server over forward WS
      assert.ok(connectedSocket);
      const sock = connectedSocket as import("ws").WebSocket;
      // 1. Self-echo (omitting self_id to prove fallback to detected selfId=888001!)
      sock.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          user_id: 888001,
          message_id: 6000,
          raw_message: "机器人自己的回声",
          time: Math.floor(Date.now() / 1000),
        }),
      );
      // 2. Real private message
      sock.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          user_id: 30005,
          message_id: 6001,
          raw_message: "周五晚上吃饭吗",
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: 30005, nickname: "大强" },
        }),
      );
      // 3. Media CQ message -> L3 UNSUPPORTED_MEDIA_TYPE
      sock.send(
        JSON.stringify({
          post_type: "message",
          message_type: "private",
          user_id: 30006,
          message_id: 6002,
          raw_message: "[CQ:image,file=photo.jpg]",
          time: Math.floor(Date.now() / 1000),
          sender: { user_id: 30006, nickname: "小美" },
        }),
      );

      await waitUntil(
        () => srv.repo.listPendingActions({ channelId: "qq-onebot" }).length === 2,
        2000,
      );
      assert.equal(srv.repo.listMessages({ channelId: "qq-onebot" }).length, 2);

      const qqActions = srv.repo.listPendingActions({ channelId: "qq-onebot" }, true);
      const privateAction = qqActions.find((a) => a.contact?.externalId === "30005")!;
      const mediaAction = qqActions.find((a) => a.contact?.externalId === "30006")!;
      assert.equal(mediaAction.riskLevel, "L3");
      assert.ok(mediaAction.policyHits.some((h) => h.code === "UNSUPPORTED_MEDIA_TYPE"));

      // Approve private action -> verifies send_private_msg carries 【AI助手代回】 prefix!
      const approveRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${privateAction.id}/approve`,
        payload: { finalText: "周五晚上 7 点可以！" },
      });
      assert.equal(approveRes.statusCode, 200);
      assert.equal(approveRes.json().ok, true);
      assert.equal(approveRes.json().action.externalSentId, "991122");

      const sendCmd = receivedActions.find((a) => a.action === "send_private_msg")!;
      assert.equal(sendCmd.params.user_id, 30005);
      assert.equal(sendCmd.params.message, "【AI助手代回】 周五晚上 7 点可以！");

      // Disconnect forward WS cleanly
      const discRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/onebot/disconnect",
      });
      assert.equal(discRes.statusCode, 200);
      assert.equal(discRes.json().ok, true);
      assert.equal(discRes.json().channel.status, "offline");
      assert.equal(srv.oneBotAdapter.isConnected("qq-onebot"), false);
      assert.ok(
        sseEvents.some(
          (e) =>
            e.type === "channel.updated" &&
            e.payload.id === "qq-onebot" &&
            e.payload.status === "offline",
        ),
      );
    } finally {
      unsub();
      await srv.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("Feishu Official Long-Connection (WSClient): credential validation, secret masking, WS inbound -> auto card push -> card approve & disconnect", async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let failAuth = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fetchCalls.push({ url, body });

      if (url.includes("/auth/v3/tenant_access_token/internal")) {
        if (failAuth) {
          return makeJsonResponse({ code: 10003, msg: "invalid app_secret" }, 400);
        }
        return makeJsonResponse({
          code: 0,
          tenant_access_token: "t-feishu-live-token",
          expire: 7200,
        });
      }

      if (url.includes("/im/v1/messages")) {
        return makeJsonResponse({
          code: 0,
          data: { message_id: `om_sent_${fetchCalls.length}` },
        });
      }

      return makeJsonResponse({ code: 404, msg: "not found" }, 404);
    };

    let startedCount = 0;
    let closedForceCount = 0;
    let capturedDispatcher: lark.EventDispatcher | null = null;

    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      feishuOptions: {
        fetchFn: mockFetch,
        wsClientFactory: () => ({
          async start({ eventDispatcher }) {
            startedCount += 1;
            capturedDispatcher = eventDispatcher;
          },
          close(params) {
            if (params?.force) {
              closedForceCount += 1;
            }
          },
        }),
      },
    });

    try {
      // 1. Invalid credentials return 400 with Feishu's exact error message and do NOT start WSClient
      const badRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/feishu/connect",
        payload: {
          appId: "cli_bad_app",
          appSecret: "wrong-secret",
          domain: "feishu",
          validateRemote: true,
        },
      });
      assert.equal(badRes.statusCode, 400);
      assert.ok(badRes.json().error.includes("invalid app_secret"));
      assert.equal(startedCount, 0);
      assert.equal(srv.repo.getChannelById("feishu-main")?.status, "offline");

      // 2. Valid connect starts WSClient, sets feishu-main online, and masks secrets in responses & GET /channels
      failAuth = false;
      const okRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/feishu/connect",
        payload: {
          appId: "cli_live_app_001",
          appSecret: "feishu-super-secret",
          ownerOpenId: "ou_owner_999",
          verificationToken: "verify-tok-secret",
          domain: "feishu",
          validateRemote: true,
        },
      });
      assert.equal(okRes.statusCode, 200);
      const okBody = okRes.json();
      assert.equal(okBody.ok, true);
      assert.equal(okBody.channel.status, "online");
      assert.equal(okBody.channel.config.appId, "cli_live_app_001");
      assert.equal(okBody.channel.config.appSecret, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(okBody.channel.config.verificationToken, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(startedCount, 1);
      assert.ok(capturedDispatcher);

      const listRes = await srv.app.inject({ method: "GET", url: "/api/v1/channels" });
      const fsChannel = listRes
        .json()
        .channels.find((c: { id: string }) => c.id === "feishu-main");
      assert.equal(fsChannel.status, "online");
      assert.equal(fsChannel.config.appSecret, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(fsChannel.config.verificationToken, MASKED_API_KEY_PLACEHOLDER);

      // Approval on Feishu is scoped to the Feishu account. A simulation
      // must neither post a real card nor accept edits through its webhook.
      const beforeSimulation = fetchCalls.length;
      const simulation = await srv.orchestrator.ingestMessage({
        channelId: "sim-work", contactName: "合成来信", contactExternalId: "sim-person",
        externalMsgId: "sim-no-card", content: "请垫付 3000 元",
      });
      assert.equal(simulation.action?.riskLevel, "L3");
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(fetchCalls.length, beforeSimulation);
      const rejectedCard = await srv.feishuAdapter.handleCardAction({
        token: "verify-tok-secret", operator: { open_id: "ou_owner_999" },
        op: "reject", actionId: simulation.action!.id,
      }, srv.orchestrator);
      assert.equal(rejectedCard.statusCode, 404);
      assert.equal(srv.orchestrator.getAction(simulation.action!.id)?.status, "pending");

      // 3. Dispatch real WS im.message.receive_v1 event via EventDispatcher -> creates L2 action AND auto-pushes card to ownerOpenId!
      await (capturedDispatcher as lark.EventDispatcher).invoke(
        {
          schema: "2.0",
          header: {
            event_id: "evt_ws_live_1",
            event_type: "im.message.receive_v1",
            token: "verify-tok-secret",
          },
          event: {
            sender: {
              sender_id: { open_id: "ou_sender_alice" },
              sender_type: "user",
            },
            message: {
              message_id: "om_ws_in_1",
              chat_id: "oc_p2p_alice",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "周四联调安排确认一下" }),
              create_time: String(Date.now()),
            },
          },
        },
        { needCheck: false },
      );

      await waitUntil(
        () => srv.repo.listPendingActions({ channelId: "feishu-main" }).length === 1,
        1500,
      );
      const action = srv.repo.listPendingActions({ channelId: "feishu-main" })[0];
      assert.equal(action.riskLevel, "L2");

      // Wait for best-effort owner mobile approval card push
      await waitUntil(
        () =>
          fetchCalls.some(
            (c) =>
              c.url.includes("/im/v1/messages?receive_id_type=open_id") &&
              c.body.receive_id === "ou_owner_999" &&
              c.body.msg_type === "interactive",
          ),
        1500,
      );

      // 4. Trigger card.action.trigger over WS EventDispatcher -> approves action & sends disclosed text!
      await (capturedDispatcher as lark.EventDispatcher).invoke(
        {
          schema: "2.0",
          header: {
            event_id: "evt_card_1",
            event_type: "card.action.trigger",
          },
          event: {
            operator: { open_id: "ou_owner_999" },
            action: {
              value: {
                op: "approve",
                actionId: action.id,
              },
            },
          },
        },
        { needCheck: false },
      );

      const updatedAction = srv.repo.getPendingActionById(action.id, false)!;
      assert.equal(updatedAction.status, "approved");
      assert.ok(updatedAction.finalSentText?.startsWith("【AI助手代回】 "));

      const textSendCall = fetchCalls.find(
        (c) => c.url.includes("/im/v1/messages") && c.body.msg_type === "text",
      )!;
      assert.ok(textSendCall);
      assert.equal(textSendCall.body.receive_id, "ou_sender_alice");
      const sentContent = JSON.parse(String(textSendCall.body.content)) as { text: string };
      assert.ok(sentContent.text.startsWith("【AI助手代回】 "));

      // 5. Disconnect calls wsClient.close({ force: true }) and flips channel offline
      const discRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/feishu/disconnect",
      });
      assert.equal(discRes.statusCode, 200);
      assert.equal(discRes.json().ok, true);
      assert.equal(discRes.json().channel.status, "offline");
      assert.equal(closedForceCount, 1);
    } finally {
      await srv.close();
    }
  });

  it("WeCom Official App: connect validation, secret masking, XML callback -> disclosed sendMessage & disconnect", async () => {
    const wecomCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    let failGetToken = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      wecomCalls.push({ url, body });

      if (url.includes("/cgi-bin/gettoken")) {
        if (failGetToken) {
          return makeJsonResponse({ errcode: 40001, errmsg: "invalid credential, secret wrong" });
        }
        return makeJsonResponse({
          errcode: 0,
          errmsg: "ok",
          access_token: "wecom-token-xyz",
          expires_in: 7200,
        });
      }

      if (url.includes("/cgi-bin/message/send")) {
        return makeJsonResponse({
          errcode: 0,
          errmsg: "ok",
          msgid: "wc_app_msg_8801",
        });
      }

      return makeJsonResponse({ errcode: 404, errmsg: "not found" }, 404);
    };

    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      weComAppOptions: { fetchFn: mockFetch },
    });

    try {
      // 1. Invalid corpSecret returns 400 with WeCom errcode & errmsg
      const badRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/wecom-app/connect",
        payload: {
          corpId: "ww123456",
          agentId: "1000002",
          corpSecret: "bad-corp-secret",
          validateRemote: true,
        },
      });
      assert.equal(badRes.statusCode, 400);
      assert.ok(badRes.json().error.includes("40001"));
      assert.equal(srv.repo.getChannelById("wecom-app")?.status, "offline");

      // 2. Valid connect turns wecom-app online and masks secrets
      failGetToken = false;
      const okRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/wecom-app/connect",
        payload: {
          corpId: "ww123456",
          agentId: "1000002",
          corpSecret: "real-corp-secret",
          token: callbackToken,
          encodingAesKey: callbackKey,
          validateRemote: true,
        },
      });
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.json().ok, true);
      assert.equal(okRes.json().channel.status, "online");
      assert.equal(okRes.json().channel.config.corpSecret, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(okRes.json().channel.config.encodingAesKey, MASKED_API_KEY_PLACEHOLDER);

      const channelsRes = await srv.app.inject({ method: "GET", url: "/api/v1/channels" });
      const wcApp = channelsRes
        .json()
        .channels.find((c: { id: string }) => c.id === "wecom-app");
      assert.equal(wcApp.config.corpSecret, MASKED_API_KEY_PLACEHOLDER);
      assert.equal(wcApp.config.encodingAesKey, MASKED_API_KEY_PLACEHOLDER);

      // 3. Receive XML callback via POST /api/v1/adapters/wecom/events
      const xmlBody = [
        "<xml>",
        "<ToUserName><![CDATA[ww123456]]></ToUserName>",
        "<FromUserName><![CDATA[zhangsan_work]]></FromUserName>",
        "<CreateTime>1735123200</CreateTime>",
        "<MsgType><![CDATA[text]]></MsgType>",
        "<Content><![CDATA[下午项目同步会地址发我一下]]></Content>",
        "<MsgId>9000111222</MsgId>",
        "<AgentID>1000002</AgentID>",
        "</xml>",
      ].join("");

      const signed = callbackFixture(xmlBody);
      const evtRes = await srv.app.inject({
        method: "POST",
        url: signed.url,
        headers: { "content-type": "application/xml" },
        payload: signed.body,
      });
      assert.equal(evtRes.statusCode, 200);
      assert.equal(evtRes.body, "success");
      await srv.orchestrator.waitForIdle();
      const [action] = srv.repo.listPendingActions({ channelId: "wecom-app" });
      assert.ok(action?.id);

      // 4. Approve action -> dispatches real WeCom /cgi-bin/message/send WITH 【AI助手代回】 prefix!
      const approveRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/approve`,
        payload: { finalText: "在 B 座 401 会议室。" },
      });
      assert.equal(approveRes.statusCode, 200);
      assert.equal(approveRes.json().ok, true);
      assert.equal(approveRes.json().action.externalSentId, "wc_app_msg_8801");

      const sendCall = wecomCalls.find((c) => c.url.includes("/cgi-bin/message/send"))!;
      assert.ok(sendCall);
      assert.ok(sendCall.url.includes("access_token=wecom-token-xyz"));
      assert.equal(sendCall.body?.touser, "zhangsan_work");
      assert.equal(sendCall.body?.msgtype, "text");
      assert.equal(sendCall.body?.agentid, 1000002);
      assert.equal(
        (sendCall.body?.text as { content: string }).content,
        "【AI助手代回】 在 B 座 401 会议室。",
      );

      // 5. Disconnect marks wecom-app offline
      const discRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/channels/wecom-app/disconnect",
      });
      assert.equal(discRes.statusCode, 200);
      assert.equal(discRes.json().channel.status, "offline");
    } finally {
      await srv.close();
    }
  });

  it("WeCom Local Archive Importer: imports messages into FTS5 + embeddings with 0 pending actions & idempotent re-import", async () => {
    const dir = mkdtempSync(join(tmpdir(), "echorelay-wecom-import-"));
    const archiveDbPath = join(dir, "archive.db");

    try {
      const archiveDb = new DatabaseSync(archiveDbPath);
      archiveDb.exec(`
        CREATE TABLE chats (
          chat_name TEXT PRIMARY KEY,
          subtitle TEXT,
          is_group INTEGER DEFAULT 0,
          category TEXT DEFAULT 'direct'
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_name TEXT NOT NULL,
          direction TEXT NOT NULL,
          sender TEXT,
          msg_type TEXT,
          text TEXT,
          msg_time TEXT,
          msg_epoch INTEGER,
          msg_fp TEXT,
          captured_at TEXT NOT NULL
        );
      `);

      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("赵总监", "药物研发中心", 0, "direct");
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("临床方案组", "临床医学部", 1, "group");
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("行政群发号", "广播通知", 0, "broadcast_channel");

      const ins = archiveDb.prepare(`
        INSERT INTO messages (chat_name, direction, sender, msg_type, text, msg_time, msg_epoch, msg_fp, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run(
        "赵总监",
        "in",
        "赵总监",
        "text",
        "PRJ-908 联调接口文档汇总周四上午评审",
        "09:30",
        1735119000,
        "fp_imp_001",
        "2026-12-25T09:30:00Z",
      );
      ins.run(
        "赵总监",
        "out",
        "Me",
        "text",
        "收到赵总，我周三晚上前把 PPT 发您预审。",
        "09:32",
        1735119120,
        "fp_imp_002",
        "2026-12-25T09:32:00Z",
      );
      ins.run(
        "临床方案组",
        "in",
        "周博士",
        "image_or_media",
        "[图表截图]",
        "10:15",
        1735121700,
        "fp_imp_003",
        "2026-12-25T10:15:00Z",
      );
      ins.run(
        "行政群发号",
        "in",
        "行政群发号",
        "text",
        "全员节假日值班表公告",
        "11:00",
        1735124400,
        "fp_imp_broadcast",
        "2026-12-25T11:00:00Z",
      );
      archiveDb.close();

      const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
      try {
        // Missing DB returns 404
        const missingRes = await srv.app.inject({
          method: "POST",
          url: "/api/v1/channels/wecom-local/import-history",
          payload: { archiveDbPath: join(dir, "does-not-exist.db") },
        });
        assert.equal(missingRes.statusCode, 404);

        // First import
        const imp1 = await srv.app.inject({
          method: "POST",
          url: "/api/v1/channels/wecom-local/import-history",
          payload: { archiveDbPath, limit: 200 },
        });
        assert.equal(imp1.statusCode, 200);
        const body1 = imp1.json();
        assert.equal(body1.ok, true);
        assert.equal(body1.importedContacts, 2);
        assert.equal(body1.importedMessages, 3);
        assert.equal(body1.skippedDuplicates, 0);
        assert.equal(body1.archivePath, archiveDbPath);

        // Strictly ZERO pending actions created by history import
        assert.equal(srv.repo.listPendingActions().length, 0);

        // Contacts have replyMode='draft' and disambiguationHint from chats.subtitle
        const wecomContacts = srv.repo.listContacts("wecom-local");
        assert.equal(wecomContacts.length, 2);
        const zhao = wecomContacts.find((c) => c.displayName === "赵总监")!;
        assert.equal(zhao.replyMode, "draft");
        assert.equal(zhao.disambiguationHint, "药物研发中心");

        // Imported messages are indexed in FTS5 + message_embeddings and searchable in 'work' domain!
        const hits = await srv.repo.searchChatHistory("PRJ-908 接口文档评审", "work");
        assert.ok(hits.some((m) => m.externalMsgId === "fp_imp_001"));
        assert.equal(
          (await srv.repo.searchChatHistory("节假日值班表公告", "work")).length,
          0,
          "broadcast_channel must be excluded",
        );

        const embRow = srv.db
          .prepare("SELECT COUNT(*) as cnt FROM message_embeddings")
          .get() as { cnt: number };
        assert.equal(embRow.cnt, 3);

        // Second import is 100% idempotent
        const imp2 = await srv.app.inject({
          method: "POST",
          url: "/api/v1/channels/wecom-local/import-history",
          payload: { archiveDbPath, limit: 200 },
        });
        assert.equal(imp2.statusCode, 200);
        const body2 = imp2.json();
        assert.equal(body2.importedContacts, 0);
        assert.equal(body2.importedMessages, 0);
        assert.equal(body2.skippedDuplicates, 3);
        assert.equal(srv.repo.listPendingActions().length, 0);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("WeCom diagnostics & import-history filter OA/system chats, plus inline masked API key resolves cleanly during test-llm", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wecom-diag-test-"));
    const archiveDbPath = join(dir, "archive.db");

    try {
      const archiveDb = new DatabaseSync(archiveDbPath);
      archiveDb.exec(`
        CREATE TABLE chats (
          chat_name TEXT PRIMARY KEY,
          subtitle TEXT,
          is_group INTEGER DEFAULT 0,
          category TEXT DEFAULT 'colleague_or_group'
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_name TEXT NOT NULL,
          direction TEXT NOT NULL,
          sender TEXT,
          msg_type TEXT,
          text TEXT,
          msg_time TEXT,
          msg_epoch INTEGER,
          msg_fp TEXT,
          captured_at TEXT NOT NULL
        );
      `);
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("公司OA", "", 0, "colleague_or_group");
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("考勤消息推送", "", 0, "colleague_or_group");
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("项目研发交流群", "", 0, "colleague_or_group");
      archiveDb
        .prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("张敏", "算法组", 0, "colleague_or_group");

      const ins = archiveDb.prepare(`
        INSERT INTO messages (chat_name, direction, sender, msg_type, text, msg_time, msg_epoch, msg_fp, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      ins.run("公司OA", "in", "公司OA", "card_or_file", "系统公告", "08:00", 1735118400, "oa_d1", "2026-12-26T08:00:00Z");
      ins.run("考勤消息推送", "in", "考勤消息推送", "text", "打卡提醒", "08:01", 1735118460, "oa_d2", "2026-12-26T08:01:00Z");
      ins.run("项目研发交流群", "in", "群友", "text", "晚上聚餐吗", "08:02", 1735118520, "grp_d1", "2026-12-26T08:02:00Z");
      ins.run("张敏", "in", "张敏", "text", "帮忙看下模型测试结果", "08:03", 1735118580, "hum_d1", "2026-12-26T08:03:00Z");
      archiveDb.close();

      let capturedAuthHeader = "";
      const mockLlmFetch: typeof fetch = async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        capturedAuthHeader = headers?.Authorization ?? "";
        return makeJsonResponse({
          id: "probe-ds",
          model: "deepseek-chat",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "OK" } }],
        });
      };

      const srv = await buildServer({
        seedDemoData: false,
        debounceMs: 0,
        wecomArchiveDbPath: archiveDbPath,
        wecomBinPath: join(dir, "missing-wecom-cli"),
        llmProbeFetch: mockLlmFetch,
      });

      try {
        // 1. Diagnostics counts humanChats vs filteredSystemChats accurately
        const diagRes = await srv.app.inject({
          method: "GET",
          url: "/api/v1/channels/wecom-local/diagnostics",
        });
        assert.equal(diagRes.statusCode, 200);
        const diag = diagRes.json();
        assert.equal(diag.archiveExists, true);
        assert.equal(diag.totalChats, 4);
        assert.equal(diag.humanChats, 2);
        assert.equal(diag.filteredSystemChats, 2);
        assert.equal(diag.totalMessages, 4);
        assert.equal(diag.bridgeDryRun, true);
        assert.equal(diag.liveSendCommand, process.platform === "win32" ? "" : "./scripts/start-wecom-live.sh");

        // 2. import-history skips OA chats and infers group chatType on *群
        const impRes = await srv.app.inject({
          method: "POST",
          url: "/api/v1/channels/wecom-local/import-history",
          payload: { limit: 50 },
        });
        assert.equal(impRes.statusCode, 200);
        const imp = impRes.json();
        assert.equal(imp.importedContacts, 2);
        assert.equal(imp.importedMessages, 2);
        assert.equal(imp.skippedSystemChats, 2);

        const importedGroup = srv.repo.getContactByExternalId("wecom-local", "项目研发交流群");
        assert.ok(importedGroup);
        assert.equal(importedGroup.chatType, "group");
        assert.equal(srv.repo.getContactByExternalId("wecom-local", "公司OA"), null);

        // 2b. draft-latest generates a real pending draft card for an imported WeCom colleague
        const importedColleague = srv.repo.getContactByExternalId("wecom-local", "张敏")!;
        const draftRes = await srv.app.inject({
          method: "POST",
          url: `/api/v1/contacts/${importedColleague.id}/draft-latest`,
        });
        assert.equal(draftRes.statusCode, 200);
        const draftBody = draftRes.json();
        assert.equal(draftBody.ok, true);
        assert.equal(draftBody.action.channelId, "wecom-local");
        assert.equal(draftBody.action.status, "pending");
        assert.ok(draftBody.action.draftCandidates.length >= 1);

        // 2c. clear-demo clears simulator pending actions while preserving real wecom-local actions
        await srv.app.inject({
          method: "POST",
          url: "/api/v1/simulator/inject",
          payload: {
            channelId: "sim-work",
            externalMsgId: "sim_demo_clear_1",
            contactExternalId: "sim_demo_u1",
            contactName: "演示同事",
            content: "测试演示待办",
          },
        });
        const clearRes = await srv.app.inject({
          method: "POST",
          url: "/api/v1/simulator/clear-demo",
        });
        assert.equal(clearRes.statusCode, 200);
        assert.equal(clearRes.json().clearedCount, 1);
        const remainingPending = srv.repo.listPendingActions({ statuses: ["pending"] });
        assert.equal(remainingPending.length, 1);
        assert.equal(remainingPending[0].channelId, "wecom-local");

        // 3. Save personal inline API key -> GET returns masked -> test-llm with masked placeholder resolves real secret
        const currentSettings = srv.repo.getSettings();
        const patchRes = await srv.app.inject({
          method: "PATCH",
          url: "/api/v1/settings",
          payload: {
            llmProfiles: [
              ...currentSettings.llmProfiles,
              {
                id: "deepseek-personal",
                name: "DeepSeek 个人路由",
                provider: "openai_compatible",
                baseUrl: "https://api.deepseek.com/v1",
                apiKey: "sk-real-personal-secret-123",
                apiKeyEnv: "DEEPSEEK_API_KEY",
                fastModel: "deepseek-chat",
                strongModel: "deepseek-chat",
                allowedDomains: ["work", "personal"],
              },
            ],
          },
        });
        assert.equal(patchRes.statusCode, 200);
        const maskedDs = patchRes
          .json()
          .settings.llmProfiles.find((p: { id: string }) => p.id === "deepseek-personal");
        assert.equal(maskedDs.apiKey, MASKED_API_KEY_PLACEHOLDER);

        // Probe using the masked profile object directly from UI state
        const probeRes = await srv.app.inject({
          method: "POST",
          url: "/api/v1/settings/test-llm",
          payload: { profile: maskedDs },
        });
        assert.equal(probeRes.statusCode, 200);
        assert.equal(probeRes.json().ok, true);
        assert.equal(capturedAuthHeader, "Bearer sk-real-personal-secret-123");
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
