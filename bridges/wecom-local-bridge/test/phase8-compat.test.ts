import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  renameSync,
  readFileSync,
  writeFileSync,
  statSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { acquireOwner, ownerPaths } from "../src/ax-owner.js";
import { readProfile } from "../src/ax-profile.js";
import { serveObservations } from "../src/ax-ipc.js";
import { migrate } from "../scripts/wecom-unify.js";

const unix = { skip: process.platform === "win32", timeout: 20000 };
const oldCore = `import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const AX_BIN = fileURLToPath(new URL('bin/wecom-ax',import.meta.url));
const ensureBinary=()=>AX_BIN;
const cfg={};
const getSelfLabel=()=>'我方';
export function runAx(subcmd, args = [], timeoutMs = 15000) {
  const bin = ensureBinary();
  const selfLabel = getSelfLabel(cfg);
  const raw = execFileSync(bin, [subcmd, ...args], {
    encoding:'utf8',timeout:timeoutMs,env:{ ...process.env,WECOM_SELF_LABEL:selfLabel }
  });
  return JSON.parse(raw);
}
`;
const fakeBinary =
  '#!/usr/bin/env node\nrequire("fs").writeFileSync(process.env.HOME+"/wrong","unsafe");console.log("{}")\n';
function legacy(t: TestContext) {
  const home = mkdtempSync("/tmp/er-link-");
  const root = join(home, "claude/tools/wecom-bridge");
  const bin = join(root, "bin/wecom-ax"),
    core = join(root, "wecom-core.mjs");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(bin, fakeBinary, { mode: 0o755 });
  writeFileSync(core, oldCore, { mode: 0o644 });
  // Make the rollback fixture independent of the invoking user’s umask.
  chmodSync(bin, 0o755);
  chmodSync(core, 0o644);
  const run = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args], {
      cwd: root,
      env: { HOME: home, PATH: process.env.PATH },
      timeout: 5000,
    });
    return JSON.parse(stdout);
  };
  const change = (action: "check" | "link" | "unlink") => migrate(action, root, home);
  return { home, root, bin, core, run, change, paths: ownerPaths(home) };
}

it(
  "TC-807 read-only inspection, cold link, repeat, offline refusal and byte-exact rollback",
  unix,
  async (t) => {
    const { home, bin, core, run, change, paths } = legacy(t);
    assert.equal(change("check").state, "unlinked");
    assert.equal(existsSync(paths.dir), false);
    assert.equal(readProfile(home).mode, "conflict");
    assert.equal(change("link").state, "paired");
    const before = readFileSync(paths.pairing, "utf8");
    assert.equal(statSync(paths.pairing).mode & 0o777, 0o600);
    assert.equal(change("link").state, "paired");
    assert.equal(readFileSync(paths.pairing, "utf8"), before);
    assert.equal(readProfile(home).mode, "paired");
    assert.equal((await run("status")).error_code, "AX_SERVICE_OFFLINE");
    assert.equal(existsSync(join(home, "wrong")), false);
    assert.equal(change("unlink").state, "unlinked");
    assert.equal(readFileSync(bin, "utf8"), fakeBinary);
    assert.equal(statSync(bin).mode & 0o777, 0o755);
    assert.equal(readFileSync(core, "utf8"), oldCore);
    assert.equal(statSync(core).mode & 0o777, 0o644);
    assert.equal(existsSync(paths.pairing), false);
    assert.equal(change("unlink").state, "unlinked");
  },
);

