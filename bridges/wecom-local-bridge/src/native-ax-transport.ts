import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { observeWindow, rejected, verifiedMessages, visibleRows, type Observation } from "./ax-observe.js";
import { AxState, blocked, digest, nameKey, unknown, type ReadJob, type SidebarRow } from "./ax-state.js";
import { resolveDefaultWeComNativeBinPath } from "./native-driver.js";
import {
  isLikelyWeComGroupName,
  isWeComSystemOrOaChat,
  type AxHealth,
  type BridgeLiveWeComContact,
  type BridgeMessageReceivedFrame,
  type MsgType,
} from "@echo-relay/shared";
import type {
  WeComCandidate,
  WeComSendGuard,
  WeComSendMode,
  WeComSendResult,
  WeComTransport,
} from "./index.js";

export interface WeComAxChatItem {
  name: string;
  subtitle?: string;
  preview?: string;
  time_text?: string;
  unread_count?: number;
  selected?: boolean;
  has_unread_dot?: boolean;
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

interface NativeInput {
  text: string;
  isCurrent: () => boolean;
}

export type AxCommandRunner = (
  args: string[],
  timeoutMs?: number,
  input?: NativeInput,
) => Promise<Record<string, unknown>>;

export interface NativeAxWeComTransportOptions {
  /** Path to compiled `wecom-ax` Swift helper binary. Defaults to `../dist/wecom-ax`. */
  axBinPath?: string;
  /** Local SQLite path to persist seen message fingerprints across restarts (`:memory:` for tests). */
  stateDbPath?: string;
  /** Default true: no sending or UI mutations from a send command. */
  dryRun?: boolean;
  /** Local acceptance mode denies sends and automatic chat switches. */
  captureOnly?: boolean;
  /** Extra chat names to ignore in addition to built-in OA/broadcast filters. */
  ignoreChats?: string[];
  /** Restore previously selected WeCom chat after background reads (default true). */
  restoreActiveChat?: boolean;
  /** Max unread/changed chats to inspect per poll tick (default 5). */
  maxChatsPerPoll?: number;
  /** Emit currently unread messages on the first poll tick after startup (default false: baseline only). */
  emitUnreadOnFirstPoll?: boolean;
  /** Checked before every native action and while a write is in flight. */
  ownerMode?: () => NonNullable<AxHealth["ownerMode"]>;
  /** Injectable runner for unit tests. */
  execRunner?: AxCommandRunner;
}

function runHelper(
  path: string,
  args: string[],
  timeoutMs = 15_000,
  input?: NativeInput,
): Promise<Record<string, unknown>> {
  if (!existsSync(path))
    return Promise.resolve({
      ok: false,
      error_code: "WECOM_AX_BIN_MISSING",
      delivery_state: "not_attempted",
    });
  if (input && !input.isCurrent())
    return Promise.resolve({ ok: false, error_code: "AX_EXPIRED", delivery_state: "not_attempted" });
  return new Promise((resolve) => {
    let monitor: ReturnType<typeof setInterval> | undefined;
    const child = execFile(
      path,
      args,
      { timeout: timeoutMs, encoding: "utf8", killSignal: "SIGKILL", windowsHide: true },
      (err, stdout) => {
        if (monitor) clearInterval(monitor);
        if (!err?.killed && !err?.signal) {
          try {
            const value = JSON.parse(stdout);
            if (
              value &&
              typeof value === "object" &&
              !Array.isArray(value) &&
              (!err || (value.ok === false && value.delivery_state === "not_attempted"))
            ) {
              return resolve(value);
            }
          } catch {
            /* Never include process arguments, text or output in diagnostics. */
          }
        }
        resolve({ ok: false, error_code: "WECOM_AX_EXEC_ERROR" });
      },
    );
    child.stdin?.on("error", () => {
      /* helper may exit before reading the pipe */
    });
    if (input) {
      // A live pipe is also the native helper's permission to proceed.
      child.stdin?.write(JSON.stringify({ text: input.text }) + "\n");
      monitor = setInterval(() => {
        if (!input.isCurrent()) {
          child.stdin?.destroy();
          child.kill("SIGKILL");
        }
      }, 25);
      monitor.unref();
    } else child.stdin?.end();
  });
}

function normalizeMsgType(raw: unknown): MsgType {
  const t = String(raw ?? "unknown")
    .trim()
    .toLowerCase();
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
  return JSON.stringify([
    msg.direction,
    msg.sender?.trim() ?? "",
    normalizeMsgType(msg.msg_type),
    msg.text.trim(),
  ]);
}

/** A repeated suffix without a unique alignment can also be old history. */
export function findWindowNewStartIndex(previous: string[], current: string[]): number {
  for (let size = Math.min(previous.length, current.length); size > 0; size--) {
    const suffix = previous.slice(-size);
    let end = -1;
    for (let start = 0; start + size <= current.length; start++) {
      if (!suffix.every((key, i) => key === current[start + i])) continue;
      // An unchanged full prefix followed by growth is ordinary repetition.
      if (size === previous.length && start === 0) return size;
      // A single common phrase with contradictory history is not an anchor.
      if (size === 1 && (start > 0 || previous.length > 1)) return -1;
      if (end !== -1) return -1;
      end = start + size;
    }
    if (end !== -1) return end;
  }
  return -1;
}

function previewMatchesTail(preview: string, last: WeComAxMessageItem): boolean {
  const normalize = (text: string) => text.trim().normalize("NFC").replace(/\s+/g, " ");
  let summary = normalize(preview);
  const body = normalize(last.text ?? "");
  const sender = normalize(last.sender ?? "");
  if (summary === body && body) return true;
  if (sender && (summary.startsWith(sender + "：") || summary.startsWith(sender + ":"))) {
    summary = summary.slice(sender.length + 1).trim();
  }
  if (summary === body && body) return true;
  const prefix = summary.replace(/(?:…+|\.{3})$/, "").trim();
  return prefix.length >= 4 && prefix !== summary && body.startsWith(prefix);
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
  return resolveDefaultWeComNativeBinPath(import.meta.url);
}

export class NativeAxWeComTransport implements WeComTransport {
  readonly isDryRun: boolean;
  private readonly archiveCurrentOnly: boolean;
  private readonly axBinPath: string;
  private readonly stateDbPath: string;
  private readonly ignoreChats: string[];
  private readonly restoreActiveChat: boolean;
  private readonly maxChatsPerPoll: number;
  private readonly emitUnreadOnFirstPoll: boolean;
  private readonly execRunner: AxCommandRunner;
  private readonly ownerMode?: NativeAxWeComTransportOptions["ownerMode"];
  private lastProbe: AxHealth["probe"];
  private lastProbeAt = 0;
  readonly axGuard = true;
  private readonly state: AxState;
  private axLock: Promise<void> = Promise.resolve();
  // A badge can repaint one scan after the bubble. This hint is local
  // to a single read-only scan and never contains a name or message.
  private badgeHint?: { id: string; tick: number; seq: number; unread: number };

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
    this.archiveCurrentOnly = options.dryRun ?? true;
    this.isDryRun = this.archiveCurrentOnly || options.captureOnly === true;
    this.restoreActiveChat = options.restoreActiveChat ?? true;
    this.maxChatsPerPoll = Math.max(1, Math.min(options.maxChatsPerPoll ?? 5, 15));
    this.emitUnreadOnFirstPoll = options.emitUnreadOnFirstPoll ?? false;
    this.ignoreChats =
      options.ignoreChats ??
      (process.env.WECOM_IGNORE_CHATS ?? "")
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

