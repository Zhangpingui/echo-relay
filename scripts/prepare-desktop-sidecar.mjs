#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tauriRoot = join(repoRoot, "apps", "desktop", "src-tauri");
const serverOutDir = join(tauriRoot, "resources", "server");
const wecomOutDir = join(tauriRoot, "resources", "wecom");
const binariesDir = join(tauriRoot, "binaries");

function detectTargetTriple() {
  if (process.env.ECHORELAY_TAURI_TARGET) {
    return process.env.ECHORELAY_TAURI_TARGET.trim();
  }
  const rustc = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (rustc.status === 0 && rustc.stdout) {
    const match = rustc.stdout.match(/^host:\s*(\S+)/m);
    if (match?.[1]) return match[1].trim();
  }
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
}

async function bundleEntry({ entry, outfile, label }) {
  const require = createRequire(import.meta.url);
  const esbuild = require("esbuild");

  mkdirSync(dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    minify: true,
    sourcemap: false,
    logLevel: "warning",
    external: [
      "node:*",
      "bufferutil",
      "utf-8-validate",
    ],
    banner: {
      js: [
        'import { createRequire as __echoCreateRequire } from "node:module";',
        'import { fileURLToPath as __echoFileURLToPath } from "node:url";',
        'import { dirname as __echoDirname } from "node:path";',
        "const require = __echoCreateRequire(import.meta.url);",
        "const __filename = __echoFileURLToPath(import.meta.url);",
        "const __dirname = __echoDirname(__filename);",
      ].join("\n"),
    },
  });
  const sizeKb = (statSync(outfile).size / 1024).toFixed(1);
  console.log(`[desktop-sidecar] Bundled ${label} -> ${outfile} (${sizeKb} KB)`);
}

async function main() {
  const skipNodeBin = process.argv.includes("--skip-node-bin");
  const targetTriple = detectTargetTriple();
  const isWinTarget = targetTriple.includes("windows");

  // Codex P1-1: Ensure internal workspace dist artifacts exist on clean checkout before bundling
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  for (const ws of ["@echo-relay/shared", "@echo-relay/agent-runtime"]) {
    const buildRes = spawnSync(npmCmd, ["--workspace", ws, "run", "build"], {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (buildRes.status !== 0) {
      throw new Error(`Failed to pre-build prerequisite workspace ${ws}`);
    }
  }

  // 1. Bundle single-file EchoRelay Server (zero runtime node_modules needed)
  await bundleEntry({
    entry: join(repoRoot, "apps", "server", "src", "index.ts"),
    outfile: join(serverOutDir, "server.mjs"),
    label: "EchoRelay Server",
  });

  // 2. Bundle single-file WeCom Local Bridge
  await bundleEntry({
    entry: join(repoRoot, "bridges", "wecom-local-bridge", "src", "index.ts"),
    outfile: join(wecomOutDir, "wecom-bridge.mjs"),
    label: "WeCom Local Bridge",
  });

  // 3. On macOS, compile/copy native Swift wecom-ax helper (220 KB) into resources/wecom/
  if (process.platform === "darwin") {
    const buildNativeScript = join(
      repoRoot,
      "bridges",
      "wecom-local-bridge",
      "scripts",
      "build-native.mjs",
    );
    try {
      execFileSync(process.execPath, [buildNativeScript], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    } catch {
      console.warn("[desktop-sidecar] Skipping optional macOS wecom-ax compilation.");
    }
    const axBin = join(repoRoot, "bridges", "wecom-local-bridge", "dist", "wecom-ax");
    if (existsSync(axBin)) {
      const destAx = join(wecomOutDir, "wecom-ax");
      copyFileSync(axBin, destAx);
      chmodSync(destAx, 0o755);
      console.log(`[desktop-sidecar] Copied macOS wecom-ax -> ${destAx}`);
    }
  }

  // 4. Stage standalone Node 24 sidecar binary for Tauri externalBin
  if (!skipNodeBin) {
    mkdirSync(binariesDir, { recursive: true });
    const srcNode = process.env.ECHORELAY_NODE_BIN || process.execPath;
    const ext = isWinTarget ? ".exe" : "";
    const destNode = join(binariesDir, `echorelay-node-${targetTriple}${ext}`);
    if (!existsSync(srcNode)) {
      throw new Error(`Node binary not found at ${srcNode}`);
    }
    copyFileSync(srcNode, destNode);
    if (!isWinTarget) {
      chmodSync(destNode, 0o755);
    }
    const sizeMb = (statSync(destNode).size / (1024 * 1024)).toFixed(1);
    console.log(
      `[desktop-sidecar] Staged Node ${process.versions.node} sidecar -> ${destNode} (${sizeMb} MB)`,
    );
  }
}

main().catch((err) => {
  console.error("[desktop-sidecar] Failed:", err);
  process.exit(1);
});
