import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";
import {
  ServerOutboundFrameSchema,
  isLikelyWeComGroupName,
  isWeComSystemOrOaChat,
  type BridgeDeliveryReceiptFrame,
  type BridgeHeartbeatFrame,
  type BridgeHelloFrame,
  type BridgeMessageReceivedFrame,
  type MsgType,
  type ServerMessageSendFrame,
  type ServerOutboundFrame,
} from "@echo-relay/shared";
import { NativeAxWeComTransport } from "./native-ax-transport.js";

export {
  NativeAxWeComTransport,
  computeNativeMessageFingerprint,
  defaultWeComAxBinPath,
  type AxCommandRunner,
  type NativeAxWeComTransportOptions,
  type WeComAxChatItem,
  type WeComAxMessageItem,
  type WeComAxStatusResult,
} from "./native-ax-transport.js";

const execFileAsync = promisify(execFile);

export type WeComSendMode = "human_approved" | "auto_whitelist";

export interface WeComCandidate {
  externalId: string;
  displayName: string;
  disambiguationHint: string;
}

export interface WeComSendResult {
  ok: boolean;
  externalSentId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface WeComTransport {
  readonly isDryRun?: boolean;
  findMatchingContacts(displayName: string, disambiguationHint: string): Promise<WeComCandidate[]>;
  sendText(
    target: { externalId: string; displayName: string; disambiguationHint: string },
    text: string,
    mode?: WeComSendMode,
  ): Promise<WeComSendResult>;
  pollNewMessages?(sinceIso?: string): Promise<BridgeMessageReceivedFrame[]>;
}

/**
 * Safe dry-run / mock transport for tests and zero-risk local startup.
 */
export class DryRunWeComTransport implements WeComTransport {
  public readonly isDryRun = true;
  public readonly sentLog: Array<{
    target: { externalId: string; displayName: string; disambiguationHint: string };
    text: string;
    mode: WeComSendMode;
    sentId: string;
  }> = [];

  constructor(private readonly contacts: WeComCandidate[] = []) {}

  addContact(candidate: WeComCandidate): void {
    this.contacts.push(candidate);
  }

  async findMatchingContacts(
    displayName: string,
    _disambiguationHint: string,
  ): Promise<WeComCandidate[]> {
    const targetName = displayName.trim().toLowerCase();
    return this.contacts.filter((c) => c.displayName.trim().toLowerCase() === targetName);
  }

