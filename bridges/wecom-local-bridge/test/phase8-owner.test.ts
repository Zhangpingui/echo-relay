import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { acquireOwner } from "../src/ax-owner.js";
import { migrate } from "../scripts/wecom-unify.js";
import { serveObservations, type Observer } from "../src/ax-ipc.js";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { SyntheticAx } from "./synthetic-ax.js";

const unix = { skip: process.platform === "win32", timeout: 20000 };
const token = randomBytes(32).toString("hex");
const scratch = (t: TestContext) => {
  const home = mkdtempSync("/tmp/er-owner-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};
const request = (extra: object = {}) =>
  JSON.stringify({ v: 1, token, deadline: Date.now() + 5000, request: { op: "status" }, ...extra }) + "\n";
async function dial(path: string) {
  const s = connect(path);
  s.on("error", () => {});
  await once(s, "connect");
  return s;
}
async function receive(s: Socket) {
  let buf = "";
  for await (const chunk of s) buf += chunk;
  return JSON.parse(buf);
}
async function call(path: string, input: string) {
  const s = await dial(path);
  s.write(input);
  return receive(s);
}
async function kill(p: ChildProcess) {
  if (p.exitCode !== null || p.signalCode) return;
  const closed = once(p, "close");
  p.kill("SIGKILL");
  await closed;
}
async function serve(t: TestContext, observer: Observer) {
  const owner = acquireOwner(scratch(t));
  const server = await serveObservations(owner, token, observer);
  // Cleanup explicitly before sandbox removal since node:test hooks run FIFO.
  return {
    owner,
    server,
    path: owner.socket,
    async close() {
      await server.close();
      owner.close();
    },
  };
}

it("TC-802 owner is exclusive across processes and SIGKILL leaves a recoverable socket", unix, async (t) => {
  const home = scratch(t);
  const ownerUrl = new URL("../src/ax-owner.ts", import.meta.url).href;
  const rpcUrl = new URL("../src/ax-ipc.ts", import.meta.url).href;
  const script =
    "import {acquireOwner} from " +
    JSON.stringify(ownerUrl) +
    ";import {serveObservations} from " +
    JSON.stringify(rpcUrl) +
    ";const o=acquireOwner(process.argv[1]);await serveObservations(o,'1'.repeat(64),async()=>({ok:true}));console.log(o.socket)";
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, home], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => kill(child));
  const path = String((await once(child.stdout, "data"))[0]).trim();
  assert.throws(() => acquireOwner(home), /AX_OWNER_BUSY/);
  assert.equal((await call(path, request({ token: "1".repeat(64) }))).ok, true);
  await kill(child);
  const o = acquireOwner(home);
  assert.equal(o.socket, path);
  const s = await serveObservations(o, token, async () => ({ ok: true }));
  assert.equal((await call(path, request())).ok, true);
  await s.close();
  o.close();
  o.close();
  assert.equal(existsSync(path), false);
  acquireOwner(home).close();
});

it(
  "TC-802/816 Swift native lease survives owner loss until the helper exits",
  { skip: process.platform !== "darwin", timeout: 25000 },
  async (t) => {
    const home = scratch(t),
      src = join(home, "main.swift"),
      bin = join(home, "locker");
    writeFileSync(
      src,
      `import Foundation
guard let fd = acquireAxLease(CommandLine.arguments[1]) else { exit(22) }
print("held")
fflush(stdout)
_ = readLine()
close(fd)
`,
    );
    execFileSync("swiftc", [
      "-warnings-as-errors",
      fileURLToPath(new URL("../native/AxLease.swift", import.meta.url)),
      src,
      "-o",
      bin,
    ]);
    // TC-816. A native child can outlive its service. The old binary has
    // no native lock, so migration must not expose it to this child.
    const root = join(home, "claude/tools/wecom-bridge");
    mkdirSync(join(root, "bin"), { recursive: true });
    const core = join(root, "wecom-core.mjs"),
      client = join(root, "bin/wecom-ax");
    writeFileSync(
      core,
      `export function runAx() {
  const bin = ensureBinary();
  const selfLabel = getSelfLabel(cfg);
  const raw = execFileSync(bin, [subcmd, ...args], {
  });
}`,
    );
    writeFileSync(client, "original", { mode: 0o700 });
    const change = (action: "link" | "unlink" | "check") => migrate(action, root, home);
    change("link");
    const p = spawn(bin, [home]);
    t.after(() => kill(p));
    await once(p.stdout, "data");
    const run = () => execFileSync(bin, [home], { input: "", encoding: "utf8" }).trim();
    assert.throws(run, (e: any) => e.status === 22);
    try {
      for (const a of ["link", "unlink"] as const) {
        assert.throws(() => change(a), /AX_NATIVE_BUSY/);
        assert.equal(change("check").state, "paired");
      }
    } finally {
      await kill(p);
    }
    assert.equal(run(), "held");
    const o = acquireOwner(home);
    try {
      const { acquireCutoverLease } = await import("../src/ax-owner.js");
      const release = acquireCutoverLease(o);
      try {
        assert.throws(run, (e: any) => e.status === 22);
      } finally {
        release();
      }
    } finally {
      o.close();
    }
    assert.equal(change("unlink").state, "unlinked");
    const lock = join(home, ".echorelay-wecom/native.lock");
    rmSync(lock);
    symlinkSync(client, lock);
    assert.throws(() => change("link"), /AX_UNSAFE/);
    assert.equal(change("check").state, "unlinked");
  },
);

