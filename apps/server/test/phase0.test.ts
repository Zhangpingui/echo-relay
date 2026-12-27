import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ServerSseEvent } from "@echo-relay/shared";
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

describe("Phase 0 · Core Pipeline, Memory, Buffer, Polish & Persistence", () => {
  it("TC-001: deduplicates identical (channel_id, external_msg_id)", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const payload = {
        channelId: "sim-work",
        externalMsgId: "sim-001",
        contactExternalId: "u_dedup",
        contactName: "测试同事",
        content: "明天开会链接发我下",
      };

      const res1 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload,
      });
      assert.equal(res1.statusCode, 200);
      const body1 = res1.json();
      assert.equal(body1.deduplicated, false);
      assert.ok(body1.action);

      const res2 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload,
      });
      assert.equal(res2.statusCode, 200);
      const body2 = res2.json();
      assert.equal(body2.deduplicated, true);

      const messages = srv.repo.listMessages({ channelId: "sim-work" });
      const actions = srv.repo.listPendingActions({ channelId: "sim-work" });
      assert.equal(messages.length, 1);
      assert.equal(actions.length, 1);
    } finally {
      await srv.close();
    }
  });

  it("TC-002: debounces 4 rapid bubbles from the same contact into 1 batch and 1 action", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 150 });
    try {
      const bubbles = ["在吗", "问个事", "明天开会", "几点"];
      for (let i = 0; i < bubbles.length; i += 1) {
        const res = await srv.app.inject({
          method: "POST",
          url: "/api/v1/simulator/inject",
          payload: {
            channelId: "sim-work",
            externalMsgId: `burst-${i}`,
            contactExternalId: "u_burst",
            contactName: "连发同事",
            content: bubbles[i],
          },
        });
        assert.equal(res.statusCode, 200);
        if (i < bubbles.length - 1) {
          await sleep(15);
        }
      }

      // Wait until the 150ms quiet window flushes
      await waitUntil(() => srv.repo.listPendingActions().length === 1, 2000);

      const actions = srv.repo.listPendingActions();
      assert.equal(actions.length, 1);
      const action = actions[0];
      for (const line of bubbles) {
        assert.ok(
          action.triggerSummary.includes(line),
          `Expected triggerSummary to include "${line}", got: ${action.triggerSummary}`,
        );
      }

      const messages = srv.repo.listMessages({ contactId: action.contactId });
      assert.equal(messages.length, 4);
      const batchIds = new Set(messages.map((m) => m.batchId));
      assert.equal(batchIds.size, 1);
      assert.equal(messages[0].batchId, action.triggerBatchId);
    } finally {
      await srv.close();
    }
  });

  it("TC-003: processes concurrent messages from different contacts independently", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 80 });
    try {
      await Promise.all([
        srv.app.inject({
          method: "POST",
          url: "/api/v1/simulator/inject",
          payload: {
            channelId: "sim-work",
            externalMsgId: "pair-a",
            contactExternalId: "u_a",
            contactName: "同事A",
            content: "文档链接发我一下",
          },
        }),
        srv.app.inject({
          method: "POST",
          url: "/api/v1/simulator/inject",
          payload: {
            channelId: "sim-work",
            externalMsgId: "pair-b",
            contactExternalId: "u_b",
            contactName: "同事B",
            content: "下午评审几点开始",
          },
        }),
      ]);

      await waitUntil(() => srv.repo.listPendingActions().length === 2, 2000);
      const actions = srv.repo.listPendingActions();
      assert.equal(actions.length, 2);
      assert.notEqual(actions[0].triggerBatchId, actions[1].triggerBatchId);
      assert.notEqual(actions[0].contactId, actions[1].contactId);
    } finally {
      await srv.close();
    }
  });

  it("TC-004: cancels active L1 buffering action as expired when contact sends a follow-up", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferMsOverride: 400,
    });
    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_reentry",
        displayName: "李同学",
        replyMode: "auto",
        autoWhitelist: true,
        relationTag: "colleague",
      });

      const first = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "reentry-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "测试环境链接发我一下",
        testOptions: { overrideConfidence: 0.95 },
      });
      assert.ok(first.action);
      assert.equal(first.action.riskLevel, "L1");
      assert.equal(first.action.status, "buffering");

      await sleep(80);

      // Follow-up message arrives before the 400ms buffer expires
      const second = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "reentry-2",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "算了不用了",
        testOptions: { overrideConfidence: 0.72 },
      });
      assert.ok(second.action);

      const oldAction = srv.repo.getPendingActionById(first.action.id, false)!;
      assert.equal(oldAction.status, "expired");

      // Wait past original buffer deadline and verify old action NEVER sent
      await sleep(450);
      const oldAfter = srv.repo.getPendingActionById(first.action.id, false)!;
      assert.equal(oldAfter.status, "expired");
      const outbounds = srv.repo
        .listMessages({ contactId: contact.id })
        .filter((m) => m.direction === "outbound");
      assert.equal(outbounds.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-005: mute and observe contacts store messages without creating pending actions", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_mute",
        displayName: "免打扰群",
        replyMode: "mute",
      });
      srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_observe",
        displayName: "只读观察群",
        replyMode: "observe",
      });

      await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "mute-1",
        contactExternalId: "u_mute",
        contactName: "免打扰群",
        content: "日常刷屏消息",
      });
      await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "obs-1",
        contactExternalId: "u_observe",
        contactName: "只读观察群",
        content: "项目同步纪要",
      });

      assert.equal(srv.repo.listMessages({ channelId: "sim-work" }).length, 2);
      assert.equal(srv.repo.listPendingActions().length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-006: draft-mode contact never auto-sends even with 0.96 confidence", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_draft",
        displayName: "普通联系人",
        replyMode: "draft",
        autoWhitelist: false,
      });

      const res = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "draft-1",
        contactExternalId: "u_draft",
        contactName: "普通联系人",
        content: "早安，今天顺顺利利",
        testOptions: { overrideConfidence: 0.96 },
      });

      assert.ok(res.action);
      assert.equal(res.action.riskLevel, "L2");
      assert.equal(res.action.status, "pending");
      assert.ok(res.action.policyHits.some((h) => h.code === "NOT_WHITELISTED"));
    } finally {
      await srv.close();
    }
  });

  it("TC-007: FAQ memory created via API is recalled via FTS5 and cited in action", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const memRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/memories",
        payload: {
          memoryType: "faq",
          scope: "domain:work",
          title: "测试环境入口",
          content: "测试环境地址是 https://wiki.local/test",
          priority: 90,
        },
      });
      assert.equal(memRes.statusCode, 201);
      const { memory } = memRes.json();

      const recalled = await srv.repo.searchMemories("发下测试环境链接", "work");
      assert.ok(recalled.some((m) => m.id === memory.id));

      const injRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          externalMsgId: "faq-001",
          contactExternalId: "u_qa",
          contactName: "测试同学",
          content: "发下测试环境链接",
        },
      });
      assert.equal(injRes.statusCode, 200);
      const { action } = injRes.json();
      assert.ok(action);
      assert.ok(
        action.citations.some((c: { sourceId: string }) => c.sourceId === memory.id),
        `Expected citations to contain memory ${memory.id}, got: ${JSON.stringify(action.citations)}`,
      );
    } finally {
      await srv.close();
    }
  });

  it("TC-008: enforces strict privacy domain isolation between work and personal", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      // Seed work-domain history and memory containing "Apollo"
      const workContact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_work_apollo",
        displayName: "研发同事",
      });
      srv.repo.createMessage({
        channelId: "sim-work",
        contactId: workContact.id,
        externalMsgId: "work-apollo-1",
        direction: "inbound",
        senderName: "研发同事",
        msgType: "text",
        content: "内部项目代号 Apollo 下周三灰度发布",
      });
      const workMemory = srv.repo.createMemory({
        memoryType: "fact",
        scope: "domain:work",
        title: "内部项目代号 Apollo",
        content: "内部项目代号 Apollo 的负责人是架构组，禁止对外披露。",
        priority: 95,
        enabled: true,
      });

      // Verify work domain DOES find it
      const workMsgs = await srv.repo.searchChatHistory("Apollo 项目进展如何", "work");
      const workMems = await srv.repo.searchMemories("Apollo 项目进展如何", "work");
      assert.ok(workMsgs.length >= 1);
      assert.ok(workMems.some((m) => m.id === workMemory.id));

      // Verify personal domain gets ZERO work hits
      const personalMsgs = await srv.repo.searchChatHistory("Apollo 项目进展如何", "personal");
      const personalMems = await srv.repo.searchMemories("Apollo 项目进展如何", "personal");
      assert.equal(personalMsgs.length, 0);
      assert.equal(personalMems.length, 0);

      // End-to-end injection on personal channel must not cite any work records
      const res = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-personal",
          externalMsgId: "personal-apollo-1",
          contactExternalId: "u_friend_1",
          contactName: "小明",
          content: "Apollo 项目进展如何",
        },
      });
      assert.equal(res.statusCode, 200);
      const { action } = res.json();
      assert.ok(action);
      assert.equal(
        action.citations.some((c: { sourceId: string }) => c.sourceId === workMemory.id),
        false,
      );
      assert.equal(
        action.citations.some((c: { excerpt: string }) => c.excerpt.includes("内部项目代号 Apollo")),
        false,
      );
    } finally {
      await srv.close();
    }
  });

  it("TC-013: L1 whitelisted high-confidence action buffers then auto-sends with outbound + audit", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferMsOverride: 120,
    });
    try {
      srv.repo.createMemory({
        memoryType: "faq",
        scope: "domain:work",
        title: "测试环境链接",
        content: "测试环境地址 https://wiki.internal/test-env",
        priority: 90,
        enabled: true,
      });
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_whitelist",
        displayName: "白名单同事",
        replyMode: "auto",
        autoWhitelist: true,
        relationTag: "colleague",
      });

      const res = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "l1-auto-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "发下测试环境链接",
        testOptions: { overrideConfidence: 0.94 },
      });

      assert.ok(res.action);
      assert.equal(res.action.riskLevel, "L1");
      assert.equal(res.action.status, "buffering");
      assert.ok(res.action.bufferSendAt);

      await waitUntil(
        () => srv.repo.getPendingActionById(res.action!.id, false)?.status === "auto_sent",
        1500,
      );

      const finalAction = srv.repo.getPendingActionById(res.action.id, false)!;
      assert.equal(finalAction.status, "auto_sent");
      assert.ok(finalAction.finalSentText);
      assert.ok(finalAction.externalSentId);

      const outbounds = srv.repo
        .listMessages({ contactId: contact.id })
        .filter((m) => m.direction === "outbound");
      assert.equal(outbounds.length, 1);

      const audits = srv.repo.listAuditLogs({ actionId: finalAction.id, eventType: "auto_send" });
      assert.equal(audits.length, 1);
    } finally {
      await srv.close();
    }
  });

  it("TC-014: cancel-buffer stops L1 countdown and converts action to pending with 0 outbound", async () => {
    const srv = await buildServer({
      seedDemoData: false,
      debounceMs: 0,
      l1BufferMsOverride: 250,
    });
    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_cancel",
        displayName: "白名单同事2",
        replyMode: "auto",
        autoWhitelist: true,
      });

      const res = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "l1-cancel-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "收到谢谢",
        testOptions: { overrideConfidence: 0.94 },
      });
      assert.ok(res.action);
      assert.equal(res.action.status, "buffering");

      const cancelRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${res.action.id}/cancel-buffer`,
      });
      assert.equal(cancelRes.statusCode, 200);
      assert.equal(cancelRes.json().action.status, "pending");

      await sleep(320);

      const after = srv.repo.getPendingActionById(res.action.id, false)!;
      assert.equal(after.status, "pending");
      const outbounds = srv.repo
        .listMessages({ contactId: contact.id })
        .filter((m) => m.direction === "outbound");
      assert.equal(outbounds.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-015: low confidence (0.72 < 0.88) forces L2 pending even for whitelisted contact", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_lowconf",
        displayName: "白名单同事3",
        replyMode: "auto",
        autoWhitelist: true,
      });

      const res = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "lowconf-1",
        contactExternalId: contact.externalId,
        contactName: contact.displayName,
        content: "下个月底那个排期能确定下来吗",
        testOptions: { overrideConfidence: 0.72 },
      });

      assert.ok(res.action);
      assert.equal(res.action.riskLevel, "L2");
      assert.equal(res.action.status, "pending");
      assert.ok(res.action.policyHits.some((h) => h.code === "LOW_CONFIDENCE"));
      assert.ok(res.action.uncertaintyReason.length > 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-023 & TC-024: polish presets and custom instruction update draft without mutating original draft/citations", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      srv.repo.createMemory({
        memoryType: "faq",
        scope: "domain:work",
        title: "周会安排",
        content: "团队技术周会固定在周四下午 3 点。",
        priority: 85,
        enabled: true,
      });

      const injRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          externalMsgId: "polish-1",
          contactExternalId: "u_polish",
          contactName: "王经理",
          content: "周会时间可以提前到明天上午吗",
        },
      });
      const { action } = injRes.json();
      const originalFirstDraft = action.draftCandidates[0];
      const originalCitations = JSON.stringify(action.citations);

      const p1 = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/polish`,
        payload: { preset: "polite", currentText: originalFirstDraft },
      });
      assert.equal(p1.statusCode, 200);
      assert.ok(p1.json().polishedText.length > 0);

      const p2 = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/polish`,
        payload: { preset: "concise", currentText: originalFirstDraft },
      });
      assert.equal(p2.statusCode, 200);

      const p3 = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/polish`,
        payload: { preset: "decline", currentText: originalFirstDraft },
      });
      assert.equal(p3.statusCode, 200);
      assert.notEqual(p1.json().polishedText, p3.json().polishedText);

      // TC-024 custom natural language instruction
      const p4 = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/polish`,
        payload: {
          preset: "custom",
          instruction: "告诉他我周三下午才有空，客气点",
          currentText: originalFirstDraft,
        },
      });
      assert.equal(p4.statusCode, 200);
      const customBody = p4.json();
      assert.ok(
        customBody.polishedText.includes("周三下午"),
        `Expected polishedText to reflect 周三下午, got: ${customBody.polishedText}`,
      );

      // Verify ai_original_draft (draftCandidates[0]) & citations remain untouched
      const reloaded = srv.repo.getPendingActionById(action.id, false)!;
      assert.equal(reloaded.draftCandidates[0], originalFirstDraft);
      assert.equal(JSON.stringify(reloaded.citations), originalCitations);
    } finally {
      await srv.close();
    }
  });

  it("TC-025 & TC-026: approve writes outbound message + style_feedback diff and recalls it on next inquiry", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const inj1 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          externalMsgId: "fb-1",
          contactExternalId: "u_boss_fb",
          contactName: "王经理",
          content: "本周五下午评审会能准时发材料吗",
        },
      });
      const { action } = inj1.json();
      const originalDraft = action.draftCandidates[0];
      const humanEdited = "王经理您好，周五下午 2 点前我会把最终评审 PPT 发到群里，请您放心。";

      const approveRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${action.id}/approve`,
        payload: {
          finalText: humanEdited,
          polishTag: "manual_edit",
          userInstruction: "加具体时间点",
        },
      });
      assert.equal(approveRes.statusCode, 200);
      const approveBody = approveRes.json();
      assert.equal(approveBody.ok, true);
      assert.equal(approveBody.action.status, "approved");
      assert.equal(approveBody.outboundMessage.direction, "outbound");
      assert.equal(approveBody.feedback.aiOriginalDraft, originalDraft);
      assert.equal(approveBody.feedback.humanFinalText, humanEdited);
      assert.ok(approveBody.feedback.editDistanceRatio > 0);

      // TC-026: Next inquiry from same contact can recall this feedback sample
      const samples = await srv.repo.searchStyleFeedback(
        approveBody.action.contact.relationTag,
        "work",
        approveBody.action.contactId,
        5,
      );
      assert.ok(samples.some((s) => s.id === approveBody.feedback.id));
      assert.equal(samples[0].humanFinalText, humanEdited);
    } finally {
      await srv.close();
    }
  });

  it("TC-027: persists pending actions, memories, and kill switch state across SQLite restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "echorelay-persist-"));
    const dbPath = join(dir, "relay.db");
    try {
      const srv1 = await buildServer({ dbPath, seedDemoData: false, debounceMs: 0 });
      const mem = srv1.repo.createMemory({
        memoryType: "rule",
        scope: "global",
        title: "持久化测试规则",
        content: "所有对外时间承诺需本人复核。",
        priority: 90,
        enabled: true,
      });
      const inj = await srv1.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "persist-1",
        contactExternalId: "u_persist",
        contactName: "张工",
        content: "明天几点同步进度",
      });
      assert.ok(inj.action);
      srv1.orchestrator.setKillSwitch(true, "persistence_test");
      await srv1.close();

      // Reopen a brand new server instance against the same file DB
      const srv2 = await buildServer({ dbPath, seedDemoData: false });
      try {
        assert.equal(srv2.repo.getSettings().globalKillSwitch, true);
        assert.ok(srv2.repo.getMemoryById(mem.id));
        const restoredAction = srv2.repo.getPendingActionById(inj.action.id, false);
        assert.ok(restoredAction);
        assert.equal(restoredAction.status, "pending");
      } finally {
        await srv2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TC-028: SSE /api/v1/events/stream pushes action.created and action.updated within < 500ms", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    const received: ServerSseEvent[] = [];
    const controller = new AbortController();

    try {
      await srv.app.listen({ port: 0, host: "127.0.0.1" });
      const addr = srv.app.server.address();
      assert.ok(addr && typeof addr === "object");
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const sseRes = await fetch(`${baseUrl}/api/v1/events/stream`, {
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
      assert.ok(sseRes.body);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const readLoop = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const chunks = buffer.split("\n\n");
            buffer = chunks.pop() ?? "";
            for (const chunk of chunks) {
              const dataLine = chunk
                .split("\n")
                .find((line) => line.startsWith("data:"));
              if (!dataLine) continue;
              const jsonStr = dataLine.slice(5).trim();
              if (jsonStr) {
                received.push(JSON.parse(jsonStr) as ServerSseEvent);
              }
            }
          }
        } catch {
          // Stream aborted on cleanup
        }
      })();

      // Wait for initial heartbeat
      await waitUntil(() => received.some((e) => e.type === "heartbeat"), 1000);

      const t0 = Date.now();
      const injectResp = await fetch(`${baseUrl}/api/v1/simulator/inject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channelId: "sim-work",
          externalMsgId: "sse-msg-1",
          contactExternalId: "u_sse",
          contactName: "SSE测试人",
          content: "请问今天会议室在哪里",
        }),
      });
      const injectJson = (await injectResp.json()) as { action: { id: string } };
      assert.ok(injectJson.action?.id);

      await waitUntil(
        () =>
          received.some(
            (e) => e.type === "action.created" && e.payload.id === injectJson.action.id,
          ),
        500,
      );
      const createdLatency = Date.now() - t0;
      assert.ok(createdLatency < 500, `SSE action.created took ${createdLatency}ms`);

      const approveResp = await fetch(
        `${baseUrl}/api/v1/actions/${injectJson.action.id}/approve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ finalText: "在三楼 302 会议室。" }),
        },
      );
      assert.equal(approveResp.status, 200);

      await waitUntil(
        () =>
          received.some(
            (e) =>
              e.type === "action.updated" &&
              e.payload.id === injectJson.action.id &&
              e.payload.status === "approved",
          ),
        500,
      );

      controller.abort();
      await readLoop;
    } finally {
      controller.abort();
      await srv.close();
    }
  });

  it("Demo seeding, /simulator/batch, and TC-009/TC-010/TC-012 dual-path + maxTurns gate", async () => {
    const srv = await buildServer({ seedDemoData: true, debounceMs: 0 });
    try {
      const channels = srv.repo.listChannels();
      assert.equal(channels.length, 7);
      assert.ok(channels.some((c) => c.id === "wecom-app" && c.platform === "wecom"));
      assert.ok(channels.some((c) => c.id === "qq-onebot" && c.adapterType === "onebot_v11"));
      assert.ok(channels.some((c) => c.id === "wechat-isolated" && c.platform === "wechat"));
      const contacts = srv.repo.listContacts();
      assert.ok(contacts.some((c) => c.displayName === "王经理" && c.relationTag === "boss"));
      assert.ok(
        contacts.some(
          (c) => c.displayName === "李同学" && c.replyMode === "auto" && c.autoWhitelist,
        ),
      );
      assert.ok(contacts.some((c) => c.displayName === "陈总" && c.relationTag === "client"));
      assert.ok(contacts.some((c) => c.displayName === "小明" && c.channelId === "sim-personal"));
      assert.ok(srv.repo.listMemories().length >= 4);

      // TC-009: simple workflow path
      const simple = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "path-simple-1",
        contactExternalId: "sim_li_colleague",
        contactName: "李同学",
        content: "明天开会链接发我下",
      });
      assert.ok(simple.action);
      assert.equal(simple.action.executionPath, "workflow");

      // TC-010: complex multi-step inquiry triggers pi_agent_readonly path with <= 4 turns
      const complex = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "path-agent-1",
        contactExternalId: "sim_wang_boss",
        contactName: "王经理",
        content: "核对一下上周评审会结论和排期变更硬规则，确认本周能不能提前发版",
        testOptions: { forcePath: "pi_agent_readonly" },
      });
      assert.ok(complex.action);
      assert.equal(complex.action.executionPath, "pi_agent_readonly");
      assert.ok(complex.action.toolTrace.length >= 1);
      assert.ok(complex.action.toolTrace.length <= 4);

      // TC-012: forced infinite tool loop terminates at maxTurns and hits MAX_TURNS_REACHED L2 gate
      const capped = await srv.orchestrator.ingestMessage({
        channelId: "sim-work",
        externalMsgId: "path-cap-1",
        contactExternalId: "sim_li_colleague",
        contactName: "李同学",
        content: "请交叉比对历史记录和规则",
        testOptions: { forcePath: "pi_agent_readonly", forceInfiniteToolLoop: true },
      });
      assert.ok(capped.action);
      assert.equal(capped.action.riskLevel, "L2");
      assert.equal(capped.action.status, "pending");
      assert.ok(capped.action.policyHits.some((h) => h.code === "MAX_TURNS_REACHED"));
      assert.ok(capped.action.uncertaintyReason.includes("查证步数达上限"));

      // /api/v1/simulator/batch endpoint
      srv.repo.updateSettings({ debounceMs: 80 });
      const batchRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/batch",
        payload: {
          intervalMs: 10,
          messages: [
            {
              channelId: "sim-work",
              externalMsgId: "batch-ep-1",
              contactExternalId: "u_batch_ep",
              contactName: "批量测试",
              content: "第一句",
            },
            {
              channelId: "sim-work",
              externalMsgId: "batch-ep-2",
              contactExternalId: "u_batch_ep",
              contactName: "批量测试",
              content: "第二句",
            },
          ],
        },
      });
      assert.equal(batchRes.statusCode, 200);
      assert.equal(batchRes.json().count, 2);

      await waitUntil(
        () =>
          srv.repo
            .listPendingActions()
            .some(
              (a) =>
                a.triggerSummary.includes("第一句") && a.triggerSummary.includes("第二句"),
            ),
        1500,
      );
    } finally {
      await srv.close();
    }
  });
});
