import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isLikelyWeComGroupName,
  isWeComSystemOrOaChat,
  type BridgeMessageReceivedFrame,
  type MsgType,
} from "@echo-relay/shared";
import type { WeComCandidate, WeComSendMode, WeComSendResult, WeComTransport } from "./index.js";

const execFileAsync = promisify(execFile);

export interface WeComAxChatItem {
  name: string;
  subtitle?: string;
  preview?: string;
  time_text?: string;
  unread_count?: number;
  selected?: boolean;
}

export interface WeComAxMessageItem {
  direction: "inbound" | "outbound" | string;
  sender?: string;
  text: string;
  msg_type?: string;
  time_text?: string;
}

export interface WeComAxStatusResult {
  ok: boolean;
  running?: boolean;
  pid?: number;
  bundle_id?: string;
  app_name?: string;
  ax_trusted?: boolean;
  window_found?: boolean;
  window_minimized?: boolean;
  chat_list_found?: boolean;
  chat_rows_loaded?: number;
  message_list_found?: boolean;
  composer_found?: boolean;
  active_chat?: string;
  unread_total?: number;
  status_summary?: string;
  error_code?: string;
  error_message?: string;
}

export type AxCommandRunner = (args: string[], timeoutMs?: number) => Promise<Record<string, unknown>>;

export interface NativeAxWeComTransportOptions {
  /** Path to compiled `wecom-ax` Swift helper binary. Defaults to `../dist/wecom-ax`. */
  axBinPath?: string;
  /** Local SQLite path to persist seen message fingerprints across restarts (`:memory:` for tests). */
  stateDbPath?: string;
  /** Default true: validates target + composer without actually pressing send. */
  dryRun?: boolean;
  /** Extra chat names to ignore in addition to built-in OA/broadcast filters. */
  ignoreChats?: string[];
  /** Restore previously selected WeCom chat after background reads (default true). */
  restoreActiveChat?: boolean;
  /** Max unread/changed chats to inspect per poll tick (default 5). */
  maxChatsPerPoll?: number;
  /** Emit currently unread messages on the first poll tick after startup (default false: baseline only). */
  emitUnreadOnFirstPoll?: boolean;
  /** Injectable runner for unit tests. */
  execRunner?: AxCommandRunner;
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeMsgType(raw: unknown): MsgType {
  const t = String(raw ?? "text").trim().toLowerCase();
  if (t === "image" || t === "voice" || t === "file" || t === "card" || t === "text") {
    return t;
  }
  return "unknown";
}

/**
 * Builds a time-independent canonical key for a visible message row so
 * shifting WeCom timestamp dividers ("1:00" -> "1:01" -> "昨天 1:00" -> "")
 * never corrupt sliding-window overlap matching.
 */
export function buildVisibleMessageKey(msg: WeComAxMessageItem): string {
  const dir = String(msg.direction ?? "inbound").trim().toLowerCase() === "outbound" ? "outbound" : "inbound";
  const sender = String(msg.sender ?? "").trim();
  const msgType = normalizeMsgType(msg.msg_type);
  const text = String(msg.text ?? "").trim();
  return `${dir}\u001f${sender}\u001f${msgType}\u001f${text}`;
}

/**
 * Finds where genuinely new tail messages begin in `currKeys` by anchoring
 * the longest trailing suffix of `prevKeys` against `currKeys` (leftmost match).
 * Returns `-1` when there is zero overlap (e.g. first read or full-viewport burst).
 */
export function findWindowNewStartIndex(prevKeys: string[], currKeys: string[]): number {
  if (prevKeys.length === 0 || currKeys.length === 0) return -1;
  const maxK = Math.min(prevKeys.length, currKeys.length);
  for (let k = maxK; k >= 1; k -= 1) {
    const suffixStart = prevKeys.length - k;
    for (let start = 0; start <= currKeys.length - k; start += 1) {
      let matched = true;
      for (let j = 0; j < k; j += 1) {
        if (prevKeys[suffixStart + j] !== currKeys[start + j]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return start + k;
      }
    }
  }
  return -1;
}

export function computeNativeMessageFingerprint(
  chatName: string,
  msg: WeComAxMessageItem,
  occurrenceIndex: number,
): string {
  const hash = createHash("sha256")
    .update(
      [
        chatName.trim(),
        String(msg.direction ?? "inbound").trim(),
        String(msg.sender ?? "").trim(),
        String(msg.msg_type ?? "text").trim(),
        String(msg.text ?? "").trim(),
        String(occurrenceIndex),
      ].join("\u001f"),
    )
    .digest("hex")
    .slice(0, 24);
  return `axfp_${hash}`;
}

export function defaultWeComAxBinPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works from both dist/ and src/
  const candidateDist = join(here, "wecom-ax");
  if (existsSync(candidateDist)) return candidateDist;
  return join(here, "..", "dist", "wecom-ax");
}

/**
 * Clean-room open-source macOS Enterprise WeChat transport backed directly by
 * EchoRelay's built-in Swift AXUIElement helper (`native/wecom-ax.swift`) and
 * Node 24 native `node:sqlite` fingerprint state tracking.
 *
 * Requires ZERO external proprietary CLI tools — works out of the box for any
 * macOS user who clones EchoRelay and grants Accessibility permission.
 */
export class NativeAxWeComTransport implements WeComTransport {
  readonly isDryRun: boolean;
  private readonly axBinPath: string;
  private readonly stateDbPath: string;
  private readonly ignoreChats: string[];
  private readonly restoreActiveChat: boolean;
  private readonly maxChatsPerPoll: number;
  private readonly emitUnreadOnFirstPoll: boolean;
  private readonly execRunner: AxCommandRunner;
  private readonly db: DatabaseSync;
  private initializedBaseline = false;
  private axLock: Promise<void> = Promise.resolve();