  async sendText(
    target: { externalId: string; displayName: string; disambiguationHint: string },
    text: string,
    mode: WeComSendMode = "human_approved",
  ): Promise<WeComSendResult> {
    const sentId = `wecom_dryrun_${randomUUID().slice(0, 12)}`;
    this.sentLog.push({ target, text, mode, sentId });
    return {
      ok: true,
      externalSentId: sentId,
      errorCode: null,
      errorMessage: null,
    };
  }
}

export interface LocalCliWeComTransportOptions {
  wecomBinPath?: string;
  archiveDbPath?: string;
  wecomConfigPath?: string;
  dryRun?: boolean;
  enableLivePoll?: boolean;
  livePollIntervalMs?: number;
  ignoreChats?: string[];
}

export interface WeComPollChatEntry {
  name?: string;
  category?: string;
  preview?: string;
  unread_count?: number;
  has_unread_dot?: boolean;
  is_new_since_last_poll?: boolean;
}

export interface WeComPollPayload {
  actionable_unread?: WeComPollChatEntry[];
  changed_colleague_chats?: WeComPollChatEntry[];
}

/**
 * Extracts real colleague/group chat names from `wecom poll --json` that have
 * new activity or unread messages while excluding OA/system/broadcast chats.
 */
export function extractLivePollCandidateNames(
  payload: unknown,
  ignoreChats: ReadonlyArray<string> = [],
  maxChats = 5,
): string[] {
  if (!payload || typeof payload !== "object") return [];
  const rec = payload as WeComPollPayload;
  const seen = new Set<string>();
  const out: string[] = [];

  const consider = (entry: WeComPollChatEntry | undefined) => {
    if (!entry || typeof entry.name !== "string") return;
    const name = entry.name.trim();
    if (!name || seen.has(name)) return;
    if (isWeComSystemOrOaChat(name, entry.category, ignoreChats)) return;
    seen.add(name);
    out.push(name);
  };

  if (Array.isArray(rec.changed_colleague_chats)) {
    for (const c of rec.changed_colleague_chats) {
      if (out.length >= maxChats) break;
      consider(c);
    }
  }
  if (Array.isArray(rec.actionable_unread)) {
    for (const c of rec.actionable_unread) {
      if (out.length >= maxChats) break;
      if (c?.is_new_since_last_poll !== false) {
        consider(c);
      }
    }
  }

  return out;
}

const LEADING_DISCLOSURE_TAG_RE = /^【[^】]{1,24}(?:代回|助手|助理|AI)[^】]{0,12}】\s*/i;

/**
 * Prevents double disclosure prefixes (e.g. `【助理代回】 【AI助手代回】 ...`)
 * when EchoRelay already prepended a disclosure tag AND local `wecom send --auto`
 * is configured to prepend its own `auto_reply_prefix`.
 */
export function prepareWeComAutoSendText(
  text: string,
  mode: WeComSendMode,
  cliAutoPrefix?: string | null,
): string {
  const trimmed = text.trim();
  if (mode !== "auto_whitelist") {
    return trimmed;
  }
  const cleanCliPrefix = String(cliAutoPrefix ?? "").trim();
  if (!cleanCliPrefix) {
    return trimmed;
  }
  if (trimmed.startsWith(cleanCliPrefix)) {
    return trimmed;
  }
  if (LEADING_DISCLOSURE_TAG_RE.test(trimmed)) {
    const stripped = trimmed.replace(LEADING_DISCLOSURE_TAG_RE, "").trim();
    return stripped || trimmed;
  }
  return trimmed;
}

/**
 * Resolves accurate chronological timestamps for WeCom archive rows.
 * WeCom groups bubbles under coarse HH:MM headers (e.g. `01:00`), so a live message
 * captured at `01:07:26` still carries `msg_epoch = 01:00:00`. When `captured_at` falls
 * within 0..15 minutes after `msg_epoch`, prefer `captured_at` so live bubbles stay in
 * true chronological order alongside EchoRelay's own sent messages; for historical
 * backfills captured hours/days later, preserve `msg_epoch`.
 */
export function resolveWeComMessageTimestamp(
  rawEpochInput: unknown,
  capturedAtInput: unknown,
  fallbackNowIso: string = new Date().toISOString(),
): string {
  const rawEpoch = Number(rawEpochInput);
  const epochMs =
    Number.isFinite(rawEpoch) && rawEpoch > 0
      ? rawEpoch < 1e11
        ? rawEpoch * 1000
        : rawEpoch
      : Number.NaN;

  const capturedStr = typeof capturedAtInput === "string" ? capturedAtInput.trim() : "";
  const capturedMs = capturedStr ? Date.parse(capturedStr) : Number.NaN;

  if (Number.isFinite(epochMs)) {
    if (
      Number.isFinite(capturedMs) &&
      capturedMs >= epochMs &&
      capturedMs - epochMs <= 15 * 60_000
    ) {
      return new Date(capturedMs).toISOString();
    }
    return new Date(epochMs).toISOString();
  }

  if (Number.isFinite(capturedMs)) {
    return new Date(capturedMs).toISOString();
  }

  return fallbackNowIso;
}

function mapArchiveMsgType(rawType: unknown): MsgType {
  const t = String(rawType ?? "").trim().toLowerCase();
  switch (t) {
    case "text":
      return "text";
    case "image_or_media":
      return "image";
    case "card_or_file":
      return "file";
    default:
      return "unknown";
  }
}

function parseJsonSafe(raw: string): Record<string, unknown> | unknown[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown> | unknown[];
  } catch {
    return null;
  }
}

/**
 * Non-invasive adapter for the local macOS `wecom-bridge` archive + CLI (P0-2).
 * Opens archive.db strictly read-only, queries real `chats` / `messages` schema,
 * and defaults to `dryRun = true` unless explicitly opted in.
 */
export class LocalCliWeComTransport implements WeComTransport {
  public readonly isDryRun: boolean;
  public readonly enableLivePoll: boolean;
  private readonly wecomBinPath: string;
  private readonly archiveDbPath: string;
  private readonly wecomConfigPath: string;
  private readonly dryRun: boolean;
  private readonly livePollIntervalMs: number;
  private readonly ignoreChats: string[];
  private lastLivePollAtMs = 0;

