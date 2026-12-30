#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");

// Rust includes source paths in diagnostics even when debug symbols are stripped.
// Use Cargo's argument separator so that a path containing spaces stays intact.
export function rustReleaseEnv(env = process.env, home = homedir(), workspace = root) {
  const flags = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split("\x1f").filter(Boolean)
    : (env.RUSTFLAGS || "").split(/\s+/).filter(Boolean);
  for (const [from, to] of [
    [home, "/build/home"],
    [env.CARGO_HOME || join(home, ".cargo"), "/build/cargo"],
    [env.RUSTUP_HOME || join(home, ".rustup"), "/build/rustup"],
    [workspace, "/build/echo-relay"],
  ]) {
    const paths = new Set([from]);
    try { paths.add(realpathSync(from)); } catch { /* The directory may not exist yet. */ }
    for (const path of paths) {
      flags.push("--remap-path-prefix=" + path + "=" + to);
      if (path.includes("\\")) flags.push("--remap-path-prefix=" + path.replaceAll("\\", "/") + "=" + to);
    }
  }
  return { ...env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") };
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  if (!process.env.npm_execpath) throw new Error("请通过 npm run desktop:bundle 运行");
  const result = spawnSync(process.execPath, [
    process.env.npm_execpath, "exec", "--yes", "--package=@tauri-apps/cli@2.13.1",
    "--", "tauri", "build", ...process.argv.slice(2), "--", "--locked",
  ], { cwd: join(root, "apps", "desktop"), stdio: "inherit", env: rustReleaseEnv() });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
