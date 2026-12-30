import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

it(
  "TC-814/823 packaged runtime and migration tool work outside the workspace without npm",
  { skip: process.platform !== "darwin", timeout: 20000 },
  async (t) => {
    const staging = fileURLToPath(new URL("../../../apps/desktop/src-tauri/", import.meta.url));
    const home = mkdtempSync("/tmp/er-app-");
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const host = arch() === "arm64" ? "aarch64" : "x86_64";
    const binary = join(home, "echorelay-node"),
      root = join(home, "claude/tools/wecom-bridge");
    const scripts = join(home, "wecom/scripts/wecom-unify.mjs");
    copyFileSync(join(staging, "binaries/echorelay-node-" + host + "-apple-darwin"), binary);
    cpSync(join(staging, "resources/wecom"), join(home, "wecom"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    const core = join(root, "wecom-core.mjs"),
      legacyBin = join(root, "bin/wecom-ax");
    const before = `export function runAx(subcmd, args = [], timeoutMs = 15000) {
  const bin = ensureBinary();
  const selfLabel = getSelfLabel(cfg);
  const raw = execFileSync(bin, [subcmd, ...args], {
    encoding:"utf8"
  });
}`;
    writeFileSync(core, before);
    writeFileSync(legacyBin, "#!/bin/sh\nexit 77\n", { mode: 0o700 });
    const run = async (...args: string[]) =>
      JSON.parse(
        (
          await promisify(execFile)(binary, args, {
            cwd: realpathSync(home),
            env: { HOME: home, PATH: "/usr/bin:/bin" },
            timeout: 4000,
          })
        ).stdout,
      );
    assert.equal((await run(scripts, "check")).state, "unlinked");
    assert.equal((await run(scripts, "link")).state, "paired");
    assert.equal((await run(legacyBin, "status")).error_code, "AX_SERVICE_OFFLINE");
    // TC-823. Old direct callers may only have the GUI's minimal PATH.
    const direct = async () =>
      JSON.parse(
        (
          await promisify(execFile)(legacyBin, ["status"], {
            cwd: home,
            env: { HOME: home, PATH: "/usr/bin:/bin" },
            timeout: 3500,
          })
        ).stdout,
      );
    assert.equal((await direct()).error_code, "AX_SERVICE_OFFLINE");
    renameSync(binary, binary + "-moved");
    try {
      assert.equal((await direct()).error_code, "AX_SERVICE_OFFLINE");
    } finally {
      renameSync(binary + "-moved", binary);
    }
    assert.equal((await run(scripts, "unlink")).state, "unlinked");
    assert.equal(readFileSync(legacyBin, "utf8"), "#!/bin/sh\nexit 77\n");
    assert.equal(readFileSync(core, "utf8"), before);
  },
);
