import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import WebSocket from "ws";
import type { Channel, ChatType, MsgType, OneBotConnectRequest } from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import type { EventBus } from "../pipeline/event-bus.js";
import { HttpStatusError } from "../pipeline/orchestrator.js";
import { maskChannelForResponse } from "../utils/masking.js";
import { unknownSendOutcome, type ChannelAdapter, type SendMessageParams, type SendMessageResult } from "./base.js";

// ── OneBot v11 Event Types & Normalization (FR-30, TC-301..305) ────────────────

export interface OneBotMessageSegment {
  type: string;
  data?: Record<string, unknown>;
}

export interface OneBotEventPayload {
  post_type?: string;
  meta_event_type?: string;
  message_type?: "private" | "group" | string;
  sub_type?: string;
  self_id?: number | string;
  user_id?: number | string;
  group_id?: number | string;
  group_name?: string;
  message_id?: number | string;
  raw_message?: string;
  message?: string | OneBotMessageSegment[];
  time?: number;
  sender?: {
    user_id?: number | string;
    nickname?: string;
    card?: string;
  };
  // Action response fields
  status?: string;
  retcode?: number;
  echo?: string;
  data?: Record<string, unknown>;
  msg?: string;
  wording?: string;
}

export interface OneBotNormalizedInbound {
  channelId: string;
  externalMsgId: string;
  chatType: ChatType;
  contactExternalId: string;
  contactName: string;
  senderName: string;
  msgType: MsgType;
  content: string;
  timestamp: string;
  meta: {
    selfId?: string;
    userId?: string;
    groupId?: string;
    mentionedMe: boolean;
    rawMessageType: string;
    hasMediaCq: boolean;
  };
}

const CQ_TAG_REGEX = /\[CQ:([a-z0-9_-]+)(?:,([^\]]*))?\]/gi;

