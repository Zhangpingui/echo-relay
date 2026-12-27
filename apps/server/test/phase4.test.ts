import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import WebSocket from "ws";
import {
  MASKED_API_KEY_PLACEHOLDER,
  type BridgeHelloFrame,
  type BridgeMessageReceivedFrame,
  type ServerSseEvent,
} from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import { isLowSignalNoiseMessage } from "../src/db/repository.js";
import { isWithinQuietHours } from "../src/pipeline/policy-gate.js";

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

describe("Phase 4 · Daily-Driver Hardening (TC-401 ~ TC-409)", () => {
  it("TC-401 & TC-402: Group chat anti-interruption archives chatter silently and triggers on mention/alias/keyword", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
    });
    const sseEvents: ServerSseEvent[] = [];
    const unsub = srv.eventBus.subscribe((e) => sseEvents.push(e));

    try {
      // Verify default Phase 4 settings are persisted and exposed
      const settingsRes = await srv.app.inject({ method: "GET", url: "/api/v1/settings" });
      assert.equal(settingsRes.statusCode, 200);
      const settings = settingsRes.json().settings;
      assert.equal(settings.groupReplyPolicy, "mention_or_keyword");
      assert.deepEqual(settings.ownerAliases, ["我", "本人"]);
      assert.ok(settings.groupTriggerKeywords.includes("帮我看下"));

      // TC-401a: Normal group chatter -> archived in messages + searchable, 0 pending_actions
      const chatterRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-chatter-1",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小赵",
        content: "中午吃啥，楼下食堂今天有酸菜鱼",
      });
      assert.equal(chatterRes.deduplicated, false);
      assert.equal(chatterRes.action, null);
      assert.equal(chatterRes.queued, false);
      assert.equal(chatterRes.skippedReason, "group_chatter_archived");
      assert.equal(srv.repo.listPendingActions().length, 0);
      assert.ok(
        sseEvents.some((e) => e.type === "message.created" && e.payload.id === chatterRes.message.id),
      );
      const archivedSearch = await srv.repo.searchChatHistory("酸菜鱼", "work");
      assert.ok(archivedSearch.some((m) => m.id === chatterRes.message.id));

      // TC-401b: Casual first-person "我" (e.g. "我去吃饭") MUST NOT false-trigger!
      const casualSelfRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-chatter-2",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小钱",
        content: "我去吃饭了大家慢聊",
      });
      assert.equal(casualSelfRes.action, null);
      assert.equal(casualSelfRes.skippedReason, "group_chatter_archived");
      assert.equal(srv.repo.listPendingActions().length, 0);

      // TC-402a: meta.mentionedMe = true triggers pending_action
      const mentionMetaRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-trigger-meta",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小赵",
        content: "这个需求今天能上线不",
        meta: { mentionedMe: true },
      });
      assert.ok(mentionMetaRes.action);
      assert.equal(mentionMetaRes.skippedReason, undefined);

      // TC-402b: @本人 (ownerAliases) triggers pending_action
      const aliasAtRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-trigger-alias-at",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小孙",
        content: "@本人 接口文档放哪里了",
      });
      assert.ok(aliasAtRes.action);

      // TC-402c: @我 explicitly triggers pending_action
      const atMeRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-trigger-at-me",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小孙",
        content: "@我 会议纪要发一下",
      });
      assert.ok(atMeRes.action);

      // TC-402d: Trigger keyword "帮我看下" triggers pending_action under mention_or_keyword
      const kwRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-trigger-kw",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小李",
        content: "帮我看下这条 SQL 索引有没有走上",
      });
      assert.ok(kwRes.action);
      assert.equal(srv.repo.listPendingActions().length, 4);

      // Under mention_only policy, keyword without mention is archived silently
      srv.repo.updateSettings({ groupReplyPolicy: "mention_only" });
      const kwBlockedRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-mention-only-kw",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小李",
        content: "帮我看下这个日志",
      });
      assert.equal(kwBlockedRes.action, null);
      assert.equal(kwBlockedRes.skippedReason, "group_chatter_archived");

      // Under all policy, even casual chatter triggers
      srv.repo.updateSettings({ groupReplyPolicy: "all" });
      const allPolicyRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-all-policy",
        chatType: "group",
        contactExternalId: "grp_rd_sync",
        contactName: "研发讨论群",
        senderName: "小李",
        content: "下午茶点奶茶吗",
      });
      assert.ok(allPolicyRes.action);
    } finally {
      unsub();
      await srv.close();
    }
  });

  it("TC-403: Group chat recognizes follow-up question within 5 minutes of owner outbound reply", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
    });

    try {
      const nowMs = Date.now();
      const twoMinAgo = new Date(nowMs - 2 * 60_000).toISOString();
      const tenMinAgo = new Date(nowMs - 10 * 60_000).toISOString();

      // Group A: owner spoke 2 minutes ago -> follow-up question triggers!
      const syncRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/messages/outbound-sync",
        payload: {
          channelId: "sim-work",
          externalMsgId: "grp-owner-2m",
          contactExternalId: "grp_followup_recent",
          contactName: "项目推进群",
          chatType: "group",
          content: "接口联调我已经改完了，明天对齐下联调细节。",
          timestamp: twoMinAgo,
        },
      });
      assert.equal(syncRes.statusCode, 200);

      const followUpRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-followup-q",
        chatType: "group",
        contactExternalId: "grp_followup_recent",
        contactName: "项目推进群",
        senderName: "王同学",
        content: "那明天几点对齐呢？",
        timestamp: new Date(nowMs).toISOString(),
      });
      assert.ok(followUpRes.action, "Follow-up question within 5 min of owner reply should trigger");
      assert.equal(followUpRes.skippedReason, undefined);

      // Group B: owner spoke 10 minutes ago (> 5 min window) -> should NOT trigger
      await srv.orchestrator.handleNativeOutbound({
        channelId: "sim-work",
        externalMsgId: "grp-owner-10m",
        contactExternalId: "grp_followup_stale",
        contactName: "历史项目群",
        chatType: "group",
        content: "好的收到。",
        timestamp: tenMinAgo,
      });

      const staleFollowUpRes = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "grp-stale-q",
        chatType: "group",
        contactExternalId: "grp_followup_stale",
        contactName: "历史项目群",
        senderName: "周同学",
        content: "那明天几点对齐呢？",
        timestamp: new Date(nowMs).toISOString(),
      });
      assert.equal(staleFollowUpRes.action, null);
      assert.equal(staleFollowUpRes.skippedReason, "group_chatter_archived");
    } finally {
      await srv.close();
    }
  });

  it("TC-404 & TC-405: Native outbound sync cancels L1 buffer, resolves open actions as resolved_by_owner, emits SSE/audit & records native_human_reply feedback (REST + Bridge WS)", async () => {
    const TOKEN = "phase4-bridge-token";
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferMsOverride: 250,
      bridgeToken: TOKEN,
    });
    const sseEvents: ServerSseEvent[] = [];
    const unsub = srv.eventBus.subscribe((e) => sseEvents.push(e));

    try {
      // Seed FAQ memory for high-confidence L1
      srv.repo.createMemory({
        memoryType: "faq",
        scope: "domain:work",
        title: "测试环境链接",
        content: "测试环境地址：https://wiki.internal/test-env",
        priority: 95,
        enabled: true,
      });

      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_native_resolve",
        displayName: "李同学",
        relationTag: "colleague",
        replyMode: "auto",
        autoWhitelist: true,
      });

      // 1. Create a pending L2 action (low confidence schedule question)
      const l2Ingest = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "native-in-l2",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "下周评审能改到周四下午吗？",
        testOptions: { overrideConfidence: 0.72 },
      });
      assert.ok(l2Ingest.action);
      assert.equal(l2Ingest.action.status, "pending");
      assert.equal(l2Ingest.action.riskLevel, "L2");

      // 2. Create a buffering L1 action (250ms countdown)
      const l1Ingest = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "native-in-l1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "测试环境链接发我一下",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.ok(l1Ingest.action);
      assert.equal(l1Ingest.action.status, "buffering");
      assert.equal(l1Ingest.action.riskLevel, "L1");

      const l2DraftOrig = l2Ingest.action.draftCandidates[0];
      const l1DraftOrig = l1Ingest.action.draftCandidates[0];

      // 3. Owner replies natively via REST /api/v1/messages/outbound-sync
      const nativeText = "周四下午可以，测试环境链接是 https://wiki.internal/test-env，已发群里。";
      const syncRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/messages/outbound-sync",
        payload: {
          channelId: "sim-work",
          externalMsgId: "native-out-rest-1",
          contactExternalId: contact.externalId,
          contactName: contact.displayName,
          content: nativeText,
        },
      });
      assert.equal(syncRes.statusCode, 200);
      const syncBody = syncRes.json();
      assert.equal(syncBody.resolvedCount, 2);
      assert.deepEqual(
        new Set(syncBody.resolvedActionIds),
        new Set([l2Ingest.action.id, l1Ingest.action.id]),
      );

      // Wait past the original 250ms L1 buffer timer -> confirm 0 auto-sends!
      await sleep(320);

      const resolvedL2 = srv.repo.getPendingActionById(l2Ingest.action.id, false)!;
      const resolvedL1 = srv.repo.getPendingActionById(l1Ingest.action.id, false)!;
      assert.equal(resolvedL2.status, "resolved_by_owner");
      assert.equal(resolvedL1.status, "resolved_by_owner");
      assert.equal(resolvedL1.bufferSendAt, null);
      assert.equal(resolvedL1.finalSentText, nativeText);
      assert.equal(resolvedL2.finalSentText, nativeText);

      // Zero auto_send audits!
      assert.equal(srv.repo.listAuditLogs({ eventType: "auto_send" }).length, 0);

      // Audit logs record resolved_by_owner_native_reply for both
      const resolveAudits = srv.repo.listAuditLogs({ eventType: "resolved_by_owner_native_reply" });
      assert.equal(resolveAudits.length, 2);

      // SSE emitted action.updated for both
      assert.ok(
        sseEvents.some(
          (e) =>
            e.type === "action.updated" &&
            e.payload.id === l1Ingest.action!.id &&
            e.payload.status === "resolved_by_owner",
        ),
      );
      assert.ok(
        sseEvents.some(
          (e) =>
            e.type === "action.updated" &&
            e.payload.id === l2Ingest.action!.id &&
            e.payload.status === "resolved_by_owner",
        ),
      );

      // Terminal guard: cannot approve/reject/polish an already resolved_by_owner action
      const rejectResolved = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${l1Ingest.action.id}/reject`,
        payload: {},
      });
      assert.equal(rejectResolved.statusCode, 409);

      // TC-405: Passive style learning samples recorded with polishTag === 'native_human_reply'
      const feedbackRows = srv.repo.listStyleFeedback({ contactId: contact.id });
      assert.equal(feedbackRows.length, 2);
      const fbL1 = feedbackRows.find((f) => f.actionId === l1Ingest.action!.id)!;
      const fbL2 = feedbackRows.find((f) => f.actionId === l2Ingest.action!.id)!;
      assert.equal(fbL1.polishTag, "native_human_reply");
      assert.equal(fbL1.aiOriginalDraft, l1DraftOrig);
      assert.equal(fbL1.humanFinalText, nativeText);
      assert.equal(fbL2.polishTag, "native_human_reply");
      assert.equal(fbL2.aiOriginalDraft, l2DraftOrig);
      assert.equal(fbL2.humanFinalText, nativeText);

      // 4. Also verify Bridge WS frame with direction='outbound' auto-resolves pending action!
      await srv.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = srv.app.server.address();
      assert.ok(addr && typeof addr === "object");

      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/bridge/wecom-local`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      try {
        const hello: BridgeHelloFrame = {
          type: "bridge.hello",
          protocol_version: "1.0",
          bridge_name: "wecom-phase4-test",
          platform: "wecom",
          capabilities: {
            send_text: true,
            fetch_history: false,
            supports_disambiguation: true,
            max_rate_per_minute: 10,
          },
        };
        const helloAck = nextWsJson(ws);
        ws.send(JSON.stringify(hello));
        await helloAck;

        const inboundFrame: BridgeMessageReceivedFrame = {
          type: "message.received",
          event_id: "evt_p4_in_1",
          external_msg_id: "wc_p4_in_1",
          direction: "inbound",
          chat_type: "direct",
          contact: {
            external_id: "wc_zhao",
            display_name: "赵经理",
            disambiguation_hint: "研发部",
          },
          sender_name: "赵经理",
          msg_type: "text",
          content: "下周进度汇报 PPT 发我下",
          timestamp: new Date().toISOString(),
          meta: {},
        };
        const inAck = nextWsJson(ws);
        ws.send(JSON.stringify(inboundFrame));
        await inAck;

        await waitUntil(
          () => srv.repo.listPendingActions({ channelId: "wecom-local", statuses: ["pending"] }).length === 1,
          1500,
        );
        const wcAction = srv.repo.listPendingActions({ channelId: "wecom-local" })[0];

        const outboundFrame: BridgeMessageReceivedFrame = {
          type: "message.received",
          event_id: "evt_p4_out_1",
          external_msg_id: "wc_p4_out_1",
          direction: "outbound",
          chat_type: "direct",
          contact: {
            external_id: "wc_zhao",
            display_name: "赵经理",
            disambiguation_hint: "研发部",
          },
          sender_name: "Me",
          msg_type: "text",
          content: "刚已发您邮箱了赵经理",
          timestamp: new Date().toISOString(),
          meta: {},
        };
        const outAck = nextWsJson(ws);
        ws.send(JSON.stringify(outboundFrame));
        await outAck;

        await waitUntil(
          () => srv.repo.getPendingActionById(wcAction.id, false)?.status === "resolved_by_owner",
          1500,
        );
        const wcFeedback = srv.repo.listStyleFeedback({ contactId: wcAction.contactId });
        assert.equal(wcFeedback.length, 1);
        assert.equal(wcFeedback[0].polishTag, "native_human_reply");
        assert.equal(wcFeedback[0].humanFinalText, "刚已发您邮箱了赵经理");
      } finally {
        ws.close();
      }
    } finally {
      unsub();
      await srv.close();
    }
  });

  it("TC-406: Presence Mode (active + l1OnlyWhenAway / focus) holds L1 as PRESENCE_MODE_HOLD and resumes when switched to away", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferSeconds: 30,
    });

    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_presence_wl",
        displayName: "白名单同事",
        relationTag: "colleague",
        replyMode: "auto",
        autoWhitelist: true,
      });

      // 1. l1OnlyWhenAway=true + presenceMode='active' -> PRESENCE_MODE_HOLD (L2 pending)
      const patchActive = await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { presenceMode: "active", l1OnlyWhenAway: true },
      });
      assert.equal(patchActive.statusCode, 200);
      assert.equal(patchActive.json().settings.presenceMode, "active");
      assert.equal(patchActive.json().settings.l1OnlyWhenAway, true);

      const resActive = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "pres-active-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(resActive.action?.riskLevel, "L2");
      assert.equal(resActive.action?.status, "pending");
      assert.ok(resActive.action?.policyHits.some((h) => h.code === "PRESENCE_MODE_HOLD"));

      // 2. presenceMode='focus' (even with l1OnlyWhenAway=false) -> PRESENCE_MODE_HOLD (L2 pending)
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { presenceMode: "focus", l1OnlyWhenAway: false },
      });
      const resFocus = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "pres-focus-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(resFocus.action?.riskLevel, "L2");
      assert.equal(resFocus.action?.status, "pending");
      assert.ok(resFocus.action?.policyHits.some((h) => h.code === "PRESENCE_MODE_HOLD"));

      // 3. Switch back to presenceMode='away' -> restores L1 buffering!
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { presenceMode: "away", l1OnlyWhenAway: true },
      });
      const resAway = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "pres-away-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(resAway.action?.riskLevel, "L1");
      assert.equal(resAway.action?.status, "buffering");
      assert.equal(resAway.action?.policyHits.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-407: Quiet Hours deterministically blocks cross-midnight (23:15, 02:00) & same-day windows as QUIET_HOURS_HOLD and allows 10:00", async () => {
    // Pure helper checks: cross-midnight 22:30..08:30
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 22, 30, 0), "22:30", "08:30"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 23, 15, 0), "22:30", "08:30"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 27, 2, 0, 0), "22:30", "08:30"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 27, 8, 29, 0), "22:30", "08:30"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 27, 8, 30, 0), "22:30", "08:30"), false);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 27, 10, 0, 0), "22:30", "08:30"), false);

    // Pure helper checks: same-day 12:00..14:00
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 11, 59, 0), "12:00", "14:00"), false);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 12, 0, 0), "12:00", "14:00"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 13, 45, 0), "12:00", "14:00"), true);
    assert.equal(isWithinQuietHours(new Date(2026, 11, 26, 14, 0, 0), "12:00", "14:00"), false);

    let fakeNow = new Date(2026, 11, 26, 23, 15, 0);
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferSeconds: 30,
      orchestratorOptions: {
        nowProvider: () => fakeNow,
      },
    });

    try {
      const patchRes = await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: {
          quietHoursEnabled: true,
          quietHoursStart: "22:30",
          quietHoursEnd: "08:30",
        },
      });
      assert.equal(patchRes.statusCode, 200);

      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_quiet_wl",
        displayName: "夜间白名单同事",
        relationTag: "colleague",
        replyMode: "auto",
        autoWhitelist: true,
      });

      // 23:15 -> QUIET_HOURS_HOLD -> L2 pending
      fakeNow = new Date(2026, 11, 26, 23, 15, 0);
      const lateNight = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "qh-2315",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(lateNight.action?.riskLevel, "L2");
      assert.equal(lateNight.action?.status, "pending");
      assert.ok(lateNight.action?.policyHits.some((h) => h.code === "QUIET_HOURS_HOLD"));

      // 02:00 (after midnight) -> QUIET_HOURS_HOLD -> L2 pending
      fakeNow = new Date(2026, 11, 27, 2, 0, 0);
      const afterMidnight = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "qh-0200",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(afterMidnight.action?.riskLevel, "L2");
      assert.equal(afterMidnight.action?.status, "pending");
      assert.ok(afterMidnight.action?.policyHits.some((h) => h.code === "QUIET_HOURS_HOLD"));

      // 10:00 (daytime) -> allowed L1 buffering!
      fakeNow = new Date(2026, 11, 27, 10, 0, 0);
      const daytime = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "qh-1000",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "在吗",
        testOptions: { overrideConfidence: 0.96 },
      });
      assert.equal(daytime.action?.riskLevel, "L1");
      assert.equal(daytime.action?.status, "buffering");
      assert.equal(daytime.action?.policyHits.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-408: searchChatHistory filters low-signal noise and expands ±15min non-noise Q&A episode context", async () => {
    // Unit checks on isLowSignalNoiseMessage
    const noiseSamples = [
      "好的",
      "好",
      "收到",
      "收到！",
      "嗯",
      "嗯嗯",
      "哦",
      "ok",
      "OK",
      "1",
      "👍",
      "👌",
      "[表情]",
      "[动画表情]",
      "谢谢",
      "谢谢！",
      "辛苦",
      "辛苦啦",
      "哈哈",
      "哈哈哈",
    ];
    for (const sample of noiseSamples) {
      assert.equal(isLowSignalNoiseMessage(sample), true, `Expected noise=true for '${sample}'`);
    }

    const signalSamples = ["部署端口多少", "4100 端口", "收到，明天下午两点在 302 开评审会"];
    for (const sample of signalSamples) {
      assert.equal(isLowSignalNoiseMessage(sample), false, `Expected noise=false for '${sample}'`);
    }

    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_rag_noise",
        displayName: "运维小陈",
      });

      const base = Date.now() - 3_600_000;
      const ts = (minOffset: number) => new Date(base + minOffset * 60_000).toISOString();

      // Distant message (40 min earlier - outside ±15 min window)
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-distant",
        direction: "inbound",
        senderName: "运维小陈",
        msgType: "text",
        content: "上午巡检数据库磁盘空间正常",
        createdAt: ts(-40),
      });

      // Noise messages before/between/after Q&A
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-noise-1",
        direction: "inbound",
        senderName: "运维小陈",
        msgType: "text",
        content: "好的",
        createdAt: ts(-3),
      });
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-noise-2",
        direction: "outbound",
        senderName: "Me",
        msgType: "text",
        content: "收到",
        createdAt: ts(-2),
      });

      // Real Q&A pair within 2 minutes
      const qMsg = srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-q-deploy",
        direction: "inbound",
        senderName: "运维小陈",
        msgType: "text",
        content: "部署端口多少",
        createdAt: ts(0),
      });
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-noise-3",
        direction: "inbound",
        senderName: "运维小陈",
        msgType: "text",
        content: "嗯嗯",
        createdAt: ts(1),
      });
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-a-deploy",
        direction: "outbound",
        senderName: "Me",
        msgType: "text",
        content: "4100 端口",
        createdAt: ts(2),
      });
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "rag-noise-4",
        direction: "inbound",
        senderName: "运维小陈",
        msgType: "text",
        content: "OK",
        createdAt: ts(3),
      });

      // 1. Raw chat history still preserves all 7 messages untouched
      assert.equal(srv.repo.listMessages({ contactId: contact.id }).length, 7);

      // 2. Searching for noise terms yields 0 hits
      assert.equal((await srv.repo.searchChatHistory("好的", "work", contact.id)).length, 0);
      assert.equal((await srv.repo.searchChatHistory("收到", "work", contact.id)).length, 0);

      // 3. Searching "部署" returns qMsg enriched with non-noise neighbor "4100 端口" and zero noise
      const hits = await srv.repo.searchChatHistory("部署", "work", contact.id, 5);
      assert.ok(hits.length >= 1);
      for (const h of hits) {
        assert.equal(isLowSignalNoiseMessage(h.content), false);
        assert.ok(!["好的", "收到", "嗯嗯", "OK"].includes(h.content.trim()));
      }

      const deployHit = hits.find((h) => h.id === qMsg.id)!;
      assert.ok(deployHit, "Expected question message '部署端口多少' to be retrieved");
      assert.ok(deployHit.content.includes("部署端口多少"));
      assert.ok(
        deployHit.content.includes("4100 端口"),
        `Expected adjacent Q&A answer '4100 端口' in episode context, got: ${deployHit.content}`,
      );
      assert.ok(!deployHit.content.includes("嗯嗯"), "Noise neighbor must not appear in episode context");
      assert.ok(
        !deployHit.content.includes("磁盘空间"),
        "Distant (>15 min) message must not appear in episode context",
      );
    } finally {
      await srv.close();
    }
  });

  it("TC-409: POST /api/v1/settings/test-llm probes mock, live openai_compatible 200 (saved & masked), 401 failure without crashing, and validates apiKeyEnv", async () => {
    const VALID_KEY = "sk-phase4-valid-key";
    let receivedAuthHeaders: string[] = [];

    const mockOpenAiServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const auth = String(req.headers.authorization ?? "");
      receivedAuthHeaders.push(auth);
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        if (auth !== `Bearer ${VALID_KEY}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-probe-1",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "OK" },
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => mockOpenAiServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockOpenAiServer.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });

    try {
      // 1. Built-in mock profile via profileId
      const mockRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/settings/test-llm",
        payload: { profileId: "default" },
      });
      assert.equal(mockRes.statusCode, 200);
      const mockBody = mockRes.json();
      assert.equal(mockBody.ok, true);
      assert.equal(mockBody.provider, "mock");
      assert.equal(mockBody.replyPreview, "mock-pong");
      assert.ok(typeof mockBody.latencyMs === "number" && mockBody.latencyMs >= 0);

      // 2. Save an openai_compatible profile with real apiKey, then probe by profileId
      const currentProfiles = srv.repo.getSettings().llmProfiles;
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: {
          llmProfiles: [
            ...currentProfiles,
            {
              id: "byok-probe-ok",
              name: "Local OpenAI Mock",
              provider: "openai_compatible",
              baseUrl,
              apiKey: VALID_KEY,
              fastModel: "gpt-4o-mini",
              strongModel: "gpt-4o",
              allowedDomains: ["work", "personal"],
            },
          ],
        },
      });

      const savedProbeRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/settings/test-llm",
        payload: { profileId: "byok-probe-ok" },
      });
      assert.equal(savedProbeRes.statusCode, 200);
      const savedProbeBody = savedProbeRes.json();
      assert.equal(savedProbeBody.ok, true);
      assert.equal(savedProbeBody.provider, "openai_compatible");
      assert.equal(savedProbeBody.replyPreview, "OK");
      assert.ok(savedProbeBody.latencyMs >= 0);
      assert.equal(receivedAuthHeaders[0], `Bearer ${VALID_KEY}`);

      // 3. Inline profile with MASKED_API_KEY_PLACEHOLDER resolves stored real apiKey cleanly
      const maskedInlineRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/settings/test-llm",
        payload: {
          profile: {
            id: "byok-probe-ok",
            name: "Local OpenAI Mock",
            provider: "openai_compatible",
            baseUrl,
            apiKey: MASKED_API_KEY_PLACEHOLDER,
            fastModel: "gpt-4o-mini",
            strongModel: "gpt-4o",
            allowedDomains: ["work", "personal"],
          },
        },
      });
      assert.equal(maskedInlineRes.statusCode, 200);
      assert.equal(maskedInlineRes.json().ok, true);

      // 4. Inline openai_compatible profile returning HTTP 401 -> HTTP 200 { ok: false, error } without crashing
      const badKeyRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/settings/test-llm",
        payload: {
          profile: {
            id: "byok-probe-401",
            name: "Bad Key",
            provider: "openai_compatible",
            baseUrl,
            apiKey: "sk-wrong-key",
            fastModel: "gpt-4o-mini",
            strongModel: "gpt-4o",
            allowedDomains: ["work"],
          },
        },
      });
      assert.equal(badKeyRes.statusCode, 200);
      const badKeyBody = badKeyRes.json();
      assert.equal(badKeyBody.ok, false);
      assert.ok(badKeyBody.latencyMs >= 0);
      assert.ok(
        typeof badKeyBody.error === "string" && badKeyBody.error.includes("401"),
        `Expected 401 error message, got: ${badKeyBody.error}`,
      );

      // 5. Reject forbidden apiKeyEnv (P1-6)
      const badEnvRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/settings/test-llm",
        payload: {
          profile: {
            id: "byok-bad-env",
            name: "Bad Env",
            provider: "openai_compatible",
            baseUrl,
            apiKeyEnv: "FEISHU_APP_SECRET",
            fastModel: "gpt-4o-mini",
            strongModel: "gpt-4o",
            allowedDomains: ["work"],
          },
        },
      });
      assert.equal(badEnvRes.statusCode, 400);
    } finally {
      await srv.close();
      await new Promise<void>((resolve) => mockOpenAiServer.close(() => resolve()));
    }
  });

  it("deduplicates EchoRelay's own dispatched outbound echo arriving back via native outbound sync under a different externalMsgId", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
    });
    try {
      // 1. Inbound message creates pending action
      const inbound = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "echo-in-1",
        chatType: "direct",
        contactExternalId: "ct_echo_test",
        contactName: "张敏",
        senderName: "张敏",
        content: "明天下午两点评审可以吗？",
      });
      assert.ok(inbound.action);

      // 2. Owner approves in Web UI -> EchoRelay sends with disclosure tag & creates 1 outbound message
      const approved = await srv.orchestrator.approveAction(inbound.action.id, {
        finalText: "可以的，明天下午两点准时参加。",
      });
      assert.equal(approved.ok, true);
      assert.ok(approved.outboundMessage);
      const sentContent = approved.outboundMessage.content;

      // 3. A second inbound arrives while bridge echoes back the FIRST sent bubble under a different archive msg_fp & coarse timestamp
      const inbound2 = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "echo-in-2",
        chatType: "direct",
        contactExternalId: "ct_echo_test",
        contactName: "张敏",
        senderName: "张敏",
        content: "顺便发一下会议链接",
      });
      assert.ok(inbound2.action);

      const coarseEarlierIso = new Date(Date.now() - 8 * 60_000).toISOString();
      const echoSync = await srv.orchestrator.handleNativeOutbound({
        channelId: "sim-work",
        externalMsgId: "archive_fp_different_id_001",
        chatType: "direct",
        contactExternalId: "ct_echo_test",
        contactName: "张敏",
        content: sentContent,
        timestamp: coarseEarlierIso,
      });

      assert.equal(echoSync.deduplicated, true);
      assert.equal(echoSync.resolvedCount, 0);
      assert.equal(echoSync.message.id, approved.outboundMessage.id);

      // Only 1 outbound message exists (NO duplicate bubble!), and inbound2's pending action stays open
      const outbounds = srv.repo.listRecentOutboundMessages("sim-work", inbound.contact.id, 10);
      assert.equal(outbounds.length, 1);
      assert.equal(srv.repo.getPendingActionById(inbound2.action.id)?.status, "pending");

      // 4. Genuine manual reply on native IM still inserts and resolves inbound2
      const manualReply = await srv.orchestrator.handleNativeOutbound({
        channelId: "sim-work",
        externalMsgId: "archive_fp_real_manual_002",
        chatType: "direct",
        contactExternalId: "ct_echo_test",
        contactName: "张敏",
        content: "好，链接稍后发你",
        timestamp: new Date().toISOString(),
      });
      assert.equal(manualReply.deduplicated, false);
      assert.equal(manualReply.resolvedCount, 1);
      assert.equal(srv.repo.getPendingActionById(inbound2.action.id)?.status, "resolved_by_owner");
      assert.equal(srv.repo.listRecentOutboundMessages("sim-work", inbound.contact.id, 10).length, 2);
    } finally {
      await srv.close();
    }
  });
});