  constructor(options: LocalCliWeComTransportOptions = {}) {
    this.wecomBinPath = options.wecomBinPath ?? join(homedir(), ".local/bin/wecom");
    this.archiveDbPath =
      options.archiveDbPath ?? join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
    const primaryCfg = join(homedir(), ".config/wecom-bridge/config.json");
    const legacyCfg = join(homedir(), ".local/share/wecom-bridge/config.json");
    this.wecomConfigPath =
      options.wecomConfigPath ?? (existsSync(primaryCfg) ? primaryCfg : legacyCfg);
    this.dryRun = options.dryRun ?? true;
    this.isDryRun = this.dryRun;
    this.enableLivePoll =
      options.enableLivePoll ?? (!this.dryRun || process.env.WECOM_LIVE_POLL === "true");
    this.livePollIntervalMs = Math.max(
      3_000,
      options.livePollIntervalMs ?? Number(process.env.WECOM_LIVE_POLL_INTERVAL_MS ?? 6_000),
    );
    this.ignoreChats =
      options.ignoreChats ??
      (process.env.WECOM_IGNORE_CHATS ?? "")
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
  }

  /**
   * Triggers real-time non-invasive `wecom poll --json` + `wecom live <chat> --exact --json`
   * when live polling is enabled and macOS Accessibility permission is granted.
   * `wecom live` automatically ingests newly received & sent messages into archive.db.
   */
  private async syncLiveUnreadViaCli(): Promise<void> {
    if (!this.enableLivePoll || !existsSync(this.wecomBinPath)) {
      return;
    }
    const now = Date.now();
    if (now - this.lastLivePollAtMs < this.livePollIntervalMs) {
      return;
    }
    this.lastLivePollAtMs = now;

    try {
      const { stdout } = await execFileAsync(this.wecomBinPath, ["poll", "--json"], {
        timeout: 12_000,
      });
      const parsed = parseJsonSafe(stdout);
      const targets = extractLivePollCandidateNames(parsed, this.ignoreChats, 5);
      for (const chatName of targets) {
        try {
          await execFileAsync(
            this.wecomBinPath,
            ["live", chatName, "--limit", "15", "--exact", "--json"],
            { timeout: 18_000 },
          );
        } catch {
          // Skip individual chat read error cleanly and continue polling
        }
      }
    } catch {
      // Gracefully fall back to read-only archive.db polling (e.g. if AX_NOT_TRUSTED)
    }
  }