    this.ownerMode = options.ownerMode;
    const runner: AxCommandRunner = options.execRunner ??
      ((args, timeout, input) => runHelper(this.axBinPath, args, timeout, input));
    this.execRunner = (args, timeout, input) => {
      if (this.conflict()) return Promise.resolve({ ...rejected("AX_OWNER_BUSY"), delivery_state:"not_attempted" });
      return runner(args, timeout, input);
    };
    if (this.stateDbPath !== ":memory:") mkdirSync(dirname(this.stateDbPath), { recursive: true });
    this.state = new AxState(new DatabaseSync(this.stateDbPath));
  }

  close(): void {
    this.state.close();
  }
  private conflict() {
    return this.ownerMode?.() === "conflict";
  }
  async drain(): Promise<void> {
    await this.axLock;
  }
  getAxHealth(): AxHealth {
    const health = this.state.getAxHealth();
    if (!this.ownerMode) return health;
    const ownerMode = this.ownerMode();
    if (ownerMode === "conflict") return { ...health, ownerMode, status: "waiting" };
    const probe = Date.now() - this.lastProbeAt <= 60_000 ? this.lastProbe : undefined;
    return { ...health, ownerMode, ...(probe ? { probe } : {}) };
  }
  pendingInbound(): BridgeMessageReceivedFrame[] {
    return this.conflict() ? [] : this.state.pendingInbound();
  }
  confirmInbound(eventId: string): void {
    this.state.confirmInbound(eventId);
  }

