import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type {
  Channel,
  Contact,
  ExternalWorkSnapshotItem,
  ExternalWorkSnapshotsPayload,
  WorkEvidenceRef,
  WorkItem,
  WorkItemHealth,
  WorkProgressSnapshot,
  WorkReconcileRun,
  WorkSourceCheck,
} from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";

const execFileAsync = promisify(execFile);

const ALLOWLISTED_STATUS_DOCS = ["STATUS.md", "PROGRESS.md", "TODO.md", "README.md"] as const;
const MAX_STATUS_DOC_BYTES = 2048;
const MAX_EXTERNAL_SNAPSHOT_BYTES = 256 * 1024;
const PERSISTENT_DIRTY_THRESHOLD_MS = 6 * 60 * 60_000;
const SKIPPED_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "__pycache__",
  ".cache",
]);

const FORBIDDEN_ROOT_PREFIXES: ReadonlyArray<RegExp> = [
  /^\/(?:etc|private\/etc|proc|sys|dev|boot|root)(?:\/|$)/i,
  /(?:^|\/)\.(?:ssh|gnupg|aws|kube)(?:\/|$)/i,
];

const FORBIDDEN_FILE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|kdbx)$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)/i,
  /(?:secret|credential|password|passwd|private[_-]?key)/i,
];

