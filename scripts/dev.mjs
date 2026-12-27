#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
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
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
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

const env = { ...loadDotEnvIfExists(resolve(repoRoot, ".env")), ...process.env };

// Ensure internal workspace packages are built before starting dev mode on a fresh clone
const requiredInternalBuilds = [
  { pkg: "@echo-relay/shared", artifact: resolve(repoRoot, "packages/shared/dist/index.js") },
  {
    pkg: "@echo-relay/agent-runtime",
    artifact: resolve(repoRoot, "packages/agent-runtime/dist/index.js"),
  },
];

for (const item of requiredInternalBuilds) {
  if (!existsSync(item.artifact)) {
    console.log(`[EchoRelay] First-run setup: building ${item.pkg}...`);
    const res = spawnSync(npmCmd, ["--workspace", item.pkg, "run", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
      env,
      shell: isWin,
    });
    if (res.status !== 0) {
      console.error(`[EchoRelay] Failed to build prerequisite workspace ${item.pkg}.`);
      process.exit(res.status ?? 1);
    }
  }
}

const withWeComBridge =
  process.argv.includes("--with-wecom-bridge") ||
  env.ECHORELAY_START_WECOM_BRIDGE === "true";

const spawnNpm = (args) =>
  spawn(npmCmd, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env,
    shell: isWin,
  });

const children = [
  spawnNpm(["--workspace=@echo-relay/server", "run", "dev"]),
  spawnNpm(["--workspace=@echo-relay/web", "run", "dev"]),
];

if (withWeComBridge) {
  children.push(spawnNpm(["--workspace=@echo-relay/wecom-local-bridge", "run", "dev"]));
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