function platformId(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

function mapCqMediaType(cqType: string): MsgType | null {
  switch (cqType.toLowerCase()) {
    case "image":
    case "mface":
      return "image";
    case "record":
      return "voice";
    case "file":
    case "video":
      return "file";
    case "json":
    case "xml":
    case "share":
    case "forward":
      return "card";
    default:
      return null;
  }
}

function parseCqParams(rawParams?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawParams) return out;
  for (const part of rawParams.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

/**
 * Normalizes a OneBot v11 `post_type === "message"` event into EchoRelay's inbound message format.
 * - Drops self-echoes (`user_id === self_id`).
 * - Detects `[CQ:at,qq=<self_id>]` -> `mentionedMe: true`.
 * - Normalizes media-only `[CQ:image|record|file|json]` to corresponding `msgType` with `content: ""` for L3 PolicyGate.
 */
export function parseOneBotEvent(
  event: OneBotEventPayload,
  channelId: string = "qq-onebot",
): OneBotNormalizedInbound | null {
  if (event.post_type !== "message" || (event.message_type !== "private" && event.message_type !== "group")) {
    return null;
  }

  const selfId = platformId(event.self_id);
  const userId = platformId(event.user_id);
  const externalMsgId = platformId(event.message_id);
  if (!externalMsgId || !userId) return null;

  // Drop bot/self echo events strictly
  if (selfId && userId && selfId === userId) {
    return null;
  }

  const isGroup = event.message_type === "group";
  const groupId = platformId(event.group_id);

  if (isGroup && !groupId) {
    return null;
  }

  let mentionedMe = false;
  let detectedMediaType: MsgType | null = null;
  let plainText = "";

  if (Array.isArray(event.message)) {
    const textParts: string[] = [];
    for (const seg of event.message) {
      if (!seg || typeof seg.type !== "string") continue;
      if (seg.type === "text") {
        const t = typeof seg.data?.text === "string" ? seg.data.text : "";
        if (t) textParts.push(t);
      } else if (seg.type === "at") {
        const qq = seg.data?.qq !== undefined ? String(seg.data.qq) : "";
        if (selfId && qq === selfId) {
          mentionedMe = true;
        }
      } else {
        const mapped = mapCqMediaType(seg.type);
        if (mapped && !detectedMediaType) {
          detectedMediaType = mapped;
        }
      }
    }
    plainText = textParts.join("").trim();
  } else {
    const rawStr =
      typeof event.raw_message === "string"
        ? event.raw_message
        : typeof event.message === "string"
          ? event.message
          : "";

    let match: RegExpExecArray | null;
    CQ_TAG_REGEX.lastIndex = 0;
    while ((match = CQ_TAG_REGEX.exec(rawStr)) !== null) {
      const cqType = match[1].toLowerCase();
      const params = parseCqParams(match[2]);
      if (cqType === "at" && selfId && params.qq === selfId) {
        mentionedMe = true;
      } else {
        const mapped = mapCqMediaType(cqType);
        if (mapped && !detectedMediaType) {
          detectedMediaType = mapped;
        }
      }
    }

    plainText = rawStr.replace(CQ_TAG_REGEX, "")
      .replaceAll("&#91;", "[").replaceAll("&#93;", "]").replaceAll("&amp;", "&").trim();
  }

  let msgType: MsgType = "text";
  let content = plainText;

  if (!plainText && detectedMediaType) {
    msgType = detectedMediaType;
    content = "";
  } else if (!plainText && !detectedMediaType) {
    return null;
  }

  const chatType: ChatType = isGroup ? "group" : "direct";
  const senderName =
    (typeof event.sender?.card === "string" && event.sender.card.trim()) ||
    (typeof event.sender?.nickname === "string" && event.sender.nickname.trim()) ||
    `QQ用户(${userId})`;
  const contactExternalId = isGroup ? groupId! : userId;
  const contactName = isGroup
    ? (typeof event.group_name === "string" && event.group_name.trim()) || `QQ群(${groupId})`
    : senderName;

  const rawTime = Number(event.time);
  const timestamp =
    Number.isFinite(rawTime) && rawTime > 0 && rawTime <= 8.64e15
      ? new Date(rawTime < 1e11 ? rawTime * 1000 : rawTime).toISOString()
      : new Date().toISOString();

  return {
    channelId,
    externalMsgId,
    chatType,
    contactExternalId,
    contactName,
    senderName,
    msgType,
    content,
    timestamp,
    meta: {
      selfId,
      userId,
      groupId,
      mentionedMe,
      rawMessageType: String(event.message_type ?? "private"),
      hasMediaCq: detectedMediaType !== null,
    },
  };
}

// ── OneBot v11 Reverse WS & Forward WS Client Adapter ──────────────────────────

export interface OneBotV11AdapterOptions {
  accessToken: string;
  sendTimeoutMs?: number;
  reconnectBaseMs?: number;
  delayRangeMs?: [number, number];
  maxSendsPerMinute?: number;
  onInboundMessage: (normalized: OneBotNormalizedInbound) => Promise<void>;
}

interface PendingOneBotEcho {
  socket: WebSocket;
  channelId: string;
  deadline: number;
  finish: (payload: OneBotEventPayload | null) => void;
}

interface ConnectedOneBotClient {
  channelId: string;
  socket: WebSocket;
  mode: "reverse" | "forward";
  selfId?: string;
}

interface PendingOneBotConnection {
  socket: WebSocket;
  events: OneBotEventPayload[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OneBotV11Adapter implements ChannelAdapter {
  readonly id = "onebot_v11";

  private readonly connections = new Map<string, ConnectedOneBotClient>();
  private readonly pendingEchoes = new Map<string, PendingOneBotEcho>();
  private readonly connecting = new Map<string, PendingOneBotConnection>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private readonly sendTimestampsByChannel = new Map<string, number[]>();
  private readonly sendTimeoutMs: number;
  private readonly delayRangeMs: [number, number];
  private readonly maxSendsPerMinute: number;

  constructor(
    private readonly repo: EchoRelayRepository,
    private readonly eventBus: EventBus,
    private readonly options: OneBotV11AdapterOptions,
  ) {
    this.sendTimeoutMs = options.sendTimeoutMs ?? 15_000;
    this.delayRangeMs = options.delayRangeMs ?? [800, 2200];
    this.maxSendsPerMinute = options.maxSendsPerMinute ?? 12;
  }

  private extractAccessToken(req: FastifyRequest): string | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
      const match = authHeader.match(/^(?:Bearer|Token)\s+(.+)$/i);
      if (match) {
        return match[1].trim();
      }
    }

    const query = req.query as Record<string, unknown> | undefined;
    if (query && typeof query.access_token === "string" && query.access_token.trim()) {
      return query.access_token.trim();
    }

    if (typeof req.url === "string" && req.url.includes("access_token=")) {
      try {
        const parsedUrl = new URL(req.url, "http://127.0.0.1");
        const tokenParam = parsedUrl.searchParams.get("access_token");
        if (tokenParam && tokenParam.trim()) {
          return tokenParam.trim();
        }
      } catch {
        // ignore URL parse error
      }
    }

    return null;
  }

  isConnected(channelId: string): boolean {
    const conn = this.connections.get(channelId);
    return Boolean(conn && conn.socket.readyState === WebSocket.OPEN);
  }

  private emitChannelUpdated(channel: Channel): void {
    this.eventBus.emit({
      type: "channel.updated",
      payload: maskChannelForResponse(channel),
    });
  }

  private sendApiRequest(
    channelId: string,
    socket: WebSocket,
    action: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<OneBotEventPayload | null> {
    const echo = `ob_echo_${randomUUID()}`;
    return new Promise((resolve) => {
      const finish = (payload: OneBotEventPayload | null) => {
        clearTimeout(timer);
        this.pendingEchoes.delete(echo);
        resolve(payload);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      this.pendingEchoes.set(echo, { channelId, socket, deadline: Date.now() + timeoutMs, finish });
      try {
        socket.send(JSON.stringify({ action, params, echo }), (error) => {
          if (error) finish(null);
        });
      } catch {
        finish(null);
      }
    });
  }

  private finishPending(socket: WebSocket): void {
    for (const pending of this.pendingEchoes.values()) {
      if (pending.socket === socket) pending.finish(null);
    }
  }

  private cancelForward(channelId: string): void {
    clearTimeout(this.reconnectTimers.get(channelId));
    this.reconnectTimers.delete(channelId);
    const candidate = this.connecting.get(channelId);
    if (candidate) {
      this.connecting.delete(channelId);
      this.finishPending(candidate.socket);
      candidate.socket.terminate();
    }
  }

  private scheduleReconnect(channelId: string, attempt = 0): void {
    if (this.closed || this.connections.has(channelId) || this.connecting.has(channelId) ||
        this.reconnectTimers.has(channelId)) return;
    const config = this.repo.getChannelById(channelId)?.config;
    if (config?.autoConnect !== true || config.connectionMode !== "forward" ||
        typeof config.wsUrl !== "string" || typeof config.selfId !== "string") return;
    const request = {
      wsUrl: config.wsUrl,
      selfId: config.selfId,
      accessToken: typeof config.accessToken === "string" ? config.accessToken : undefined,
    };
    // Only restore the transport. Never replay a queued message on the new socket.
    const delayMs = Math.min(60_000, Math.max(1, this.options.reconnectBaseMs ?? 2_000) * 2 ** attempt);
    if (attempt === 0) {
      this.repo.createAuditLog({
        eventType: "onebot_error", channelId, detail: { reason: "reconnect_scheduled", delayMs },
      });
    }
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(channelId);
      void this.connectForward(channelId, request).catch((err) => {
        if (this.closed || (err instanceof HttpStatusError && err.statusCode < 500)) return;
        this.scheduleReconnect(channelId, attempt + 1);
      });
    }, delayMs);
    timer.unref();
    this.reconnectTimers.set(channelId, timer);
  }

  private matchesAccount(channelId: string, selfId?: string): boolean {
    const channel = this.repo.getChannelById(channelId);
    if (!channel) return true;
    if (channel.adapterType !== "onebot_v11" || channel.platform !== "qq") return false;
    const previous = platformId(channel.config.selfId);
    if (!selfId || previous === selfId || !this.repo.channelHasContactsOrMessages(channelId)) return true;
    if (previous) return false;
    // Older reverse connections only persisted self_id in inbound message metadata.
    const observed = new Set(this.repo.listMessages({ channelId, limit: 100 })
      .filter(message => message.direction === "inbound")
      .map(message => platformId(message.rawMeta.selfId))
      .filter(Boolean));
    if (observed.size) return observed.size === 1 && observed.has(selfId);
    return !this.repo.listContacts(channelId).some(contact => contact.autoWhitelist);
  }

  private bindSocket(channelId: string, socket: WebSocket): void {
    socket.on("message", (raw: WebSocket.RawData) => {
      void this.handleRawFrame(channelId, socket, raw);
    });
    socket.on("error", () => {
      if (this.closed || this.connections.get(channelId)?.socket !== socket) return;
      this.repo.createAuditLog({ eventType: "onebot_error", channelId, detail: { reason: "socket_error" } });
    });
    socket.on("close", () => {
      this.finishPending(socket);
      const active = this.connections.get(channelId);
      if (this.closed || active?.socket !== socket) return;
      this.connections.delete(channelId);
      const channel = this.repo.updateChannelStatus(channelId, "offline");
      if (channel) this.emitChannelUpdated(channel);
      this.repo.createAuditLog({
        eventType: "onebot_disconnected", channelId, detail: { protocol: "onebot_v11", mode: active.mode },
      });
      if (active.mode === "forward") this.scheduleReconnect(channelId);
    });
  }

  private activate(conn: ConnectedOneBotClient, config: Record<string, unknown>): Channel {
    const { channelId, mode, selfId } = conn;
    const previous = this.connections.get(channelId);
    this.connections.set(channelId, conn);
    if (previous && previous.socket !== conn.socket) {
      this.finishPending(previous.socket);
      previous.socket.close(1000, "Replaced by newer OneBot connection");
    }
    const now = new Date().toISOString();
    const patch = { connectionMode: mode, autoConnect: mode === "forward", ...config, ...(selfId ? { selfId } : {}) };
    const channel = this.repo.updateChannelStatus(channelId, "online", now, patch) ??
      this.repo.upsertChannel({
        id: channelId, platform: "qq", adapterType: "onebot_v11",
        displayName: `QQ OneBot (${channelId})`, status: "online",
        privacyDomain: "personal", defaultMode: "draft", config: patch, lastHeartbeat: now,
      });
    this.repo.createAuditLog({
      eventType: "onebot_connected", channelId, detail: { protocol: "onebot_v11", mode, selfId },
    });
    this.emitChannelUpdated(channel);
    return channel;
  }

  async connectForward(
    channelId: string,
    config: OneBotConnectRequest & { handshakeTimeoutMs?: number; restore?: boolean },
  ): Promise<{ selfId: string; channel: Channel }> {
    if (this.closed || !this.matchesAccount(channelId, config.selfId?.trim())) {
      throw new HttpStatusError(409, "OneBot 通道或已绑定的登录账号不匹配。");
    }
    let address: URL;
    try {
      address = new URL(config.wsUrl.trim());
    } catch {
      throw new HttpStatusError(400, "OneBot WebSocket 地址无效。");
    }
    if (!["ws:", "wss:"].includes(address.protocol) || address.username || address.password || address.hash) {
      throw new HttpStatusError(400, "请填写 ws:// 或 wss:// 地址，凭据请使用 Access Token 栏。");
    }
    const accessToken = config.accessToken?.trim() || address.searchParams.get("access_token")?.trim() || "";
    address.searchParams.delete("access_token");
    const wsUrl = address.toString();
    this.cancelForward(channelId);
    const socket = new WebSocket(wsUrl, {
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      handshakeTimeout: config.handshakeTimeoutMs ?? 8_000,
    });
    const candidate: PendingOneBotConnection = { socket, events: [] };
    this.connecting.set(channelId, candidate);
    this.bindSocket(channelId, socket);
    try {
      await new Promise<void>((resolve, reject) => {
        const onOpen = () => { cleanup(); resolve(); };
        const onFailed = () => { cleanup(); reject(new HttpStatusError(502, "OneBot WebSocket 握手失败。")); };
        const cleanup = () => {
          socket.off("open", onOpen);
          socket.off("error", onFailed);
          socket.off("close", onFailed);
        };
        socket.once("open", onOpen);
        socket.once("error", onFailed);
        socket.once("close", onFailed);
      });
      const login = await this.sendApiRequest(
        channelId, socket, "get_login_info", {}, Math.min(3_000, this.sendTimeoutMs),
      );
      if (this.closed || this.connecting.get(channelId) !== candidate) {
        throw new HttpStatusError(409, "OneBot 连接已取消。");
      }
      const selfId = platformId(login?.data?.user_id);
      if (socket.readyState !== WebSocket.OPEN || login?.status !== "ok" || login.retcode !== 0 || !selfId) {
        throw new HttpStatusError(502, "无法通过 get_login_info 确认 OneBot 登录账号。");
      }
      if (!this.matchesAccount(channelId, selfId) || (config.selfId?.trim() && config.selfId.trim() !== selfId)) {
        throw new HttpStatusError(409, "OneBot 登录账号与原通道不一致，已停止连接以保护原有白名单。");
      }
      this.connecting.delete(channelId);
      const channel = this.activate({ channelId, socket, mode: "forward", selfId }, { wsUrl, accessToken });
      for (const event of candidate.events) {
        if (event.self_id === undefined || platformId(event.self_id) === selfId) {
          void this.handleEvent(channelId, socket, event);
        }
      }
      return { selfId, channel };
    } catch (err) {
      if (this.connecting.get(channelId) === candidate) {
        this.cancelForward(channelId);
        if (config.restore && err instanceof HttpStatusError && err.statusCode >= 500) {
          this.scheduleReconnect(channelId);
        }
      }
      throw err;
    }
  }

  disconnectForward(channelId: string): Channel | null {
    this.cancelForward(channelId);
    const active = this.connections.get(channelId);
    if (active) {
      this.connections.delete(channelId);
      this.finishPending(active.socket);
      active.socket.close(1000, "Manual disconnect");
      this.repo.createAuditLog({
        eventType: "onebot_disconnected", channelId, detail: { protocol: "onebot_v11", mode: active.mode },
      });
    }
    const updated = this.repo.updateChannelStatus(channelId, "offline", undefined, { autoConnect: false });
    if (updated) this.emitChannelUpdated(updated);
    return updated;
  }

  handleConnection(channelId: string, socket: WebSocket, req: FastifyRequest): void {
    const token = this.extractAccessToken(req);
    if (!token || token !== this.options.accessToken) {
      this.repo.createAuditLog({
        eventType: "onebot_auth_rejected", channelId, detail: { reason: "invalid_or_missing_access_token" },
      });
      socket.close(1008, "Unauthorized");
      return;
    }
    const selfId = platformId(req.headers["x-self-id"]);
    if (this.closed || !this.matchesAccount(channelId, selfId)) {
      socket.close(1008, "Channel or account mismatch");
      return;
    }
    this.cancelForward(channelId);
    this.bindSocket(channelId, socket);
    this.activate({ channelId, socket, mode: "reverse", selfId }, {});
  }

  private async handleRawFrame(channelId: string, socket: WebSocket, rawData: WebSocket.RawData): Promise<void> {
    if (this.closed) return;
    let payload: OneBotEventPayload;
    try {
      payload = JSON.parse(rawData.toString("utf8"));
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    } catch {
      return;
    }
    if (typeof payload.echo === "string") {
      const pending = this.pendingEchoes.get(payload.echo);
      if (pending?.socket === socket && pending.channelId === channelId) {
        pending.finish(Date.now() < pending.deadline ? payload : null);
      }
      return;
    }
    // A peer may send its first messages together with get_login_info's response.
    // Keep these on the candidate socket until its account has been confirmed.
    const candidate = this.connecting.get(channelId);
    if (candidate?.socket === socket && payload.post_type === "message") {
      if (candidate.events.length >= 64) socket.close(1008, "Too many events before login");
      else candidate.events.push(payload);
      return;
    }
    return this.handleEvent(channelId, socket, payload);
  }

  private async handleEvent(channelId: string, socket: WebSocket, payload: OneBotEventPayload): Promise<void> {
    const conn = this.connections.get(channelId);
    if (conn?.socket !== socket) return;
    const reportedId = platformId(payload.self_id);
    if (reportedId && conn.selfId !== reportedId) {
      if (conn.selfId || !this.matchesAccount(channelId, reportedId)) {
        socket.close(1008, "Account changed");
        return;
      }
      conn.selfId = reportedId;
      const updated = this.repo.updateChannelStatus(channelId, "online", new Date().toISOString(), { selfId: reportedId });
      if (updated) this.emitChannelUpdated(updated);
    }
    if (payload.post_type === "meta_event" && payload.meta_event_type === "heartbeat") {
      const updated = this.repo.updateChannelStatus(channelId, "online", new Date().toISOString());
      if (updated) this.emitChannelUpdated(updated);
      return;
    }
    if (!conn.selfId) return;
    const normalized = parseOneBotEvent({ ...payload, self_id: conn.selfId }, channelId);
    if (!normalized) return;
    try {
      // QQ user and group numbers can overlap. Never overwrite an existing
      // private contact's chat type, history or auto-reply permissions.
      const known = this.repo.getContactByExternalId(channelId, normalized.contactExternalId);
      if (known && known.chatType !== normalized.chatType) {
        normalized.contactExternalId = normalized.chatType + ":" + normalized.contactExternalId;
      }
      await this.options.onInboundMessage(normalized);
    } catch (err) {
      if (this.closed) return;
      this.repo.createAuditLog({
        eventType: "onebot_error", channelId,
        detail: { externalMsgId: normalized.externalMsgId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private checkAndRecordRateLimit(channelId: string): boolean {
    const now = Date.now();
    const cutoff = now - 60_000;
    const prev = this.sendTimestampsByChannel.get(channelId) ?? [];
    const recent = prev.filter((ts) => ts >= cutoff);
    if (recent.length >= this.maxSendsPerMinute) {
      this.sendTimestampsByChannel.set(channelId, recent);
      return false;
    }
    recent.push(now);
    this.sendTimestampsByChannel.set(channelId, recent);
    return true;
  }

  private computeHumanDelayMs(): number {
    const [rawMin, rawMax] = this.delayRangeMs;
    const min = Math.max(0, Math.min(rawMin, rawMax));
    const max = Math.max(min, rawMax);
    if (max === 0) return 0;
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const conn = this.connections.get(params.channel.id);
    if (!conn?.selfId || conn.socket.readyState !== WebSocket.OPEN) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "ONEBOT_OFFLINE",
        errorMessage: `OneBot v11 channel '${params.channel.id}' is currently offline`,
      };
    }

    if (!this.checkAndRecordRateLimit(params.channel.id)) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "ONEBOT_RATE_LIMITED",
        errorMessage: `OneBot v11 每分钟发送频控已达上限（${this.maxSendsPerMinute} 次/分钟），已防风控拦截`,
      };
    }

    const delayMs = this.computeHumanDelayMs();
    if (delayMs > 0) {
      await sleep(delayMs);
    }

    const activeConn = this.connections.get(params.channel.id);
    if (activeConn !== conn || activeConn.socket.readyState !== WebSocket.OPEN) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "ONEBOT_OFFLINE",
        errorMessage: `OneBot v11 channel '${params.channel.id}' disconnected before dispatch`,
      };
    }

    const cancelled = params.beforeDispatch?.();
    if (cancelled) return cancelled;
    const prefix = params.contact.chatType + ":";
    const id = params.contact.externalId.startsWith(prefix)
      ? params.contact.externalId.slice(prefix.length)
      : params.contact.externalId;
    const numericId = Number(id);
    const idValue = Number.isSafeInteger(numericId) && String(numericId) === id
      ? numericId
      : id;

    const action = params.contact.chatType === "group" ? "send_group_msg" : "send_private_msg";
    const actionParams =
      params.contact.chatType === "group"
        ? { group_id: idValue, message: params.text, auto_escape: true }
        : { user_id: idValue, message: params.text, auto_escape: true };

    const response = await this.sendApiRequest(
      params.channel.id,
      activeConn.socket,
      action,
      actionParams,
      this.sendTimeoutMs,
    );

    const messageId = platformId(response?.data?.message_id);
    if (response?.status === "ok" && response.retcode === 0 && messageId) {
      return { ok: true, externalSentId: messageId, errorCode: null, errorMessage: null };
    }
    if (response?.status === "failed" && Number.isInteger(response.retcode) && response.retcode !== 0 && !messageId) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: `ONEBOT_ERR_${response.retcode}`,
        errorMessage: response.wording || response.msg || "OneBot 明确拒绝了本次发送。",
      };
    }
    return unknownSendOutcome();
  }

  closeAll(): void {
    this.closed = true;
    for (const id of this.reconnectTimers.keys()) this.cancelForward(id);
    for (const id of this.connecting.keys()) this.cancelForward(id);
    for (const pending of this.pendingEchoes.values()) pending.finish(null);
    for (const conn of this.connections.values()) conn.socket.close(1001, "Server shutting down");
    this.connections.clear();
  }
}