  private readCliAutoPrefix(): string | null {
    if (!existsSync(this.wecomConfigPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.wecomConfigPath, "utf8")) as {
        auto_reply_prefix?: unknown;
      };
      return typeof parsed.auto_reply_prefix === "string" && parsed.auto_reply_prefix.trim()
        ? parsed.auto_reply_prefix.trim()
        : null;
    } catch {
      return null;
    }
  }

  async findMatchingContacts(
    displayName: string,
    _disambiguationHint: string,
  ): Promise<WeComCandidate[]> {
    const byKey = new Map<string, WeComCandidate>();

    // 1. Read-only lookup against real archive.db `chats(chat_name, subtitle)`
    if (existsSync(this.archiveDbPath)) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(this.archiveDbPath, { readOnly: true });
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        if (tables.some((t) => t.name === "chats")) {
          const rows = db
            .prepare(
              "SELECT chat_name, subtitle FROM chats WHERE LOWER(TRIM(chat_name)) = LOWER(TRIM(?))",
            )
            .all(displayName) as Array<{ chat_name?: string; subtitle?: string }>;

          for (const r of rows) {
            const name = String(r.chat_name ?? displayName);
            const hint = String(r.subtitle ?? "");
            const key = `${name.toLowerCase()}::${hint.toLowerCase()}`;
            byKey.set(key, {
              externalId: name,
              displayName: name,
              disambiguationHint: hint,
            });
          }
        }
      } catch {
        // Ignore read errors on missing/busy archive
      } finally {
        db?.close();
      }
    }

    // 2. When dryRun=false, also consult `wecom contacts <displayName> --json` for lookalike check
    if (!this.dryRun && existsSync(this.wecomBinPath)) {
      try {
        const { stdout } = await execFileAsync(
          this.wecomBinPath,
          ["contacts", displayName, "--json"],
          { timeout: 10_000 },
        );
        const parsed = parseJsonSafe(stdout);
        const rawList = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as { contacts?: unknown }).contacts)
            ? ((parsed as { contacts: unknown[] }).contacts)
            : [];

        const normalizedTarget = displayName.trim().toLowerCase();
        for (const item of rawList) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const name = String(rec.chat_name ?? rec.display_name ?? rec.name ?? "").trim();
          if (!name || name.toLowerCase() !== normalizedTarget) continue;
          const hint = String(rec.subtitle ?? rec.disambiguation_hint ?? rec.department ?? "").trim();
          const extId = String(rec.external_id ?? rec.id ?? name);
          const key = `${name.toLowerCase()}::${hint.toLowerCase()}`;
          if (!byKey.has(key)) {
            byKey.set(key, {
              externalId: extId,
              displayName: name,
              disambiguationHint: hint,
            });
          }
        }
      } catch {
        // Preserve archive.db results if CLI contacts query fails
      }
    }

    return Array.from(byKey.values());
  }

  async sendText(
    target: { externalId: string; displayName: string; disambiguationHint: string },
    text: string,
    mode: WeComSendMode = "human_approved",
  ): Promise<WeComSendResult> {
    if (this.dryRun) {
      return {
        ok: true,
        externalSentId: `wecom_dryrun_${randomUUID().slice(0, 12)}`,
        errorCode: null,
        errorMessage: null,
      };
    }

    if (!existsSync(this.wecomBinPath)) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "WECOM_CLI_NOT_FOUND",
        errorMessage: `Local wecom CLI not found at ${this.wecomBinPath}`,
      };
    }

    const modeFlag = mode === "auto_whitelist" ? "--auto" : "--direct";
    const sendBody = prepareWeComAutoSendText(text, mode, this.readCliAutoPrefix());
    const args = ["send", target.displayName, sendBody, modeFlag, "--json"];

    const mapCliPayload = (parsed: Record<string, unknown>): WeComSendResult => {
      if (parsed.downgraded_to_draft === true) {
        return {
          ok: false,
          externalSentId: null,
          errorCode: "DOWNGRADED_TO_DRAFT",
          errorMessage: String(
            parsed.error_message ??
              parsed.message ??
              "WeCom CLI downgraded outbound message to local draft",
          ),
        };
      }

      const rawCode = String(parsed.error_code ?? parsed.code ?? "").toUpperCase();
      if (rawCode === "AMBIGUOUS_TARGET" || parsed.ambiguous === true) {
        return {
          ok: false,
          externalSentId: null,
          errorCode: "AMBIGUOUS_TARGET",
          errorMessage: String(
            parsed.error_message ?? parsed.message ?? `WeCom CLI reported ambiguous target '${target.displayName}'`,
          ),
        };
      }

      if (parsed.ok === false || parsed.success === false) {
        return {
          ok: false,
          externalSentId: null,
          errorCode: rawCode || "WECOM_CLI_ERROR",
          errorMessage: String(parsed.error_message ?? parsed.message ?? "WeCom CLI send failed"),
        };
      }

      const sentId =
        typeof parsed.external_sent_id === "string" && parsed.external_sent_id
          ? parsed.external_sent_id
          : typeof parsed.message_id === "string" && parsed.message_id
            ? parsed.message_id
            : `wecom_sent_${randomUUID().slice(0, 12)}`;

      return {
        ok: true,
        externalSentId: sentId,
        errorCode: null,
        errorMessage: null,
      };
    };

    try {
      const { stdout } = await execFileAsync(this.wecomBinPath, args, { timeout: 20_000 });
      const parsed = parseJsonSafe(stdout);
      if (parsed && !Array.isArray(parsed)) {
        return mapCliPayload(parsed);
      }
      return {
        ok: true,
        externalSentId: `wecom_sent_${randomUUID().slice(0, 12)}`,
        errorCode: null,
        errorMessage: null,
      };
    } catch (err) {
      const stdout =
        err && typeof err === "object" && "stdout" in err
          ? String((err as { stdout?: unknown }).stdout ?? "")
          : "";
      const parsedErr = parseJsonSafe(stdout);
      if (parsedErr && !Array.isArray(parsedErr)) {
        return mapCliPayload(parsedErr);
      }
      return {
        ok: false,
        externalSentId: null,
        errorCode: "WECOM_CLI_ERROR",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Queries real macOS `wecom-bridge` archive.db schema (`messages` JOIN `chats`).
   * Syncs both inbound (`direction = 'in'`) and owner native outbound (`direction = 'out'`)
   * messages while continuing to exclude `broadcast_channel`.
   */
  async pollNewMessages(sinceIso?: string): Promise<BridgeMessageReceivedFrame[]> {
    await this.syncLiveUnreadViaCli();

    if (!existsSync(this.archiveDbPath)) {
      return [];
    }

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.archiveDbPath, { readOnly: true });
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));
      if (!tableNames.has("messages") || !tableNames.has("chats")) {
        return [];
      }

      const sinceCursor = sinceIso ?? "";
      const rows = db
        .prepare(
          `
          SELECT m.id, m.chat_name, m.direction, m.sender, m.msg_type, m.text,
                 m.msg_time, m.msg_epoch, m.msg_fp, m.captured_at,
                 c.subtitle, c.is_group, c.category
          FROM messages m
          JOIN chats c ON c.chat_name = m.chat_name
          WHERE m.direction IN ('in', 'out')
            AND c.category != 'broadcast_channel'
            AND m.captured_at > ?
          ORDER BY m.id ASC
          LIMIT 500
        `,
        )
        .all(sinceCursor) as Array<Record<string, unknown>>;

      const frames: BridgeMessageReceivedFrame[] = [];
      for (const row of rows) {
        const chatName = String(row.chat_name ?? "WeCom Contact");
        const category = row.category ? String(row.category) : undefined;
        if (isWeComSystemOrOaChat(chatName, category, this.ignoreChats)) {
          continue;
        }

        const isGroup = isLikelyWeComGroupName(chatName, row.is_group as boolean | number | null);
        const subtitle = String(row.subtitle ?? "");
        const rawDirection = String(row.direction ?? "in").trim().toLowerCase();
        const direction = rawDirection === "out" ? ("outbound" as const) : ("inbound" as const);
        const externalMsgId =
          typeof row.msg_fp === "string" && row.msg_fp.trim()
            ? row.msg_fp.trim()
            : String(row.id);
        const msgType = mapArchiveMsgType(row.msg_type);

        const timestamp = resolveWeComMessageTimestamp(row.msg_epoch, row.captured_at);

        frames.push({
          type: "message.received" as const,
          event_id: `wecom_evt_${externalMsgId}`,
          external_msg_id: externalMsgId,
          direction,
          chat_type: isGroup ? ("group" as const) : ("direct" as const),
          contact: {
            external_id: chatName,
            display_name: chatName,
            disambiguation_hint: subtitle,
          },
          sender_name: String(row.sender ?? (direction === "outbound" ? "Me" : chatName)),
          msg_type: msgType,
          content: String(row.text ?? ""),
          timestamp,
          meta: {
            source: "wecom_archive_readonly",
            captured_at: String(row.captured_at ?? ""),
            msg_time: row.msg_time ? String(row.msg_time) : undefined,
            category,
          },
        });
      }
      return frames;
    } catch {
      return [];
    } finally {
      db?.close();
    }
  }
}

