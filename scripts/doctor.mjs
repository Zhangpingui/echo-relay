#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
const envMap = {};
if (existsSync(envPath)) {
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      envMap[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
}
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
        if (boundIds.has(p.id)) boundRealProfiles.push(p.id);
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

// 5. Built-in Open-Source macOS WeCom Bridge
const builtinWeComAx = join(root, "bridges/wecom-local-bridge/dist/wecom-ax");
const wecomArchive = join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
const wecomCli = join(homedir(), ".local/bin/wecom");
if (process.platform === "darwin" || existsSync(builtinWeComAx) || existsSync(wecomCli)) {
  let axNote = "未编译内置 wecom-ax（运行 npm run build 自动编译）";
  if (existsSync(builtinWeComAx)) {
    try {
      const out = execFileSync(builtinWeComAx, ["status"], { timeout: 3500, encoding: "utf8" });
      const parsed = JSON.parse(out.trim());
      axNote = parsed.status_summary || (parsed.ax_trusted ? "AX 已授权" : "AX 未授权");
    } catch {
      axNote = "wecom-ax status check failed";
    }
  } else if (existsSync(wecomCli)) {
    try {
      const out = execFileSync(wecomCli, ["status"], { timeout: 3500, encoding: "utf8" });
      axNote = out.includes("AX权限: 已授权")
        ? "AX 已授权"
        : out.includes("AX权限: 未授权")
          ? "AX 未授权 (dry-run only)"
          : out.split("\n")[0]?.slice(0, 80) || "status ok";
    } catch {
      axNote = "wecom status check failed";
    }
  }
  addCheck(
    "Local WeCom Bridge",
    axNote.includes("已授权") ? "PASS" : "INFO",
    `native-ax=${existsSync(builtinWeComAx) ? "ready" : "not-built"}${existsSync(wecomArchive) ? " · external-archive=found" : ""} · ${axNote}`,
  );
}

// 6. Live Server Health Check
const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:4100";
try {
  const res = await fetch(`${apiBase}/api/v1/channels`, { signal: AbortSignal.timeout(2000) });
  if (res.ok) {
    const data = await res.json();
    const online = (data.channels || []).filter((c) => c.status === "online").map((c) => c.id);
    addCheck("Live Server API", "PASS", `${apiBase} reachable · online channels: ${online.join(", ") || "none"}`);
  } else {
    addCheck("Live Server API", "WARN", `${apiBase} returned HTTP ${res.status}`);
  }
} catch {
  addCheck("Live Server API", "INFO", `${apiBase} not running (start with: npm run dev or npm start)`);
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