  async getStatus(permissionOnly = false): Promise<WeComAxStatusResult> {
    const args = permissionOnly ? ["status", "--permission-only"] : ["status"];
    return this.withAxLock(async () => (await this.execRunner(args, 10_000)) as unknown as WeComAxStatusResult);
  }

  async observe(request: Observation, current: () => boolean = () => true): Promise<Record<string, unknown>> {
    try {
      return await this.withAxLock(() => observeWindow(request, this.execRunner, this.archiveCurrentOnly, current));
    } catch {
      return rejected("AX_UNAVAILABLE");
    }
  }

  private async sidebar(timeout = 12_000): Promise<{ context: string; rows: SidebarRow[] } | null> {
    try {
      const res = await this.execRunner(["chats", "--limit", "60"], timeout);
      const view = visibleRows(res);
      if (!view) return null;
      const rows: SidebarRow[] = [];
      for (const row of view.rows) {
        const name = row.name.trim();
        if (isWeComSystemOrOaChat(name, undefined, this.ignoreChats)) continue;
        rows.push({
          name,
          hint: row.subtitle?.trim() ?? "",
          preview: row.preview?.trim() ?? "",
          selected: row.selected === true,
          unread: row.unread_count ?? 0,
        });
      }
      return { context: view.context, rows };
    } catch {
      return null;
    }
  }

  // Both native drivers reject a minimized context. A failed "chats" command
  // alone cannot distinguish it from a closed window or missing permission.
  // Only diagnose a requested list, under the existing lock, never a send or
  // background poll. Do not return any titles, previews or native messages.
  private async sidebarFailureCode(): Promise<string> {
    const status = await this.execRunner(["status"], 2_000).catch(() => null);
    if (status?.ok === true) {
      if (status.running === false) return "WECOM_NOT_RUNNING";
      if (status.running === true && status.ax_trusted === false) return "AX_NOT_TRUSTED";
      if (status.running === true && status.ax_trusted === true) {
        if (status.window_found === false) return "WINDOW_NOT_FOUND";
        if (status.window_found === true && status.window_minimized === true) return "AX_WINDOW_MINIMIZED";
        if (status.window_found === true && status.window_minimized === false && status.chat_list_found === false) {
          return "CHAT_LIST_NOT_FOUND";
        }
      }
    }
    return "AX_SIDEBAR_UNAVAILABLE";
  }

  async listLiveBindings(refresh = true): Promise<{
    ok: boolean;
    contacts: BridgeLiveWeComContact[];
    conflictCount: number;
    errorCode?: string | null;
  }> {
    if (this.conflict()) {
      return { ok: false, contacts: [], conflictCount: 0, errorCode: "AX_OWNER_BUSY" };
    }
    return this.withAxLock(async () => {
      if (this.conflict()) {
        return { ok: false, contacts: [], conflictCount: 0, errorCode: "AX_OWNER_BUSY" };
      }
      if (refresh || !this.state.hasRecentSidebar()) {
        // Leave room for a bounded status probe inside the 10s picker deadline.
        const sidebar = await this.sidebar(7_000);
        if (!sidebar) {
          this.state.diagnostic("last_ax_poll_status", "AX_SIDEBAR_UNAVAILABLE");
          return {
            ok: false,
            contacts: [],
            conflictCount: 0,
            errorCode: await this.sidebarFailureCode(),
          };
        }
        // Limit=0 updates ax2_bindings and queues unread metadata without switching or reading chats.
        this.state.scan(sidebar.context, sidebar.rows, 0, this.emitUnreadOnFirstPoll, true);
      }
      const rows = this.state.activeBindings();
      return {
        ok: true,
        contacts: rows.map((row) => ({
          external_id: row.id,
          display_name: row.name,
          disambiguation_hint: row.hint,
          chat_type: isLikelyWeComGroupName(row.name, false) ? "group" : "direct",
          selected: Boolean(row.selected),
          unread_count: row.unread,
        })),
        conflictCount: this.state.lastConflictCount(),
        errorCode: null,
      };
    });
  }

  async findMatchingContacts(displayName: string, _hint: string): Promise<WeComCandidate[]> {
    return this.withAxLock(async () => {
      const visible = await this.sidebar();
      if (!visible) return [];
      const matches = visible.rows.filter((row) => nameKey(row.name) === nameKey(displayName));
      const binding = this.state.binding(displayName);
      if (
        binding &&
        (matches.length !== 1 ||
          binding.context !== visible.context ||
          binding.name !== matches[0].name ||
          binding.hint !== matches[0].hint)
      ) {
        this.state.retire(binding.id);
      }
      const id = this.state.binding(displayName)?.id ?? "";
      return matches.map((row) => ({
        displayName: row.name,
        disambiguationHint: row.hint,
        externalId: id,
      }));
    });
  }