export interface WeComBridgeOptions {
  serverUrl?: string;
  bridgeToken?: string;
  bridgeName?: string;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  autoReconnectOnDrop?: boolean;
  transport?: WeComTransport;
}

export class WeComLocalBridge {
  public readonly idempotencyStore = new Map<string, BridgeDeliveryReceiptFrame>();
  private readonly inflightCommands = new Map<string, Promise<BridgeDeliveryReceiptFrame>>();
  private readonly serverUrl: string;
  private readonly bridgeToken: string;
  private readonly bridgeName: string;
  private readonly heartbeatIntervalMs: number;
  private readonly pollIntervalMs: number;
  private readonly autoReconnectOnDrop: boolean;
  private readonly transport: WeComTransport;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private lastPolledCursor: string = new Date().toISOString();
  private reconnectStopped = false;
  private reconnectInProgress = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ackWaiters = new Map<string, () => void>();

  constructor(options: WeComBridgeOptions = {}) {
    this.serverUrl =
      options.serverUrl ??
      process.env.ECHORELAY_SERVER_URL ??
      "ws://127.0.0.1:4100/ws/bridge/wecom-local";
    this.bridgeToken =
      options.bridgeToken ??
      process.env.ECHORELAY_BRIDGE_TOKEN ??
      process.env.BRIDGE_TOKEN ??
      "dev-bridge-token";
    this.bridgeName = options.bridgeName ?? "wecom-local-ax-bridge";
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.autoReconnectOnDrop = options.autoReconnectOnDrop ?? false;
    this.transport = options.transport ?? new DryRunWeComTransport();
  }