const SECRET_REDACTION_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_SECRET]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"<>]+/gi, "[REDACTED_CONN_URI]"],
  [/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "Bearer [REDACTED_TOKEN]"],
  [
    /\b(?:API_KEY|APP_SECRET|CORP_SECRET|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SECRET_KEY|CLIENT_SECRET)\s*[:=]\s*['"]?[^\s'",;]+['"]?/gi,
    "[REDACTED_CREDENTIAL]",
  ],
  [/(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|\/etc\/|\/opt\/|\/private\/|~\/)[^\s'",;)}\]]+/g, "[local-path]"],
  [/[A-Za-z]:\\[^\s'",;)}\]]+/g, "[local-path]"],
];

/**
 * Shared leak detector used by BOTH ingestion redaction checks AND PolicyGate / pre-dispatch guards (P1-05).
 */
export const WORKSPACE_SENSITIVE_LEAK_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "PRIVATE_KEY", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
  { label: "API_SECRET", regex: /\bsk-[A-Za-z0-9_-]{12,}\b/ },
  { label: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/ },
  { label: "AWS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GOOGLE_API_KEY", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { label: "SLACK_TOKEN", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "JWT_TOKEN", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: "CONN_URI", regex: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"<>]+/i },
  { label: "BEARER_TOKEN", regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
  {
    label: "CREDENTIAL_ASSIGNMENT",
    regex: /\b(?:API_KEY|APP_SECRET|CORP_SECRET|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SECRET_KEY|CLIENT_SECRET)\s*[:=]\s*['"]?[^\s'",;]{4,}['"]?/i,
  },
  {
    label: "LOCAL_ABSOLUTE_PATH",
    regex: /(?:(?:^|[\s"'(\[:=])(?:\/Users\/|\/home\/|\/var\/|\/tmp\/|\/etc\/|\/opt\/|\/private\/|~\/)[^\s'",;)}\]]+|[A-Za-z]:\\[^\s'",;)}\]]+)/i,
  },
  { label: "CODE_FENCE_BLOCK", regex: /```[\s\S]{8,}```/ },
];

export function detectSensitiveWorkspaceLeak(text: string): { hit: boolean; category: string | null } {
  const input = String(text ?? "");
  for (const rule of WORKSPACE_SENSITIVE_LEAK_PATTERNS) {
    if (rule.regex.test(input)) {
      return { hit: true, category: rule.label };
    }
  }
  return { hit: false, category: null };
}

export const WORK_PROGRESS_INTENT_REGEX =
  /(?:进展|进度|做到哪|做完了吗|修完了吗|改完了吗|上线|发版|联调|提测|验收|卡在哪|阻塞|排期|什么时候好|几点能|今天能好|本周能|现状|status|progress|eta|deploy|release|blocker)/i;

export const ETA_OR_DEADLINE_INTENT_REGEX =
  /(?:什么时候(?:能|可以)?(?:好|完|给|上线|发版|交付|测)|几点(?:能|可以)?(?:好|完|给|上线)|今天(?:能|可以)?(?:好|上线|发版|完)|明天(?:能|可以)?(?:好|上线|发版)|本周(?:能|可以)?(?:好|上线|发版)|给个时间|多久(?:能)?好|排期|截止|ddl|deadline|eta)/i;

const FROZEN_STAGES = new Set(["冻结", "暂停", "搁置", "废弃", "退役", "已完成", "丢单", "完成"]);

/**
 * Per-workItem serialization locks preventing concurrent scans from committing out-of-order snapshots (P1-11).
 */
const projectReconcileLocks = new Map<string, Promise<unknown>>();

async function withProjectLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectReconcileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => current);
  projectReconcileLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (projectReconcileLocks.get(key) === chained) {
      projectReconcileLocks.delete(key);
    }
  }
}

/**
 * Deterministically redacts secrets, tokens, private keys, absolute filesystem paths,
 * and untrusted fence tag markers before any workspace text enters snapshots or prompts.
 */
export function redactWorkspaceText(raw: string, maxLen: number = 480): string {
  let out = String(raw ?? "");
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out
    .replace(/<(\s*\/?\s*untrusted_(?:workspace_fact|im_message)\b[^>]*)>/gi, "&lt;$1&gt;")
    .replace(/```/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (out.length > maxLen) {
    return `${out.slice(0, maxLen - 1)}…`;
  }
  return out;
}

export function isForbiddenWorkspaceFilename(relPath: string): boolean {
  return FORBIDDEN_FILE_PATTERNS.some((re) => re.test(relPath));
}

export function isForbiddenWorkspaceRoot(absPath: string): boolean {
  return FORBIDDEN_ROOT_PREFIXES.some((re) => re.test(absPath));
}

export function hasWorkProgressIntent(text: string): boolean {
  return WORK_PROGRESS_INTENT_REGEX.test(text);
}

export function hasEtaOrDeadlineIntent(text: string): boolean {
  return ETA_OR_DEADLINE_INTENT_REGEX.test(text);
}

/**
 * Validates that a registered workspace root is an absolute, non-symlink, non-forbidden real directory (P0-02).
 */
export function resolveAuthorizedWorkspaceRoot(rawPath: string): {
  ok: boolean;
  realRoot: string | null;
  error: string | null;
} {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, realRoot: null, error: "empty workspace path" };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, realRoot: null, error: "workspace root must be an absolute path" };
  }
  try {
    const abs = resolve(trimmed);
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      return { ok: false, realRoot: null, error: "symlink workspace root is forbidden" };
    }
    if (!lst.isDirectory()) {
      return { ok: false, realRoot: null, error: "path is not a directory" };
    }
    const realRoot = realpathSync(abs);
    if (isForbiddenWorkspaceRoot(abs) || isForbiddenWorkspaceRoot(realRoot)) {
      return { ok: false, realRoot: null, error: "forbidden system or credential directory" };
    }
    return { ok: true, realRoot, error: null };
  } catch (err) {
    return {
      ok: false,
      realRoot: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface GitMetadataSample {
  isGitRepo: boolean;
  branch: string;
  headSha: string;
  latestCommitAt: string | null;
  commits: Array<{ sha: string; date: string; subject: string }>;
  dirtyCount: number;
  dirtyHash: string;
  isHotEditing: boolean;
  hasPersistentDirty: boolean;
  error: string | null;
}

const SANDBOXED_GIT_BASE_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
  "-c",
  "protocol.file.allow=never",
  "-c",
  "status.submoduleSummary=false",
] as const;

function buildSandboxedGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
    HOME: "/nonexistent",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    LC_ALL: "C",
  };
}

/**
 * Runs strictly sandboxed, read-only, argv-array (zero-shell) git metadata commands bounded by `timeoutMs` (P0-03, P1-09, P2-03).
 * - Rejects symlinked or redirected `.git` entries.
 * - Disables fsmonitor/hooks/submodules/global config & optional index locks.
 * - Uses NUL-delimited `--porcelain=v1 -z` so filenames are never corrupted by `.trim()`.
 * - Preserves errors rather than masking failures as clean repos.
 */
export async function collectGitMetadataOnly(
  realRoot: string,
  timeoutMs: number = 1_500,
): Promise<GitMetadataSample> {
  const gitEntryPath = join(realRoot, ".git");
  let gitEntryStat: ReturnType<typeof lstatSync>;
  try {
    gitEntryStat = lstatSync(gitEntryPath);
  } catch {
    return {
      isGitRepo: false,
      branch: "",
      headSha: "",
      latestCommitAt: null,
      commits: [],
      dirtyCount: 0,
      dirtyHash: "",
      isHotEditing: false,
      hasPersistentDirty: false,
      error: null,
    };
  }

  // P0-03: Refuse symlinked .git or gitdir pointer files that could redirect Git outside realRoot
  if (gitEntryStat.isSymbolicLink() || !gitEntryStat.isDirectory()) {
    return {
      isGitRepo: true,
      branch: "",
      headSha: "",
      latestCommitAt: null,
      commits: [],
      dirtyCount: 0,
      dirtyHash: "",
      isHotEditing: false,
      hasPersistentDirty: false,
      error: "unsupported or non-directory .git entry",
    };
  }

  const deadlineMs = Date.now() + Math.max(50, timeoutMs);
  const env = buildSandboxedGitEnv();

  const runGit = async (args: string[], rawPreserveLeading = false): Promise<string> => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 20) {
      throw new Error("git metadata probe timeout exceeded");
    }
    const { stdout } = await execFileAsync("git", [...SANDBOXED_GIT_BASE_ARGS, ...args], {
      cwd: realRoot,
      timeout: remaining,
      maxBuffer: 256 * 1024,
      env,
    });
    return rawPreserveLeading ? stdout : stdout.trim();
  };

  try {
    const [statusRaw, branchRes, headRes, logRes] = await Promise.all([
      runGit(["status", "--porcelain=v1", "-z"], true),
      runGit(["rev-parse", "--abbrev-ref", "HEAD"]).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown revision|ambiguous argument 'HEAD'|Needed a single revision/i.test(msg)) {
          return "UNBORN";
        }
        throw err;
      }),
      runGit(["rev-parse", "--short", "HEAD"]).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown revision|ambiguous argument 'HEAD'|Needed a single revision/i.test(msg)) {
          return "";
        }
        throw err;
      }),
      runGit(["log", "-n", "5", "--format=%h%x1f%cI%x1f%s"]).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (/does not have any commits yet|unknown revision|bad default revision/i.test(msg)) {
          return "";
        }
        throw err;
      }),
    ]);

    // P2-03: Parse NUL-delimited porcelain entries cleanly without corrupting leading status spaces
    const dirtyEntries: Array<{ xy: string; relPath: string }> = [];
    if (statusRaw.length > 0) {
      const tokens = statusRaw.split("\0");
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok || tok.length < 4) continue;
        const xy = tok.slice(0, 2);
        const relPath = tok.slice(3);
        dirtyEntries.push({ xy, relPath });
        // Rename/copy entries emit a second NUL-terminated source path immediately after
        if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
          i += 1;
        }
      }
    }

    const dirtyHash = dirtyEntries.length
      ? createHash("sha256")
          .update(dirtyEntries.map((e) => `${e.xy} ${e.relPath}`).join("\n"))
          .digest("hex")
          .slice(0, 12)
      : "";

    const commits = logRes
      ? logRes
          .split(/\r?\n/)
          .map((line) => {
            const [sha = "", date = "", ...subjParts] = line.split("\u001f");
            return {
              sha: sha.trim(),
              date: date.trim(),
              subject: redactWorkspaceText(subjParts.join(" "), 120),
            };
          })
          .filter((c) => c.sha && c.subject)
      : [];

    // Inspect mtimes on dirty files to distinguish hot-editing WIP vs persistent uncleaned dirty tree
    let isHotEditing = false;
    let newestDirtyMtimeMs: number | null = null;
    if (dirtyEntries.length > 0) {
      const nowMs = Date.now();
      for (const entry of dirtyEntries.slice(0, 12)) {
        const rel = entry.relPath;
        if (!rel || isForbiddenWorkspaceFilename(rel)) continue;
        try {
          const full = resolve(realRoot, rel);
          const lst = lstatSync(full);
          if (lst.isSymbolicLink()) continue;
          const real = realpathSync(full);
          if (!real.startsWith(realRoot + sep) && real !== realRoot) continue;
          const mtimeMs = statSync(real).mtimeMs;
          newestDirtyMtimeMs =
            newestDirtyMtimeMs === null ? mtimeMs : Math.max(newestDirtyMtimeMs, mtimeMs);
          if (nowMs - mtimeMs <= 10 * 60_000) {
            isHotEditing = true;
          }
        } catch {
          // deleted or inaccessible file
        }
      }
    }

    const hasPersistentDirty =
      dirtyEntries.length > 0 &&
      !isHotEditing &&
      newestDirtyMtimeMs !== null &&
      Date.now() - newestDirtyMtimeMs > PERSISTENT_DIRTY_THRESHOLD_MS;

    return {
      isGitRepo: true,
      branch: redactWorkspaceText(branchRes, 48),
      headSha: headRes,
      latestCommitAt: commits[0]?.date ?? null,
      commits,
      dirtyCount: dirtyEntries.length,
      dirtyHash,
      isHotEditing,
      hasPersistentDirty,
      error: null,
    };
  } catch (err) {
    return {
      isGitRepo: true,
      branch: "",
      headSha: "",
      latestCommitAt: null,
      commits: [],
      dirtyCount: 0,
      dirtyHash: "",
      isHotEditing: false,
      hasPersistentDirty: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface StatusDocSample {
  filename: string;
  mtimeIso: string;
  hash: string;
  excerpt: string;
}

interface RecentFileMetadataSample {
  relPath: string;
  mtimeIso: string;
  mtimeMs: number;
}

/**
 * Safely collects ONLY file metadata (relative path + mtime, depth <= 2, max 150 entries)
 * for ordinary non-Git project folders (e.g. R&D / document workspaces).
 * Strictly skips symlinks, dotfiles, forbidden filenames, and NEVER reads arbitrary file contents.
 */
export function collectRecentDirectoryActivity(
  realRoot: string,
  maxDepth: number = 2,
  maxEntries: number = 150,
): RecentFileMetadataSample[] {
  const results: RecentFileMetadataSample[] = [];
  let visited = 0;

  const walk = (dirPath: string, relPrefix: string, depth: number): void => {
    if (depth > maxDepth || visited >= maxEntries) return;
    let entries: string[];
    try {
      entries = readdirSync(dirPath);
    } catch {
      return;
    }

    for (const name of entries) {
      if (visited >= maxEntries) break;
      if (!name || name.startsWith(".") || SKIPPED_SCAN_DIRS.has(name)) continue;
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      if (isForbiddenWorkspaceFilename(relPath)) continue;

      const fullPath = join(dirPath, name);
      let lst: ReturnType<typeof lstatSync>;
      try {
        lst = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      visited += 1;

      if (lst.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (lst.isFile()) {
        results.push({
          relPath: redactWorkspaceText(relPath, 80),
          mtimeIso: lst.mtime.toISOString(),
          mtimeMs: lst.mtimeMs,
        });
      }
    }
  };

  walk(realRoot, "", 0);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 6);
}

/**
 * Descriptor-based O_NOFOLLOW bounded read (P0-02):
 * Rejects symlinks, non-regular files, and caps reads strictly at `maxBytes`.
 */
function readRegularFileNoFollowBounded(
  absFilePath: string,
  maxBytes: number,
): { ok: true; text: string; mtimeIso: string; size: number } | { ok: false; error: string } {
  let fd: number | null = null;
  try {
    const lst = lstatSync(absFilePath);
    if (lst.isSymbolicLink()) {
      return { ok: false, error: "symlink_forbidden" };
    }
    if (!lst.isFile()) {
      return { ok: false, error: "not_regular_file" };
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(absFilePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, error: "not_regular_file" };
    }
    const buf = Buffer.allocUnsafe(Math.min(Math.max(1, fst.size), maxBytes));
    const bytesRead = fst.size === 0 ? 0 : readSync(fd, buf, 0, buf.length, 0);
    return {
      ok: true,
      text: buf.subarray(0, bytesRead).toString("utf8"),
      mtimeIso: fst.mtime.toISOString(),
      size: fst.size,
    };
  } catch {
    return { ok: false, error: "unreadable_file" };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Reads ONLY explicitly allowlisted top-level status docs (`STATUS.md`, `PROGRESS.md`, `TODO.md`) (P0-02).
 * Refuses ANY symlink (even pointing inside the same directory!), uses O_NOFOLLOW bounded read <= 2KB,
 * and reports rejected symlinks so callers never treat unreadable docs as healthy.
 */
export function collectAllowlistedStatusDocs(realRoot: string): {
  samples: StatusDocSample[];
  hadSecurityReject: boolean;
} {
  const samples: StatusDocSample[] = [];
  let hadSecurityReject = false;

  for (const filename of ALLOWLISTED_STATUS_DOCS) {
    if (isForbiddenWorkspaceFilename(filename)) continue;
    const candidate = join(realRoot, filename);
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(candidate);
    } catch {
      continue;
    }

    if (lst.isSymbolicLink()) {
      hadSecurityReject = true;
      continue;
    }
    if (!lst.isFile()) continue;

    // Verify canonical path is strictly `<realRoot>/<filename>`
    try {
      const realDoc = realpathSync(candidate);
      if (realDoc !== join(realRoot, filename)) {
        hadSecurityReject = true;
        continue;
      }
    } catch {
      hadSecurityReject = true;
      continue;
    }

    const readRes = readRegularFileNoFollowBounded(candidate, MAX_STATUS_DOC_BYTES);
    if (!readRes.ok) {
      hadSecurityReject = true;
      continue;
    }

    const redacted = redactWorkspaceText(readRes.text, 320);
    if (!redacted) continue;
    samples.push({
      filename,
      mtimeIso: readRes.mtimeIso,
      hash: createHash("sha256").update(readRes.text).digest("hex").slice(0, 12),
      excerpt: redacted,
    });
  }
  return { samples, hadSecurityReject };
}

/**
 * FR-609 / P1-05: Pluggable read-only external dashboard snapshot loader.
 * Restricts canonical regular `.json` files <= 256KB via O_NOFOLLOW, never exposes raw FS errors.
 */
export function loadExternalReadonlySnapshots(
  filePath: string | undefined = process.env.ECHORELAY_EXTERNAL_WORK_SNAPSHOT_PATH,
): ExternalWorkSnapshotsPayload {
  const trimmed = (filePath ?? "").trim();
  if (!trimmed) {
    return { enabled: false, reachable: true, items: [], error: null };
  }
  if (!isAbsolute(trimmed) || extname(trimmed).toLowerCase() !== ".json") {
    return {
      enabled: true,
      reachable: false,
      items: [],
      error: "外部快照路径必须为绝对 .json 文件路径",
    };
  }
  const abs = resolve(trimmed);
  if (isForbiddenWorkspaceRoot(abs)) {
    return {
      enabled: true,
      reachable: false,
      items: [],
      error: "外部快照路径位于受限目录",
    };
  }

  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(abs);
  } catch {
    return { enabled: true, reachable: false, items: [], error: "外部快照文件不存在或不可读" };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { enabled: true, reachable: false, items: [], error: "外部快照必须为普通文件（禁止符号链接）" };
  }
  if (lst.size > MAX_EXTERNAL_SNAPSHOT_BYTES) {
    return { enabled: true, reachable: false, items: [], error: "外部快照文件超出 256KB 上限" };
  }

  const readRes = readRegularFileNoFollowBounded(abs, MAX_EXTERNAL_SNAPSHOT_BYTES);
  if (!readRes.ok) {
    return { enabled: true, reachable: false, items: [], error: "外部快照文件读取失败" };
  }

  try {
    const parsed = JSON.parse(readRes.text) as { items?: unknown[] };
    const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
    const items: ExternalWorkSnapshotItem[] = [];
    for (const raw of rawItems.slice(0, 50)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const name = redactWorkspaceText(String(rec.name ?? ""), 80);
      const summary = redactWorkspaceText(String(rec.summary ?? ""), 280);
      if (!name || !summary) continue;
      const rawHealth = String(rec.health ?? "green");
      const health: WorkItemHealth =
        rawHealth === "green" || rawHealth === "amber" || rawHealth === "red" || rawHealth === "frozen"
          ? rawHealth
          : "green";
      items.push({
        name,
        kind: rec.kind ? redactWorkspaceText(String(rec.kind), 32) : undefined,
        stage: rec.stage ? redactWorkspaceText(String(rec.stage), 32) : undefined,
        health,
        summary,
        observedAt: rec.observedAt ? String(rec.observedAt) : undefined,
      });
    }
    return { enabled: true, reachable: true, items, error: null };
  } catch {
    return {
      enabled: true,
      reachable: false,
      items: [],
      error: "外部快照 JSON 格式无效",
    };
  }
}

function computeDeterministicHealth(params: {
  item: WorkItem;
  hasMissingOrFailedRoot: boolean;
  hasPersistentDirty: boolean;
  latestActivityMs: number | null;
  hardTtlMinutes: number;
  nowMs: number;
}): WorkItemHealth {
  if (!params.item.active || FROZEN_STAGES.has(params.item.stage)) {
    return "frozen";
  }
  if (params.hasMissingOrFailedRoot) {
    return "red";
  }
  if (params.item.blockers.length > 0 || params.hasPersistentDirty) {
    return "amber";
  }
  if (params.latestActivityMs !== null) {
    const ageMin = (params.nowMs - params.latestActivityMs) / 60_000;
    if (ageMin > params.hardTtlMinutes) {
      return "amber";
    }
  }
  return "green";
}

function buildAutoSummaries(params: {
  item: WorkItem;
  gitSamples: GitMetadataSample[];
  docSamples: StatusDocSample[];
  recentFiles?: RecentFileMetadataSample[];
}): { autoSummary: string; externalSummary: string; evidenceRefs: WorkEvidenceRef[] } {
  const parts: string[] = [];
  const evidenceRefs: WorkEvidenceRef[] = [];

  parts.push(`阶段「${params.item.stage}」`);

  for (const g of params.gitSamples) {
    if (!g.isGitRepo || g.error) continue;
    if (g.commits.length > 0) {
      const top = g.commits
        .slice(0, 3)
        .map((c) => `${c.sha} ${c.subject}`)
        .join("；");
      parts.push(`分支 ${g.branch} 最近提交：${top}`);
      for (const c of g.commits.slice(0, 3)) {
        evidenceRefs.push({
          source: "git",
          refId: c.sha,
          label: `${g.branch}:${c.subject.slice(0, 48)}`,
          timestamp: c.date,
        });
      }
    }
    if (g.dirtyCount > 0) {
      parts.push(
        g.isHotEditing
          ? `本地工作区正在修改中（${g.dirtyCount} 项未提交）`
          : `工作区存在 ${g.dirtyCount} 项未提交变更`,
      );
    }
  }

  for (const d of params.docSamples.slice(0, 2)) {
    const firstLine = d.excerpt.split("\n").find((l) => l.trim().length > 0) ?? d.excerpt;
    parts.push(`${d.filename} 摘要：${firstLine.slice(0, 100)}`);
    evidenceRefs.push({
      source: "doc",
      refId: `${d.filename}@${d.hash}`,
      label: d.filename,
      timestamp: d.mtimeIso,
    });
  }

  const recentFiles = params.recentFiles ?? [];
  if (recentFiles.length > 0) {
    const topFiles = recentFiles
      .slice(0, 3)
      .map((f) => `${f.relPath} (${f.mtimeIso.slice(5, 16).replace("T", " ")})`)
      .join("、");
    parts.push(`目录近期更新文件：${topFiles}`);
    for (const f of recentFiles.slice(0, 3)) {
      evidenceRefs.push({
        source: "doc",
        refId: f.relPath,
        label: `文件更新·${f.relPath.slice(0, 44)}`,
        timestamp: f.mtimeIso,
      });
    }
  }

  if (params.item.nextStep.trim()) {
    parts.push(`下一步：${params.item.nextStep.trim()}`);
  }

  const autoSummary = redactWorkspaceText(parts.join("；"), 420);
  const externalParts = [`项目当前处于「${params.item.stage}」阶段`];
  if (params.item.nextStep.trim()) {
    externalParts.push(`近期计划：${params.item.nextStep.trim()}`);
  } else if (
    params.gitSamples.some((g) => g.commits.length > 0) ||
    recentFiles.length > 0
  ) {
    externalParts.push("近期有持续推进与资料更新");
  }
  const externalSummary = redactWorkspaceText(externalParts.join("，"), 180);

  return { autoSummary, externalSummary, evidenceRefs };
}

export class WorkItemNotFoundError extends Error {
  constructor(public readonly workItemId: string) {
    super(`WorkItem '${workItemId}' not found`);
    this.name = "WorkItemNotFoundError";
  }
}

/**
 * Phase 6 Two-Stage Incremental Reconciler (FR-602, FR-603, FR-604).
 * - Strictly offline & deterministic: reads ONLY local sandboxed git metadata + allowlisted status docs (zero cross-contact IM leakage P0-06, zero remote embedding calls P1-08).
 * - Serialized per project with monotonic snapshot timestamp & config-revision checks (P1-11).
 * - Records `scope: "full" | "single"` so single-project scans never corrupt global board trust (P1-10).
 */
export async function reconcileWorkDashboard(
  repo: EchoRelayRepository,
  options?: { workItemId?: string; force?: boolean; now?: Date },
): Promise<WorkReconcileRun> {
  const now = options?.now ?? new Date();
  const startedAt = now.toISOString();
  const settings = repo.getSettings();
  const force = Boolean(options?.force);
  const isSingleScope = Boolean(options?.workItemId);

  let targets: WorkItem[];
  if (options?.workItemId) {
    const one = repo.getWorkItemById(options.workItemId);
    if (!one) {
      throw new WorkItemNotFoundError(options.workItemId);
    }
    targets = [one];
  } else {
    targets = repo.listWorkItems({ activeOnly: false });
  }

  const activeDriftFingerprints = new Set<string>();
  let gitTotal = 0;
  let gitOk = 0;
  let docTotal = 0;
  let docOk = 0;
  let changedItems = 0;

  for (const initialItem of targets) {
    if (!initialItem.active) continue;

    await withProjectLock(initialItem.id, async () => {
      // Reload fresh item inside per-project lock so config edits are respected
      const item = repo.getWorkItemById(initialItem.id);
      if (!item || !item.active) return;

      const expectedUpdatedAt = item.updatedAt;
      const gitSamples: GitMetadataSample[] = [];
      const docSamples: StatusDocSample[] = [];
      const recentFiles: RecentFileMetadataSample[] = [];
      let failedRootCount = 0;
      let hasPersistentDirty = false;
      let latestActivityMs: number | null = null;

      for (const rawRoot of item.workspaceRoots) {
        gitTotal += 1;
        docTotal += 1;
        const resolvedRoot = resolveAuthorizedWorkspaceRoot(rawRoot);
        if (!resolvedRoot.ok || !resolvedRoot.realRoot) {
          failedRootCount += 1;
          const fp = `missing_workspace_root:${item.id}:${createHash("sha256").update(rawRoot).digest("hex").slice(0, 10)}`;
          activeDriftFingerprints.add(fp);
          repo.upsertWorkDrift({
            workItemId: item.id,
            driftType: "missing_workspace_root",
            severity: "high",
            title: `项目「${item.name}」登记目录不可达`,
            detail: `登记路径校验失败（${resolvedRoot.error ?? "not found"}），请更新目录或移除失效路径`,
            fingerprint: fp,
          });
          continue;
        }

        const gSample = await collectGitMetadataOnly(resolvedRoot.realRoot, 1_500);
        if (gSample.error) {
          failedRootCount += 1;
          const fp = `git_probe_error:${item.id}:${createHash("sha256").update(rawRoot).digest("hex").slice(0, 10)}`;
          activeDriftFingerprints.add(fp);
          repo.upsertWorkDrift({
            workItemId: item.id,
            driftType: "git_probe_error",
            severity: "high",
            title: `项目「${item.name}」Git 只读探测失败`,
            detail: "Git 仓库状态读取失败或超时，已降级可信度",
            fingerprint: fp,
          });
        } else {
          gitOk += 1;
        }
        gitSamples.push(gSample);

        if (gSample.hasPersistentDirty) {
          hasPersistentDirty = true;
          const fp = `persistent_dirty_workspace:${item.id}:${createHash("sha256").update(rawRoot).digest("hex").slice(0, 10)}`;
          activeDriftFingerprints.add(fp);
          repo.upsertWorkDrift({
            workItemId: item.id,
            driftType: "persistent_dirty_workspace",
            severity: "normal",
            title: `项目「${item.name}」工作区长期存在未提交变更`,
            detail: `检测到 ${gSample.dirtyCount} 项超过 6 小时未提交的本地变更，建议确认是否需要提交或清理`,
            fingerprint: fp,
          });
        }

        if (gSample.latestCommitAt) {
          const ms = Date.parse(gSample.latestCommitAt);
          if (Number.isFinite(ms)) {
            latestActivityMs = latestActivityMs === null ? ms : Math.max(latestActivityMs, ms);
          }
        }

        const docRes = collectAllowlistedStatusDocs(resolvedRoot.realRoot);
        if (docRes.hadSecurityReject) {
          const fp = `status_doc_rejected:${item.id}:${createHash("sha256").update(rawRoot).digest("hex").slice(0, 10)}`;
          activeDriftFingerprints.add(fp);
          repo.upsertWorkDrift({
            workItemId: item.id,
            driftType: "status_doc_rejected",
            severity: "high",
            title: `项目「${item.name}」状态文档触发安全拦截`,
            detail: "检测到 STATUS.md / PROGRESS.md / TODO.md 为符号链接或不可安全读取，已拒绝读取",
            fingerprint: fp,
          });
        } else {
          docOk += 1;
        }
        docSamples.push(...docRes.samples);
        for (const d of docRes.samples) {
          const ms = Date.parse(d.mtimeIso);
          if (Number.isFinite(ms)) {
            latestActivityMs = latestActivityMs === null ? ms : Math.max(latestActivityMs, ms);
          }
        }

        if (!gSample.isGitRepo) {
          const dirRecent = collectRecentDirectoryActivity(resolvedRoot.realRoot);
          recentFiles.push(...dirRecent);
          for (const f of dirRecent) {
            latestActivityMs = latestActivityMs === null ? f.mtimeMs : Math.max(latestActivityMs, f.mtimeMs);
          }
          if (docRes.samples.length === 0 && dirRecent.length === 0) {
            const fp = `non_git_workspace:${item.id}:${createHash("sha256").update(rawRoot).digest("hex").slice(0, 10)}`;
            activeDriftFingerprints.add(fp);
            repo.upsertWorkDrift({
              workItemId: item.id,
              driftType: "non_git_workspace",
              severity: "normal",
              title: `项目「${item.name}」目录暂无可感知文件`,
              detail: "该登记目录未发现 .git 仓库、STATUS.md 或普通项目文件，暂无法自动感知进展",
              fingerprint: fp,
            });
          }
        }
      }

      // Stage A deterministic fingerprint (zero network / zero token)
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            stage: item.stage,
            nextStep: item.nextStep,
            blockers: item.blockers,
            git: gitSamples.map((g) => ({
              b: g.branch,
              h: g.headSha,
              d: g.dirtyHash,
              hot: g.isHotEditing,
              err: g.error ? "err" : "",
            })),
            docs: docSamples.map((d) => ({ f: d.filename, h: d.hash })),
            files: recentFiles.slice(0, 6).map((f) => ({ p: f.relPath, t: f.mtimeIso })),
          }),
        )
        .digest("hex")
        .slice(0, 24);

      const health = computeDeterministicHealth({
        item,
        hasMissingOrFailedRoot: failedRootCount > 0,
        hasPersistentDirty,
        latestActivityMs,
        hardTtlMinutes: settings.workHardTtlMinutes,
        nowMs: now.getTime(),
      });

      if (
        latestActivityMs !== null &&
        !FROZEN_STAGES.has(item.stage) &&
        (now.getTime() - latestActivityMs) / 60_000 > settings.workHardTtlMinutes
      ) {
        const fp = `stale_active_item:${item.id}`;
        activeDriftFingerprints.add(fp);
        repo.upsertWorkDrift({
          workItemId: item.id,
          driftType: "stale_active_item",
          severity: "normal",
          title: `活跃项目「${item.name}」长期未检测到新动态`,
          detail: `超过硬过期阈值（${settings.workHardTtlMinutes} 分钟）未见新提交或状态更新，建议核对阶段或标记为冻结`,
          fingerprint: fp,
        });
      }

      const existingSnap = item.currentSnapshot ?? null;
      if (
        !force &&
        existingSnap &&
        existingSnap.sourceCoverage === "full_reconcile" &&
        existingSnap.fingerprint === fingerprint &&
        existingSnap.health === health
      ) {
        // Stage A 0-token skip: unchanged fingerprint -> refresh verification timestamp only (P2-03)
        repo.touchWorkSnapshotVerifiedAt(existingSnap.id, now.toISOString());
        return;
      }

      // Stage B: Generate redacted summaries & atomically supersede snapshot
      const { autoSummary, externalSummary, evidenceRefs } = buildAutoSummaries({
        item,
        gitSamples,
        docSamples,
        recentFiles,
      });

      const itemSourcesTotal = Math.max(1, item.workspaceRoots.length);
      const itemSourcesOk = Math.max(0, item.workspaceRoots.length - failedRootCount);

      const committed = repo.commitWorkProgressSnapshot({
        workItemId: item.id,
        sourceCoverage: "full_reconcile",
        fingerprint,
        autoSummary,
        externalSummary,
        health,
        blockers: item.blockers,
        evidenceRefs,
        sourcesOk: item.workspaceRoots.length === 0 ? 1 : itemSourcesOk,
        sourcesTotal: itemSourcesTotal,
        confidence: failedRootCount > 0 ? 0.65 : 0.9,
        observedAt: now.toISOString(),
        expectedItemUpdatedAt: expectedUpdatedAt,
      });
      if (committed) {
        changedItems += 1;
      }
    });
  }

  // Auto-converge drifts that no longer exist
  repo.autoConvergeWorkDrifts(activeDriftFingerprints, options?.workItemId);

  // Check optional external read-only snapshot adapter (FR-609)
  const ext = loadExternalReadonlySnapshots();
  const sources: WorkSourceCheck[] = [
    {
      name: "git_workspaces",
      reachable: gitTotal === 0 || gitOk === gitTotal,
      itemCount: gitOk,
      error: gitTotal > gitOk ? `${gitTotal - gitOk} 个登记仓库目录不可达或探测失败` : null,
    },
    {
      name: "status_docs",
      reachable: docTotal === 0 || docOk === docTotal,
      itemCount: docOk,
      error: docTotal > docOk ? `${docTotal - docOk} 个目录状态文档不可读或被拦截` : null,
    },
  ];
  if (ext.enabled) {
    sources.push({
      name: "external_snapshot",
      reachable: ext.reachable,
      itemCount: ext.items.length,
      error: ext.error,
    });
  }

  const sourcesTotal = sources.length;
  const sourcesOk = sources.filter((s) => s.reachable).length;
  const openDriftsCount = repo.listWorkDrifts("open").length;
  const finishedAt = new Date().toISOString();

  return repo.recordWorkReconcileRun({
    scope: isSingleScope ? "single" : "full",
    targetWorkItemId: options?.workItemId ?? null,
    startedAt,
    finishedAt,
    ok: sourcesOk === sourcesTotal,
    sourcesTotal,
    sourcesOk,
    sources,
    scannedItems: targets.filter((t) => t.active).length,
    changedItems,
    driftsOpen: openDriftsCount,
    error: sourcesOk < sourcesTotal ? "部分数据源不可达，请检查待处理漂移" : null,
  });
}

/**
 * Option 2 Controlled Shallow Probe (FR-606, NFR-601, SEC-602, P1-01, P1-09):
 * Called ONLY by Orchestrator (never by LLM!) when an inbound message explicitly asks about
 * a REGISTERED, CONTACT-AUTHORIZED `team_internal` project whose snapshot is missing or stale.
 *
 * - Uses centralized `evaluateContactProjectAccess` (direct colleague/boss + verified channel domain + bound ACL).
 * - ALWAYS requires explicit project name/slug/alias match (never bypasses matching on single binding).
 * - Enforces ONE unified <= 1500ms deadline across all candidates/roots.
 * - Runs ONLY sandboxed git metadata (`branch / status / last 5 commits`), zero file reads, zero `.env`.
 */
export async function probeAuthorizedStaleProjectsShallow(
  repo: EchoRelayRepository,
  params: {
    contact: Contact;
    channel: Channel;
    combinedText: string;
    now?: Date;
    budgetMs?: number;
  },
): Promise<{ probedWorkItemIds: Set<string>; snapshotsUpdated: WorkProgressSnapshot[] }> {
  const probedWorkItemIds = new Set<string>();
  const snapshotsUpdated: WorkProgressSnapshot[] = [];
  const settings = repo.getSettings();
  const now = params.now ?? new Date();
  const totalBudgetMs = Math.max(100, Math.min(params.budgetMs ?? 1_500, 1_500));
  const deadlineMs = Date.now() + totalBudgetMs;

  if (!settings.workShallowProbeEnabled || !hasWorkProgressIntent(params.combinedText)) {
    return { probedWorkItemIds, snapshotsUpdated };
  }

  // Verify contact belongs to the provided channel (never trust caller-supplied domain independently)
  if (params.contact.channelId !== params.channel.id) {
    return { probedWorkItemIds, snapshotsUpdated };
  }

  const normText = params.combinedText.toLowerCase();
  const items = repo.listWorkItems({
    privacyDomain: params.channel.privacyDomain,
    activeOnly: true,
  });

  // Match ONLY registered, explicitly contact-authorized team_internal projects with explicit mention
  const candidates = items.filter((item) => {
    const access = repo.evaluateContactProjectAccess(params.contact, params.channel, item);
    if (access !== "team_internal") return false;
    if (item.workspaceRoots.length === 0) return false;

    const matchedByName =
      normText.includes(item.name.toLowerCase()) ||
      normText.includes(item.slug.toLowerCase()) ||
      item.aliases.some((a) => a.trim().length >= 2 && normText.includes(a.trim().toLowerCase()));
    if (!matchedByName) {
      return false;
    }

    const snap = item.currentSnapshot ?? null;
    if (!snap) return true;
    const effectiveTs = snap.lastVerifiedAt ?? snap.observedAt;
    const obsMs = Date.parse(effectiveTs);
    const ageMin = Number.isFinite(obsMs) ? (now.getTime() - obsMs) / 60_000 : 9999;
    return ageMin > settings.workSoftTtlMinutes;
  });

  for (const item of candidates.slice(0, 2)) {
    if (Date.now() >= deadlineMs - 40) break;

    await withProjectLock(item.id, async () => {
      const remainingBefore = deadlineMs - Date.now();
      if (remainingBefore <= 40) return;

      const freshItem = repo.getWorkItemById(item.id);
      if (!freshItem || !freshItem.active) return;
      if (repo.evaluateContactProjectAccess(params.contact, params.channel, freshItem) !== "team_internal") {
        return;
      }

      const gitSamples: GitMetadataSample[] = [];
      const recentFiles: RecentFileMetadataSample[] = [];
      for (const rawRoot of freshItem.workspaceRoots.slice(0, 2)) {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 40) break;
        const resolvedRoot = resolveAuthorizedWorkspaceRoot(rawRoot);
        if (!resolvedRoot.ok || !resolvedRoot.realRoot) continue;
        const gSample = await collectGitMetadataOnly(resolvedRoot.realRoot, remaining);
        if (gSample.isGitRepo && !gSample.error) {
          gitSamples.push(gSample);
        } else if (!gSample.isGitRepo) {
          recentFiles.push(...collectRecentDirectoryActivity(resolvedRoot.realRoot, 2, 100));
        }
      }

      if (gitSamples.length === 0 && recentFiles.length === 0) return;

      const existingSnap = freshItem.currentSnapshot ?? null;
      const { autoSummary, externalSummary, evidenceRefs } = buildAutoSummaries({
        item: freshItem,
        gitSamples,
        docSamples: [],
        recentFiles,
      });

      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            probe: true,
            git: gitSamples.map((g) => ({ b: g.branch, h: g.headSha, d: g.dirtyHash })),
            files: recentFiles.slice(0, 6).map((f) => ({ p: f.relPath, t: f.mtimeIso })),
          }),
        )
        .digest("hex")
        .slice(0, 24);

      const updated = repo.commitWorkProgressSnapshot({
        workItemId: freshItem.id,
        sourceCoverage: "shallow_probe",
        fingerprint,
        autoSummary,
        externalSummary,
        health: existingSnap?.health ?? freshItem.health,
        blockers: freshItem.blockers.length > 0 ? freshItem.blockers : (existingSnap?.blockers ?? []),
        evidenceRefs,
        sourcesOk: gitSamples.length,
        sourcesTotal: Math.max(gitSamples.length, freshItem.workspaceRoots.length),
        confidence: 0.72,
        observedAt: now.toISOString(),
        expectedItemUpdatedAt: freshItem.updatedAt,
      });

      if (updated) {
        probedWorkItemIds.add(freshItem.id);
        snapshotsUpdated.push(updated);
      }
    });
  }

  return { probedWorkItemIds, snapshotsUpdated };
}
