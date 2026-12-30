#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rustReleaseEnv } from "./bundle-desktop.mjs";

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

// Web builds may skip the native compiler. A desktop release that offers
// the local bridge must ship a freshly built helper for its target OS.
export function stageDesktopHelper({
  targetTriple,
  platform = process.platform,
  bridgeDir = join(repoRoot, "bridges", "wecom-local-bridge"),
  outputDir = wecomOutDir,
}) {
  const target = targetTriple.includes("windows") ? "win32" :
    targetTriple.includes("apple-darwin") ? "darwin" : null;
  if (!target) return;
  const name = target === "win32" ? "wecom-uia.exe" : "wecom-ax";
  const destination = join(outputDir, name);
  rmSync(destination, { force: true });
  if (platform !== target) {
    throw new Error(`Cannot build ${name} on ${platform}. Prepare ${targetTriple} on a ${target} host.`);
  }
  try {
    const flags = ["--require-native"];
    if (target === "darwin") {
      const config = createRequire(import.meta.url)(join(tauriRoot, "tauri.conf.json"));
      const min = config.bundle.macOS.minimumSystemVersion;
      const arch = { aarch64: "arm64", x86_64: "x86_64" }[targetTriple.split("-")[0]];
      if (!arch || !/^\d+\.\d+$/.test(min)) throw new Error("Unsupported macOS deployment target");
      flags.push(`--swift-target=${arch}-apple-macosx${min}`);
    }
    execFileSync(process.execPath, [join(bridgeDir, "scripts", "build-native.mjs"), ...flags], {
      cwd: bridgeDir,
      stdio: "inherit",
      env: rustReleaseEnv(),
    });
    const source = join(bridgeDir, "dist", name);
    const file = statSync(source, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size === 0) throw new Error(`Missing or empty native helper: ${source}`);
    mkdirSync(outputDir, { recursive: true });
    copyFileSync(source, destination);
    if (target === "darwin") chmodSync(destination, 0o755);
    console.log(`[desktop-sidecar] Copied ${name} -> ${destination}`);
  } catch (cause) {
    rmSync(destination, { force: true });
    throw new Error(`Desktop preparation requires a working ${name} for ${targetTriple}.`, { cause });
  }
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

  // Keep the legacy migration tool independent of npm and the source tree.
  // Its relative ../compat/client.cjs path is identical in source and bundle.
  if (process.platform === "darwin" && !isWinTarget) {
    const bridge = join(repoRoot, "bridges", "wecom-local-bridge");
    await bundleEntry({
      entry: join(bridge, "scripts", "wecom-unify.ts"),
      outfile: join(wecomOutDir, "scripts", "wecom-unify.mjs"),
      label: "WeCom migration CLI",
    });
    mkdirSync(join(wecomOutDir, "compat"), { recursive: true });
    copyFileSync(join(bridge, "compat", "client.cjs"), join(wecomOutDir, "compat", "client.cjs"));
  }

  // 3. Compile and stage the required macOS / Windows native helper.
  stageDesktopHelper({ targetTriple });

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

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error("[desktop-sidecar] Failed:", err);
    process.exit(1);
  });
}