  /**
   * Executes a `message.send` command with strict in-flight & persisted idempotency
   * plus ambiguous-target protection (P0-1, FR-11.2, FR-11.3, TC-107).
   */
  async handleSendCommand(frame: ServerMessageSendFrame): Promise<BridgeDeliveryReceiptFrame> {
    // 1. Persisted idempotency cache hit
    const cached = this.idempotencyStore.get(frame.idempotency_key);
    if (cached) {
      return {
        ...cached,
        command_id: frame.command_id,
      };
    }

    // 2. P0-1: In-flight deduplication BEFORE awaiting transport so concurrent identical keys share 1 execution
    const inflight = this.inflightCommands.get(frame.idempotency_key);
    if (inflight) {
      const sharedReceipt = await inflight;
      return {
        ...sharedReceipt,
        command_id: frame.command_id,
      };
    }

    const execution = this.executeSendCommand(frame);
    this.inflightCommands.set(frame.idempotency_key, execution);

    try {
      return await execution;
    } finally {
      if (this.inflightCommands.get(frame.idempotency_key) === execution) {
        this.inflightCommands.delete(frame.idempotency_key);
      }
    }
  }

  private async executeSendCommand(
    frame: ServerMessageSendFrame,
  ): Promise<BridgeDeliveryReceiptFrame> {
    // Disambiguation check before invoking transport
    const matches = await this.transport.findMatchingContacts(
      frame.target.display_name,
      frame.target.disambiguation_hint,
    );

    if (matches.length >= 2) {
      const hint = frame.target.disambiguation_hint.trim().toLowerCase();
      if (!hint) {
        return {
          type: "delivery.receipt",
          command_id: frame.command_id,
          idempotency_key: frame.idempotency_key,
          ok: false,
          external_sent_id: null,
          error_code: "AMBIGUOUS_TARGET",
          error_message: `发现 ${matches.length} 个重名联系人「${frame.target.display_name}」且缺少消歧标识，已拒绝发送`,
        };
      }

      const narrowed = matches.filter(
        (m) => m.disambiguationHint.trim().toLowerCase() === hint,
      );
      if (narrowed.length !== 1) {
        return {
          type: "delivery.receipt",
          command_id: frame.command_id,
          idempotency_key: frame.idempotency_key,
          ok: false,
          external_sent_id: null,
          error_code: "AMBIGUOUS_TARGET",
          error_message: `消歧标识「${frame.target.disambiguation_hint}」未能唯一匹配「${frame.target.display_name}」（命中 ${narrowed.length} 个），已拒绝发送`,
        };
      }
    }

    // Dispatch via underlying transport
    const result = await this.transport.sendText(
      {
        externalId: frame.target.external_id,
        displayName: frame.target.display_name,
        disambiguationHint: frame.target.disambiguation_hint,
      },
      frame.text,
      frame.mode,
    );

    const receipt: BridgeDeliveryReceiptFrame = {
      type: "delivery.receipt",
      command_id: frame.command_id,
      idempotency_key: frame.idempotency_key,
      ok: result.ok,
      external_sent_id: result.externalSentId,
      error_code: result.errorCode,
      error_message: result.errorMessage,
    };

    if (receipt.ok) {
      this.idempotencyStore.set(frame.idempotency_key, receipt);
    }

    return receipt;
  }

  async connect(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.serverUrl, {
        headers: {
          Authorization: `Bearer ${this.bridgeToken}`,
        },
      });
      this.ws = ws;

      let handshakeResolved = false;

      const onError = (err: Error) => {
        if (!handshakeResolved) {
          handshakeResolved = true;
          reject(err);
        }
      };

      const onClose = (code: number, reason: Buffer) => {
        this.stopHeartbeat();
        if (!handshakeResolved) {
          handshakeResolved = true;
          reject(new Error(`Bridge WS closed before handshake (${code}: ${reason.toString()})`));
          return;
        }
        if (this.autoReconnectOnDrop && !this.reconnectStopped && !this.reconnectInProgress) {
          this.reconnectInProgress = true;
          console.warn(
            `[WeComLocalBridge] Disconnected from server (${code}); auto-reconnecting...`,
          );
          void this.connectWithReconnect({ initialDelayMs: 1_500, maxDelayMs: 15_000 })
            .then(() => {
              console.log("[WeComLocalBridge] Reconnected to server.");
            })
            .catch(() => {
              // connectWithReconnect only rejects when explicitly stopped
            })
            .finally(() => {
              this.reconnectInProgress = false;
            });
        }
      };

