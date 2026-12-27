import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import WebSocket from "ws";
import type { Channel, ChatType, MsgType, OneBotConnectRequest } from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import type { EventBus } from "../pipeline/event-bus.js";
import { HttpStatusError } from "../pipeline/orchestrator.js";
import { maskChannelForResponse } from "../utils/masking.js";
import type { ChannelAdapter, SendMessageParams, SendMessageResult } from "./base.js";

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
  if (event.post_type !== "message") {
    return null;
  }

  const selfId = event.self_id !== undefined ? String(event.self_id) : undefined;
  const userId = event.user_id !== undefined ? String(event.user_id) : undefined;

  // Drop bot/self echo events strictly
  if (selfId && userId && selfId === userId) {
    return null;
  }

  const isGroup = event.message_type === "group";
  const groupId = event.group_id !== undefined ? String(event.group_id) : undefined;

  if (isGroup && !groupId) {
    return null;
  }
  if (!isGroup && !userId) {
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

    plainText = rawStr.replace(CQ_TAG_REGEX, "").trim();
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
    event.sender?.card?.trim() ||
    event.sender?.nickname?.trim() ||
    (userId ? `QQ用户(${userId})` : "QQ用户");
  const contactExternalId = isGroup ? groupId! : userId!;
  const contactName = isGroup
    ? event.group_name?.trim() || `QQ群(${groupId})`
    : senderName;

  const rawTime = Number(event.time);
  const timestamp =
    Number.isFinite(rawTime) && rawTime > 0
      ? new Date(rawTime < 1e11 ? rawTime * 1000 : rawTime).toISOString()
      : new Date().toISOString();

  return {
    channelId,
    externalMsgId:
      event.message_id !== undefined ? String(event.message_id) : `ob_${randomUUID().slice(0, 12)}`,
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
  delayRangeMs?: [number, number];
  maxSendsPerMinute?: number;
  onInboundMessage: (normalized: OneBotNormalizedInbound) => Promise<void>;
}

interface PendingOneBotEcho {
  echo: string;
  channelId: string;
  resolve: (payload: OneBotEventPayload) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedOneBotClient {
  channelId: string;
  socket: WebSocket;
  mode: "reverse" | "forward";
  selfId?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OneBotV11Adapter implements ChannelAdapter {
  readonly id = "onebot_v11";

  private readonly connections = new Map<string, ConnectedOneBotClient>();
  private readonly pendingEchoes = new Map<string, PendingOneBotEcho>();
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
  ): Promise<OneBotEventPayload> {
    const echo = `ob_echo_${randomUUID().slice(0, 12)}`;
    return new Promise<OneBotEventPayload>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingEchoes.delete(echo);
        resolve({
          status: "failed",
          retcode: -1,
          echo,
          wording: `Timed out waiting for OneBot v11 echo response (${timeoutMs}ms)`,
          msg: "ONEBOT_TIMEOUT",
        });
      }, timeoutMs);

      this.pendingEchoes.set(echo, {
        echo,
        channelId,
        resolve,
        timer,
      });

      socket.send(
        JSON.stringify({
          action,
          params,
          echo,
        }),
      );
    });
  }

  /**
   * Forward WS Client mode: proactively dials a OneBot v11 server (e.g. NapCat / Lagrange / go-cqhttp),
   * queries `get_login_info` to detect `self_id`, and pipes all events through the unified OneBot pipeline.
   */
  async connectForward(
    channelId: string,
    config: OneBotConnectRequest & { handshakeTimeoutMs?: number },
  ): Promise<{ selfId: string | null; channel: Channel }> {
    const wsUrl = config.wsUrl.trim();
    if (!/^wss?:\/\//i.test(wsUrl)) {
      throw new HttpStatusError(400, "OneBot WebSocket 地址必须以 ws:// 或 wss:// 开头");
    }

    const handshakeTimeoutMs = config.handshakeTimeoutMs ?? 8_000;
    const accessToken = config.accessToken?.trim() || undefined;
    const headers: Record<string, string> = accessToken
      ? { Authorization: `Bearer ${accessToken}` }
      : {};

    const socket = await new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl, {
        headers,
        handshakeTimeout: handshakeTimeoutMs,
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(
          new HttpStatusError(
            502,
            `连接 OneBot Forward WS 超时（${handshakeTimeoutMs}ms）：${wsUrl}`,
          ),
        );
      }, handshakeTimeoutMs);

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("error", onError);
        ws.off("close", onCloseBeforeOpen);
        resolve(ws);
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("close", onCloseBeforeOpen);
        reject(new HttpStatusError(502, `连接 OneBot Forward WS 失败: ${err.message}`));
      };

      const onCloseBeforeOpen = (code: number, reason: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onError);
        const reasonStr = reason.toString("utf8");
        reject(
          new HttpStatusError(
            502,
            `OneBot Forward WS 握手关闭 (code=${code}${reasonStr ? `, reason=${reasonStr}` : ""})`,
          ),
        );
      };

      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onCloseBeforeOpen);
    });

    // Replace any existing connection cleanly
    const existing = this.connections.get(channelId);
    if (existing && existing.socket !== socket) {
      try {
        existing.socket.close(1000, "Replaced by newer OneBot forward connection");
      } catch {
        // ignore
      }
    }

    const clientEntry: ConnectedOneBotClient = {
      channelId,
      socket,
      mode: "forward",
      selfId: config.selfId?.trim() || undefined,
    };
    this.connections.set(channelId, clientEntry);

    socket.on("message", (rawData: WebSocket.RawData) => {
      void this.handleRawFrame(channelId, rawData);
    });

    socket.on("close", () => {
      this.handleDisconnect(channelId, socket);
    });

    socket.on("error", (err: Error) => {
      this.repo.createAuditLog({
        eventType: "onebot_error",
        channelId,
        detail: { mode: "forward", message: err.message },
      });
    });

    // Best-effort `get_login_info` probe to auto-detect self_id
    let detectedSelfId: string | null = clientEntry.selfId ?? null;
    try {
      const loginInfoRes = await this.sendApiRequest(
        channelId,
        socket,
        "get_login_info",
        {},
        Math.min(3_000, this.sendTimeoutMs),
      );
      if (
        (loginInfoRes.status === "ok" || loginInfoRes.retcode === 0) &&
        loginInfoRes.data?.user_id !== undefined
      ) {
        detectedSelfId = String(loginInfoRes.data.user_id);
        clientEntry.selfId = detectedSelfId;
      }
    } catch {
      // Fall back cleanly to provided selfId
    }

    const now = new Date().toISOString();
    const configPatch: Record<string, unknown> = {
      connectionMode: "forward",
      wsUrl,
      ...(accessToken ? { accessToken } : {}),
      ...(detectedSelfId ? { selfId: detectedSelfId } : {}),
    };

    let channel = this.repo.getChannelById(channelId);
    if (!channel) {
      channel = this.repo.upsertChannel({
        id: channelId,
        platform: "qq",
        adapterType: "onebot_v11",
        displayName: `QQ OneBot (${channelId})`,
        status: "online",
        privacyDomain: "personal",
        defaultMode: "draft",
        config: configPatch,
        lastHeartbeat: now,
      });
    } else {
      channel = this.repo.updateChannelStatus(channelId, "online", now, configPatch) ?? channel;
    }

    this.repo.createAuditLog({
      eventType: "onebot_connected",
      channelId,
      detail: {
        protocol: "onebot_v11",
        mode: "forward",
        wsUrl,
        selfId: detectedSelfId,
      },
    });
    this.emitChannelUpdated(channel);

    return { selfId: detectedSelfId, channel };
  }

  disconnectForward(channelId: string): Channel | null {
    const existing = this.connections.get(channelId);
    if (existing) {
      this.handleDisconnect(channelId, existing.socket);
      try {
        existing.socket.close(1000, "Manual disconnect");
      } catch {
        // ignore
      }
      return this.repo.getChannelById(channelId);
    }

    const updated = this.repo.updateChannelStatus(channelId, "offline");
    if (updated) {
      this.emitChannelUpdated(updated);
    }
    return updated;
  }

  handleConnection(channelId: string, socket: WebSocket, req: FastifyRequest): void {
    const token = this.extractAccessToken(req);
    if (!token || token !== this.options.accessToken) {
      this.repo.createAuditLog({
        eventType: "onebot_auth_rejected",
        channelId,
        detail: { reason: "invalid_or_missing_access_token" },
      });
      socket.close(1008, "Unauthorized");
      return;
    }

    const existing = this.connections.get(channelId);
    if (existing && existing.socket !== socket) {
      try {
        existing.socket.close(1000, "Replaced by newer OneBot connection");
      } catch {
        // ignore
      }
    }

    this.connections.set(channelId, { channelId, socket, mode: "reverse" });

    const now = new Date().toISOString();
    let channel = this.repo.getChannelById(channelId);
    if (!channel) {
      channel = this.repo.upsertChannel({
        id: channelId,
        platform: "qq",
        adapterType: "onebot_v11",
        displayName: `QQ OneBot (${channelId})`,
        status: "online",
        privacyDomain: "personal",
        defaultMode: "draft",
        lastHeartbeat: now,
      });
    } else {
      channel = this.repo.updateChannelStatus(channelId, "online", now) ?? channel;
    }

    this.repo.createAuditLog({
      eventType: "onebot_connected",
      channelId,
      detail: { protocol: "onebot_v11", mode: "reverse" },
    });
    this.emitChannelUpdated(channel);

    socket.on("message", (rawData: WebSocket.RawData) => {
      void this.handleRawFrame(channelId, rawData);
    });

    socket.on("close", () => {
      this.handleDisconnect(channelId, socket);
    });

    socket.on("error", (err: Error) => {
      this.repo.createAuditLog({
        eventType: "onebot_error",
        channelId,
        detail: { mode: "reverse", message: err.message },
      });
    });
  }

  private async handleRawFrame(channelId: string, rawData: WebSocket.RawData): Promise<void> {
    let payload: OneBotEventPayload;
    try {
      const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
      payload = JSON.parse(text) as OneBotEventPayload;
    } catch {
      return;
    }

    // 1. Correlated action API response (`echo` present)
    if (typeof payload.echo === "string" && this.pendingEchoes.has(payload.echo)) {
      const pending = this.pendingEchoes.get(payload.echo)!;
      clearTimeout(pending.timer);
      this.pendingEchoes.delete(payload.echo);
      pending.resolve(payload);
      return;
    }

    // 2. Heartbeat meta event
    if (payload.post_type === "meta_event" && payload.meta_event_type === "heartbeat") {
      const updated = this.repo.updateChannelStatus(channelId, "online", new Date().toISOString());
      if (updated) {
        this.emitChannelUpdated(updated);
      }
      return;
    }

    // 3. Inbound message event (default self_id from forward handshake if frame omitted it)
    const conn = this.connections.get(channelId);
    const enrichedPayload =
      payload.self_id === undefined && conn?.selfId
        ? { ...payload, self_id: conn.selfId }
        : payload;

    const normalized = parseOneBotEvent(enrichedPayload, channelId);
    if (!normalized) {
      return;
    }

    try {
      await this.options.onInboundMessage(normalized);
    } catch (err) {
      this.repo.createAuditLog({
        eventType: "onebot_error",
        channelId,
        detail: {
          externalMsgId: normalized.externalMsgId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private handleDisconnect(channelId: string, socket: WebSocket): void {
    const active = this.connections.get(channelId);
    if (!active || active.socket !== socket) {
      return;
    }

    this.connections.delete(channelId);

    for (const [echo, pending] of this.pendingEchoes.entries()) {
      if (pending.channelId === channelId) {
        clearTimeout(pending.timer);
        this.pendingEchoes.delete(echo);
        pending.resolve({
          status: "failed",
          retcode: -2,
          echo,
          msg: "ONEBOT_DISCONNECTED",
          wording: "OneBot v11 connection closed while waiting for action response",
        });
      }
    }

    const updated = this.repo.updateChannelStatus(channelId, "offline");
    if (updated) {
      this.emitChannelUpdated(updated);
    }

    this.repo.createAuditLog({
      eventType: "onebot_disconnected",
      channelId,
      detail: { protocol: "onebot_v11", mode: active.mode },
    });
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
    if (!conn || conn.socket.readyState !== WebSocket.OPEN) {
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
    if (!activeConn || activeConn.socket.readyState !== WebSocket.OPEN) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "ONEBOT_OFFLINE",
        errorMessage: `OneBot v11 channel '${params.channel.id}' disconnected before dispatch`,
      };
    }

    const numericId = Number(params.contact.externalId);
    const idValue = Number.isSafeInteger(numericId) && String(numericId) === params.contact.externalId
      ? numericId
      : params.contact.externalId;

    const action = params.contact.chatType === "group" ? "send_group_msg" : "send_private_msg";
    const actionParams =
      params.contact.chatType === "group"
        ? { group_id: idValue, message: params.text }
        : { user_id: idValue, message: params.text };

    const response = await this.sendApiRequest(
      params.channel.id,
      activeConn.socket,
      action,
      actionParams,
      this.sendTimeoutMs,
    );

    if (response.status === "ok" || response.retcode === 0) {
      const msgId = response.data?.message_id;
      return {
        ok: true,
        externalSentId:
          msgId !== undefined ? String(msgId) : `ob_sent_${randomUUID().slice(0, 12)}`,
        errorCode: null,
        errorMessage: null,
      };
    }

    if (response.msg === "ONEBOT_TIMEOUT" || response.msg === "ONEBOT_DISCONNECTED" || response.msg === "SERVER_SHUTDOWN") {
      return {
        ok: false,
        externalSentId: null,
        errorCode: response.msg,
        errorMessage: response.wording || response.msg,
      };
    }

    return {
      ok: false,
      externalSentId: null,
      errorCode: `ONEBOT_ERR_${response.retcode ?? "FAILED"}`,
      errorMessage:
        response.wording || response.msg || `OneBot action failed (${response.status ?? "error"})`,
    };
  }

  closeAll(): void {
    for (const [echo, pending] of this.pendingEchoes.entries()) {
      clearTimeout(pending.timer);
      this.pendingEchoes.delete(echo);
      pending.resolve({
        status: "failed",
        retcode: -3,
        echo,
        msg: "SERVER_SHUTDOWN",
        wording: "Server is shutting down",
      });
    }

    for (const conn of this.connections.values()) {
      try {
        conn.socket.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }
}
