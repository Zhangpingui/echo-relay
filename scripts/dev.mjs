#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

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

const env = { ...loadDotEnvIfExists(resolve(process.cwd(), ".env")), ...process.env };
const withWeComBridge =
  process.argv.includes("--with-wecom-bridge") ||
  env.ECHORELAY_START_WECOM_BRIDGE === "true";

const children = [
  spawn("npm", ["--workspace=@echo-relay/server", "run", "dev"], { stdio: "inherit", env }),
  spawn("npm", ["--workspace=@echo-relay/web", "run", "dev"], { stdio: "inherit", env }),
];

if (withWeComBridge) {
  children.push(
    spawn("npm", ["--workspace=@echo-relay/wecom-local-bridge", "run", "dev"], {
      stdio: "inherit",
      env,
    }),
  );
}

function shutdown(signal) {
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
