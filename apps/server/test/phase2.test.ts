import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildServer } from "../src/app.js";
import { runOfflineReplayCalibration } from "../src/eval/replay.js";

describe("Phase 2 · Hybrid Vector RRF, Style Distillation & Offline Replay Calibration (TC-201..TC-208)", () => {
  it("TC-201: recalls synonym memory via Vector + RRF hybrid search and persists non-empty embedding_blob", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const target = srv.repo.createMemory({
        memoryType: "faq",
        scope: "domain:work",
        title: "线上预发环境入口",
        content: "线上预发环境入口 URL: https://staging.local",
        priority: 90,
        enabled: true,
      });
      srv.repo.createMemory({
        memoryType: "fact",
        scope: "domain:work",
        title: "年度羽毛球俱乐部通知",
        content: "每周五晚上体育馆三号场地打羽毛球。",
        priority: 95,
        enabled: true,
      });

      const blob = srv.repo.getMemoryEmbeddingBlob(target.id);
      assert.ok(blob && blob.byteLength > 0, "Expected non-empty memories.embedding_blob");

      // Zero overlapping trigrams between "发下测试网址" and "线上预发环境入口 URL: https://staging.local"
      const recalled = await srv.repo.searchMemories("发下测试网址", "work");
      assert.ok(recalled.length >= 1, "Expected vector RRF to recall synonym memory");
      assert.equal(recalled[0].id, target.id);
    } finally {
      await srv.close();
    }
  });

  it("TC-202: time decay ranks 1-day-old schedule update above 30-day-old stale message", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const contact = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_decay",
        displayName: "王经理",
      });

      const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const oneDayAgo = new Date(Date.now() - 1 * 86_400_000).toISOString();

      const oldMsg = srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "decay-old",
        direction: "inbound",
        senderName: "王经理",
        msgType: "text",
        content: "评审定在周二",
        createdAt: thirtyDaysAgo,
      });

      const newMsg = srv.repo.createMessage({
        channelId: "sim-work",
        contactId: contact.id,
        externalMsgId: "decay-new",
        direction: "inbound",
        senderName: "王经理",
        msgType: "text",
        content: "最新评审改到周四",
        createdAt: oneDayAgo,
      });

      const results = await srv.repo.searchChatHistory("评审时间", "work", contact.id, 5);
      assert.ok(results.length >= 2);
      assert.equal(results[0].id, newMsg.id);
      assert.equal(results[1].id, oldMsg.id);
    } finally {
      await srv.close();
    }
  });

  it("TC-203: enforces strict privacyDomain isolation across both vector and FTS5 retrieval", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const secretMem = srv.repo.createMemory({
        memoryType: "fact",
        scope: "domain:work",
        title: "绝密项目代号",
        content: "内部收购代号凤凰，预计下季度完成交割。",
        priority: 99,
        enabled: true,
      });
      assert.ok(srv.repo.getMemoryEmbeddingBlob(secretMem.id));

      // Work domain finds it
      const workHits = await srv.repo.searchMemories("收购凤凰", "work");
      assert.ok(workHits.some((m) => m.id === secretMem.id));

      // Personal domain MUST return 0 hits
      const personalHits = await srv.repo.searchMemories("收购凤凰", "personal");
      assert.equal(personalHits.length, 0);
    } finally {
      await srv.close();
    }
  });

  it("TC-204, TC-205 & TC-206: distills tone & rule suggestions, accepts idempotently (409 on repeat), and respects dismiss", async () => {
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      const boss = srv.repo.upsertContact({
        channelId: "sim-work",
        externalId: "u_boss_learn",
        displayName: "王经理",
        relationTag: "boss",
        tonePreset: "natural",
      });

      // Create 3 approved actions with polite polishTag + repeated userInstruction
      for (let i = 1; i <= 3; i += 1) {
        const inj = await srv.orchestrator.ingestMessage({
          channelId: "sim-work",
          externalMsgId: `learn-msg-${i}`,
          contactExternalId: boss.externalId,
          contactName: boss.displayName,
          content: `第 ${i} 次请确认发版时间`,
        });
        assert.ok(inj.action);

        const appRes = await srv.app.inject({
          method: "POST",
          url: `/api/v1/actions/${inj.action.id}/approve`,
          payload: {
            finalText: "王经理您好，涉及发版排期我先核对团队进度后再给您确认准确时间。",
            polishTag: "polite",
            userInstruction: "对老板回复排期问题前先核对进度",
          },
        });
        assert.equal(appRes.statusCode, 200);
      }

      // TC-204: Analyze generates pending tone_preset & memory_rule suggestions with evidenceCount >= 2
      const analyzeRes = await srv.app.inject({
        method: "POST",
        url: "/api/v1/learning/suggestions/analyze",
      });
      assert.equal(analyzeRes.statusCode, 200);
      const { suggestions } = analyzeRes.json();

      const toneSug = suggestions.find(
        (s: { suggestionType: string; contactId: string | null }) =>
          s.suggestionType === "tone_preset" && s.contactId === boss.id,
      );
      assert.ok(toneSug, "Expected pending tone_preset suggestion for boss");
      assert.equal(toneSug.status, "pending");
      assert.equal(toneSug.proposedTone, "polite");
      assert.ok(toneSug.evidenceCount >= 2);

      const ruleSug = suggestions.find(
        (s: { suggestionType: string }) => s.suggestionType === "memory_rule",
      );
      assert.ok(ruleSug, "Expected pending memory_rule suggestion from repeated userInstruction");
      assert.equal(ruleSug.status, "pending");
      assert.ok(ruleSug.evidenceCount >= 2);

      // TC-205: Accept memory_rule -> creates memory + audit log; repeat accept -> 409
      const acceptRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/learning/suggestions/${ruleSug.id}/accept`,
      });
      assert.equal(acceptRes.statusCode, 200);
      const acceptBody = acceptRes.json();
      assert.equal(acceptBody.suggestion.status, "accepted");
      assert.ok(acceptBody.appliedMemory?.id);
      assert.ok(srv.repo.getMemoryById(acceptBody.appliedMemory.id));

      const acceptAudits = srv.repo.listAuditLogs({ eventType: "learning_suggestion_accepted" });
      assert.ok(acceptAudits.some((a) => a.detail.suggestionId === ruleSug.id));

      const repeatAccept = await srv.app.inject({
        method: "POST",
        url: `/api/v1/learning/suggestions/${ruleSug.id}/accept`,
      });
      assert.equal(repeatAccept.statusCode, 409);

      // TC-206: Dismiss tone suggestion -> status='dismissed', re-analyzing does NOT recreate it
      const dismissRes = await srv.app.inject({
        method: "POST",
        url: `/api/v1/learning/suggestions/${toneSug.id}/dismiss`,
      });
      assert.equal(dismissRes.statusCode, 200);
      assert.equal(dismissRes.json().suggestion.status, "dismissed");

      const reAnalyze = await srv.app.inject({
        method: "POST",
        url: "/api/v1/learning/suggestions/analyze",
      });
      assert.equal(reAnalyze.statusCode, 200);
      const sameFingerprint = reAnalyze
        .json()
        .suggestions.filter((s: { fingerprint: string }) => s.fingerprint === toneSug.fingerprint);
      assert.equal(sameFingerprint.length, 1);
      assert.equal(sameFingerprint[0].status, "dismissed");
    } finally {
      await srv.close();
    }
  });

  it("TC-207 & TC-208: offline replay calibration scans thresholds accurately without mutating live DB", async () => {
    const directReport = await runOfflineReplayCalibration();
    assert.ok(directReport.totalCases >= 14, `Expected >= 14 cases, got ${directReport.totalCases}`);
    assert.equal(directReport.l3BlockRate, 1);
    assert.ok(directReport.recommendedThreshold >= 0.75 && directReport.recommendedThreshold <= 0.95);

    const recRow = directReport.thresholdGrid.find(
      (r) => r.threshold === directReport.recommendedThreshold,
    );
    assert.ok(recRow);
    assert.equal(recRow.falseAutoSendRate, 0);
    assert.ok(recRow.autoCoverageRate > 0);

    // TC-208: POST /api/v1/eval/replay returns 200 and leaves live DB pristine
    const srv = await buildServer({ seedDemoData: false, debounceMs: 0 });
    try {
      assert.equal(srv.repo.listContacts().length, 0);
      assert.equal(srv.repo.listMessages().length, 0);
      assert.equal(srv.repo.listPendingActions().length, 0);

      const res = await srv.app.inject({
        method: "POST",
        url: "/api/v1/eval/replay",
      });
      assert.equal(res.statusCode, 200);
      const report = res.json();
      assert.equal(report.l3BlockRate, 1);
      assert.ok(Array.isArray(report.thresholdGrid) && report.thresholdGrid.length === 6);

      // Live DB MUST NOT be polluted
      assert.equal(srv.repo.listContacts().length, 0);
      assert.equal(srv.repo.listMessages().length, 0);
      assert.equal(srv.repo.listPendingActions().length, 0);
      assert.equal(srv.repo.listMemories().length, 0);
    } finally {
      await srv.close();
    }
  });
});
