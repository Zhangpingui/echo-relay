import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { legacyRoot } from "../src/ax-profile.js";
import { acquireOwner, ownerPaths } from "../src/ax-owner.js";
import { migrate } from "../scripts/wecom-unify.js";

const mac = { skip: process.platform !== "darwin", timeout: 20000 };
const bundled = process.env.ECHORELAY_TEST_BUNDLE;
const cli = bundled
  ? [bundled]
  : ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/index.ts", import.meta.url))];
async function wait(check: () => boolean) {
  for (let count = 0; count < 200; count++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail("missing expected process event");
}
async function rig(t: TestContext, mode: "standalone" | "paired" | "conflict", ack = true, hostLive = false) {
  const home = mkdtempSync("/tmp/er-boot-"),
    root = legacyRoot(home),
    native = join(home, "fake.cjs"),
    marker = join(home, "ops");
  const proxy = join(root, "bin/wecom-ax"),
    paths = ownerPaths(home);
  const children: ReturnType<typeof spawn>[] = [];
  const beats: any[] = [];
  const hello: { send_text: boolean; dry_run: boolean }[] = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let count = 0;
  t.after(async () => {
    for (const child of children)
      if (child.exitCode === null && !child.signalCode) {
        const end = once(child, "exit");
        child.kill("SIGKILL");
        await end;
      }
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  if (mode !== "standalone") {
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(proxy, "#!/bin/sh\nexit 79\n", { mode: 0o700 });
    writeFileSync(
      join(root, "wecom-core.mjs"),
      `export function runAx(subcmd, args = [], timeoutMs = 15000) {
  const bin = ensureBinary();
  const selfLabel = getSelfLabel(cfg);
  const raw = execFileSync(bin, [subcmd, ...args], {
    encoding:"utf8"
  });
}`,
    );
    if (mode === "paired") migrate("link", root, home);
  }
  writeFileSync(
    native,
    `#!/usr/bin/env node
const fs=require('fs'), p=process.env.HOME, op=process.argv[2];
fs.appendFileSync(p+"/ops",op+"\\n");
if(op==="status")console.log(JSON.stringify({ok:true,running:true,ax_trusted:true,window_found:true,active_chat:"PRIVATE_NAME"}));
else if(op==="chats")console.log(JSON.stringify({ok:true,context_id:"PRIVATE_CTX",chats:[]}));
else process.exit(78);`,
    { mode: 0o700 },
  );
  server.on("connection", (ws) => {
    count++;
    ws.on("message", (data) => {
      const f = JSON.parse(data.toString());
      if (f.type === "bridge.hello") hello.push(f.capabilities);
      if (ack && f.type === "bridge.hello")
        ws.send(JSON.stringify({ type: "server.ack", ok: true, ref_id: "bridge.hello", ax_guard: true }));
      if (f.type === "bridge.heartbeat") beats.push(f.stats.ax_health);
    });
  });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    WECOM_AX_BIN: native,
    WECOM_AX_STATE_DB: join(home, "test.sqlite"),
    WECOM_LIVE_POLL: "true",
    WECOM_POLL_INTERVAL_MS: "200",
    ECHORELAY_EXIT_ON_PARENT_EOF: "true",
    ECHORELAY_BRIDGE_TOKEN: "phase8-test",
    WECOM_BRIDGE_DRY_RUN: hostLive ? "false" : "true",
    ECHORELAY_SERVER_URL: "ws://127.0.0.1:" + addr.port + "/ws/bridge/wecom-local",
  };
  const start = (transport = "native_ax") => {
    const child = spawn(process.execPath, cli, { cwd: home, env: { ...env, WECOM_TRANSPORT: transport } });
    children.push(child);
    let logs = "";
    child.stderr.on("data", (chunk) => (logs += chunk));
    child.stdout.on("data", (chunk) => (logs += chunk));
    return {
      child,
      logs: () => logs,
      stop: async () => {
        if (child.exitCode !== null || child.signalCode) return;
        child.stdin.end();
        await wait(() => child.exitCode !== null);
        assert.equal(child.exitCode, 0, logs);
      },
    };
  };
  const query = async () =>
    JSON.parse(
      (await promisify(execFile)(process.execPath, [proxy, "status"], { cwd: home, env, timeout: 3000 }))
        .stdout,
    );
  return {
    start,
    hello,
    beats,
    paths,
    marker,
    proxy,
    query,
    count: () => count,
    operations: () => (existsSync(marker) ? readFileSync(marker, "utf8") : ""),
  };
}

it(
  "TC-808/812 paired process owns native calls before WS, suppresses a second bridge and detects reinstall",
  mac,
  async (t) => {
    const f = await rig(t, "paired");
    const first = f.start();
    await wait(() => f.beats.some((h) => h?.ownerMode === "paired" && h?.probe?.trusted));
    assert.equal(existsSync(f.paths.socket), true);
    assert.equal((await f.query()).active_chat.title, "PRIVATE_NAME");
    assert.doesNotMatch(JSON.stringify(f.beats) + first.logs(), /PRIVATE_/);
    const second = f.start();
    await wait(() => second.child.exitCode !== null);
    assert.notEqual(second.child.exitCode, 0);
    assert.match(second.logs(), /AX_OWNER_BUSY/);
    assert.equal(f.count(), 1);
    const alternate = f.start("external_cli");
    await wait(() => alternate.child.exitCode !== null);
    assert.notEqual(alternate.child.exitCode, 0);
    assert.equal(f.count(), 1);
    writeFileSync(f.proxy, "reinstalled");
    await wait(() => f.beats.at(-1)?.ownerMode === "conflict");
    const after = f.operations();
    await delay(460);
    assert.equal(f.operations(), after);
    assert.equal(f.beats.at(-1).probe, undefined);
    await first.stop();
    assert.equal(existsSync(f.paths.socket), false);
  },
);

it("TC-808 unpaired installation reports the conflict without touching any AX command", mac, async (t) => {
  const f = await rig(t, "conflict");
  const first = f.start();
  await wait(() => f.beats.at(-1)?.ownerMode === "conflict");
  assert.equal(existsSync(f.paths.socket), false);
  assert.equal(f.operations(), "");
  await first.stop();
});

it("TC-812 standalone user has no RPC listener, graceful exit allows immediate restart", mac, async (t) => {
  const f = await rig(t, "standalone");
  for (let i = 0; i < 2; i++) {
    f.beats.length = 0;
    const first = f.start();
    await wait(() => f.beats.at(-1)?.ownerMode === "standalone" && f.beats.at(-1)?.probe?.trusted);
    assert.equal(existsSync(f.paths.socket), false);
    await first.stop();
  }
  assert.equal(f.count(), 2);
});

it("TC-812 parent EOF closes the owner even without server hello confirmation", mac, async (t) => {
  const f = await rig(t, "paired", false);
  const first = f.start();
  await wait(() => f.count() === 1);
  const existed = existsSync(f.paths.socket);
  await first.stop();
  assert.equal(existed, true);
  assert.equal(existsSync(f.paths.socket), false);
  assert.equal(f.operations(), "");
});

it(
  "TC-811 preflight cannot spawn the legacy CLI or inspect a chat pane",
  { skip: process.platform === "win32", timeout: 10000 },
  async (t) => {
    const base = mkdtempSync("/tmp/er-preflight-"),
      scripts = join(base, "scripts"),
      helper = join(base, "bridges/wecom-local-bridge/dist/wecom-ax");
    const original = fileURLToPath(new URL("../../../scripts/", import.meta.url));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    mkdirSync(scripts, { recursive: true });
    mkdirSync(join(base, "bridges/wecom-local-bridge/dist"), { recursive: true });
    mkdirSync(join(base, ".local/bin"), { recursive: true });
    const mark = join(base, "observed");
    const block = '#!/bin/sh\nprintf "%s" "$*" >> "$HOME/observed"\nexit 5\n';
    for (const full of [join(base, ".local/bin/wecom"), helper]) writeFileSync(full, block, { mode: 0o700 });
    const env = { HOME: base, PATH: process.env.PATH, NEXT_PUBLIC_API_BASE_URL: "http://127.0.0.1:1" };
    const run = promisify(execFile);
    const doctor = await run(process.execPath, [join(original, "doctor.mjs")], { env, cwd: base });
    assert.match(doctor.stdout, /Local WeCom Bridge/);
    assert.equal(existsSync(mark), false, "doctor ran a native program");
    if (process.platform === "darwin") {
      const script = join(scripts, "start-wecom-live.sh");
      writeFileSync(script, readFileSync(join(original, "start-wecom-live.sh")));
      await assert.rejects(
        run("/bin/bash", [script], { env: { ...env, WECOM_TRANSPORT: "external_cli" }, cwd: base }),
      );
      assert.equal(existsSync(mark), false, "legacy mode started another AX program");
    }
  },
);

it(
  "TC-813 a symlink to either CLI still dispatches rather than silently exiting",
  { skip: process.platform === "win32" },
  async (t) => {
    const base = mkdtempSync("/tmp/er-alias-");
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const env = { HOME: base, PATH: process.env.PATH, WECOM_TRANSPORT: "invalid-for-offline-test" };
    const entry = join(base, "bridge.ts"),
      check = join(base, "check.ts");
    symlinkSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), entry);
    symlinkSync(fileURLToPath(new URL("../scripts/wecom-unify.ts", import.meta.url)), check);
    const run = (file: string) =>
      promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), file], {
        env,
        cwd: base,
        timeout: 3000,
      });
    await assert.rejects(run(entry), (err: any) =>
      Boolean(err.code === 1 && err.stderr.includes("AX_UNSUPPORTED_TRANSPORT")),
    );
    assert.equal(JSON.parse((await run(check)).stdout).state, "absent");
  },
);