      ws.once("error", onError);
      ws.on("close", onClose);

      ws.on("open", () => {
        const hello: BridgeHelloFrame = {
          type: "bridge.hello",
          protocol_version: "1.0",
          bridge_name: this.bridgeName,
          platform: "wecom",
          capabilities: {
            send_text: true,
            fetch_history: false,
            supports_disambiguation: true,
            max_rate_per_minute: 10,
            dry_run: this.transport.isDryRun ?? true,
          },
        };
        ws.send(JSON.stringify(hello));
      });

      ws.on("message", (raw) => {
        void this.handleServerFrame(raw, () => {
          if (!handshakeResolved) {
            handshakeResolved = true;
            ws.off("error", onError);
            this.startHeartbeat();
            resolve();
          }
        });
      });
    });
  }

  /**
   * Connects with exponential-backoff retries when server is temporarily unavailable.
   */
  async connectWithReconnect(options: {
    initialDelayMs?: number;
    maxDelayMs?: number;
    maxAttempts?: number;
  } = {}): Promise<void> {
    this.reconnectStopped = false;
    const initialDelay = Math.max(50, options.initialDelayMs ?? 1_000);
    const maxDelay = Math.max(initialDelay, options.maxDelayMs ?? 30_000);
    const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;

    let attempt = 0;
    let delay = initialDelay;

    while (!this.reconnectStopped && attempt < maxAttempts) {
      attempt += 1;
      try {
        await this.connect();
        return;
      } catch (err) {
        if (this.reconnectStopped || attempt >= maxAttempts) {
          throw err;
        }
        await new Promise<void>((resolve) => {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            resolve();
          }, delay);
        });
        delay = Math.min(maxDelay, delay * 2);
      }
    }
  }

  private async handleServerFrame(
    raw: WebSocket.RawData,
    onHelloAck: () => void,
  ): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }

    const parsed = ServerOutboundFrameSchema.safeParse(json);
    if (!parsed.success) return;

    const frame: ServerOutboundFrame = parsed.data;
    if (frame.type === "server.ack") {
      if (frame.ref_id === "bridge.hello" && frame.ok) {
        onHelloAck();
      }
      const waiter = this.ackWaiters.get(frame.ref_id);
      if (waiter) {
        this.ackWaiters.delete(frame.ref_id);
        waiter();
      }
      return;
    }

    if (frame.type === "message.send") {
      let receipt: BridgeDeliveryReceiptFrame;
      try {
        receipt = await this.handleSendCommand(frame);
      } catch (err) {
        // P2-5: Always emit structured failure receipt rather than leaving server waiting until timeout
        receipt = {
          type: "delivery.receipt",
          command_id: frame.command_id,
          idempotency_key: frame.idempotency_key,
          ok: false,
          external_sent_id: null,
          error_code: "BRIDGE_EXEC_ERROR",
          error_message: err instanceof Error ? err.message : String(err),
        };
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(receipt));
      }
    }
  }

  startPolling(intervalMs?: number, initialSinceIso?: string): void {
    if (!this.transport.pollNewMessages) return;
    this.stopPolling();
    if (initialSinceIso !== undefined) {
      this.lastPolledCursor = initialSinceIso;
    }

    const period = Math.max(200, intervalMs ?? this.pollIntervalMs);
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, period);
    this.pollTimer.unref?.();
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollOnce(): Promise<number> {
    if (!this.transport.pollNewMessages || this.pollInFlight) {
      return 0;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 0;
    }

    this.pollInFlight = true;
    try {
      const messages = await this.transport.pollNewMessages(this.lastPolledCursor);
      let forwarded = 0;
      for (const msg of messages) {
        await this.forwardInboundMessage(msg);
        forwarded += 1;
        const capturedAt =
          typeof msg.meta?.captured_at === "string" && msg.meta.captured_at
            ? msg.meta.captured_at
            : msg.timestamp;
        if (capturedAt > this.lastPolledCursor) {
          this.lastPolledCursor = capturedAt;
        }
      }
      return forwarded;
    } catch {
      return 0;
    } finally {
      this.pollInFlight = false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const hb: BridgeHeartbeatFrame = {
        type: "bridge.heartbeat",
        ts: new Date().toISOString(),
        stats: { idempotencyCacheSize: this.idempotencyStore.size },
      };
      this.ws.send(JSON.stringify(hb));
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async forwardInboundMessage(frame: BridgeMessageReceivedFrame): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WeComLocalBridge is not connected");
    }

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ackWaiters.delete(frame.event_id);
        reject(new Error(`Timed out waiting for server.ack for event '${frame.event_id}'`));
      }, 5000);

      this.ackWaiters.set(frame.event_id, () => {
        clearTimeout(timer);
        resolve();
      });

      this.ws!.send(JSON.stringify(frame));
    });
  }

  async disconnect(): Promise<void> {
    this.reconnectStopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopPolling();
    this.stopHeartbeat();
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;

    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      ws.close(1000, "Bridge disconnect");
    });
  }
}

