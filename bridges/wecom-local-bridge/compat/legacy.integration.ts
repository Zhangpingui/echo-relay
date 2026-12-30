// Optional integration with the separately distributed wecom-bridge source.
// Never copy its config, data or executable. Only the UI boundary is synthetic.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import { it } from "node:test";
import { migrate } from "../scripts/wecom-unify.js";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { acquireOwner, ownerPaths, requirePrivate } from "../src/ax-owner.js";
import { hashBytes, legacyRoot, loadPairing, readProfile } from "../src/ax-profile.js";
import { serveObservations } from "../src/ax-ipc.js";
import { SyntheticAx, chat, bubble } from "../test/synthetic-ax.js";

const source = process.env.WECOM_TEST_LEGACY_ROOT || legacyRoot(homedir());

// TC-832. The live core is already a client after cutover. Exercise a cold
// migration on a copy of its verified original. Never unlink to run tests.
function originalCore() {
  const core = readFileSync(join(source, "wecom-core.mjs"));
  if (!core.includes("EchoRelay read client")) return core;
  const profile = readProfile();
  if (profile.mode !== "paired" || profile.pair.root !== realpathSync(source))
    throw Error("AX_PAIR_CHANGED");
  const { before, after } = profile.pair.core;
  if (hashBytes(core) !== after) throw Error("AX_PAIR_CHANGED");
  const backup = join(ownerPaths(homedir()).dir, "core-" + before + ".orig");
  if (requirePrivate(backup, "file").size > 32 * 1024 * 1024) throw Error("AX_BACKUP_CHANGED");
  const original = readFileSync(backup);
  if (hashBytes(original) !== before) throw Error("AX_BACKUP_CHANGED");
  return original;
}
it(
  "TC-809/818 legacy CLI, MCP stdio, archive and pending drafts use one isolated owner",
  {
    skip: process.platform === "win32" || !existsSync(join(source, "wecom-core.mjs")),
    timeout: 40000,
  },
  async (t) => {
    const home = mkdtempSync("/tmp/er-legacy-"),
      root = legacyRoot(home);
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "wecom-core.mjs"), originalCore(), { mode: 0o600 });
    for (const name of ["wecom", "wecom-archive", "wecom-archiver", "mcp-server"]) {
      copyFileSync(join(source, name + ".mjs"), join(root, name + ".mjs"));
    }
    const bin = join(root, "bin/wecom-ax");
    const original = readFileSync(join(root, "wecom-core.mjs"));
    writeFileSync(bin, "#!/bin/sh\nexit 79\n", { mode: 0o700 });
    // Forbid legacy launches of any other program, including presence probes,
    // compilation, remote calls and daemon starts. Never install this hook.
    writeFileSync(
      join(root, "isolate.cjs"),
      `
const cp=require("node:child_process"), fs=require("node:fs");
const run=cp.execFileSync;
const fail=()=>{throw Error("isolated")};
cp.spawn=cp.exec=cp.execFile=cp.spawnSync=cp.execSync=fail;
cp.execFileSync=(file,args,options)=>{
  if(file!==process.execPath || args.length!==2 || args[1]!=="--stdin" || args[0]!==__dirname+"/bin/wecom-ax")return fail();
  const body=options.input;
  if(body.includes("合成草稿")||body.includes(Buffer.from("合成草稿").toString("base64"))||body.includes("--text-base64"))throw Error("unexpected text");
  return run(file,args,options);
};
require("node:module").syncBuiltinESMExports();
`,
    );
    function invoke(args: string[], input = "", rc = 0): Promise<any> {
      return new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          ["--require", "./isolate.cjs", ...args],
          { cwd: root, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home }, timeout: 7000 },
          (err, out, stderr) => {
            try {
              assert.equal(
                err?.code ?? 0,
                rc,
                "isolated legacy exit: " + stderr.slice(0, 250) + " " + out.slice(0, 240),
              );
              resolve(JSON.parse(out));
            } catch (e) {
              reject(e);
            }
          },
        );
        child.stdin?.on("error", () => {});
        child.stdin?.end(input);
      });
    }
    const cli = (...args: string[]) => invoke(["wecom.mjs", ...args, "--json"]);
    const mcp = (name: string, args: object) =>
      invoke(
        ["mcp-server.mjs"],
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }) + "\n",
      );
    const sync = () =>
      invoke([
        "--input-type=module",
        "-e",
        `
    import {syncArchive} from "./wecom-archive.mjs";
    console.log(JSON.stringify(await syncArchive({indexFiles:false,ignorePresence:true,forceAllRead:true})));
  `,
      ]);
    const ax = new SyntheticAx();
    ax.chats = [chat("合成甲", 0, true), chat("合成乙", 2)];
    ax.messages = [
      // Both rows carry a divider, as in the native reader. Never mix
      // a possibly future local clock time with capture-time fallback.
      { ...bubble("合成入站甲"), sender: "合成甲", time_text: "昨天 08:20" },
      { ...bubble("合成出站乙", "outbound"), time_text: "昨天 08:21" },
    ];
    const tr = new NativeAxWeComTransport({ stateDbPath: ":memory:", execRunner: ax.runner, dryRun: false });
    assert.equal(migrate("link", root, home).state, "paired");
    const owner = acquireOwner(home);
    const seen: string[] = [];
    const server = await serveObservations(owner, loadPairing(home)!.token, (req, live) => {
      seen.push(req.op);
      return tr.observe(req, live);
    });
    try {
      const [chatList, packet] = await Promise.all([
        cli("chats"),
        mcp("wecom_list_chats", { unread_only: true }),
      ]);
      assert.equal(chatList.scope, "visible");
      assert.equal(chatList.chats[0].name, "合成甲");
      assert.equal(JSON.parse(packet.result.content[0].text).chats[0].name, "合成乙");
      const first = await sync();
      assert.deepEqual(first.errors, []);
      assert.equal(first.new_messages, 2);
      assert.equal(first.skipped_unread_count, 1);
      assert.equal((await sync()).new_messages, 0);
      const read = await mcp("wecom_read_chat", { target: "合成甲", exact: true });
      assert.match(read.result.content[0].text, /合成入站甲/);
      assert.equal((await cli("read", "合成甲")).archive_ingested.inserted, 0);
      // Malformed targets and duplicate text fields must not make it
      // into child arguments or input, even in the base64 representation.
      const invalid = await invoke([
        "--input-type=module",
        "-e",
        `
        import {runAx} from "./wecom-core.mjs";
        const body=Buffer.from("合成草稿").toString("base64");
        console.log(JSON.stringify([
          ["--target","甲","--text-base64",body,"--text-base64",body],
          ["--target","--text-base64","--text-base64",body],
          ["--target","甲","--text-base64"],
          ["--target","甲","--bogus",body],
        ].map(args=>runAx("send",[...args,"--dry-run"]).ok)));
      `,
      ]);
      assert.deepEqual(invalid, [false, false, false, false]);
      const draft = await cli("draft", "合成甲", "合成草稿");
      assert.equal(draft.draft.status, "pending");
      const approval = await invoke(["wecom.mjs", "approve", draft.draft.id, "--json"], "", 1);
      assert.equal(approval.ok, false);
      assert.match(approval.error, /EchoRelay/);
      assert.equal((await cli("drafts")).drafts[0].status, "pending");
      assert.ok(seen.includes("check") && seen.includes("read"));
      assert.equal(ax.writes.length, 0);
      assert.equal(tr.pendingInbound().length, 0);
      assert.equal(
        ax.calls.some((args) => args[0] === "read-verified" && args[1] === "合成乙"),
        false,
      );
    } finally {
      await server.close();
      owner.close();
      tr.close();
    }
    const tail = await cli("tail", "合成甲");
    assert.deepEqual(
      tail.messages.map((m: any) => [m.text, m.direction]),
      [
        ["合成入站甲", "in"],
        ["合成出站乙", "out"],
      ],
    );
    assert.equal((await cli("search", "合成入站甲")).total_hits, 1);
    assert.equal((await cli("chats")).error_code, "AX_SERVICE_OFFLINE");
    for (const op of ["chats", "status"]) {
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          ["--require", "./isolate.cjs", "wecom.mjs", op, "--no-ensure"],
          {
            cwd: root,
            env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
            timeout: 5000,
          },
        ),
        (e: any) => e.code === 1 && /AX_SERVICE_OFFLINE/.test(e.stderr),
      );
    }
    assert.equal(migrate("unlink", root, home).state, "unlinked");
    assert.deepEqual(readFileSync(join(root, "wecom-core.mjs")), original);
    assert.equal((await cli("tail", "合成甲")).total_matched_messages, 2);
    if (process.env.WECOM_TEST_PACKAGED === "true") {
      await t.test(
        "TC-824 same isolated legacy install, real packaged bridge, synthetic native boundary",
        async () => {
          const { packagedLoopback } = await import("./packaged-loopback.js");
          const service = await packagedLoopback(home, ax);
          try {
            const [list, read] = await Promise.all([
              cli("chats"),
              mcp("wecom_read_chat", { target: "合成甲", exact: true }),
            ]);
            assert.equal(list.scope, "visible");
            assert.match(read.result.content[0].text, /合成入站甲/);
            assert.doesNotMatch(read.result.content[0].text, /private-tail|fixture-process/);
            const archive = await sync();
            assert.deepEqual(archive.errors, []);
            assert.equal(archive.new_messages, 0);
            const draft = await cli("draft", "合成甲", "合成草稿");
            const blocked = await invoke(["wecom.mjs", "approve", draft.draft.id, "--json"], "", 1);
            assert.match(blocked.error, /EchoRelay/);
            assert.equal(
              (await cli("drafts")).drafts.every((d: any) => d.status === "pending"),
              true,
            );
            service.check();
          } finally {
            await service.close();
          }
          assert.equal((await cli("chats")).error_code, "AX_SERVICE_OFFLINE");
          assert.equal((await cli("tail", "合成甲")).total_matched_messages, 2);
          await service.unlink();
          assert.deepEqual(readFileSync(join(root, "wecom-core.mjs")), original);
          assert.equal(readFileSync(bin, "utf8"), "#!/bin/sh\nexit 79\n");
        },
      );
    }
  },
);
