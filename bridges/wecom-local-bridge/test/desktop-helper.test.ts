import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { openAxRuntime } from "../src/ax-runtime.js";

const prepare = new URL("../../../scripts/prepare-desktop-sidecar.mjs", import.meta.url);

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "echorelay-helper-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

it("refuses an absent or unusable native helper before opening a bridge, even on dry-run", async (t) => {
  const home = fixture(t);
  const axBinPath = join(home, "helper");
  const start = async () => {
    const runtime = await openAxRuntime({ axBinPath, dryRun: true, stateDbPath: ":memory:" }, home);
    await runtime.close();
  };
  await assert.rejects(start, /AX_HELPER_MISSING/);
  mkdirSync(axBinPath);
  await assert.rejects(start, /AX_HELPER_NOT_EXECUTABLE/);
  rmSync(axBinPath, { recursive: true });
  writeFileSync(axBinPath, "", { mode: 0o700 });
  await assert.rejects(start, /AX_HELPER_NOT_EXECUTABLE/);
  writeFileSync(axBinPath, "fixture, never executed");
  if (process.platform !== "win32") {
    chmodSync(axBinPath, 0o600);
    await assert.rejects(start, /AX_HELPER_NOT_EXECUTABLE/);
    chmodSync(axBinPath, 0o700);
  }
  // Each failed attempt must have released the exclusive owner lock.
  await start();
});

it("keeps synthetic runners independent of a native desktop install", async (t) => {
  const home = fixture(t);
  const runtime = await openAxRuntime({
    axBinPath: join(home, "absent"),
    execRunner: async () => assert.fail("no command expected"),
    stateDbPath: ":memory:",
  }, home);
  await runtime.close();
});

it("pauses a running bridge if the helper disappears until a fresh startup", async (t) => {
  const home = fixture(t);
  const axBinPath = join(home, "helper");
  const options = { axBinPath, dryRun: true, stateDbPath: ":memory:" };
  writeFileSync(axBinPath, "fixture, never executed", { mode: 0o700 });
  const runtime = await openAxRuntime(options, home);
  try {
    assert.equal(runtime.transport.getAxHealth().ownerMode, "standalone");
    rmSync(axBinPath);
    assert.equal(runtime.transport.getAxHealth().ownerMode, "conflict");
    writeFileSync(axBinPath, "replacement", { mode: 0o700 });
    assert.equal(runtime.transport.getAxHealth().ownerMode, "conflict");
  } finally {
    await runtime.close();
  }
  const next = await openAxRuntime(options, home);
  try {
    assert.equal(next.transport.getAxHealth().ownerMode, "standalone");
  } finally {
    await next.close();
  }
});

for (const [platform, targetTriple, name] of [
  ["darwin", "aarch64-apple-darwin", "wecom-ax"],
  ["win32", "x86_64-pc-windows-msvc", "wecom-uia.exe"],
] as const) {
  it(`requires a successful ${platform} helper build and removes stale desktop resources on failure`, async (t) => {
    const { stageDesktopHelper } = await import(prepare.href);
    const bridgeDir = fixture(t);
    const outputDir = join(bridgeDir, "resources");
    const builder = join(bridgeDir, "scripts", "build-native.mjs");
    const source = join(bridgeDir, "dist", name);
    const staged = join(outputDir, name);
    for (const dir of [dirname(builder), dirname(source), outputDir]) mkdirSync(dir);
    const stage = () => stageDesktopHelper({ platform, targetTriple, bridgeDir, outputDir });
    writeFileSync(staged, "previous desktop resource");
    writeFileSync(source, "previous build");
    writeFileSync(builder, "process.exit(1);");
    assert.throws(stage, new RegExp(name));
    assert.equal(existsSync(staged), false);

    writeFileSync(builder, 'if (!process.argv.includes("--require-native")) process.exit(2);');
    rmSync(source);
    assert.throws(stage, new RegExp(name));
    writeFileSync(source, "");
    assert.throws(stage, new RegExp(name));
    assert.equal(existsSync(staged), false);
    writeFileSync(source, "new fixture", { mode: 0o600 });
    stage();
    assert.equal(readFileSync(staged, "utf8"), "new fixture");
    if (platform === "darwin" && process.platform !== "win32") {
      assert.ok(statSync(staged).mode & 0o111);
    }
    assert.throws(() => stageDesktopHelper({ platform: "linux", targetTriple, bridgeDir, outputDir }), /Cannot build/);
    assert.equal(existsSync(staged), false);
  });
}

