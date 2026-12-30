// Optional cross-process acceptance exercise. The staging directory never
// receives the real Swift executable, user settings, or original history.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import type { SyntheticAx } from "../test/synthetic-ax.js";

export async function packagedLoopback(home: string, ax: SyntheticAx) {
  const stage = fileURLToPath(new URL("../../../apps/desktop/src-tauri/", import.meta.url));
  const runtime = join(home, "echorelay-node");
  const host = arch() === "arm64" ? "aarch64" : "x86_64";
  copyFileSync(join(stage, "binaries/echorelay-node-" + host + "-apple-darwin"), runtime);
  for (const file of ["wecom-bridge.mjs", "scripts/wecom-unify.mjs", "compat/client.cjs"]) {
    const to = join(home, "package", file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(stage, "resources/wecom", file), to);
  }
  const tempEnv = { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin" };
  const migrate = async (action: string, state: string) => {
    const { stdout } = await promisify(execFile)(
      runtime,
      [join(home, "package/scripts/wecom-unify.mjs"), action],
      { cwd: home, env: tempEnv, timeout: 5000 },
    );
    assert.equal(JSON.parse(stdout).state, state);
  };
  const marker = join(home, "ops");
  const responses = {
    status: { ok: true, running: true, ax_trusted: true, window_found: true },
    chats: await ax.runner(["chats"], 1000),
    "read-verified": await ax.runner(["read-verified", "合成甲"], 1000),
  };
  const stub = join(home, "native-stub");
  writeFileSync(stub, '#!/bin/sh\nexec "$HOME/echorelay-node" "$HOME/window.cjs" "$@"\n', { mode: 0o700 });
  writeFileSync(
    join(home, "window.cjs"),
    `
    const [op,name]=process.argv.slice(2);
    const responses=${JSON.stringify(responses)};
    require("node:fs").appendFileSync(process.env.HOME+"/ops",op+"\\n");
    if(!Object.hasOwn(responses,op)||(op==="read-verified" && name!=="合成甲"))process.exit(17);
    console.log(JSON.stringify(responses[op]));
  `,
  );
  await migrate("link", "paired");
  const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const frames: string[] = [];
  gateway.on("connection", (socket) =>
    socket.on("message", (bytes) => {
      const frame = JSON.parse(bytes.toString());
      frames.push(frame.type);
      if (frame.type === "bridge.hello")
        socket.send(JSON.stringify({ type: "server.ack", ok: true, ref_id: "bridge.hello", ax_guard: true }));
    }),
  );
  await once(gateway, "listening");
  const address = gateway.address();
  assert(address && typeof address === "object");
  const child = spawn(runtime, [join(home, "package/wecom-bridge.mjs")], {
    cwd: home,
    env: {
      ...tempEnv,
      WECOM_AX_BIN: stub,
      WECOM_AX_STATE_DB: join(home, "test.sqlite"),
      WECOM_BRIDGE_DRY_RUN: "true",
      WECOM_LIVE_POLL: "false",
      WECOM_TRANSPORT: "native_ax",
      ECHORELAY_EXIT_ON_PARENT_EOF: "true",
      ECHORELAY_RUN_WECOM_BRIDGE_CLI: "true",
      ECHORELAY_BRIDGE_TOKEN: "test-only",
      ECHORELAY_SERVER_URL: "ws://127.0.0.1:" + address.port + "/ws/bridge/wecom-local",
    },
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  const exited = once(child, "exit");
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      const [code] = await exited;
      assert.equal(code, 0, log);
    } finally {
      clearTimeout(timer);
      for (const client of gateway.clients) client.terminate();
      await new Promise<void>((done) => gateway.close(() => done()));
    }
  }
  try {
    for (let n = 0; n < 200 && child.exitCode === null && !log.includes("owner=paired"); n++) await delay(25);
    assert.match(log, /owner=paired/);
    assert.deepEqual(
      frames.filter((t) => t === "bridge.hello"),
      ["bridge.hello"],
    );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    check() {
      const ops = readFileSync(marker, "utf8").trim().split("\n");
      assert(ops.includes("read-verified") && ops.includes("chats"));
      assert(ops.every((op) => ["status", "read-verified", "chats"].includes(op)));
      assert(frames.every((t) => t === "bridge.hello" || t === "bridge.heartbeat"));
      assert.doesNotMatch(log, /合成|private-tail|test-only|fixture-process/);
    },
    close,
    unlink: () => migrate("unlink", "unlinked"),
  };
}
