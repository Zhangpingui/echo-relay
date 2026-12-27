#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const srcPath = join(pkgRoot, "native", "wecom-ax.swift");
const distDir = join(pkgRoot, "dist");
const outBin = join(distDir, "wecom-ax");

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

mkdirSync(distDir, { recursive: true });
try {
  execFileSync("swiftc", ["-O", srcPath, "-o", outBin], { stdio: "inherit" });
  console.log(`[wecom-ax] Compiled macOS Accessibility helper -> ${outBin}`);
} catch (err) {
  console.error(
    "[wecom-ax] Failed to compile native/wecom-ax.swift. Install Xcode Command Line Tools (`xcode-select --install`).",
  );
  process.exit(1);
}