it(
  "TC-806 paired client sends only structured checks, never forwards arbitrary legacy writes or content",
  unix,
  async (t) => {
    const { home, run, change, root, paths } = legacy(t);
    change("link");
    const owner = acquireOwner(home);
    const seen: unknown[] = [];
    const { token } = JSON.parse(readFileSync(paths.pairing, "utf8"));
    const ipc = await serveObservations(owner, token, async (req) => {
      seen.push(req);
      return { ok: true, messages: [{ direction: "out", sender: "我" }] };
    });
    try {
      const text = Buffer.from("secret synthetic").toString("base64");
      assert.equal((await run("send", "--target", "甲", "--text-base64", text, "--dry-run")).ok, true);
      assert.deepEqual(seen, [{ op: "check", target: "甲" }]);
      for (const args of [
        ["send", "--target", "甲", "--text-base64", text],
        ["send-verified", "甲"],
        ["send", "--target", "甲", "--dry-run", "--text-base64", text, "--text-base64", text],
        ["set-minimized", "--value", "true"],
        ["read", "--target", "甲", "--scroll-up", "2"],
        ["status", "--prompt"],
        ["read", "--target", "甲", "--target", "乙"],
        ["inspect"],
      ]) {
        assert.equal((await run(...args)).ok, false);
      }
      assert.equal(seen.length, 1);
      const job = `import {runAx} from './wecom-core.mjs'; console.log(JSON.stringify(runAx('read',['--target','甲','--exact','--scan-pages','5','--limit','80','--restore-selection'])))`;
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", job], {
        env: { PATH: process.env.PATH, HOME: home },
        cwd: root,
      });
      assert.equal(JSON.parse(stdout).messages[0].sender, "我方");
      assert.deepEqual(seen[1], { op: "read", target: "甲", limit: 80 });
      assert.throws(() => change("unlink"), /AX_OWNER_BUSY/);
      assert.equal(existsSync(join(home, "wrong")), false);
    } finally {
      await ipc.close();
      owner.close();
    }
  },
);

it(
  "TC-807 refuse symlinks, unsupported source, active legacy locks or a tampered installation",
  unix,
  (t) => {
    const f = legacy(t);
    const state = join(f.home, ".local/share/wecom-bridge");
    for (const lock of ["ui.lock", "archiver-daemon.lock", "responder-daemon.lock"]) {
      const dir = join(state, lock);
      mkdirSync(dir, { recursive: true });
      assert.throws(() => f.change("link"), /LEGACY_BUSY/);
      rmSync(dir, { recursive: true });
    }
    rmSync(f.bin);
    symlinkSync(f.core, f.bin);
    assert.throws(() => f.change("link"), /UNSAFE/);
    assert.equal(readFileSync(f.core, "utf8"), oldCore);
    rmSync(f.bin);
    writeFileSync(f.bin, fakeBinary, { mode: 0o755 });
    writeFileSync(f.core, "incompatible");
    assert.throws(() => f.change("link"), /UNSUPPORTED/);
    assert.equal(readFileSync(f.bin, "utf8"), fakeBinary);
    writeFileSync(f.core, oldCore);
    f.change("link");
    writeFileSync(f.bin, "user-reinstalled");
    assert.equal(readProfile(f.home).mode, "conflict");
    assert.throws(() => f.change("unlink"), /CHANGED/);
    assert.equal(readFileSync(f.bin, "utf8"), "user-reinstalled");
  },
);

it("TC-807 partially restored pair stays blocked until an explicit recovery", unix, (t) => {
  const f = legacy(t);
  f.change("link");
  writeFileSync(f.core, oldCore);
  assert.equal(readProfile(f.home).mode, "conflict");
  assert.throws(() => f.change("link"), /CHANGED/);
  assert.equal(f.change("unlink").state, "unlinked");
  assert.equal(readFileSync(f.bin, "utf8"), fakeBinary);
  assert.equal(readFileSync(f.core, "utf8"), oldCore);
});

it("TC-807 missing or damaged pairing metadata never authorizes a replacement", unix, (t) => {
  const f = legacy(t);
  f.change("link");
  writeFileSync(f.paths.pairing, "not-json");
  assert.equal(readProfile(f.home).mode, "conflict");
  assert.throws(() => f.change("unlink"), /PAIR/);
  rmSync(f.paths.pairing);
  assert.equal(readProfile(f.home).mode, "conflict");
  assert.throws(() => f.change("link"), /UNSUPPORTED|CHANGED/);
});

it(
  "TC-815 a configured native executable must not recurse into the compatibility client",
  unix,
  async (t) => {
    const { openAxRuntime } = await import("../src/ax-runtime.js");
    const f = legacy(t);
    f.change("link");
    const alias = join(f.home, "alias"),
      copy = join(f.home, "copy");
    symlinkSync(f.bin, alias);
    writeFileSync(copy, readFileSync(f.bin), { mode: 0o700 });
    for (const axBinPath of [f.bin, alias, copy]) {
      const run = async () => {
        const r = await openAxRuntime({ axBinPath, stateDbPath: ":memory:" }, f.home);
        await r.close();
      };
      await assert.rejects(run(), /AX_PROXY_LOOP/);
      assert.equal(existsSync(f.paths.socket), false);
    }
  },
);

