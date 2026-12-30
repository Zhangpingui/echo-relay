import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ownerPaths, requirePrivate } from "./ax-owner.js";

export const hashBytes = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
export const legacyRoot = (home: string) => join(home, "claude/tools/wecom-bridge");
export const legacyFiles = (root: string) => ({
  bin: join(root, "bin/wecom-ax"),
  core: join(root, "wecom-core.mjs"),
});
/** Remember an explicitly connected non-default install after unlink.
 * This file contains only a canonical path and never carries authority. */
export function knownLegacyRoots(home: string): string[] {
  const paths = ownerPaths(home);
  const roots = [legacyRoot(home)];
  if (!present(paths.dir)) return roots;
  requirePrivate(paths.dir, "directory");
  if (!present(paths.installation)) return roots;
  try {
    if (requirePrivate(paths.installation, "file").size > 8192) throw Error();
    const root = JSON.parse(readFileSync(paths.installation, "utf8"));
    if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0")) throw Error();
    return [...roots, root];
  } catch {
    throw new Error("AX_PAIR_INVALID");
  }
}

export function legacyInstalled(root: string) {
  const files = legacyFiles(root);
  return present(files.core) || present(files.bin);
}

export function legacyBusy(home: string) {
  const state = join(home, ".local/share/wecom-bridge");
  return ["ui.lock", "archiver-daemon.lock", "responder-daemon.lock"].some((file) =>
    present(join(state, file)),
  );
}

type Version = { before: string; after: string; mode: number };
export type Pairing = { v: 1; token: string; root: string; core: Version; bin: Version };
export type Profile = { mode: "standalone" | "conflict" } | { mode: "paired"; pair: Pairing };

const hex = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export function loadPairing(home: string): Pairing | null {
  const { dir, pairing } = ownerPaths(home);
  if (!present(dir)) return null;
  requirePrivate(dir, "directory");
  if (!present(pairing)) return null;
  try {
    if (requirePrivate(pairing, "file").size > 8192) throw Error();
    const pair = JSON.parse(readFileSync(pairing, "utf8"));
    if (
      pair?.v !== 1 ||
      !hex(pair.token) ||
      !isAbsolute(pair.root) ||
      ![pair.bin, pair.core].every(
        (f) =>
          hex(f?.before) &&
          hex(f?.after) &&
          f.before !== f.after &&
          Number.isInteger(f.mode) &&
          f.mode > 0 &&
          f.mode <= 0o777 &&
          !(f.mode & 0o022),
      )
    )
      throw Error();
    return pair;
  } catch {
    throw new Error("AX_PAIR_INVALID");
  }
}

export function requireLegacyPath(path: string, directory = false) {
  if (process.platform === "win32") throw new Error("AX_UNSAFE_LEGACY_PATH");
  const stat = lstatSync(path);
  if (
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o022 ||
    !(directory
      ? stat.isDirectory()
      : stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 32 * 1024 * 1024)
  )
    throw new Error("AX_UNSAFE_LEGACY_PATH");
  return stat.mode & 0o777;
}

export function inspectLegacy(root: string) {
  requireLegacyPath(root, true);
  requireLegacyPath(join(root, "bin"), true);
  const { bin, core } = legacyFiles(root);
  const inspect = (file: string) => {
    const mode = requireLegacyPath(file);
    return { mode, hash: hashBytes(readFileSync(file)) };
  };
  return { bin: inspect(bin), core: inspect(core) };
}

/** Fail closed if either file changed during an upgrade or a legacy reinstall. */
export function readProfile(home = homedir()): Profile {
  if (process.platform === "win32") {
    try {
      const paths = ownerPaths(home);
      if (present(paths.dir)) requirePrivate(paths.dir, "directory");
      if (present(paths.pairing) || present(paths.installation)) return { mode: "conflict" };
      return { mode: "standalone" };
    } catch {
      return { mode: "conflict" };
    }
  }
  try {
    const pair = loadPairing(home);
    const installed = knownLegacyRoots(home).filter(legacyInstalled);
    if (!pair) return { mode: installed.length || legacyBusy(home) ? "conflict" : "standalone" };
    if (
      !installed.length ||
      realpathSync(pair.root) !== pair.root ||
      installed.some((root) => realpathSync(root) !== pair.root)
    )
      return { mode: "conflict" };
    const actual = inspectLegacy(pair.root);
    if (
      actual.core.hash !== pair.core.after ||
      actual.bin.hash !== pair.bin.after ||
      !(actual.bin.mode & 0o100)
    )
      return { mode: "conflict" };
    return { mode: "paired", pair };
  } catch {
    return { mode: "conflict" };
  }
}