  /**
   * Serializes all AX UI operations (`chats` / `read` / `send`) so background
   * polling never switches the active WeCom chat mid-send.
   */
  private async withAxLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.axLock;
    this.axLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  constructor(options: NativeAxWeComTransportOptions = {}) {
    this.axBinPath = options.axBinPath ?? process.env.WECOM_AX_BIN ?? defaultWeComAxBinPath();
    this.stateDbPath =
      options.stateDbPath ??
      process.env.WECOM_AX_STATE_DB ??
      join(process.cwd(), "data", "wecom_native_ax_state.db");
    this.isDryRun = options.dryRun ?? true;
    this.restoreActiveChat = options.restoreActiveChat ?? true;
    this.maxChatsPerPoll = Math.max(1, Math.min(options.maxChatsPerPoll ?? 5, 15));
    this.emitUnreadOnFirstPoll = options.emitUnreadOnFirstPoll ?? false;
    this.ignoreChats =
      options.ignoreChats ??
      (process.env.WECOM_IGNORE_CHATS ?? "")
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

    this.execRunner =
      options.execRunner ??
      (async (args: string[], timeoutMs: number = 15_000) => {
        if (!existsSync(this.axBinPath)) {
          return {
            ok: false,
            error_code: "WECOM_AX_BIN_MISSING",
            error_message: `Built-in macOS helper not found at ${this.axBinPath}. Run: npm --workspace=@echo-relay/wecom-local-bridge run build:native`,
          };
        }
        try {
          const { stdout } = await execFileAsync(this.axBinPath, args, { timeout: timeoutMs });
          return (
            parseJsonSafe(stdout) ?? {
              ok: false,
              error_code: "WECOM_AX_PARSE_ERROR",
              error_message: "wecom-ax returned non-JSON stdout",
            }
          );
        } catch (err) {
          const stdout =
            err && typeof err === "object" && "stdout" in err
              ? String((err as { stdout?: unknown }).stdout ?? "")
              : "";
          const parsed = parseJsonSafe(stdout);
          if (parsed) return parsed;
          return {
            ok: false,
            error_code: "WECOM_AX_EXEC_ERROR",
            error_message: err instanceof Error ? err.message : String(err),
          };
        }
      });

    if (this.stateDbPath !== ":memory:") {
      mkdirSync(dirname(this.stateDbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.stateDbPath);
    if (this.stateDbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen_messages (
        fingerprint   TEXT PRIMARY KEY,
        chat_name     TEXT NOT NULL,
        direction     TEXT NOT NULL,
        content       TEXT NOT NULL,
        first_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_snapshots (
        chat_name     TEXT PRIMARY KEY,
        subtitle      TEXT NOT NULL DEFAULT '',
        last_preview  TEXT NOT NULL DEFAULT '',
        last_unread   INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_meta (
        key           TEXT PRIMARY KEY,
        value         TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_window_state (
        chat_name     TEXT PRIMARY KEY,
        window_json   TEXT NOT NULL DEFAULT '[]',
        seq           INTEGER NOT NULL DEFAULT 0,
        updated_at    TEXT NOT NULL
      );
    `);
  }

  private recordRuntimeMeta(key: string, value: string): void {
    try {
      this.db
        .prepare(`
          INSERT INTO runtime_meta (key, value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        `)
        .run(key, value, new Date().toISOString());
    } catch {
      // non-fatal diagnostic write
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  async getStatus(): Promise<WeComAxStatusResult> {
    const res = await this.execRunner(["status"], 10_000);
    return res as unknown as WeComAxStatusResult;
  }

  private async fetchVisibleChats(limit = 60): Promise<WeComAxChatItem[]> {
    const res = await this.execRunner(["chats", "--limit", String(limit)], 12_000);
    if (res.ok !== true || !Array.isArray(res.chats)) {
      const code = String(res.error_code ?? "CHATS_FAILED");
      const msg = String(res.error_message ?? "");
      this.recordRuntimeMeta("last_ax_poll_status", `${code}${msg ? `: ${msg}` : ""}`);
      return [];
    }
    this.recordRuntimeMeta("last_ax_poll_status", `ok:${res.chats.length}`);
    return (res.chats as WeComAxChatItem[]).filter(
      (c) => typeof c?.name === "string" && c.name.trim().length > 0,
    );
  }

  async findMatchingContacts(
    displayName: string,
    _disambiguationHint: string,
  ): Promise<WeComCandidate[]> {
    return this.withAxLock(async () => {
      const targetNorm = displayName.trim().toLowerCase();
      const byKey = new Map<string, WeComCandidate>();

      const visible = await this.fetchVisibleChats(100);
      for (const c of visible) {
        const name = c.name.trim();
        if (name.toLowerCase() !== targetNorm) continue;
        const subtitle = String(c.subtitle ?? "").trim();
        const key = `${name.toLowerCase()}::${subtitle.toLowerCase()}`;
        byKey.set(key, {
          externalId: name,
          displayName: name,
          disambiguationHint: subtitle,
        });
      }

      // Fallback to persisted snapshot cache if chat scrolled out of current viewport
      if (byKey.size === 0) {
        const rows = this.db
          .prepare("SELECT chat_name, subtitle FROM chat_snapshots WHERE LOWER(TRIM(chat_name)) = ?")
          .all(targetNorm) as Array<{ chat_name: string; subtitle: string }>;
        for (const r of rows) {
          const key = `${r.chat_name.toLowerCase()}::${r.subtitle.toLowerCase()}`;
          byKey.set(key, {
            externalId: r.chat_name,
            displayName: r.chat_name,
            disambiguationHint: r.subtitle,
          });
        }
      }

      return Array.from(byKey.values());
    });
  }

  async sendText(
    target: { externalId: string; displayName: string; disambiguationHint: string },
    text: string,
    _mode: WeComSendMode = "human_approved",
  ): Promise<WeComSendResult> {
    return this.withAxLock(async () => {
      const args = ["send", target.displayName, text];
      if (target.disambiguationHint.trim()) {
        args.push("--subtitle", target.disambiguationHint.trim());
      }
      if (this.isDryRun) {
        args.push("--dry-run");
      }

      const res = await this.execRunner(args, 20_000);
      if (res.ok === true) {
        const sentId =
          typeof res.external_sent_id === "string" && res.external_sent_id
            ? res.external_sent_id
            : `wecom_ax_${this.isDryRun ? "dryrun" : "sent"}_${randomUUID().slice(0, 12)}`;
        return {
          ok: true,
          externalSentId: sentId,
          errorCode: null,
          errorMessage: null,
        };
      }

      const code = String(res.error_code ?? "WECOM_AX_SEND_ERROR");
      const msg = String(res.error_message ?? "macOS WeCom Accessibility send failed");
      return {
        ok: false,
        externalSentId: null,
        errorCode: code,
        errorMessage: msg,
      };
    });
  }

  async pollNewMessages(_sinceIso?: string): Promise<BridgeMessageReceivedFrame[]> {
    return this.withAxLock(async () => {
      return this.pollNewMessagesUnlocked();
    });
  }

  private async pollNewMessagesUnlocked(): Promise<BridgeMessageReceivedFrame[]> {
    const visibleChats = await this.fetchVisibleChats(60);
    if (visibleChats.length === 0) {
      return [];
    }

    const nowIso = new Date().toISOString();
    const humanChats = visibleChats.filter(
      (c) => !isWeComSystemOrOaChat(c.name, undefined, this.ignoreChats),
    );

    const prevStmt = this.db.prepare(
      "SELECT subtitle, last_preview, last_unread FROM chat_snapshots WHERE chat_name = ?",
    );
    const upsertSnapStmt = this.db.prepare(`
      INSERT INTO chat_snapshots (chat_name, subtitle, last_preview, last_unread, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_name) DO UPDATE SET
        subtitle = excluded.subtitle,
        last_preview = excluded.last_preview,
        last_unread = excluded.last_unread,
        updated_at = excluded.updated_at
    `);

    const isFirstTick = !this.initializedBaseline;
    this.initializedBaseline = true;

    const chatsToRead: Array<{ chat: WeComAxChatItem; seedOnly: boolean }> = [];

    for (const chat of humanChats) {
      const name = chat.name.trim();
      const subtitle = String(chat.subtitle ?? "").trim();
      const preview = String(chat.preview ?? "").trim();
      const unread = Math.max(0, Number(chat.unread_count ?? 0) || 0);

      const prev = prevStmt.get(name) as
        | { subtitle: string; last_preview: string; last_unread: number }
        | undefined;

      upsertSnapStmt.run(name, subtitle, preview, unread, nowIso);

      if (isFirstTick) {
        if (unread > 0) {
          chatsToRead.push({ chat, seedOnly: !this.emitUnreadOnFirstPoll });
        }
        continue;
      }

      const previewChanged = prev !== undefined && preview.length > 0 && preview !== prev.last_preview;
      const unreadIncreased = unread > 0 && (!prev || unread > prev.last_unread || previewChanged);
      const brandNewChatWithMsg = prev === undefined && (unread > 0 || preview.length > 0);

      if (unreadIncreased || previewChanged || brandNewChatWithMsg) {
        chatsToRead.push({ chat, seedOnly: false });
      }
    }

    const selected = chatsToRead.slice(0, this.maxChatsPerPoll);
    const frames: BridgeMessageReceivedFrame[] = [];

    const hasSeenStmt = this.db.prepare("SELECT 1 FROM seen_messages WHERE fingerprint = ?");
    const markSeenStmt = this.db.prepare(
      "INSERT OR IGNORE INTO seen_messages (fingerprint, chat_name, direction, content, first_seen_at) VALUES (?, ?, ?, ?, ?)",
    );

    for (const { chat, seedOnly } of selected) {
      const chatName = chat.name.trim();
      const subtitle = String(chat.subtitle ?? "").trim();
      const readArgs = ["read", chatName, "--limit", "20"];
      if (subtitle) {
        readArgs.push("--subtitle", subtitle);
      }
      if (this.restoreActiveChat) {
        readArgs.push("--restore");
      }

      const readRes = await this.execRunner(readArgs, 15_000);
      if (readRes.ok !== true || !Array.isArray(readRes.messages)) {
        continue;
      }

      const parsedMsgs = (readRes.messages as WeComAxMessageItem[]).filter(
        (m) => String(m.text ?? "").trim().length > 0,
      );
      if (parsedMsgs.length === 0) {
        continue;
      }

      const isGroup = isLikelyWeComGroupName(chatName, false);
      const currKeys = parsedMsgs.map((m) => buildVisibleMessageKey(m));

      // Load previous visible window for sliding-window overlap diffing
      const winRow = this.db
        .prepare("SELECT window_json, seq FROM chat_window_state WHERE chat_name = ?")
        .get(chatName) as { window_json: string; seq: number } | undefined;

      let prevKeys: string[] = [];
      let nextSeq = Number(winRow?.seq ?? 0) || 0;
      if (winRow?.window_json) {
        try {
          const parsed = JSON.parse(winRow.window_json);
          if (Array.isArray(parsed)) {
            prevKeys = parsed.map((x) => String(x));
          }
        } catch {
          prevKeys = [];
        }
      }

      const occurrenceCounter = new Map<string, number>();
      const prepared = parsedMsgs.map((msg, idx) => {
        const text = String(msg.text ?? "").trim();
        const direction =
          String(msg.direction ?? "inbound").trim().toLowerCase() === "outbound"
            ? ("outbound" as const)
            : ("inbound" as const);
        const key = currKeys[idx];
        const occ = occurrenceCounter.get(key) ?? 0;
        occurrenceCounter.set(key, occ + 1);
        const fp = computeNativeMessageFingerprint(chatName, msg, occ);
        const alreadySeen = Boolean(hasSeenStmt.get(fp));
        return { msg, text, direction, fp, alreadySeen };
      });

      const unreadCap = Math.max(1, Math.min(Number(chat.unread_count ?? 1) || 1, 5));
      let emitStartIdx: number;
      if (seedOnly) {
        emitStartIdx = prepared.length;
      } else if (prevKeys.length > 0) {
        const windowStart = findWindowNewStartIndex(prevKeys, currKeys);
        if (windowStart >= 0) {
          emitStartIdx = windowStart;
        } else {
          // Viewport completely turned over without overlap — emit only newest tail capped by unread
          let lastSeenIndex = -1;
          for (let i = 0; i < prepared.length; i += 1) {
            if (prepared[i].alreadySeen) lastSeenIndex = i;
          }
          emitStartIdx =
            lastSeenIndex >= 0
              ? lastSeenIndex + 1
              : Math.max(0, prepared.length - unreadCap);
        }
      } else {
        // First time ever reading this chat: seed older visible rows silently and emit only unread tail
        const priorCountRow = this.db
          .prepare("SELECT COUNT(*) as cnt FROM seen_messages WHERE chat_name = ?")
          .get(chatName) as { cnt: number };
        const isBrandNewHistory = (priorCountRow?.cnt ?? 0) === 0;
        if (isBrandNewHistory) {
          emitStartIdx = Math.max(0, prepared.length - unreadCap);
        } else {
          let lastSeenIndex = -1;
          for (let i = 0; i < prepared.length; i += 1) {
            if (prepared[i].alreadySeen) lastSeenIndex = i;
          }
          emitStartIdx =
            lastSeenIndex >= 0
              ? lastSeenIndex + 1
              : Math.max(0, prepared.length - unreadCap);
        }
      }

      for (let i = 0; i < prepared.length; i += 1) {
        const { msg, text, direction, fp, alreadySeen } = prepared[i];
        if (!alreadySeen) {
          markSeenStmt.run(fp, chatName, direction, text, nowIso);
        }

        if (i < emitStartIdx) {
          continue;
        }

        // For sliding-window confirmed tail messages, issue a monotonic event/msg ID so
        // genuine repeated phrases (e.g. "嗯嗯" sent again later) are never swallowed.
        nextSeq += 1;
        const msgId = alreadySeen ? `${fp}_s${nextSeq}` : fp;
        const msgType = normalizeMsgType(msg.msg_type);
        frames.push({
          type: "message.received",
          event_id: `wecom_ax_evt_${msgId}`,
          external_msg_id: msgId,
          direction,
          chat_type: isGroup ? "group" : "direct",
          contact: {
            external_id: chatName,
            display_name: chatName,
            disambiguation_hint: subtitle,
          },
          sender_name:
            direction === "outbound"
              ? "Me"
              : String(msg.sender ?? chatName).trim() || chatName,
          msg_type: msgType,
          content: msgType === "text" ? text : "",
          timestamp: new Date().toISOString(),
          meta: {
            source: "wecom_native_ax",
            time_text: msg.time_text ? String(msg.time_text) : undefined,
          },
        });
      }

      this.db
        .prepare(`
          INSERT INTO chat_window_state (chat_name, window_json, seq, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(chat_name) DO UPDATE SET
            window_json = excluded.window_json,
            seq = excluded.seq,
            updated_at = excluded.updated_at
        `)
        .run(chatName, JSON.stringify(currKeys), nextSeq, nowIso);
    }

    return frames;
  }
}