it("TC-805 private paths and refusing symlink / regular-file replacements", unix, async (t) => {
  const home = scratch(t);
  const o = acquireOwner(home);
  assert.equal(statSync(o.dir).mode & 0o777, 0o700);
  writeFileSync(o.socket, "do not remove");
  await assert.rejects(
    serveObservations(o, token, async () => ({})),
    /UNSAFE/,
  );
  assert.equal(statSync(o.socket).size, 13);
  o.close();
  chmodSync(o.dir, 0o755);
  assert.throws(() => acquireOwner(home), /UNSAFE/);
  const second = scratch(t);
  symlinkSync(o.dir, join(second, ".echorelay-wecom"));
  assert.throws(() => acquireOwner(second), /UNSAFE/);
});

it("TC-805 reject malformed and oversized packets before dispatch, accept split UTF-8", unix, async (t) => {
  let moves = 0;
  const s = await serve(t, async () => {
    moves++;
    return { ok: true };
  });
  try {
    assert.equal(statSync(s.path).mode & 0o777, 0o600);
    for (const input of [
      "{bad}\n",
      request({ token: "0".repeat(64) }),
      request({ v: 2 }),
      request({ request: { op: "send-verified" } }),
      request({ request: { op: "check", target: "甲", args: ["send"] } }),
      request({ request: { op: "read", target: "--dry-run" } }),
      request({ request: { op: "read", target: "甲", limit: -1 } }),
      request({ deadline: 0 }),
      request({ deadline: Date.now() + 50000 }),
      request({ extra: true }),
      request() + request(),
      "x".repeat(8193) + "\n",
    ]) {
      assert.equal((await call(s.path, input)).ok, false);
    }
    assert.equal(moves, 0);
    const client = await dial(s.path);
    const buf = Buffer.from(request({ request: { op: "check", target: "样本" } }));
    const split = buf.indexOf("样") + 1;
    client.write(buf.subarray(0, split));
    await delay(5);
    client.write(buf.subarray(split));
    assert.equal((await receive(client)).ok, true);
    assert.equal(moves, 1);
  } finally {
    await s.close();
  }
});

it(
  "TC-805 waiting socket disconnect cancels a queued operation and shutdown drains in-flight work",
  unix,
  async (t) => {
    const ax = new SyntheticAx();
    const tr = new NativeAxWeComTransport({ execRunner: ax.runner, stateDbPath: ":memory:" });
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>(),
      queued = Promise.withResolvers<void>();
    ax.beforeScan = async () => {
      entered.resolve();
      await held.promise;
    };
    let requests = 0;
    const s = await serve(t, async (req, current) => {
      if (++requests === 2) queued.resolve();
      return tr.observe(req, current);
    });
    const input = request({ request: { op: "chats" } });
    const first = await dial(s.path);
    first.write(input);
    await entered.promise;
    const second = await dial(s.path);
    second.write(input);
    await queued.promise;
    second.destroy();
    await once(second, "close");
    await delay(10);
    let closed = false;
    const shutting = s.server.close().then(() => (closed = true));
    await delay(10);
    assert.equal(closed, false);
    held.resolve();
    await shutting;
    assert.equal(ax.calls.length, 1);
    assert.equal(existsSync(s.path), false);
    first.destroy();
    tr.close();
    s.owner.close();
  },
);

it("TC-805 bound open clients and overlarge responses", unix, async (t) => {
  let work = 0;
  const s = await serve(t, async () => {
    work++;
    return { ok: true, raw: "a".repeat(4 * 1024 * 1024) };
  });
  const clients: Socket[] = [];
  try {
    const reply = await call(s.path, request());
    assert.equal(reply.ok, false);
    assert.equal(reply.error_code, "AX_TOO_LARGE");
    assert.equal(reply.raw, undefined);
    for (let n = 0; n < 16; n++) clients.push(await dial(s.path));
    for (let i = 0; i < 3; i++) {
      const busy = await call(s.path, request());
      assert.equal(busy.ok, false);
      assert.equal(busy.error_code, "AX_BUSY");
    }
    assert.equal(work, 1, "busy requests never reached the observer");
  } finally {
    clients.forEach((c) => c.destroy());
    await s.close();
  }
});

it("TC-815 second listener cannot replace the original socket in the same owner", unix, async (t) => {
  const s = await serve(t, async () => ({ ok: true, first: true }));
  try {
    const again = async () => {
      const extra = await serveObservations(s.owner, token, async () => ({ ok: true, second: true }));
      await extra.close();
    };
    await assert.rejects(again(), /AX_OWNER_BUSY/);
    assert.equal((await call(s.path, request())).first, true);
  } finally {
    await s.close();
  }
});
