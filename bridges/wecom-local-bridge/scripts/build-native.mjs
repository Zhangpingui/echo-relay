#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const distDir = join(pkgRoot, "dist");
const requireNative = process.argv.includes("--require-native");

if (process.platform === "darwin") {
  const srcPath = join(pkgRoot, "native", "wecom-ax.swift");
  const safetyPath = join(pkgRoot, "native", "AxSafety.swift");
  const leasePath = join(pkgRoot, "native", "AxLease.swift");
  const actionPath = join(pkgRoot, "native", "VerifiedReturn.swift");
  const outBin = join(distDir, "wecom-ax");

  if (!existsSync(srcPath) || !existsSync(safetyPath) || !existsSync(leasePath) || !existsSync(actionPath)) {
    console.error(`[wecom-ax] Missing Swift source at ${srcPath}`);
    process.exit(1);
  }

  // Skip recompile if binary exists and is newer than Swift source
  if (!requireNative && existsSync(outBin)) {
    const srcMtime = Math.max(
      statSync(srcPath).mtimeMs,
      statSync(safetyPath).mtimeMs,
      statSync(leasePath).mtimeMs,
      statSync(actionPath).mtimeMs,
      statSync(fileURLToPath(import.meta.url)).mtimeMs,
    );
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
      console.error(
        `${msg}\n未检测到 swiftc，请先在终端运行 xcode-select --install 安装命令行工具后再启动企业微信本机桥。`,
      );
      process.exit(1);
    }
    console.warn(
      `${msg}\n[wecom-ax] Skipping native WeCom helper build (Web / Feishu / WeCom Official App work normally without it).`,
    );
    process.exit(0);
  }

  mkdirSync(distDir, { recursive: true });
  try {
    // swiftc otherwise embeds the build machine's OS version, even with
    // MACOSX_DEPLOYMENT_TARGET set by the desktop packaging environment.
    const target = process.argv.find((a) => a.startsWith("--swift-target="))?.split("=")[1];
    execFileSync(
      "swiftc",
      ["-O", ...(target ? ["-target", target] : []),
        ...(requireNative ? ["-warnings-as-errors"] : []), safetyPath, leasePath, actionPath, srcPath, "-o", outBin],
      { stdio: "inherit" },
    );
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
} else if (process.platform === "win32") {
  const crateDir = join(pkgRoot, "native", "wecom-uia");
  const manifestPath = join(crateDir, "Cargo.toml");
  const sourceFiles = [
    manifestPath,
    join(crateDir, "src", "main.rs"),
    join(crateDir, "src", "safety.rs"),
    join(crateDir, "src", "lease.rs"),
    join(crateDir, "src", "win_guard.rs"),
    join(crateDir, "src", "uia.rs"),
  ];
  const outBin = join(distDir, "wecom-uia.exe");

  for (const file of sourceFiles) {
    if (!existsSync(file)) {
      console.error(`[wecom-uia] Missing Rust source at ${file}`);
      process.exit(1);
    }
  }

  // Skip recompile if binary exists and is newer than Rust crate sources
  if (!requireNative && existsSync(outBin)) {
    const srcMtime = Math.max(
      ...sourceFiles.map((f) => statSync(f).mtimeMs),
      statSync(fileURLToPath(import.meta.url)).mtimeMs,
    );
    const binMtime = statSync(outBin).mtimeMs;
    if (binMtime >= srcMtime) {
      console.log(`[wecom-uia] Native binary is up to date (${outBin})`);
      process.exit(0);
    }
  }

  const cargoCheck = spawnSync("cargo", ["--version"], { stdio: "ignore" });
  if (cargoCheck.error || cargoCheck.status !== 0) {
    const msg =
      "[wecom-uia] cargo not found. Install Rust toolchain (https://rustup.rs) to compile the Windows WeCom UIA bridge.";
    if (requireNative) {
      console.error(msg);
      process.exit(1);
    }
    console.warn(
      `${msg}\n[wecom-uia] Skipping native Windows WeCom UIA helper build (Web / Feishu / WeCom Official App work normally without it).`,
    );
    process.exit(0);
  }

  mkdirSync(distDir, { recursive: true });
  try {
    execFileSync(
      "cargo",
      ["build", "--release", "--locked", "--manifest-path", manifestPath],
      { stdio: "inherit" },
    );
    const builtBin = join(crateDir, "target", "release", "wecom-uia.exe");
    if (!existsSync(builtBin)) {
      throw new Error(`Expected built binary at ${builtBin}`);
    }
    copyFileSync(builtBin, outBin);
    console.log(`[wecom-uia] Compiled Windows UI Automation helper -> ${outBin}`);
  } catch {
    const msg =
      "[wecom-uia] Failed to compile native/wecom-uia. Verify Rust MSVC toolchain is installed.";
    if (requireNative) {
      console.error(msg);
      process.exit(1);
    }
    console.warn(`${msg}\n[wecom-uia] Continuing workspace build without native Windows WeCom UIA helper.`);
    process.exit(0);
  }
} else {
  console.log("[wecom-native] Skipping native desktop WeCom helper compilation on unsupported platform.");
  process.exit(0);
}