  async sendText(
    target: WeComCandidate,
    text: string,
    mode: WeComSendMode = "human_approved",
    guard?: WeComSendGuard,
  ): Promise<WeComSendResult> {
    return this.withAxLock(async () => {
      if (
        !guard ||
        !guard.triggerExternalMsgId ||
        !guard.idempotencyKey ||
        !text.trim() ||
        !Number.isSafeInteger(guard.deadlineMs) ||
        !target.externalId.startsWith("ax2_")
      )
        return blocked("AX_GUARD_REQUIRED");
      const current = () => !this.conflict() && guard.isCurrent() && Date.now() < guard.deadlineMs;
      if (!current()) return blocked("AX_EXPIRED");
      const intent = {
        key: guard.idempotencyKey,
        binding: target.externalId,
        trigger: guard.triggerExternalMsgId,
        digest: digest(
          JSON.stringify([
            target.externalId,
            target.displayName,
            target.disambiguationHint,
            guard.triggerExternalMsgId,
            mode,
            text,
          ]),
        ),
      };
      if (this.isDryRun) return { ...blocked("AX_READ_ONLY"), deliveryState: "dry_run" };
      const replay = this.state.replay(intent);
      if (replay) return replay;
      const binding = this.state.eligible(intent);
      if (!binding || binding.name !== target.displayName || binding.hint !== target.disambiguationHint)
        return blocked();
      const visible = await this.sidebar(Math.max(1, Math.min(6000, guard.deadlineMs - Date.now())));
      if (!visible || !current()) return blocked();
      const matches = visible.rows.filter((row) => nameKey(row.name) === nameKey(binding.name));
      if (
        visible.context !== binding.context ||
        matches.length !== 1 ||
        matches[0].name !== binding.name ||
        matches[0].hint !== binding.hint
      ) {
        this.state.retire(binding.id);
        return blocked("AMBIGUOUS_TARGET");
      }
      if (digest(matches[0].preview) !== binding.preview || matches[0].unread > binding.unread)
        return blocked();
      const args = [
        "send-verified",
        binding.name,
        "--subtitle",
        binding.hint,
        "--context-id",
        binding.context,
        "--expected-tail",
        binding.tail,
        "--deadline-ms",
        String(guard.deadlineMs),
      ];
      const refusal = this.state.reserve(intent, binding.tail);
      if (refusal) return refusal;
      try {
        let result: WeComSendResult = unknown();
        if (!current()) result = blocked("AX_EXPIRED");
        else {
          const res = await this.execRunner(args, Math.max(1, guard.deadlineMs - Date.now()), {
            text,
            isCurrent: current,
          });
          if (
            res.ok === true &&
            res.delivery_state === "local_visible" &&
            typeof res.external_sent_id === "string" &&
            res.external_sent_id.trim() &&
            !res.error_code &&
            current()
          ) {
            result = {
              ok: true,
              deliveryState: "local_visible",
              externalSentId: res.external_sent_id,
              errorCode: null,
              errorMessage: null,
            };
          } else if (res.ok === false && res.delivery_state === "not_attempted") {
            result = blocked(res.error_code === "AX_CHECK_DRAFT" ? "AX_CHECK_DRAFT" : "AX_RECHECK_FAILED");
          }
        }
        this.state.finish(intent, result);
        return result;
      } catch {
        // Leave the durable reservation intact if the native child or the
        // database failed after the operation could have started.
        return unknown();
      }
    });
  }

  async pollNewMessages(_sinceIso?: string): Promise<BridgeMessageReceivedFrame[]> {
    if (this.conflict()) return [];
    if (this.ownerMode && Date.now() - this.lastProbeAt > 30_000) {
      this.lastProbeAt = Date.now();
      this.lastProbe = undefined;
      const s = await this.getStatus(true).catch(() => null);
      if (s?.ok && typeof s.running === "boolean" && typeof s.ax_trusted === "boolean") {
        this.lastProbe = { running:s.running, trusted:s.ax_trusted };
      }
    }
    if (this.conflict()) return [];
    const jobs = await this.withAxLock(async () => {
      const sidebar = await this.sidebar();
      if (!sidebar) {
        this.state.diagnostic("last_ax_poll_status", "AX_SIDEBAR_UNAVAILABLE");
        return [];
      }
      return this.state.scan(
        sidebar.context,
        sidebar.rows,
        this.maxChatsPerPoll,
        this.emitUnreadOnFirstPoll,
        this.isDryRun,
      );
    });
    const frames: BridgeMessageReceivedFrame[] = [];
    for (const job of jobs) {
      if (this.conflict()) break;
      frames.push(...(await this.withAxLock(() => this.read(job))));
    }
    return frames;
  }

