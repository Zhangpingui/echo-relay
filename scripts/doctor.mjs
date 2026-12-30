#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = process.cwd();
const checks = [];

function addCheck(name, status, detail) {
  checks.push({ name, status, detail });
}

// 1. Node.js >= 24 & native node:sqlite
const major = Number(process.versions.node.split(".")[0]);
addCheck(
  "Node.js Runtime",
  major >= 24 ? "PASS" : "FAIL",
  `v${process.versions.node} (requires >= 24 with native node:sqlite)`,
);

// 2. Build artifacts
const requiredArtifacts = [
  "packages/shared/dist/index.js",
  "packages/agent-runtime/dist/index.js",
  "apps/server/dist/index.js",
  "bridges/wecom-local-bridge/dist/index.js",
  "bridges/wechat-isolated-bridge/dist/index.js",
  "apps/web/.next/BUILD_ID",
];
const missingArtifacts = requiredArtifacts.filter((rel) => !existsSync(resolve(root, rel)));
addCheck(
  "Workspace Builds",
  missingArtifacts.length === 0 ? "PASS" : "WARN",
  missingArtifacts.length === 0
    ? "6/6 workspace build artifacts present"
    : `Missing ${missingArtifacts.length}: ${missingArtifacts.join(", ")} (run: npm run build)`,
);

// 3. .env & LLM API key presence (NEVER prints secret values!)
const envPath = resolve(root, ".env");
const envMap = process.env.ECHORELAY_SKIP_DOTENV !== "true" && existsSync(envPath)
  ? parseEnv(readFileSync(envPath, "utf8")) : {};
const keyNames = [
  "DEEPSEEK_API_KEY",
  "DASHSCOPE_API_KEY",
  "SILICONFLOW_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
];
const presentEnvKeys = keyNames.filter((k) => Boolean(process.env[k] || envMap[k]));

// 4. Local SQLite DB integrity & configured real LLM profiles
const dbPath = resolve(
  root,
  process.env.ECHORELAY_DB_PATH || envMap.ECHORELAY_DB_PATH || "data/agent_relay.db",
);
let inlineRealProfiles = [];
let boundRealProfiles = [];
if (existsSync(dbPath)) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const integrity = db.prepare("PRAGMA integrity_check").get();
    const ok = integrity?.integrity_check === "ok";
    const msgCount = db.prepare("SELECT COUNT(*) AS c FROM messages").get()?.c ?? 0;
    const contactCount = db.prepare("SELECT COUNT(*) AS c FROM contacts").get()?.c ?? 0;
    const openActions =
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM pending_actions WHERE status IN ('pending','buffering','sending')",
        )
        .get()?.c ?? 0;
    addCheck(
      "SQLite Database",
      ok ? "PASS" : "FAIL",
      `${ok ? "integrity ok" : "CORRUPT"} · ${contactCount} contacts · ${msgCount} messages · ${openActions} open actions`,
    );

    const profilesRow = db
      .prepare("SELECT value_json FROM system_settings WHERE key = 'llm_profiles'")
      .get();
    const channels = db
      .prepare("SELECT id, llm_profile_id FROM channels")
      .all();
    const boundIds = new Set(channels.map((c) => c.llm_profile_id));

    if (profilesRow?.value_json) {
      const profiles = JSON.parse(profilesRow.value_json);
      let ollamaReachable = null;
      for (const p of profiles) {
        if (p.provider === "mock") continue;
        let hasKey =
          Boolean(p.apiKey && String(p.apiKey).trim()) ||
          Boolean(p.apiKeyEnv && (process.env[p.apiKeyEnv] || envMap[p.apiKeyEnv]));
        if (p.provider === "ollama") {
          if (ollamaReachable === null) {
            try {
              const base = (p.baseUrl || "http://127.0.0.1:11434").replace(/\/v1\/?$/, "");
              const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1200) });
              ollamaReachable = r.ok;
            } catch {
              ollamaReachable = false;
            }
          }
          hasKey = ollamaReachable;
        }
        if (hasKey) inlineRealProfiles.push(`${p.id}(${p.provider})`);
        if (hasKey && boundIds.has(p.id)) boundRealProfiles.push(p.id);
      }
    }
  } catch (err) {
    addCheck("SQLite Database", "FAIL", err instanceof Error ? err.message : String(err));
  } finally {
    db?.close();
  }
} else {
  addCheck(
    "SQLite Database",
    "INFO",
    `Not initialized yet (${dbPath}) — will be created automatically on first server start`,
  );
}

const llmReady = presentEnvKeys.length > 0 || inlineRealProfiles.length > 0;
addCheck(
  "LLM Provider Readiness",
  llmReady ? "PASS" : "INFO",
  llmReady
    ? `Ready (${[...presentEnvKeys, ...inlineRealProfiles].join(", ")}${boundRealProfiles.length > 0 ? `; bound: ${boundRealProfiles.join(",")}` : "; still using mock on channels"})`
    : "Zero-key Mock mode active (add your API key in Settings -> LLM 模型路由 or .env)",
);

// 5. Built-in Open-Source Desktop WeCom Bridge (macOS AX / Windows UIA)
const nativeBinName = process.platform === "win32" ? "wecom-uia.exe" : "wecom-ax";
const nativeLabel = process.platform === "win32" ? "native-uia" : "native-ax";
const builtinWeComNative = join(root, "bridges/wecom-local-bridge/dist", nativeBinName);
const wecomArchive = join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
const wecomCli = join(homedir(), ".local/bin/wecom");
if (
  process.platform === "darwin" ||
  process.platform === "win32" ||
  existsSync(builtinWeComNative) ||
  existsSync(wecomCli)
) {
  // Strictly non-executing: never invoke native helper or legacy CLI during preflight.
  const axNote =
    process.platform === "win32"
      ? "请在消息通道中查看本机 UIA 桥状态（Windows 默认只读）"
      : "请在消息通道中查看本机桥最近一次权限探测";
  addCheck(
    "Local WeCom Bridge",
    "INFO",
    `${nativeLabel}=${existsSync(builtinWeComNative) ? "ready" : "not-built"}${process.platform !== "win32" && existsSync(wecomArchive) ? " · external-archive=found" : ""} · ${axNote}`,
  );
}

// 6. Live Server Health Check
const port = Number(process.env.PORT || envMap.PORT || 4100);
const apiBase = "http://127.0.0.1:" + port;
try {
  const res = await fetch(apiBase + "/api/v1/health", {
    redirect: "error", signal: AbortSignal.timeout(2000),
  });
  const health = res.ok ? await res.json() : {};
  if (health.status === "healthy") {
    const access = health.authRequired ? "authentication required" : "local access";
    addCheck("Live Server API", "PASS", apiBase + " reachable · " + access);
  } else {
    addCheck("Live Server API", "WARN", apiBase + " did not report healthy (HTTP " + res.status + ")");
  }
} catch {
  addCheck("Live Server API", "INFO", apiBase + " not running (start with npm run dev or npm start)");
}

// Print compact aligned summary
console.log("\nEchoRelay Preflight Doctor\n" + "─".repeat(56));
let hasFailure = false;
for (const c of checks) {
  if (c.status === "FAIL") hasFailure = true;
  const tag = `[${c.status}]`.padEnd(7);
  console.log(`${tag} ${c.name.padEnd(23)} ${c.detail}`);
}
console.log("─".repeat(56));
if (hasFailure) {
  process.exitCode = 1;
}