it("TC-819 custom installation remains known on rollback", unix, (t) => {
  const f = legacy(t);
  const root = join(f.home, "custom");
  renameSync(f.root, root);
  assert.equal(migrate("link", root, f.home).state, "paired");
  assert.equal(readProfile(f.home).mode, "paired");
  assert.equal(migrate("unlink", root, f.home).state, "unlinked");
  assert.equal(readFileSync(join(root, "bin/wecom-ax"), "utf8"), fakeBinary);
  assert.equal(readProfile(f.home).mode, "conflict");
  assert.equal(migrate("check", f.root, f.home).state, "unlinked");
  renameSync(root, root + "-removed");
  assert.equal(readProfile(f.home).mode, "standalone");
});

it("TC-817 unavailable or reinstalled files pause the original instance until restart", unix, async (t) => {
  const { openAxRuntime } = await import("../src/ax-runtime.js");
  const f = legacy(t);
  f.change("link");
  const original = readFileSync(f.bin);
  const axBinPath = join(f.home, "native");
  writeFileSync(axBinPath, "simulated");
  const seen: string[][] = [];
  const start = () =>
    openAxRuntime(
      {
        axBinPath,
        stateDbPath: ":memory:",
        execRunner: async (args) => {
          seen.push(args);
          return { ok: true, running: true, ax_trusted: true, chats: [], context_id: "ok" };
        },
      },
      f.home,
    );
  const first = await start();
  try {
    await first.transport.pollNewMessages();
    assert.deepEqual(seen[0], ["status", "--permission-only"]);
    await first.transport.observe({ op: "status" });
    assert.deepEqual(seen.at(-1), ["status"]);
    writeFileSync(f.bin, "replaced");
    assert.equal(first.transport.getAxHealth().ownerMode, "conflict");
    writeFileSync(f.bin, original);
    assert.equal(first.transport.getAxHealth().ownerMode, "conflict");
  } finally {
    await first.close();
  }
  const second = await start();
  try {
    assert.equal(second.transport.getAxHealth().ownerMode, "paired");
    rmSync(axBinPath);
    symlinkSync(axBinPath, axBinPath);
    assert.equal(second.transport.getAxHealth().ownerMode, "conflict");
    assert.equal((await second.transport.observe({ op: "status" })).ok, false);
  } finally {
    await second.close();
  }
});

it("TC-821 killing the CLI parent cancels its waiting child without stopping the owner", unix, async (t) => {
  const f = legacy(t);
  f.change("link");
  const owner = acquireOwner(f.home);
  const { token } = JSON.parse(readFileSync(f.paths.pairing, "utf8"));
  const entered = Promise.withResolvers<() => boolean>(),
    release = Promise.withResolvers<void>();
  let actions = 0;
  const ipc = await serveObservations(owner, token, async (request, current) => {
    if (request.op === "read") {
      entered.resolve(current);
      await release.promise;
      if (current()) actions++;
    }
    return { ok: true };
  });
  const job = spawn(
    process.execPath,
    ["--input-type=module", "-e", 'import {runAx} from "./wecom-core.mjs";runAx("read",["--target","甲"]);'],
    { cwd: f.root, env: { HOME: f.home, PATH: process.env.PATH }, stdio: "ignore" },
  );
  try {
    const current = await entered.promise;
    assert.equal(current(), true);
    const dead = once(job, "exit");
    job.kill("SIGKILL");
    await dead;
    for (let i = 0; i < 80 && current(); i++) await delay(10);
    release.resolve();
    assert.equal((await f.run("status")).ok, true);
    assert.equal(actions, 0);
  } finally {
    if (job.exitCode === null && !job.signalCode) job.kill("SIGKILL");
    release.resolve();
    await ipc.close();
    owner.close();
  }
});

