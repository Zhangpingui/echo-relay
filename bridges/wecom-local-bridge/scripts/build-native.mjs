#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const srcPath = join(pkgRoot, "native", "wecom-ax.swift");
const distDir = join(pkgRoot, "dist");
const outBin = join(distDir, "wecom-ax");
const requireNative = process.argv.includes("--require-native");

if (process.platform !== "darwin") {
  console.log("[wecom-ax] Skipping macOS native Swift helper compilation on non-darwin platform.");
  process.exit(0);
}

if (!existsSync(srcPath)) {
  console.error(`[wecom-ax] Missing Swift source at ${srcPath}`);
  process.exit(1);
}

// Skip recompile if binary exists and is newer than Swift source
if (existsSync(outBin)) {
  const srcMtime = statSync(srcPath).mtimeMs;
  const binMtime = statSync(outBin).mtimeMs;
  if (binMtime >= srcMtime) {
    console.log(`[wecom-ax] Native binary is up to date (${outBin})`);
    process.exit(0);
  }
}

const swiftCheck = spawnSync("swiftc", ["--version"], { stdio: "ignore" });
if (swiftCheck.error || swiftCheck.status !== 0) {
  const msg =
    "[wecom-ax] swiftc not found. Install Xcode Command Line Tools (`xcode-select --install`) to compile the macOS WeCom bridge.";
  if (requireNative) {
    console.error(`${msg}\n未检测到 swiftc，请先在终端运行 xcode-select --install 安装命令行工具后再启动企业微信本机桥。`);
    process.exit(1);
  }
  console.warn(
    `${msg}\n[wecom-ax] Skipping native WeCom helper build (Web / Feishu / WeCom Official App work normally without it).`,
  );
  process.exit(0);
}

mkdirSync(distDir, { recursive: true });
try {
  execFileSync("swiftc", ["-O", srcPath, "-o", outBin], { stdio: "inherit" });
  console.log(`[wecom-ax] Compiled macOS Accessibility helper -> ${outBin}`);
} catch {
  const msg =
    "[wecom-ax] Failed to compile native/wecom-ax.swift. Verify Xcode Command Line Tools (`xcode-select --install`).";
  if (requireNative) {
    console.error(msg);
    process.exit(1);
  }
  console.warn(`${msg}\n[wecom-ax] Continuing workspace build without native macOS WeCom helper.`);
  process.exit(0);
}