it("keeps Linux sidecar checks independent of desktop helpers", async (t) => {
  const { stageDesktopHelper } = await import(prepare.href);
  const dir = fixture(t);
  stageDesktopHelper({ platform: "linux", targetTriple: "x86_64-unknown-linux-gnu", bridgeDir: dir, outputDir: dir });
});

it("targets the packaged macOS minimum for both Swift helper architectures", async (t) => {
  const { stageDesktopHelper } = await import(prepare.href);
  const conf = new URL("../../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url);
  const min = JSON.parse(readFileSync(conf, "utf8")).bundle.macOS.minimumSystemVersion;
  const bridgeDir = fixture(t);
  const outputDir = join(bridgeDir, "resources");
  mkdirSync(join(bridgeDir, "scripts"));
  mkdirSync(join(bridgeDir, "dist"));
  writeFileSync(join(bridgeDir, "scripts/build-native.mjs"), [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("dist/wecom-ax", JSON.stringify(process.argv.slice(2)));',
  ].join("\n"));
  for (const [rust, swift] of [["aarch64", "arm64"], ["x86_64", "x86_64"]]) {
    stageDesktopHelper({ platform: "darwin", targetTriple: rust + "-apple-darwin", bridgeDir, outputDir });
    assert.deepEqual(JSON.parse(readFileSync(join(outputDir, "wecom-ax"), "utf8")), [
      "--require-native", "--swift-target=" + swift + "-apple-macosx" + min,
    ]);
  }
});

it("allows the Web workspace build without native compilers and rejects explicit native builds", {
  skip: process.platform !== "darwin" && process.platform !== "win32",
}, (t) => {
  const root = fixture(t);
  const entry = join(root, "scripts", "build-native.mjs");
  mkdirSync(dirname(entry));
  copyFileSync(new URL("../scripts/build-native.mjs", import.meta.url), entry);
  const sources = process.platform === "darwin"
    ? ["wecom-ax.swift", "AxSafety.swift", "AxLease.swift", "VerifiedReturn.swift"]
    : ["Cargo.toml", "src/main.rs", "src/safety.rs", "src/lease.rs", "src/win_guard.rs", "src/uia.rs"]
      .map((file) => join("wecom-uia", file));
  for (const source of sources) {
    const path = join(root, "native", source);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  const invoke = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { HOME: root, PATH: root, SystemRoot: process.env.SystemRoot },
  });
  const web = invoke();
  assert.equal(web.status, 0, web.stderr);
  const windows = process.platform === "win32";
  assert.match(web.stderr, windows
    ? /Skipping native Windows WeCom UIA helper build/
    : /Skipping native WeCom helper build/);
  const desktop = invoke("--require-native");
  assert.equal(desktop.status, 1);
  assert.match(desktop.stderr, windows ? /cargo not found/ : /swiftc not found/);
  assert.doesNotMatch(desktop.stderr, /Skipping native/);
});

it("keeps paths with spaces intact while remapping release paths and preserving Cargo flags", async () => {
  const { rustReleaseEnv } = await import(new URL("../../../scripts/bundle-desktop.mjs", import.meta.url).href);
  const home = join(tmpdir(), "example build user");
  const repo = join(home, "桌面 工具");
  const env = rustReleaseEnv({ CARGO_ENCODED_RUSTFLAGS: "-C\x1fdebuginfo=0" }, home, repo);
  const args = env.CARGO_ENCODED_RUSTFLAGS.split("\x1f");
  assert.deepEqual(args.slice(0, 2), ["-C", "debuginfo=0"]);
  assert.ok(args.includes("--remap-path-prefix=" + home + "=/build/home"));
  assert.ok(args.includes("--remap-path-prefix=" + repo + "=/build/echo-relay"));
  assert.ok(args.includes("--remap-path-prefix=" + join(home, ".cargo") + "=/build/cargo"));
});
