import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function ownerPaths(home = homedir()) {
  const dir = join(home, ".echorelay-wecom");
  return {
    dir,
    socket: join(dir, "read.sock"),
    database: join(dir, "owner.db"),
    pairing: join(dir, "pair.json"),
    installation: join(dir, "legacy-root.json"),
    captureOnly: join(dir, "capture-only"),
    native: join(dir, "native.lock"),
  };
}

export function requirePrivate(path: string, kind: "file" | "directory" | "socket"): Stats {
  if (process.platform === "win32") {
    if (kind === "socket") throw new Error("AX_UNSAFE_PATH");
    const stat = lstatSync(path);
    const typeOK = kind === "directory" ? stat.isDirectory() : stat.isFile();
    if (!typeOK || (kind === "file" && stat.nlink !== 1)) throw new Error("AX_UNSAFE_PATH");
    return stat;
  }
  const stat = lstatSync(path);
  const typeOK =
    kind === "directory" ? stat.isDirectory() : kind === "socket" ? stat.isSocket() : stat.isFile();
  if (
    !typeOK ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (kind === "file" && stat.nlink !== 1)
  )
    throw new Error("AX_UNSAFE_PATH");
  return stat;
}

/**
 * Holding an exclusive SQLite transaction gives the supervisor one OS-backed
 * lease, even for two Node processes using different state databases. Never
 * remove or replace this file. The kernel releases locks on abrupt exit.
 */
export function acquireOwner(home = homedir()) {
  const paths = ownerPaths(home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  requirePrivate(paths.dir, "directory");
  if (!lstatSync(paths.database, { throwIfNoEntry: false })) {
    try {
      closeSync(openSync(paths.database, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const dbStat = requirePrivate(paths.database, "file");
  const db = new DatabaseSync(paths.database);
  try {
    db.exec("PRAGMA busy_timeout=0;");
    if (dbStat.size === 0) {
      db.exec("BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner_lock (id INTEGER PRIMARY KEY); COMMIT;");
    }
    db.exec("BEGIN EXCLUSIVE;");
  } catch {
    db.close();
    throw new Error("AX_OWNER_BUSY");
  }
  let active = true;
  return {
    ...paths,
    get active() {
      return active;
    },
    close() {
      if (!active) return;
      active = false;
      db.close();
    },
  };
}
export type AxOwner = ReturnType<typeof acquireOwner>;

/** Migrations must also exclude orphaned Swift helpers. Darwin open(2)
 * O_EXLOCK uses the same advisory lock as flock(2) in AxLease.swift.
 * The SDK defines this bit in sys/fcntl.h but Node does not export it.
 * Non-macOS contract tests do not have a native AX lease. */
export function acquireCutoverLease(owner: AxOwner): () => void {
  if (!owner.active) throw new Error("AX_OWNER_INVALID");
  if (process.platform !== "darwin") return () => {};
  const darwinExclusive = 0x20;
  const path = owner.native;
  if (lstatSync(path, { throwIfNoEntry: false })) requirePrivate(path, "file");
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | darwinExclusive,
      0o600,
    );
  } catch (error) {
    if (["EAGAIN", "EWOULDBLOCK"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new Error("AX_NATIVE_BUSY");
    throw new Error("AX_UNSAFE_PATH");
  }
  try {
    const file = fstatSync(fd);
    const current = requirePrivate(path, "file");
    if (file.dev !== current.dev || file.ino !== current.ino) throw new Error("AX_UNSAFE_PATH");
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => closeSync(fd);
}
