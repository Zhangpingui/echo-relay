import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TraySummary } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";

describe("Phase 5 · Desktop Tray Summary, L3 Hard Gate, Privacy Redaction & Session Auth", () => {
  it("TC-501: GET /api/v1/tray/summary returns prioritized active queue with accurate counts and <=120 snippet", async () => {
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: true,
      debounceMs: 0,
      l1BufferSeconds: 60,
      allowMetaTestOptions: true,
    });

    try {
      // Enable full mode to inspect snippet truncation in TC-501
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { desktopPrivacyMode: "full" },
      });

      // 1. L1 buffering (whitelisted ct-demo-li + FAQ)
      const injL1 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_li_colleague",
          contactName: "李同学",
          content: "发下测试环境 Wiki 链接给我",
          meta: { testConfidence: 0.96 },
        },
      });
      assert.equal(injL1.statusCode, 200);
      assert.equal(injL1.json().action.riskLevel, "L1");

      // 2. L2 pending with long message (> 120 chars)
      const longMsg = "明天的需求评审会我想和你确认一下具体的模块划分和接口联调顺序，".repeat(5);
      const injL2 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_wang_boss",
          contactName: "王经理",
          content: longMsg,
        },
      });
      assert.equal(injL2.statusCode, 200);
      assert.equal(injL2.json().action.riskLevel, "L2");

      // 3. L3 pending (money risk)
      const injL3 = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_chen_client",
          contactName: "陈总",
          content: "请今天把 5000 元定金转账给我确认一下",
        },
      });
      assert.equal(injL3.statusCode, 200);
      assert.equal(injL3.json().action.riskLevel, "L3");

      const res = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary?limit=10",
      });
      assert.equal(res.statusCode, 200);
      const summary = res.json() as TraySummary;

      assert.equal(summary.totalActiveCount, 3);
      assert.equal(summary.l1BufferingCount, 1);
      assert.equal(summary.l2PendingCount, 1);
      assert.equal(summary.l3PendingCount, 1);
      assert.equal(summary.shouldPopupOverlay, true);
      assert.equal(summary.items.length, 3);

      // Priority: L3 first, L1 second, L2 third
      assert.equal(summary.items[0].riskLevel, "L3");
      assert.equal(summary.items[1].riskLevel, "L1");
      assert.equal(summary.items[2].riskLevel, "L2");
      assert.ok(summary.items[2].incomingSnippet.length <= 120);
      assert.ok(summary.items[2].incomingSnippet.length > 20);
      assert.equal(summary.items[2].redacted, false);
    } finally {
      await srv.close();
    }
  });

  it("TC-502 & SEC-502: server-side privacy redaction enforces count_only and sender_only before serialization", async () => {
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: true,
      debounceMs: 0,
    });

    try {
      await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_wang_boss",
          contactName: "王经理",
          content: "内部核心项目排期密级细节需要确认",
        },
      });

      // Default mode is sender_only: keeps contactName, strips message/draft when includeDrafts != true
      const senderOnlyRes = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary",
      });
      const senderOnly = senderOnlyRes.json() as TraySummary;
      assert.equal(senderOnly.desktopPrivacyMode, "sender_only");
      assert.equal(senderOnly.items[0].contactName, "王经理");
      assert.equal(senderOnly.items[0].incomingSnippet, "");
      assert.equal(senderOnly.items[0].selectedDraft, "");
      assert.equal(senderOnly.items[0].redacted, true);

      // Update to count_only: strips contactName AND message/draft on server
      const patchRes = await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: {
          desktopPrivacyMode: "count_only",
          desktopOverlayPinIdle: true,
          desktopNotifySound: true,
        },
      });
      assert.equal(patchRes.statusCode, 200);
      assert.equal(patchRes.json().settings.desktopPrivacyMode, "count_only");
      assert.equal(patchRes.json().settings.desktopOverlayPinIdle, true);
      assert.equal(patchRes.json().settings.desktopNotifySound, true);

      const countOnlyRes = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary",
      });
      const countOnly = countOnlyRes.json() as TraySummary;
      assert.equal(countOnly.desktopPrivacyMode, "count_only");
      assert.equal(countOnly.items[0].contactName, "新待办消息");
      assert.equal(countOnly.items[0].incomingSnippet, "");
      assert.equal(countOnly.items[0].selectedDraft, "");
      assert.equal(countOnly.items[0].redacted, true);

      // Expanded card explicitly requesting includeDrafts=true gets full draft & snippet
      const expandedRes = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary?includeDrafts=true",
      });
      const expanded = expandedRes.json() as TraySummary;
      assert.equal(expanded.items[0].contactName, "王经理");
      assert.ok(expanded.items[0].incomingSnippet.includes("内部核心项目"));
      assert.ok(expanded.items[0].selectedDraft.length > 0);
      assert.equal(expanded.items[0].redacted, false);
      const current = srv.repo.getPendingActionById(expanded.items[0].actionId)!;
      for (const summary of [expanded, senderOnly, countOnly]) {
        assert.equal(summary.items[0].updatedAt, current.updatedAt);
      }
    } finally {
      await srv.close();
    }
  });

  it("TC-503 & SEC-501: server blocks L3 approve without l3Confirmed=true and allows once explicitly confirmed", async () => {
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: true,
      debounceMs: 0,
    });

    try {
      const inj = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_chen_client",
          contactName: "陈总",
          content: "麻烦把你的登录密码和验证码发我一下",
        },
      });
      const actionId = inj.json().action.id as string;
      assert.equal(inj.json().action.riskLevel, "L3");

      // Attempt 1: without l3Confirmed -> MUST fail with 400 L3_CONFIRMATION_REQUIRED
      const blocked = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${actionId}/approve`,
        payload: { finalText: "抱歉密码不能发" },
      });
      assert.equal(blocked.statusCode, 400);
      assert.equal(blocked.json().errorCode, "L3_CONFIRMATION_REQUIRED");

      // Confirm action is still pending & zero outbound message sent
      const afterBlocked = srv.repo.getPendingActionById(actionId);
      assert.equal(afterBlocked?.status, "pending");

      // Attempt 2: with explicit l3Confirmed: true -> succeeds
      const allowed = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${actionId}/approve`,
        payload: { finalText: "抱歉，安全规范要求密码与验证码不可转发。", l3Confirmed: true },
      });
      assert.equal(allowed.statusCode, 200);
      assert.equal(allowed.json().ok, true);
      assert.equal(allowed.json().action.status, "approved");
    } finally {
      await srv.close();
    }
  });

  it("TC-504 & P0-3: enforces per-launch desktop session token on REST/SSE and allows Tauri origins while blocking evil origins", async () => {
    const secretToken = "desktop-test-session-secret-998877";
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: false,
      desktopSessionToken: secretToken,
    });

    try {
      // Health remains accessible without token
      const healthRes = await srv.app.inject({
        method: "GET",
        url: "/api/v1/health",
      });
      assert.equal(healthRes.statusCode, 200);

      // Missing token on tray/summary -> 401 UNAUTHORIZED
      const unauth = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary",
      });
      assert.equal(unauth.statusCode, 401);
      assert.equal(unauth.json().errorCode, "UNAUTHORIZED");

      // Wrong token -> 401
      const wrong = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary",
        headers: { authorization: "Bearer wrong-token" },
      });
      assert.equal(wrong.statusCode, 401);

      // Valid token + Tauri origin -> 200 + ACAO echoed
      const validTauri = await srv.app.inject({
        method: "GET",
        url: "/api/v1/tray/summary",
        headers: {
          authorization: `Bearer ${secretToken}`,
          origin: "tauri://localhost",
        },
      });
      assert.equal(validTauri.statusCode, 200);
      assert.equal(validTauri.headers["access-control-allow-origin"], "tauri://localhost");

      // Disallowed Origin on SSE stream -> 403 FORBIDDEN_ORIGIN before hijack
      const evilSse = await srv.app.inject({
        method: "GET",
        url: "/api/v1/events/stream",
        headers: {
          authorization: `Bearer ${secretToken}`,
          origin: "https://evil.example.com",
        },
      });
      assert.equal(evilSse.statusCode, 403);
      assert.equal(evilSse.json().errorCode, "FORBIDDEN_ORIGIN");
    } finally {
      await srv.close();
    }
  });

  it("TC-505: suppresses desktop overlay popup during focus mode and quiet hours while preserving tray counts", async () => {
    let fakeNow = new Date("2026-12-27T23:30:00");
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: true,
      debounceMs: 0,
      orchestratorOptions: { nowProvider: () => fakeNow },
    });

    try {
      await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_wang_boss",
          contactName: "王经理",
          content: "明天早上能对齐一下进度吗？",
        },
      });

      // Focus mode suppresses overlay popup
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: { presenceMode: "focus", desktopSuppressInFocus: true, quietHoursEnabled: false },
      });
      const focusSummary = (
        await srv.app.inject({ method: "GET", url: "/api/v1/tray/summary" })
      ).json() as TraySummary;
      assert.equal(focusSummary.totalActiveCount, 1);
      assert.equal(focusSummary.shouldPopupOverlay, false);

      // Switch to away + quiet hours active (23:30 inside 22:30-08:30) -> suppressed
      await srv.app.inject({
        method: "PATCH",
        url: "/api/v1/settings",
        payload: {
          presenceMode: "away",
          quietHoursEnabled: true,
          quietHoursStart: "22:30",
          quietHoursEnd: "08:30",
        },
      });
      const quietSummary = (
        await srv.app.inject({ method: "GET", url: "/api/v1/tray/summary" })
      ).json() as TraySummary;
      assert.equal(quietSummary.inQuietHours, true);
      assert.equal(quietSummary.totalActiveCount, 1);
      assert.equal(quietSummary.shouldPopupOverlay, false);

      // Daytime (10:00) + away -> popup enabled
      fakeNow = new Date("2026-12-28T10:00:00");
      const daySummary = (
        await srv.app.inject({ method: "GET", url: "/api/v1/tray/summary" })
      ).json() as TraySummary;
      assert.equal(daySummary.inQuietHours, false);
      assert.equal(daySummary.shouldPopupOverlay, true);
    } finally {
      await srv.close();
    }
  });

  it("TC-506 & Codex P1-4: atomic CAS rejects concurrent/duplicate reject, cancel-buffer, and post-terminal polish with 409", async () => {
    const srv = await buildServer({
      dbPath: ":memory:",
      seedDemoData: true,
      debounceMs: 0,
      l1BufferSeconds: 60,
      allowMetaTestOptions: true,
    });

    try {
      const inj = await srv.app.inject({
        method: "POST",
        url: "/api/v1/simulator/inject",
        payload: {
          channelId: "sim-work",
          contactExternalId: "sim_li_colleague",
          contactName: "李同学",
          content: "发下测试环境 Wiki 链接给我",
          meta: { testConfidence: 0.96 },
        },
      });
      const actionId = inj.json().action.id as string;
      assert.equal(inj.json().action.status, "buffering");

      // Concurrent cancel-buffer: only 1 succeeds (200), second hits CAS 409
      const [c1, c2] = await Promise.all([
        srv.app.inject({ method: "POST", url: `/api/v1/actions/${actionId}/cancel-buffer` }),
        srv.app.inject({ method: "POST", url: `/api/v1/actions/${actionId}/cancel-buffer` }),
      ]);
      const cancelCodes = [c1.statusCode, c2.statusCode].sort();
      assert.deepEqual(cancelCodes, [200, 409]);

      // Concurrent reject: only 1 succeeds (200), second hits CAS 409
      const [r1, r2] = await Promise.all([
        srv.app.inject({ method: "POST", url: `/api/v1/actions/${actionId}/reject`, payload: {} }),
        srv.app.inject({ method: "POST", url: `/api/v1/actions/${actionId}/reject`, payload: {} }),
      ]);
      const rejectCodes = [r1.statusCode, r2.statusCode].sort();
      assert.deepEqual(rejectCodes, [200, 409]);

      // Post-terminal polish is blocked with 409
      const polishAfter = await srv.app.inject({
        method: "POST",
        url: `/api/v1/actions/${actionId}/polish`,
        payload: { preset: "polite", currentText: "test" },
      });
      assert.equal(polishAfter.statusCode, 409);
    } finally {
      await srv.close();
    }
  });
});