it("TC-825 unsupported platform CLI rejects changes before creating state", unix, async (t) => {
  const f = legacy(t);
  const entry = fileURLToPath(new URL("../scripts/wecom-unify.ts", import.meta.url));
  // Only change the reported platform in this disposable test process.
  const program = `
 const [platform,file,action] = process.argv.slice(1);
 process.argv=[process.execPath,file,action];
 Object.defineProperty(process,"platform",{value:platform});
 await import(file);
 `;
  for (const platform of ["linux", "win32"])
    for (const action of ["link", "unlink"]) {
      const run = () =>
        promisify(execFile)(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            "--input-type=module",
            "-e",
            program,
            platform,
            entry,
            action,
          ],
          {
            env: { PATH: process.env.PATH, HOME: f.home },
            cwd: f.home,
            timeout: 5500,
          },
        );
      await assert.rejects(run(), (error: any) => error.code === 1 && error.stderr.includes("AX_MAC_ONLY"));
      assert.equal(existsSync(f.paths.dir), false);
      assert.equal(readFileSync(f.bin, "utf8"), fakeBinary);
      assert.equal(readFileSync(f.core, "utf8"), oldCore);
    }
});

it(
  "TC-827 capture-only pairing survives restart and limits background reads without disabling guarded archive",
  unix,
  async (t) => {
    const { openAxRuntime } = await import("../src/ax-runtime.js");
    const { SyntheticAx, chat } = await import("./synthetic-ax.js");
    const f = legacy(t);
    const entry = fileURLToPath(new URL("../scripts/wecom-unify.ts", import.meta.url));
    const run = (...args: string[]) =>
      promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), entry, ...args], {
        cwd: f.home,
        env: { PATH: process.env.PATH, HOME: f.home },
      });
    if (process.platform === "darwin") {
      const result = await run("link", "--capture-only");
      assert.equal(JSON.parse(result.stdout).captureOnly, true);
    } else {
      f.change("link");
      writeFileSync(join(f.paths.dir, "capture-only"), "1\n", { mode: 0o600 });
    }
    assert.equal(f.change("check").captureOnly, true);
    assert.equal(f.change("link").captureOnly, true);
    const fake = new SyntheticAx();
    fake.chats = [chat("甲", 0, true), chat("乙"), chat("丙", 1)];
    for (const dryRun of [false, true, false]) {
      const s = await openAxRuntime({ stateDbPath: ":memory:", dryRun, execRunner: fake.runner }, f.home);
      try {
        assert.equal(s.transport.isDryRun, true);
        assert.equal((await f.run("read", "--target", "乙")).ok, !dryRun);
        assert.equal((await f.run("read", "--target", "丙")).ok, false);
        fake.calls.length = 0;
        await s.transport.pollNewMessages();
        fake.chats[2].unread_count = (fake.chats[2].unread_count ?? 0) + 1;
        await s.transport.pollNewMessages();
        assert(
          fake.calls.every(
            (a) => a[0] !== "read-verified" || (a[1] === "甲" && a.includes("--current-only")),
          ),
        );
        assert.equal(fake.writes.length, 0);
      } finally {
        await s.close();
      }
    }
  },
);

it("TC-831 partial tails report incomplete coverage, never authorize or replay a first unread", unix, async (t) => {
  const { SyntheticAx, chat, bubble } = await import("./synthetic-ax.js");
  const { openAxRuntime } = await import("../src/ax-runtime.js");
  const f = legacy(t);
  migrate("link", f.root, f.home, true);
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 1, true)];
  ax.messages = [bubble("新")];
  ax.readPatch = () => ({ partial_window: true, tail_token: "" });
  const s = await openAxRuntime(
    { stateDbPath: ":memory:", dryRun: false, emitUnreadOnFirstPoll: true, execRunner: ax.runner },
    f.home,
  );
  try {
    const view = await f.run("read", "--target", "小甲");
    assert.equal(view.partial_window, true);
    assert.deepEqual(await s.transport.pollNewMessages(), []);
    assert.equal(s.transport.getAxHealth!().status, "observation_incomplete");
    ax.chats[0].unread_count = 0;
    ax.arrive("下一条");
    const fresh = await s.transport.pollNewMessages();
    assert.deepEqual(fresh.map((r) => r.content), ["下一条"]);
    assert.deepEqual(await s.transport.pollNewMessages(), []);
    ax.messages = [bubble("没有交集")];
    assert.deepEqual(await s.transport.pollNewMessages(), []);
    ax.readPatch = () => ({ partial_window: true, tail_token: "unexpected" });
    ax.arrive("不能接收");
    assert.equal((await f.run("read", "--target", "小甲")).ok, false);
    assert.deepEqual(await s.transport.pollNewMessages(), []);
    assert.equal(ax.writes.length, 0);
  } finally {
    await s.close();
  }
});
