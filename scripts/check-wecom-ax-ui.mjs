// Optional TC-713 browser check. Requires an isolated static export, compiled
// server, Playwright and Chromium. Never point the browser at a running app.
// Test data lives in memory and both services use ephemeral loopback ports.
import { buildServer } from "../apps/server/dist/app.js";
import { once } from "node:events";
import http from "node:http";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join, extname, resolve } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const dir = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const WebSocket = require("ws");
const executablePath = process.env.ECHORELAY_TEST_CHROMIUM || undefined;
const root = join(dir, "apps", "web", "out");
assert(fs.existsSync(join(root, "index.html")), "Build the static web export before running this check");
const files = http.createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const p = resolve(root, "." + (path === "/" ? "/index.html" : path));
  if (!p.startsWith(root + "/") || !fs.existsSync(p) || !fs.statSync(p).isFile()) {
    res.writeHead(404);
    res.end();
    return;
  }
  const type =
    {
      ".js": "application/javascript",
      ".html": "text/html; charset=utf-8",
      ".css": "text/css",
      ".txt": "text/plain",
      ".woff2": "font/woff2",
      ".ico": "image/x-icon",
    }[extname(p)] ?? "application/octet-stream";
  res.setHeader("Content-Type", type);
  fs.createReadStream(p).pipe(res);
});
files.listen(0, "127.0.0.1");
await once(files, "listening");
const web = "http://127.0.0.1:" + files.address().port;
const token = randomUUID(),
  bridgeToken = randomUUID();
let srv, browser, page, ws;
const checks = [],
  blocked = [],
  errors = [];
