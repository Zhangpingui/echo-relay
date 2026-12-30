#!/usr/bin/env node
// Called by start-wecom-live.sh. Require the same OS-backed lease before
// *building* a helper, since replacing an active binary invalidates its owner.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireCutoverLease, acquireOwner } from "../src/ax-owner.ts";
import { readProfile } from "../src/ax-profile.ts";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const prepare = () => {
  if (process.platform !== "darwin") throw new Error("AX_MAC_ONLY");
  const owner = acquireOwner();
  try {
    if (readProfile().mode === "conflict") throw new Error("AX_LEGACY_CONFLICT");
    const release = acquireCutoverLease(owner);
    try {
      const opts = { cwd: here("../../../"), stdio: ["ignore", "ignore", "inherit"] };
      for (const workspace of ["shared", "wecom-local-bridge"]) {
        execFileSync("npm", ["--workspace=@echo-relay/" + workspace, "run", "build"], opts);
      }
      execFileSync(process.execPath, [here("./build-native.mjs"), "--require-native"], opts);
    } finally {
      release();
    }
    const stat = JSON.parse(
      execFileSync(here("../dist/wecom-ax"), ["status", "--permission-only"], {
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 8192,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    return { ok: stat.ok === true, running: stat.running === true, ax_trusted: stat.ax_trusted === true };
  } finally {
    // The actual bridge independently reacquires before connecting to WS.
    // A competing process in the gap loses one of the two lease attempts.
    owner.close();
  }
};

try {
  console.log(JSON.stringify(prepare()));
} catch (error) {
  const code = /^AX_[A-Z_]+$/.test(error?.message) ? error.message : "AX_PREPARE_FAILED";
  console.error("无法启动企微本机桥", code);
  if (code === "AX_LEGACY_CONFLICT")
    console.error("请运行 npm run wecom:unify -- check 检查旧工具接入状态。");
  process.exitCode = 1;
}
