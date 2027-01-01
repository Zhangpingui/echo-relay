import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { observeWindow, rejected, verifiedMessages, visibleRows, type Observation } from "./ax-observe.js";
import { AxState, blocked, digest, nameKey, prewriteHold, unknown, type AxBinding, type ReadJob, type SidebarRow } from "./ax-state.js";
import { anchorState, type AnchorState } from "./ax-recovery.js";
import { resolveDefaultWeComNativeBinPath } from "./native-driver.js";
import {
  AX_BUTTON_UNAVAILABLE,
  AX_PREWRITE_HOLD,
  isLikelyWeComGroupName,
  isWeComSystemOrOaChat,
  type AxHealth,
  type BridgeLiveWeComContact,
  type BridgeMessageReceivedFrame,
  type MsgType,
  type WeComReviewRequest,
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

interface Sidebar {
  context: string;
  rows: SidebarRow[];
  anchor?: AnchorState;
  buttonUnavailable?: true;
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
  /** Opt in only after checking the client's plain Return preference. No implicit fallback. */
  macSendAction?: "button" | "verified_return";
  /** Restrict an isolated session to the already-selected direct chat. Does not grant any rights. */
  selectedChat?: { name: string; hint: string };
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

function isEarlierPage(previous: string[], keys: string[], overlap: number): boolean {
  // An earlier page must never advance the baseline. Otherwise the next
  // redraw at the real bottom can emit already acknowledged messages again.
  if (overlap === keys.length || overlap === previous.length) return false;
  for (let n = Math.min(keys.length, previous.length - 1); n > Math.max(1, overlap); n--) {
    if (previous.slice(0, n).every((key, i) => key === keys[keys.length - n + i])) return true;
  }
  return false;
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
  private readonly verifiedReturn: boolean;
  private readonly checkMacButton: boolean;
  private missingButtonAt?: number;
  private readonly selectedChat?: { name: string; hint: string };
  private connectionGeneration = 0;
  private passiveBadge?: { id: string; seq: number; at: number };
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
    this.verifiedReturn =
      !this.isDryRun && process.platform === "darwin" && options.macSendAction === "verified_return";
    this.checkMacButton = process.platform === "darwin" && !this.isDryRun && !this.verifiedReturn;
    if (options.selectedChat) this.selectedChat = { ...options.selectedChat };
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
    const runner: AxCommandRunner =
      options.execRunner ?? ((args, timeout, input) => runHelper(this.axBinPath, args, timeout, input));
    this.execRunner = (args, timeout, input) => {
      if (this.conflict())
        return Promise.resolve({ ...rejected("AX_OWNER_BUSY"), delivery_state: "not_attempted" });
      return runner(args, timeout, input);
    };
    if (this.stateDbPath !== ":memory:") mkdirSync(dirname(this.stateDbPath), { recursive: true });
    this.state = new AxState(new DatabaseSync(this.stateDbPath));
  }

  close(): void {
    this.state.close();
  }
  interruptConnection() {
    this.connectionGeneration += 1;
    this.passiveBadge = undefined;
    this.missingButtonAt = undefined;
    this.state.interrupt("unavailable");
  }
  private conflict() {
    return this.ownerMode?.() === "conflict";
  }
  async drain(): Promise<void> {
    await this.axLock;
  }
  getBindingRevision(): string | undefined {
    return this.conflict() ? undefined : this.state.bindingRevision();
  }
  getAxHealth(): AxHealth {
    const health = this.state.getAxHealth();
    if (!this.ownerMode) return health;
    const ownerMode = this.ownerMode();
    if (ownerMode === "conflict") return { ...health, ownerMode, status: "waiting" };
    const probe = Date.now() - this.lastProbeAt <= 60_000 ? this.lastProbe : undefined;
    const noticeAge = this.missingButtonAt === undefined ? Infinity : Date.now() - this.missingButtonAt;
    return {
      ...health,
      ownerMode,
      continuity: this.state.recovery.health(),
      ...(probe ? { probe } : {}),
      ...(process.platform === "darwin" && !this.isDryRun
        ? { macSendAction: this.verifiedReturn ? "verified_return" : "button" }
        : {}),
      ...(this.checkMacButton && noticeAge >= 0 && noticeAge <= 15_000 && !this.state.recovery.paused
        ? { macButtonUnavailable: true as const }
        : {}),
    };
  }
  pendingInbound(): BridgeMessageReceivedFrame[] {
    return this.conflict() ? [] : this.state.pendingInbound();
  }
  confirmInbound(eventId: string): void {
    this.state.confirmInbound(eventId);
  }

  async getStatus(permissionOnly = false): Promise<WeComAxStatusResult> {
    const args = permissionOnly ? ["status", "--permission-only"] : ["status"];
    return this.withAxLock(
      async () => (await this.execRunner(args, 10_000)) as unknown as WeComAxStatusResult,
    );
  }

  async observe(request: Observation, current: () => boolean = () => true): Promise<Record<string, unknown>> {
    if (this.selectedChat && request.op !== "status" && request.op !== "window-state")
      return rejected("AX_CURRENT_ONLY");
    try {
      return await this.withAxLock(() =>
        observeWindow(request, this.execRunner, this.archiveCurrentOnly, current),
      );
    } catch {
      return rejected("AX_UNAVAILABLE");
    }
  }

  private async sampleSidebar(
    timeout: number,
    mode: "lookup" | "watch" | "check-button",
  ): Promise<(Sidebar & { passive: boolean }) | null> {
    const watch = mode === "watch";
    const generation = this.connectionGeneration;
    try {
      const args = ["chats", "--limit", "60"];
      if (mode !== "lookup") args.push("--" + mode);
      const res = await this.execRunner(args, timeout);
      if (generation !== this.connectionGeneration) return null;
      const passive = res.observe_only === true || res.window_minimized === true;
      if (
        passive &&
        (!watch ||
          res.observe_only !== true ||
          res.window_minimized !== true ||
          res.context_id !== undefined ||
          typeof res.chat_list_found !== "boolean")
      )
        return null;
      const view = visibleRows(passive ? { ...res, context_id: res.probe_context_id } : res);
      if (!view || view.rows.length > 60 || this.conflict()) return null;
      let rows: SidebarRow[] = [];
      for (const row of view.rows) {
        if (passive && res.chat_list_found !== true) break;
        const name = row.name.trim();
        if (isWeComSystemOrOaChat(name, undefined, this.ignoreChats)) continue;
        rows.push({
          name,
          hint: row.subtitle?.trim() ?? "",
          preview: passive ? "" : (row.preview?.trim() ?? ""),
          selected: row.selected === true,
          unread: row.unread_count ?? 0,
          dot: row.has_unread_dot === true,
        });
      }
      const scope = this.selectedChat;
      // A minimized client may expose no controls at all. Preserve the
      // checkpoint, but pass no rows or write authority to the watcher.
      if (scope && !(passive && (!res.chat_list_found || !view.rows.length))) {
        const matches = rows.filter((r) => nameKey(r.name) === nameKey(scope.name));
        const match = matches[0];
        if (
          matches.length !== 1 ||
          match.name !== scope.name ||
          match.hint !== scope.hint ||
          !match.selected ||
          view.rows.filter((r) => r.selected).length !== 1 ||
          isLikelyWeComGroupName(match.name, false)
        ) {
          // A scoped client cannot follow another selection, even briefly.
          const prior = this.state.binding(scope.name);
          if (prior) this.state.retire(prior.id);
          return null;
        }
        rows = [match];
      }
      const sample: Sidebar & { passive: boolean } = {
        context: view.context, rows, passive, anchor: anchorState(res.anchor_state),
      };
      if (mode !== "lookup" && this.checkMacButton) {
        // Only report a negative observation for one selected, non-filtered row.
        // Cached diagnostics are never consulted to authorize or refuse a send.
        const missing = !passive && res.button_unavailable === true &&
          (sample.anchor === "ready" || sample.anchor === "not_at_bottom") &&
          view.rows.filter((r) => r.selected).length === 1 && rows.some((r) => r.selected);
        if (missing) sample.buttonUnavailable = true;
        this.missingButtonAt = missing ? Date.now() : undefined;
      }
      return sample;
    } catch {
      return null;
    }
  }

  // Lookups and dispatch never request, accept or persist a passive view.
  private async sidebar(timeout = 12_000, mode: "lookup" | "check-button" = "lookup"): Promise<Sidebar | null> {
    const sample = await this.sampleSidebar(timeout, mode);
    return sample && !sample.passive ? sample : null;
  }

  // Only called under the AX owner lock. A single visible repaint cannot end
  // a blind interval. The two snapshots must agree including the process epoch.
  private async scanSidebar(
    timeout: number,
    onPassive?: (sample: Sidebar, current: () => boolean) => Promise<void>,
  ): Promise<Sidebar | null> {
    const generation = this.connectionGeneration;
    if (!this.state.recovery.paused && this.state.recovery.stale()) this.state.interrupt("unavailable");
    const deadline = Date.now() + timeout;
    const sample = async () => {
      const view = await this.sampleSidebar(Math.max(1, deadline - Date.now()), "watch");
      if (generation !== this.connectionGeneration) return null;
      if (!view) this.state.interrupt("unavailable");
      else if (view.passive) {
        this.state.interrupt("minimized", view.context, view.rows);
        await onPassive?.(view, () => generation === this.connectionGeneration && !this.conflict());
      } else return view;
      return null;
    };
    const first = await sample();
    if (generation !== this.connectionGeneration || !first) return null;
    if (!this.state.recovery.paused && (!this.state.recovery.offBottom || first.anchor === "not_at_bottom"))
      return first;
    // Either sample may disprove an old identity. A transient duplicate or
    // process change must survive even if the following sample looks normal.
    const second = await sample();
    if (generation !== this.connectionGeneration) return null;
    if (!second) {
      this.state.interrupt(
        this.state.recovery.health().reason === "minimized" ? "minimized" : "unavailable",
        first.context,
        first.rows,
      );
      return null;
    }
    if (
      first.context !== second.context ||
      first.anchor !== second.anchor ||
      JSON.stringify(first.rows) !== JSON.stringify(second.rows)
    ) {
      this.state.interrupt("unavailable", first.context, first.rows);
      this.state.interrupt("unavailable", second.context, second.rows);
      return null;
    }
    return second;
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
        if (
          status.window_found === true &&
          status.window_minimized === false &&
          status.chat_list_found === false
        ) {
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
    const generation = this.connectionGeneration;
    const stale = () => generation !== this.connectionGeneration || this.conflict();
    const unavailable = { ok: false, contacts: [], conflictCount: 0, errorCode: "AX_OWNER_BUSY" };
    if (stale()) return unavailable;
    return this.withAxLock(async () => {
      if (stale()) return unavailable;
      if (refresh || !this.state.hasRecentSidebar()) {
        // Leave room for a bounded status probe inside the 10s picker deadline.
        const sidebar = await this.scanSidebar(7_000);
        if (stale()) return unavailable;
        if (!sidebar) {
          const errorCode = await this.sidebarFailureCode();
          if (stale()) return unavailable;
          if (errorCode === "AX_WINDOW_MINIMIZED") this.state.interrupt("minimized");
          return {
            ok: false,
            contacts: [],
            conflictCount: 0,
            errorCode,
          };
        }
        // Limit=0 updates ax2_bindings and queues unread metadata without switching or reading chats.
        this.state.scan(sidebar.context, sidebar.rows, 0, this.emitUnreadOnFirstPoll, true, sidebar.anchor);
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

  canApprove(binding: string, trigger: string): boolean {
    if (this.conflict() || this.isDryRun || !this.state.hasRecentSidebar()) return false;
    const phase = this.state.recovery.health().phase;
    return phase !== "paused" && phase !== "blocked" && this.state.canApprove(binding, trigger);
  }

  async review(
    request: WeComReviewRequest,
    current: () => boolean,
  ): Promise<{ ok: boolean; errorCode?: string }> {
    const generation = this.connectionGeneration;
    return this.withAxLock(async () => {
      const denied = { ok: false, errorCode: "AX_REVIEW_UNAVAILABLE" };
      const valid = () => generation === this.connectionGeneration && !this.conflict() && current();
      if (!valid()) return denied;
      if (request.kind === "acknowledge") {
        return this.state.acknowledge(request.reviewId)
          ? { ok: true }
          : { ok: false, errorCode: "AX_REVIEW_STALE" };
      }
      // No historical, offscreen or name-based lookup. This operation cannot
      // switch conversations, write anything, or make a trigger automatic.
      const sample = await this.scanSidebar(4000);
      if (!sample || !valid()) return denied;
      this.state.scan(sample.context, sample.rows, 0, false, true, sample.anchor);
      const selected = sample.rows.filter((c) => c.selected);
      const row = selected[0];
      if (
        sample.anchor !== "ready" ||
        selected.length !== 1 ||
        !row ||
        row.unread ||
        row.dot ||
        isLikelyWeComGroupName(row.name, false)
      )
        return denied;
      const binding = this.state.binding(row.name);
      if (!binding || binding.id !== request.externalId || !binding.selected) return denied;
      const existing = { ok: false, errorCode: "AX_REVIEW_EXISTS" };
      if (binding.seq !== 0) return existing;
      const args = [
        "read-verified",
        row.name,
        "--subtitle",
        row.hint,
        "--context-id",
        binding.context,
        "--limit",
        "20",
        "--recent-window",
        "--current-only",
      ];
      const read = async () => {
        const res = await this.execRunner(args, 5000);
        const messages = verifiedMessages(res, binding, 20);
        if (
          !messages ||
          res.partial_window ||
          typeof res.tail_token !== "string" ||
          !res.tail_token.trim() ||
          !valid()
        )
          return null;
        const last = messages.at(-1)!;
        if (
          last.direction !== "inbound" ||
          last.msg_type !== "text" ||
          !previewMatchesTail(row.preview, last)
        )
          return null;
        return { last, keys: messages.map((m) => digest(buildVisibleMessageKey(m))), token: res.tail_token };
      };
      const first = await read();
      if (!first) return denied;
      const second = await read();
      if (
        !second ||
        first.token !== second.token ||
        JSON.stringify(first.keys) !== JSON.stringify(second.keys) ||
        !valid()
      )
        return denied;
      const id = "axm_" + binding.id.slice(4) + "_1";
      const frame: BridgeMessageReceivedFrame = {
        type: "message.received",
        event_id: "evt_" + id,
        external_msg_id: id,
        contact: { external_id: binding.id, display_name: row.name, disambiguation_hint: row.hint },
        chat_type: "direct",
        direction: "inbound",
        sender_name: second.last.sender?.trim() || row.name,
        msg_type: "text",
        content: second.last.text.trim(),
        timestamp: new Date().toISOString(),
        meta: { source: "wecom_native_ax", wecom_recovered: true },
      };
      return this.state.importSelected(binding, second.keys, frame, second.token) ? { ok: true } : existing;
    });
  }

  async sendText(
    target: WeComCandidate,
    text: string,
    mode: WeComSendMode = "human_approved",
    guard?: WeComSendGuard,
  ): Promise<WeComSendResult> {
    const generation = this.connectionGeneration;
    const interruption = this.state.recovery.interruption;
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
      const current = () =>
        generation === this.connectionGeneration &&
        interruption === this.state.recovery.interruption &&
        !this.conflict() &&
        guard.isCurrent() &&
        Date.now() < guard.deadlineMs;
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
      if (mode === "human_approved" && this.state.recovery.passiveReview(intent.binding) === intent.trigger) {
        // No dispatch or reservation occurred. The same action may be
        // confirmed again only after the user has reopened this exact chat.
        return this.state.holdBeforeReservation(intent, "AX_APPROVAL_WAITING");
      }
      if (this.state.recovery.paused || this.state.recovery.offBottom || this.state.recovery.stale()) {
        return this.state.holdBeforeReservation(intent);
      }
      if (mode === "auto_whitelist" && this.state.recovery.manualOnly(intent.binding, intent.trigger)) {
        return blocked();
      }
      const binding = this.state.eligible(intent);
      if (!binding && this.state.waitingForRead(
        intent.binding, intent.trigger, target.displayName, target.disambiguationHint,
      ))
        return this.state.holdBeforeReservation(intent);
      if (!binding || binding.name !== target.displayName || binding.hint !== target.disambiguationHint)
        return blocked();
      // The click that approved the message can still be in the 1.5s HID
      // quiet period. Settle it before checking the live sidebar or reserving
      // the action. A second gesture requires a new human confirmation.
      if (mode === "human_approved" && this.verifiedReturn) {
        const idle = await this.execRunner(
          ["status", "--permission-only", "--approval-idle"],
          Math.max(1, Math.min(3000, guard.deadlineMs - Date.now())),
        ).catch(() => null);
        if (!current()) return blocked("AX_EXPIRED");
        if (idle?.ok !== true || idle.approval_idle !== true)
          return this.state.holdBeforeReservation(intent, "AX_APPROVAL_BUSY");
      }
      const visible = await this.sidebar(
        Math.max(1, Math.min(6000, guard.deadlineMs - Date.now())),
        this.checkMacButton ? "check-button" : "lookup",
      );
      if (!current()) return blocked("AX_EXPIRED");
      if (!visible) {
        // A scoped lookup can also retire an ambiguous identity. Only a
        // transiently unavailable sidebar is eligible for a fresh review.
        return this.state.eligible(intent) ? this.state.holdBeforeReservation(intent) : blocked();
      }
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
      // Refuse before reserving an idempotency key or passing any text to the helper.
      // A different target still needs its own native checks after selection.
      if (matches[0].selected && visible.buttonUnavailable) {
        return this.state.holdBeforeReservation(intent, AX_BUTTON_UNAVAILABLE.code);
      }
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
        ...(this.selectedChat ? ["--current-only"] : []),
        "--recent-window",
        ...(this.verifiedReturn ? ["--verified-return"] : []),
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
            res.error_code == null &&
            res.error_message == null &&
            current()
          ) {
            result = {
              ok: true,
              deliveryState: "local_visible",
              externalSentId: res.external_sent_id,
              errorCode: null,
              errorMessage: null,
            };
          } else if (
            res.ok === false && res.delivery_state === "not_attempted" &&
            res.external_sent_id == null && res.error_code !== "SEND_OUTCOME_UNKNOWN" && current()
          ) {
            result = res.error_code === AX_PREWRITE_HOLD.code
              ? prewriteHold()
              : blocked(res.error_code === "AX_CHECK_DRAFT" ? "AX_CHECK_DRAFT" : "AX_RECHECK_FAILED");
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
    // Capture before waiting for either the probe or the owner lock. A poll
    // queued on an old socket cannot resume, switch or write on a new socket.
    const generation = this.connectionGeneration;
    const current = () => generation === this.connectionGeneration && !this.conflict();
    if (!current()) return [];
    if (this.ownerMode && Date.now() - this.lastProbeAt > 30_000) {
      this.lastProbeAt = Date.now();
      this.lastProbe = undefined;
      const s = await this.getStatus(true).catch(() => null);
      if (s?.ok && typeof s.running === "boolean" && typeof s.ax_trusted === "boolean") {
        this.lastProbe = { running: s.running, trusted: s.ax_trusted };
      }
    }
    if (!current()) return [];
    const frames: BridgeMessageReceivedFrame[] = [];
    const jobs = await this.withAxLock(async () => {
      if (!current()) return [];
      const sidebar = await this.scanSidebar(12_000, async (view, current) => {
        frames.push(...(await this.readPassive(view, current)));
      });
      if (!current() || !sidebar) return [];
      this.passiveBadge = undefined;
      return this.state.scan(
        sidebar.context,
        sidebar.rows,
        this.maxChatsPerPoll,
        this.emitUnreadOnFirstPoll,
        this.isDryRun || !!this.selectedChat,
        sidebar.anchor,
      );
    });
    for (const job of jobs) {
      if (!current()) break;
      frames.push(...(await this.withAxLock(() => this.read(job, current))));
    }
    return current() ? frames : [];
  }

  private async read(job: ReadJob, current: () => boolean): Promise<BridgeMessageReceivedFrame[]> {
    if (!current() || !this.state.stillDue(job)) return [];
    const args = [
      "read-verified",
      job.name,
      "--subtitle",
      job.hint,
      "--context-id",
      job.context,
      "--limit",
      "20",
      "--recent-window",
    ];
    if (job.selected || this.isDryRun) args.push("--current-only");
    else if (this.restoreActiveChat) args.push("--restore");
    let result: Record<string, unknown>;
    try {
      result = await this.execRunner(args, 15_000);
    } catch {
      result = {};
    }
    if (!current()) return [];
    const messages = verifiedMessages(result, job, 20);
    const partial = result.partial_window === true;
    if (
      !messages ||
      typeof result.tail_token !== "string" ||
      (partial && !this.isDryRun && result.recent_window !== false)
    ) {
      this.state.retry(job);
      return [];
    }
    // A guarded switch already samples the table twice in native code.
    // Re-sample selected conversations too, without any selection or write.
    if (job.selected && (job.recovery || this.state.recovery.passiveReview(job.id))) {
      const confirm = await this.execRunner(args, 5000).catch(() => null);
      if (!current()) return [];
      const again = confirm && verifiedMessages(confirm, job, 20);
      if (
        !again ||
        !confirm ||
        confirm.tail_token !== result.tail_token ||
        confirm.recent_tail_token !== result.recent_tail_token ||
        confirm.recent_window !== result.recent_window ||
        (confirm.partial_window === true) !== partial ||
        again.length !== messages.length ||
        again.some((m, i) => buildVisibleMessageKey(m) !== buildVisibleMessageKey(messages[i]))
      ) {
        this.state.retry(job);
        return [];
      }
    }
    // Partial observations are safe for display only. No tail is accepted for
    // them, even on a paired writable bridge.
    return this.accept(
      partial && !this.isDryRun ? { ...job, recovery: true } : job,
      messages,
      result.tail_token,
      partial,
      result.recent_window === true,
      typeof result.recent_tail_token === "string" ? result.recent_tail_token : undefined,
    );
  }

  private frameRows(job: AxBinding, messages: WeComAxMessageItem[], start: number, manual: boolean) {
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
        meta: { source: "wecom_native_ax", ...(manual ? { wecom_recovered: true } : {}) },
      });
    }
    return frames;
  }

  private async readPassive(view: Sidebar, current: () => boolean) {
    const previousBadge = this.passiveBadge;
    this.passiveBadge = undefined;
    this.state.recovery.passiveVerifiedAt = undefined;
    const old = this.state.passiveBinding(view.context, view.rows);
    const row = view.rows.find((item) => item.selected);
    if (!old || !row || !current()) return [];
    const res = await this.execRunner(
      ["read-passive", old.name, "--subtitle", old.hint, "--probe-context", old.context, "--limit", "20"],
      6000,
    ).catch(() => null);
    // In particular do not accept a normal authorized view from this endpoint.
    if (
      !res ||
      !current() ||
      res.observe_only !== true ||
      res.window_minimized !== true ||
      res.context_id !== undefined ||
      res.tail_token !== undefined ||
      res.recent_tail_token !== undefined ||
      res.probe_context_id !== old.context ||
      res.partial_window !== false
    )
      return [];
    const messages = verifiedMessages({ ...res, context_id: old.context, tail_token: "" }, old, 20);
    if (!messages) return [];
    const previous = JSON.parse(old.window) as string[];
    const keys = messages.map((m) => digest(buildVisibleMessageKey(m)));
    const start = findWindowNewStartIndex(previous, keys);
    if (
      start < 0 ||
      isEarlierPage(previous, keys, start) ||
      (start !== keys.length &&
        keys.length < previous.length &&
        previous.some((_, i) => keys.every((k, n) => previous[i + n] === k)))
    )
      return [];
    const again = await this.sampleSidebar(3000, "watch");
    if (!current() || !again) return [];
    this.state.interrupt(again.passive ? "minimized" : "unavailable", again.context, again.rows);
    if (
      !again.passive ||
      again.context !== old.context ||
      this.state.passiveBinding(again.context, again.rows)?.id !== old.id
    )
      return [];
    const latest = again.rows.find((item) => item.selected)!;
    if (latest.unread !== row.unread || latest.dot !== row.dot) return [];
    const lateBadge =
      previousBadge?.id === old.id &&
      previousBadge.seq === old.seq &&
      performance.now() - previousBadge.at <= 15_000;
    const frames = this.state.commitPassive(
      old,
      row,
      keys,
      this.frameRows(old, messages, start, true),
      lateBadge,
    );
    if (
      !row.dot &&
      !row.unread &&
      frames.length === 1 &&
      frames[0].direction === "inbound" &&
      frames[0].msg_type === "text"
    ) {
      this.passiveBadge = { id: old.id, seq: old.seq + 1, at: performance.now() };
    }
    return frames;
  }

  private accept(
    job: ReadJob,
    messages: WeComAxMessageItem[],
    token: string,
    partial: boolean,
    recent: boolean,
    recentToken?: string,
  ): BridgeMessageReceivedFrame[] {
    const previous = JSON.parse(job.window) as string[];
    const observed = messages.map((m) => digest(buildVisibleMessageKey(m)));
    let keys = observed;
    let start = messages.length;
    let gap = false;
    const hint = this.badgeHint;
    const lastRow = messages.at(-1)!;
    const readOnlyText =
      this.isDryRun &&
      partial &&
      !!job.selected &&
      !token &&
      !job.trigger &&
      !job.tail &&
      lastRow.direction === "inbound" &&
      normalizeMsgType(lastRow.msg_type) === "text";
    if (previous.length) {
      if (keys.length < previous.length) {
        const matchesAt = (offset: number) => keys.every((key, i) => previous[offset + i] === key);
        const suffix = matchesAt(previous.length - keys.length);
        if (!suffix && previous.some((_key, i) => i + keys.length < previous.length && matchesAt(i))) {
          // The client sometimes re-exposes a previous page during re-layout.
          // A,B,C in [head,A,B,C,A,B] is not evidence of another C. Keep
          // the committed history, do not replace it with the regressed view.
          this.state.retry(job);
          return [];
        }
        // A smaller viewport can be a legitimate redraw. Remember the longer
        // suffix so the next redraw cannot turn old rows into fresh arrivals.
        if (suffix && !job.pending) keys = previous;
      }
      const overlap = findWindowNewStartIndex(previous, keys);
      if (isEarlierPage(previous, keys, overlap)) {
        this.state.retry(job);
        return [];
      }
      // Treat discontinuities as a new baseline. Never invent a last event.
      const newInbound = messages.slice(overlap).filter((m) => m.direction === "inbound").length;
      const lateBadge =
        readOnlyText &&
        job.sidebarPreview.trim() === lastRow.text.trim() &&
        job.pending === 1 &&
        hint?.id === job.id &&
        hint.seq === job.seq &&
        hint.tick + 1 === job.observed &&
        hint.unread + 1 === job.unread &&
        overlap === keys.length &&
        keys.length === previous.length;
      if (overlap < 0 || (job.pending > newInbound && !lateBadge)) gap = true;
      else start = Math.min(overlap, messages.length);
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
    // A dot is evidence of activity but carries no count. A changed preview
    // alone cannot certify a complete transcript either.
    if (!previous.length && job.uncounted) gap = true;

    const frames = this.frameRows(job, messages, start, job.recovery || gap || partial);
    const last = frames.at(-1);
    let tail = "",
      trigger = "";
    const pendingReview = job.selected && !gap && !last && this.state.recovery.passiveReview(job.id);
    if (pendingReview) {
      const fingerprint = this.state.recovery.reviewFingerprint(job.id);
      const verified = !fingerprint || digest(token) === fingerprint ? token
        : recentToken && digest(recentToken) === fingerprint ? recentToken : "";
      // If a short proof was pinned before an interruption the stored
      // transcript may now include older rows. A native proof over exactly
      // those three bubbles is enough only for that original, short scope.
      const short = !!fingerprint && !!verified && (recent || verified === recentToken);
      const width = short ? Math.min(previous.length, observed.length) : previous.length;
      const suffix = previous.slice(-width);
      if (job.sidebar_gap && !partial && !job.unread && !job.dot &&
          token.trim() && previewMatchesTail(job.sidebarPreview, lastRow)) {
        // The selection and table have been sampled twice. A smaller
        // consistent suffix can wait for expansion. Contradictory history
        // cannot restore the missing identity, even with an identical last
        // line. Leave the replacement visible for explicit binding.
        const shared = Math.min(previous.length, observed.length);
        const contradicted = previous.slice(-shared).some((key, i) => key !== observed[observed.length - shared + i]);
        if (contradicted || (!verified && !recent && recentToken && observed.length === previous.length))
          return this.state.commitRead(job, observed, [], "", "", true);
      }
      // Do not consume a pending approval on a partial repaint or a late
      // preview. Only a fresh, complete proof of the same suffix can arm it.
      if (
        partial ||
        job.unread ||
        job.dot ||
        !verified.trim() ||
        lastRow.direction !== "inbound" ||
        normalizeMsgType(lastRow.msg_type) !== "text" ||
        observed.length < width ||
        !suffix.every((key, i) => key === observed[observed.length - width + i]) ||
        (job.sidebar_gap && new Set(suffix).size < 2) ||
        !previewMatchesTail(job.sidebarPreview, lastRow)
      ) {
        this.state.retry(job);
        return [];
      }
      tail = verified;
      trigger = pendingReview;
    } else if (!gap && !partial && token.trim()) {
      if (last?.direction === "inbound" && last.msg_type === "text") {
        tail = token;
        trigger = last.external_msg_id;
      } else if (!last && (job.tail === token || job.tail === recentToken)) {
        tail = job.tail;
        trigger = job.trigger;
      }
    }
    if (!last && !gap && !trigger && job.trigger && job.tail) {
      // Same visible text without the original proof is not a new approval.
      // Keep the cursor and suspend dispatch. A new message can still
      // supersede it, even while the viewport is narrower.
      this.state.retry(job);
      return [];
    }
    const committed = this.state.commitRead(
      pendingReview ? { ...job, recovery: true } : job,
      keys,
      frames,
      trigger,
      tail,
      gap,
      partial,
    );
    if (readOnlyText && !gap && !job.pending && committed.length === 1) {
      this.badgeHint = { id: job.id, tick: job.observed, seq: job.seq + 1, unread: job.unread };
    } else if (hint?.id === job.id) {
      this.badgeHint = undefined;
    }
    return committed;
  }
}