try {
  srv = await buildServer({
    dbPath: ":memory:",
    seedDemoData: false,
    debounceMs: 0,
    allowedOrigins: [web],
    desktopSessionToken: token,
    bridgeToken,
    wecomBinPath: "/dev/null/no-cli",
    wecomArchiveDbPath: "/dev/null/no-archive",
    orchestratorOptions: {
      drafter: async () => ({
        executionPath: "workflow",
        toolTrace: [],
        draftCandidates: ["合成草稿"],
        confidence: 0.98,
        uncertaintyReason: "",
        citations: [],
        maxTurnsExceeded: false,
      }),
    },
  });
  const api = await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const { repo } = srv;
  const channelId = "wecom-local",
    name = "合成甲";
  const history = repo.upsertContact({
    channelId,
    externalId: name,
    displayName: name,
    autoWhitelist: true,
    replyMode: "auto",
    disambiguationHint: "原部门",
  });
  const { action, contact } = await srv.orchestrator.ingestMessage({
    channelId,
    contactExternalId: "ax2_fixture",
    externalMsgId: "axm_fixture_1",
    contactName: name,
    disambiguationHint: "新部门",
    content: "合成消息",
    meta: { source: "wecom_native_ax" },
  });
  assert(action?.id);
  repo.updatePendingAction(action.id, {
    status: "failed",
    riskLevel: "L3",
    policyHits: [{ code: "SEND_OUTCOME_UNKNOWN", severity: "L3", reason: "待核对" }],
    uncertaintyReason: "发送结果待核对",
  });
  ws = new WebSocket(api.replace(/^http/, "ws") + "/ws/bridge/wecom-local", {
    headers: { Authorization: "Bearer " + bridgeToken },
  });
  await once(ws, "open", { signal: AbortSignal.timeout(5000) });
  for (const frame of [
    {
      type: "bridge.hello",
      bridge_name: "本机测试",
      platform: "wecom",
      protocol_version: "1.0",
      capabilities: {
        send_text: true,
        fetch_history: false,
        supports_disambiguation: true,
        ax_guard: true,
        dry_run: false,
      },
    },
    {
      type: "bridge.heartbeat",
      ts: new Date().toISOString(),
      stats: { ax_health: { status: "identity_conflict", pendingReads: 2, pendingAck: 1 } },
    },
  ]) {
    const ack = once(ws, "message", { signal: AbortSignal.timeout(5000) });
    ws.send(JSON.stringify(frame));
    assert(JSON.parse(String((await ack)[0])).ok);
  }
  browser = await chromium.launch({ executablePath, headless: true });
  page = await browser.newPage({
    viewport: { width: 1370, height: 928 },
    locale: "zh-CN",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(4500);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if ([web, api].includes(u.origin)) return route.continue();
    blocked.push(u.origin);
    return route.abort();
  });
  await page.addInitScript(
    ({ api, token }) => {
      window.__ECHORELAY_API_BASE__ = api;
      window.__ECHORELAY_API_TOKEN__ = token;
    },
    { api, token },
  );
  await page.goto(web, { waitUntil: "domcontentloaded" });
  const nav = (text) => page.locator("nav").getByText(text, { exact: true }).click();
  const shows = async (text, scope = page) =>
    scope
      .getByText(text, { exact: typeof text === "string" })
      .first()
      .waitFor({ state: "visible" });
  await shows(/历史 · 待核 1/);
  await nav("联系人");
  await shows("历史记录");
  await shows("本机绑定");
  const mode = page.getByRole("combobox", { name: name + " 托管模式" });
  assert.equal(await mode.count(), 1);
  assert.equal(await mode.inputValue(), "draft");
  assert.equal(repo.getContactById(contact.id).autoWhitelist, false);
  checks.push("same display name, distinct history and draft contact, one active mode");
  await page.getByText("本机绑定", { exact: true }).click();
  await shows(/本机会话默认只拟草稿/);
  const allowed = page.getByRole("checkbox", { name: /允许白名单/ });
  assert.equal(await allowed.count(), 1);
  assert.equal(await allowed.isChecked(), false);
  await mode.selectOption("auto");
  await allowed.check();
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url() === api + "/api/v1/contacts/" + contact.id,
  );
  await page.getByRole("button", { name: "保存", exact: true }).first().click();
  assert((await saved).ok());
  assert.deepEqual(repo.getContactById(history.id), history);
  assert.equal(repo.getContactById(contact.id).replyMode, "auto");
  assert.equal(repo.getContactById(contact.id).autoWhitelist, true);
  checks.push("two explicit controls update synthetic new contact only");
  await nav("收件箱");
  await page.getByText(/历史 · 待核 1/).click();
  await page
    .locator("aside")
    .getByRole("button", { name: /合成甲/ })
    .first()
    .click();
  await shows(/请先打开企业微信核对原会话/);
  assert.equal(await page.locator("textarea:visible:not([disabled]):not([readonly])").count(), 0);
  assert.equal(await page.getByRole("button", { name: /确认发送|批准发送|自动发送/ }).count(), 0);
  checks.push("unknown visible in history, no editable composer or approval");
  await nav("设置");
  await page.getByText("消息通道", { exact: true }).click();
  const label = repo.getChannelById(channelId).displayName + " 默认模式";
  const config = page
    .getByLabel(label, { exact: true })
    .locator("..")
    .getByRole("button", { name: "配置" });
  await config.click();
  await shows("未探明");
  await shows("已连接");
  await shows("同名会话已暂停");
  await shows(/待查会话 2 个/);
  await shows(/逐条复核，自动回复另需授权/);
  checks.push("online independent of AX permission, guard and observation counters");
  const refresh = page.getByText("本机企业微信状态", { exact: true })
    .locator("..").getByRole("button", { name: "刷新" });
  for (const [ownerMode, expected] of [
    ["paired", "已连接 · 归档已接入"],
    ["conflict", "已暂停操作企微"],
    ["standalone", "已连接 · 独立运行"],
  ]) {
    const health = { status: "waiting", pendingReads: 0, pendingAck: 0, ownerMode };
    const received = once(ws, "message", { signal: AbortSignal.timeout(4000) });
    ws.send(JSON.stringify({ type: "bridge.heartbeat", ts: new Date().toISOString(),
      stats: { ax_health: health } }));
    assert.equal(JSON.parse(String((await received)[0])).ok, true);
    await refresh.click();
    await shows(expected);
    if (ownerMode === "conflict") await shows(/为避免两个程序同时切换会话/);
  }
  checks.push("single owner, paired archive and conflict pause shown from guarded heartbeat");
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ checks, blocked, errors }));
} catch (err) {
  console.error(JSON.stringify({ checks, blocked, errors }), err.message.replaceAll(token, "***"));
  process.exitCode = 1;
} finally {
  await browser?.close();
  ws?.terminate();
  await srv?.close();
  files.closeAllConnections();
  files.close();
}
