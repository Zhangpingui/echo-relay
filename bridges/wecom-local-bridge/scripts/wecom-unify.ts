import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireCutoverLease, acquireOwner, ownerPaths, requirePrivate } from "../src/ax-owner.js";
import {
  hashBytes,
  inspectLegacy,
  knownLegacyRoots,
  legacyInstalled,
  legacyBusy,
  legacyFiles,
  legacyRoot,
  loadPairing,
  present,
  readProfile,
  requireLegacyPath,
  type Pairing,
} from "../src/ax-profile.js";

type Action = "check" | "link" | "unlink";
const keys = ["bin", "core"] as const;

function writeAtomic(path: string, data: string | Buffer, mode: number) {
  const temp = path + ".tmp-" + randomBytes(8).toString("hex");
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      chmodSync(temp, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    if (present(temp)) unlinkSync(temp);
    throw error;
  }
}

// The same file must work both as an executable (legacy direct callers)
// and a script passed to process.execPath by the patched core. The second
// line is a shell command and a JS line comment. No PATH lookup or eval.
function clientBytes() {
  const js = readFileSync(fileURLToPath(new URL("../compat/client.cjs", import.meta.url)), "utf8");
  const executable = process.execPath;
  if (/[\r\n\u2028\u2029]/.test(executable) || !js.startsWith("#!/usr/bin/env node\n"))
    throw new Error("AX_UNSAFE_PATH");
  const quoted = "'" + executable.replaceAll("'", "'\\''") + "'";
  const offline = '{"ok":false,"sent":false,"error_code":"AX_SERVICE_OFFLINE"}';
  const launcher = `#!/bin/sh\n':' //; host=${quoted}; if [ -x "$host" ]; then exec "$host" "$0" "$@"; fi; echo '${offline}'; exit 0\n`;
  return Buffer.from(launcher + js.slice(js.indexOf("\n") + 1));
}

// Replace only the local dispatch. The remote adapter and the caller's own
// policy, storage, archive, and audit code remain outside the EchoRelay app.
function adaptCore(original: string) {
  const anchor = `  const bin = ensureBinary();
  const selfLabel = getSelfLabel(cfg);
  const raw = execFileSync(bin, [subcmd, ...args], {`;
  if (
    original.split(anchor).length !== 2 ||
    !original.includes("export function runAx(") ||
    original.includes("EchoRelay read client")
  )
    throw new Error("AX_LEGACY_UNSUPPORTED");
  return original
    .replace(
      anchor,
      `  // EchoRelay read client v1. Do not rebuild a missing legacy executable.
  const selfLabel = getSelfLabel(cfg);
  const unsupported = {ok:false,sent:false,error_code:'AX_UNSUPPORTED',error:'统一桥不支持此操作。'};
  if (!['status','chats','read','window-state','send'].includes(subcmd)) return unsupported;
  const safeArgs = [];
  if (subcmd === 'send') {
    if (!args.includes('--dry-run')) return {
      ok:false, sent:false, error_code:'AX_WORKBENCH_REQUIRED',
      error:'请在 EchoRelay 工作台核对当前来信和收件人。旧草稿没有发出。'
    };
    const seen = new Set();
    for (let i=0; i<args.length; i++) {
      const key = args[i];
      if (seen.has(key)) return unsupported;
      seen.add(key);
      if (key==='--dry-run' || key==='--restore-app') continue;
      if (!['--target','--expected-subtitle','--expected-is-group','--text-base64'].includes(key)) return unsupported;
      const value=args[++i];
      if (typeof value!=='string' || value.startsWith('--')) return unsupported;
      if (key!=='--text-base64') safeArgs.push(key,value);
    }
    if (!seen.has('--target')) return unsupported;
    safeArgs.push('--dry-run');
  } else {
    if (args.includes('--text-base64')) return unsupported;
    safeArgs.push(...args);
  }
  const relayRead = (...params) => {
    const raw = execFileSync(...params);
    if ((subcmd==='chats' || subcmd==='status') && process.argv[1]?.endsWith('/wecom.mjs') &&
        !process.argv.includes('--json') && !process.argv.includes('-j')) {
      const result = JSON.parse(raw);
      if (!result.ok) throw new Error((result.error_code || 'AX_UNAVAILABLE')+' '+(result.error || '本机桥不可用。'));
    }
    return raw;
  };
  const deadline = Date.now() + Math.min(20000,timeoutMs-500);
  const raw = relayRead(process.execPath, [AX_BIN, '--stdin'], {
    input: JSON.stringify({args:[subcmd, ...safeArgs], deadline, parent:process.pid}),`,
    )
    .replaceAll(
      "total_unread_badge: res.total_unread_badge,",
      "scope: res.scope, total_unread_badge: res.total_unread_badge,",
    );
}