  private async read(job: ReadJob): Promise<BridgeMessageReceivedFrame[]> {
    const args = [
      "read-verified",
      job.name,
      "--subtitle",
      job.hint,
      "--context-id",
      job.context,
      "--limit",
      "20",
    ];
    if (job.selected || this.isDryRun) args.push("--current-only");
    else if (this.restoreActiveChat) args.push("--restore");
    let result: Record<string, unknown>;
    try {
      result = await this.execRunner(args, 15_000);
    } catch {
      result = {};
    }
    const messages = verifiedMessages(result, job, 20);
    const partial = result.partial_window === true;
    if (!messages || typeof result.tail_token !== "string" || (partial && !this.isDryRun)) {
      this.state.retry(job);
      return [];
    }
    return this.accept(job, messages, result.tail_token, partial);
  }

  private accept(
    job: ReadJob,
    messages: WeComAxMessageItem[],
    token: string,
    partial: boolean,
  ): BridgeMessageReceivedFrame[] {
    const previous = JSON.parse(job.window) as string[];
    const keys = messages.map((m) => digest(buildVisibleMessageKey(m)));
    let start = messages.length;
    let gap = false;
    const hint = this.badgeHint;
    const lastRow = messages.at(-1)!;
    const readOnlyText =
      this.isDryRun && partial && !!job.selected && !token && !job.trigger && !job.tail &&
      lastRow.direction === "inbound" && normalizeMsgType(lastRow.msg_type) === "text";
    if (previous.length) {
      const overlap = findWindowNewStartIndex(previous, keys);
      // Treat discontinuities as a new baseline. Never invent a last event.
      const newInbound = messages.slice(overlap).filter((m) => m.direction === "inbound").length;
      const lateBadge =
        readOnlyText && job.sidebarPreview.trim() === lastRow.text.trim() &&
        job.pending === 1 && hint?.id === job.id && hint.seq === job.seq &&
        hint.tick + 1 === job.observed && hint.unread + 1 === job.unread &&
        overlap === keys.length && keys.length === previous.length;
      if (overlap < 0 || (job.pending > newInbound && !lateBadge)) gap = true;
      else start = overlap;
    } else if (job.pending && !partial) {
      // On a first unread there is no prior window to prove continuity.
      // A stale message table may already carry the correct new header.
      const last = messages.at(-1)!;
      if (
        normalizeMsgType(last.msg_type) === "text" &&
        (last.direction !== "inbound" || !previewMatchesTail(job.sidebarPreview, last))
      ) {
        this.state.retry(job);
        return [];
      }
      // Unread badges count incoming rows, not historical outgoing rows.
      while (
        start > 0 &&
        messages.length - start < job.pending &&
        messages[start - 1].direction === "inbound"
      )
        start--;
      if (messages.length - start < job.pending) gap = true;
    }

    const frames: BridgeMessageReceivedFrame[] = [];
    for (const msg of messages.slice(start)) {
      const id = "axm_" + job.id.slice(4) + "_" + (job.seq + frames.length + 1);
      const kind = normalizeMsgType(msg.msg_type);
      frames.push({
        type: "message.received",
        event_id: "evt_" + id,
        external_msg_id: id,
        contact: { external_id: job.id, display_name: job.name, disambiguation_hint: job.hint },
        chat_type: isLikelyWeComGroupName(job.name, false) ? "group" : "direct",
        direction: msg.direction === "inbound" ? "inbound" : "outbound",
        sender_name: msg.direction === "outbound" ? "Me" : msg.sender?.trim() || job.name,
        msg_type: kind,
        content: kind === "text" ? msg.text.trim() : "",
        timestamp: new Date().toISOString(),
        meta: { source: "wecom_native_ax" },
      });
    }
    const last = frames.at(-1);
    let tail = "",
      trigger = "";
    if (!gap && token.trim()) {
      if (last?.direction === "inbound" && last.msg_type === "text") {
        tail = token;
        trigger = last.external_msg_id;
      } else if (!last && job.tail === token) {
        tail = job.tail;
        trigger = job.trigger;
      }
    }
    const committed = this.state.commitRead(job, keys, frames, trigger, tail, gap, partial);
    if (readOnlyText && !gap && !job.pending && committed.length === 1) {
      this.badgeHint = { id: job.id, tick: job.observed, seq: job.seq + 1, unread: job.unread };
    } else if (hint?.id === job.id) {
      this.badgeHint = undefined;
    }
    return committed;
  }
}
