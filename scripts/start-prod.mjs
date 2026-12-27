#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const major = Number(process.versions.node.split(".")[0]);
if (Number.isNaN(major) || major < 24) {
  console.error(
    `[EchoRelay] Requires Node.js >= 24 (uses built-in node:sqlite). Current version: v${process.versions.node}.\n` +
      `请先升级到 Node.js 24 或更高版本后重试 (https://nodejs.org/)。`,
  );
  process.exit(1);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

function loadDotEnvIfExists(filePath) {
  if (!existsSync(filePath)) return {};
  const loaded = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      loaded[key] = val;
    }
  }
  return loaded;
}

const serverEntry = resolve(repoRoot, "apps/server/dist/index.js");
const webBuildId = resolve(repoRoot, "apps/web/.next/BUILD_ID");
if (!existsSync(serverEntry) || !existsSync(webBuildId)) {
  console.error(
    `[EchoRelay] Production build artifacts are missing. Please run "npm run build" before "npm start".\n` +
      `缺少构建产物，请先执行 npm run build 再运行 npm start。`,
  );
  process.exit(1);
}

const env = { ...loadDotEnvIfExists(resolve(repoRoot, ".env")), ...process.env };
const withWeComBridge =
  process.argv.includes("--with-wecom-bridge") ||
  env.ECHORELAY_START_WECOM_BRIDGE === "true";

const children = [
  spawn(process.execPath, [serverEntry], { cwd: repoRoot, stdio: "inherit", env }),
  spawn(npmCmd, ["--workspace=@echo-relay/web", "run", "start"], {
    cwd: repoRoot,
    stdio: "inherit",
    env,
    shell: isWin,
  }),
];

if (withWeComBridge) {
  children.push(
    spawn(process.execPath, [resolve(repoRoot, "bridges/wecom-local-bridge/dist/index.js")], {
      cwd: repoRoot,
      stdio: "inherit",
      env,
    }),
  );
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