export function migrate(action: Action, root: string, home = homedir(), captureOnly = false): {
  state: "absent" | "unlinked" | "paired";
  busy: boolean;
  captureOnly?: boolean;
} {
  if (captureOnly && action !== "link") throw new Error("AX_INVALID_ACTION");
  if (!["check", "link", "unlink"].includes(action)) throw new Error("AX_INVALID_ACTION");
  if (process.platform === "win32") throw new Error("AX_MAC_ONLY");
  const paths = ownerPaths(home);
  const owner = action === "check" ? null : acquireOwner(home);
  let release: (() => void) | undefined;
  try {
    if (owner) release = acquireCutoverLease(owner);
    const pair = loadPairing(home);
    const busy = legacyBusy(home);
    // This marker only takes authority away. Repeated link, application
    // restarts and upgrades must never silently remove it.
    const readOnlyState = () => (present(paths.captureOnly) ? { captureOnly: true } : {});
    const markReadOnly = () => {
      if (captureOnly && !present(paths.captureOnly)) writeAtomic(paths.captureOnly, "1\n", 0o600);
    };
    const known = knownLegacyRoots(home);
    if (root === legacyRoot(home) && !legacyInstalled(root))
      root = pair?.root ?? known.find(legacyInstalled) ?? root;
    if (action !== "check" && busy) throw new Error("AX_LEGACY_BUSY");
    if (!present(root) && !pair && action === "check") return { state: "absent", busy };
    requireLegacyPath(root, true);
    root = realpathSync(root);
    const files = legacyFiles(root);
    if (pair && pair.root !== root) throw new Error("AX_PAIR_OTHER_ROOT");
    if (pair && action !== "unlink") {
      if (readProfile(home).mode !== "paired") throw new Error("AX_PAIR_CHANGED");
      markReadOnly();
      return { state: "paired", busy, ...readOnlyState() };
    }
    const versions = inspectLegacy(root);
    const remember = () => {
      if (known.some((location) => legacyInstalled(location) && realpathSync(location) !== root))
        throw new Error("AX_PAIR_OTHER_ROOT");
      if (!legacyInstalled(legacyRoot(home)) && known[1] !== root)
        writeAtomic(paths.installation, JSON.stringify(root) + "\n", 0o600);
    };
    const backup = (k: (typeof keys)[number], value: Pairing) =>
      resolve(paths.dir, k + "-" + value[k].before + ".orig");
    if (pair) {
      // Restore only files which are still the versions we saw or wrote.
      // Re-running unlink can recover if either rename was interrupted.
      const originals = {} as Record<(typeof keys)[number], Buffer>;
      for (const k of keys) {
        if (![pair[k].before, pair[k].after].includes(versions[k].hash)) throw new Error("AX_PAIR_CHANGED");
        const path = backup(k, pair);
        requirePrivate(path, "file");
        originals[k] = readFileSync(path);
        if (hashBytes(originals[k]) !== pair[k].before) throw new Error("AX_BACKUP_CHANGED");
      }
      remember();
      for (const k of ["core", "bin"] as const) {
        if (hashBytes(readFileSync(files[k])) !== versions[k].hash) throw new Error("AX_PAIR_CHANGED");
        writeAtomic(files[k], originals[k], pair[k].mode);
      }
      for (const k of keys)
        if (hashBytes(readFileSync(files[k])) !== pair[k].before) throw new Error("AX_RESTORE_FAILED");
      unlinkSync(paths.pairing);
      for (const k of keys) unlinkSync(backup(k, pair));
      return { state: "unlinked", busy };
    }
    const original = { bin: readFileSync(files.bin), core: readFileSync(files.core) };
    const next = {
      core: Buffer.from(adaptCore(original.core.toString("utf8"))),
      bin: clientBytes(),
    };
    if (!(versions.bin.mode & 0o100) || original.bin.equals(next.bin))
      throw new Error("AX_LEGACY_UNSUPPORTED");
    if (action !== "link") return { state: "unlinked", busy };
    remember();
    if (Buffer.byteLength(paths.socket) > 102) throw new Error("AX_SOCKET_PATH_TOO_LONG");
    const version = (k: (typeof keys)[number]) => ({
      before: versions[k].hash,
      after: hashBytes(next[k]),
      mode: versions[k].mode,
    });
    const plan: Pairing = {
      v: 1,
      token: randomBytes(32).toString("hex"),
      root,
      core: version("core"),
      bin: version("bin"),
    };
    for (const k of keys) {
      const path = backup(k, plan);
      if (!present(path)) writeAtomic(path, original[k], 0o600);
      requirePrivate(path, "file");
      if (hashBytes(readFileSync(path)) !== plan[k].before) throw new Error("AX_BACKUP_CHANGED");
    }
    markReadOnly();
    writeAtomic(paths.pairing, JSON.stringify(plan) + "\n", 0o600);
    for (const k of keys) {
      requireLegacyPath(files[k]);
      if (hashBytes(readFileSync(files[k])) !== plan[k].before) throw new Error("AX_PAIR_CHANGED");
      writeAtomic(files[k], next[k], k === "bin" ? 0o700 : versions[k].mode);
    }
    if (readProfile(home).mode !== "paired") throw new Error("AX_PAIR_CHANGED");
    return { state: "paired", busy, ...readOnlyState() };
  } finally {
    try {
      release?.();
    } finally {
      owner?.close();
    }
  }
}

if (
  process.argv[1] &&
  present(process.argv[1]) &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  try {
    const args = process.argv.slice(2);
    const captureOnly = args.includes("--capture-only");
    const [action = "check", root = legacyRoot(homedir()), ...rest] = args.filter(
      (v) => v !== "--capture-only",
    );
    if (rest.length || root.startsWith("--")) throw new Error("AX_INVALID_ACTION");
    // The CLI is the public cutover boundary. The library also supports
    // disposable Unix fixtures for contract tests without a macOS service.
    if (process.platform !== "darwin" && action !== "check") throw new Error("AX_MAC_ONLY");
    const report = migrate(action as Action, root, homedir(), captureOnly);
    console.log(JSON.stringify(report));
  } catch (error) {
    const code =
      error instanceof Error && /^AX_[A-Z_]+$/.test(error.message) ? error.message : "AX_MIGRATION_FAILED";
    console.error(JSON.stringify({ ok: false, error_code: code }));
    process.exitCode = 1;
  }
}