it(
  "TC-820 second dev launcher cannot build over a running helper or probe before ownership",
  mac,
  async (t) => {
    const base = mkdtempSync("/tmp/er-prep-"),
      local = join(base, "bridges/wecom-local-bridge");
    t.after(() => rmSync(base, { recursive: true, force: true }));
    for (const dir of [
      "scripts",
      "node_modules",
      "tools",
      "bridges/wecom-local-bridge/dist",
      "bridges/wecom-local-bridge/src",
      "bridges/wecom-local-bridge/scripts",
    ])
      mkdirSync(join(base, dir), { recursive: true });
    symlinkSync(resolve(fileURLToPath(import.meta.resolve("tsx")), "../.."), join(base, "node_modules/tsx"));
    const entry = join(base, "scripts/start-wecom-live.sh");
    copyFileSync(fileURLToPath(new URL("../../../scripts/start-wecom-live.sh", import.meta.url)), entry);
    for (const path of ["src/ax-profile.ts", "src/ax-owner.ts", "scripts/prepare-live.mjs"]) {
      const original = fileURLToPath(new URL("../" + path, import.meta.url));
      if (existsSync(original)) copyFileSync(original, join(local, path));
    }
    // When Homebrew supplies npm before our shim, it can only execute
    // these disposable build scripts, never the developer's workspace.
    writeFileSync(join(base, "package.json"), JSON.stringify({ private: true, workspaces: ["bridges/*"] }));
    for (const name of ["wecom-local-bridge", "shared"]) {
      const dir = join(base, "bridges", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "@echo-relay/" + name,
          version: "0.0.0",
          private: true,
          type: "module",
          scripts: { build: 'echo build >> "$HOME/operations"' },
        }),
      );
    }
    writeFileSync(join(base, "tools/npm"), '#!/bin/sh\necho build >> "$HOME/operations"\n', { mode: 0o700 });
    writeFileSync(
      join(local, "scripts/build-native.mjs"),
      'import fs from "node:fs";fs.appendFileSync(process.env.HOME+"/operations","compile\\n")',
    );
    writeFileSync(
      join(local, "dist/wecom-ax"),
      '#!/bin/sh\necho "$*" >> "$HOME/operations"\necho \'{"ok":true,"running":true,"ax_trusted":true}\'\n',
      { mode: 0o700 },
    );
    writeFileSync(
      join(local, "dist/index.js"),
      'import fs from "node:fs";fs.appendFileSync(process.env.HOME+"/operations","start\\n")',
    );
    const run = () =>
      promisify(execFile)("/bin/bash", [entry], {
        cwd: base,
        timeout: 8000,
        env: { HOME: base, PATH: join(base, "tools") + ":" + process.env.PATH, npm_config_offline: "true" },
      });
    const owner = acquireOwner(base);
    try {
      await assert.rejects(run(), (e: any) => /AX_OWNER_BUSY/.test(e.stderr + e.stdout));
      assert.equal(existsSync(join(base, "operations")), false);
    } finally {
      owner.close();
    }
    await run();
    assert.match(
      readFileSync(join(base, "operations"), "utf8"),
      /^build\n(?:build\n)?compile\nstatus --permission-only\nstart\n$/,
    );
  },
);

it("TC-827 a capture-only marker overrides the normal desktop launch flags before hello", mac, async (t) => {
  const f = await rig(t, "paired", true, true);
  writeFileSync(f.paths.captureOnly, "1\n", { mode: 0o600 });
  const first = f.start();
  await wait(() => f.beats.some((h) => h?.ownerMode === "paired" && h?.probe?.trusted));
  assert.equal(f.hello[0].send_text, false);
  assert.equal(f.hello[0].dry_run, true);
  assert.equal((await f.query()).ok, true);
  await first.stop();
});