function loadLocalDotEnvIfPresent(): void {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(currentDir, "../../..");
  const candidates = [resolve(repoRoot, ".env"), resolve(process.cwd(), ".env")];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) continue;
    try {
      if (typeof process.loadEnvFile === "function") {
        process.loadEnvFile(candidate);
      }
      break;
    } catch {
      // Ignore optional malformed .env
    }
  }
}

async function runCli(): Promise<void> {
  loadLocalDotEnvIfPresent();
  const dryRun = process.env.WECOM_BRIDGE_DRY_RUN !== "false";
  const enableLivePoll = !dryRun || process.env.WECOM_LIVE_POLL === "true";
  const pollIntervalMs = Number(process.env.WECOM_POLL_INTERVAL_MS ?? 3000);
  const pollWatermark = new Date().toISOString();
  const transportMode = (process.env.WECOM_TRANSPORT ?? "native_ax").trim().toLowerCase();

  if (transportMode === "native_ax" && process.platform !== "darwin") {
    console.error(
      "[WeComLocalBridge] The built-in desktop WeCom AX engine currently supports macOS only (Apple AXUIElement).\n" +
        "当前内置企业微信桌面桥仅支持 macOS（依赖系统辅助功能 AXUIElement）。\n" +
        "• Windows / Linux 用户请直接在工作台「设置 → 消息通道」接入【飞书官方长连接】或【企业微信官方自建应用】。\n" +
        "• Windows 企微 UI Automation 只读探测脚本：powershell -ExecutionPolicy Bypass -File .\\bridges\\wecom-local-bridge\\native\\wecom-uia-inspect.ps1 -Mode status",
    );
    process.exit(1);
  }

  const transport: WeComTransport =
    transportMode === "external_cli"
      ? new LocalCliWeComTransport({ dryRun, enableLivePoll })
      : new NativeAxWeComTransport({
          dryRun,
          emitUnreadOnFirstPoll: process.env.WECOM_EMIT_UNREAD_ON_START === "true",
        });

  const bridge = new WeComLocalBridge({
    transport,
    pollIntervalMs,
    autoReconnectOnDrop: true,
  });

  await bridge.connectWithReconnect();
  bridge.startPolling(pollIntervalMs, pollWatermark);
  console.log(
    `[WeComLocalBridge] Connected to server (transport=${transportMode}, dryRun=${dryRun}, livePoll=${enableLivePoll}, pollIntervalMs=${pollIntervalMs}, pollWatermark=${pollWatermark})`,
  );

  const shutdown = async () => {
    await bridge.disconnect();
    if (transport instanceof NativeAxWeComTransport) {
      transport.close();
    }
    process.exit(0);
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
  // Codex P1-3: Zero-orphan watchdog when spawned by Tauri desktop supervisor
  if (process.env.ECHORELAY_EXIT_ON_PARENT_EOF === "true") {
    process.stdin.resume();
    process.stdin.once("end", () => {
      void shutdown();
    });
    process.stdin.once("close", () => {
      void shutdown();
    });
  }
}

if (
  process.env.ECHORELAY_RUN_WECOM_BRIDGE_CLI === "true" ||
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
) {
  runCli().catch((err) => {
    console.error("[WeComLocalBridge] Fatal error:", err);
    process.exit(1);
  });
}
