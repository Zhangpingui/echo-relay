import { createHash, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type WebSocket from "ws";
import {
  AxHealthSchema,
  type AxHealth,
  BridgeInboundFrameSchema,
  axRequestMaterial,
  type BridgeContactsSnapshotFrame,
  type BridgeDeliveryReceiptFrame,
  type BridgeMessageReceivedFrame,
  type BridgeWeComReviewResultFrame,
  type ServerAckFrame,
  type ServerContactsListFrame,
  type ServerMessageSendFrame,
  type ServerWeComReviewFrame,
  type WeComReviewRequest,
} from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import type { EventBus } from "../pipeline/event-bus.js";
import { maskChannelForResponse } from "../utils/masking.js";
import { axApprovalHolds } from "./ax-approval.js";
import {
  unknownSendOutcome,
  type ChannelAdapter,
  type SendMessageParams,
  type SendMessageResult,
} from "./base.js";

export interface BridgeGatewayOptions {
  bridgeToken: string;
  sendTimeoutMs?: number;
  onAxInterruption?: () => void;
  onInboundMessage: (channelId: string, frame: BridgeMessageReceivedFrame) => Promise<void>;
}

interface PendingCommand {
  commandId: string;
  channelId: string;
  socket: WebSocket;
  key: string;
  mode: SendMessageParams["mode"];
  digest?: string;
  deadline: number;
  resolve: (result: SendMessageResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

// Never forward native error strings to the UI, audit log or persistent status.
const nativeRefusals = new Map([
  ["AX_CHECK_DRAFT", "已停止操作，请在企微查看输入框中的草稿。"],
  ["AX_GUARD_REQUIRED", "企微连接或发送凭据失效，未执行发送。"],
  ["AX_RECHECK_FAILED", "来信或用户操作状态无法复核，未执行发送。"],
  ["AX_INTENT_CONFLICT", "发送内容与此前请求不一致，操作已停止。"],
  ["AX_ALREADY_ATTEMPTED", "已尝试回复该来信，请在企微核对。"],
  ["AX_EXPIRED", "发送请求已过期，未执行发送。"],
  ["AX_READ_ONLY", "企微桥处于只读或试运行模式，未发送。"],
  ["AMBIGUOUS_TARGET", "企微联系人身份无法确认，未执行发送。"],
]);

const reviewErrors = new Map([
  ["BRIDGE_OFFLINE", "企微本机桥未连接，请确认连接后重试。"],
  ["BRIDGE_DISCONNECTED", "企微本机桥连接已变更，请刷新后核对。"],
  ["BRIDGE_TIMEOUT", "企微本机桥未及时返回结果，请刷新并核对收件箱。"],
  ["SERVER_SHUTDOWN", "服务已停止，请重新连接后核对。"],
  ["AX_GUARD_REQUIRED", "企微本机桥尚未完成安全握手。"],
  ["AX_REVIEW_STALE", "缺口记录已变化或已确认，请刷新后核对。"],
  ["AX_REVIEW_EXISTS", "当前会话已有记录或待处理消息，请查看收件箱。"],
  ["AX_REVIEW_UNAVAILABLE", "请在企微中选中已绑定的唯一单聊，并确认最后一条是可读取的来信。"],
  ["AX_UNAVAILABLE", "企微会话复核失败，请刷新后重试。"],
]);

function reviewFailure(code?: string | null) {
  const errorCode = code && reviewErrors.has(code) ? code : "AX_UNAVAILABLE";
  return { ok: false as const, errorCode, error: reviewErrors.get(errorCode)! };
}

type ReviewResult = { ok: true } | ReturnType<typeof reviewFailure>;

interface PendingReview {
  socket: WebSocket;
  request: ServerWeComReviewFrame["request"];
  deadline: number;
  resolve: (result: ReviewResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface LiveWeComBinding {
  externalId: string;
  displayName: string;
  disambiguationHint: string;
  chatType: "direct" | "group";
  selected: boolean;
  unreadCount: number;
}

export interface LiveWeComContactsResult {
  ok: boolean;
  bridgeOnline: boolean;
  bridgeDryRun: boolean;
  contacts: LiveWeComBinding[];
  conflictCount: number;
  errorCode: string | null;
}

interface PendingContactList {
  commandId: string;
  socket: WebSocket;
  deadline: number;
  bridgeDryRun: boolean;
  resolve: (result: LiveWeComContactsResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedBridge {
  channelId: string;
  socket: WebSocket;
  bridgeName: string | null;
  handshakeAt?: number;
  capabilities: Record<string, unknown>;
  // Generic v1 IDs must be attested by inbound traffic on this connection.
  genericTargets: Map<string, string>;
  // Live ax2_* bindings attested by the current authenticated ax_guard bridge socket.
  liveBindings: Map<string, LiveWeComBinding>;
  bindingRevision?: string;
  // The bridge can acknowledge durable capture before the first event arrives.
  awaitingReviewInput: Set<string>;
  continuityAware?: boolean;
  axHealth?: { value: AxHealth; receivedAt: number };
}

export class BridgeGateway implements ChannelAdapter {
  readonly id = "external_bridge";

  private readonly connections = new Map<string, ConnectedBridge>();
  private readonly handshakes = new Map<WebSocket, ConnectedBridge>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly pendingContactLists = new Map<string, PendingContactList>();
  private readonly pendingReviews = new Map<string, PendingReview>();
  private readonly sendTimeoutMs: number;

  constructor(
    private readonly repo: EchoRelayRepository,
    private readonly eventBus: EventBus,
    private readonly options: BridgeGatewayOptions,
  ) {
    this.sendTimeoutMs = options.sendTimeoutMs ?? 15_000;
  }

  private extractBearerToken(req: FastifyRequest): string | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match) {
        return match[1].trim();
      }
    }
    return null;
  }

  private sendFrame(
    socket: WebSocket,
    frame: ServerAckFrame | ServerMessageSendFrame | ServerContactsListFrame | ServerWeComReviewFrame,
  ): void {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify(frame));
    }
  }

  isConnected(channelId: string): boolean {
    const conn = this.connections.get(channelId);
    return Boolean(conn?.bridgeName && conn.socket.readyState === 1);
  }

  getAxHealth(): AxHealth | null {
    const conn = this.connections.get("wecom-local");
    const health = conn?.axHealth;
    if (!health || conn?.socket.readyState !== 1 || Date.now() - health.receivedAt > 60_000) return null;
    return health.value;
  }

  hasAxGuard(): boolean {
    const conn = this.connections.get("wecom-local");
    return conn?.socket.readyState === 1 && conn.capabilities.ax_guard === true;
  }

  requiresFreshWeComBinding(): boolean {
    return this.connections.get("wecom-local")?.continuityAware === true;
  }

  getVerifiedLiveBinding(
    externalId: string,
    snapshot?: LiveWeComContactsResult | null,
  ): LiveWeComBinding | null {
    const conn = this.connections.get("wecom-local");
    if (!conn || !conn.bridgeName || conn.socket.readyState !== 1 || conn.capabilities.ax_guard !== true) {
      return null;
    }
    const health = this.getAxHealth();
    const state = health?.continuity;
    if (
      (conn.continuityAware && !state) || health?.ownerMode === "conflict" ||
      health?.status === "sidebar_unavailable" || state?.phase === "paused" ||
      (state?.phase === "blocked" && state.reason !== "not_at_bottom")
    ) return null;
    const live = conn.liveBindings.get(externalId);
    if (!live) return null;
    if (snapshot) {
      const nameKey = (name: string) => name.trim().normalize("NFC").toLowerCase();
      const matches = snapshot.contacts.filter(
        (c) => c.externalId === externalId || nameKey(c.displayName) === nameKey(live.displayName),
      );
      // Only the same verified object in the active socket's snapshot counts.
      if (!snapshot.ok || matches.length !== 1 || matches[0] !== live) return null;
    }
    return live;
  }

  // Readiness is scoped to this exact action revision, including in the
  // presence of unrelated gaps. No message, contact name or token is returned.
  async checkWeComApproval(actionId: string) {
    const conn = this.connections.get("wecom-local");
    if (conn?.capabilities.ax_approval_check !== true) return undefined;
    const action = this.repo.getPendingActionById(actionId, false);
    const denied = { actionId, updatedAt: action?.updatedAt ?? "", ready: false };
    const trigger = action?.triggerExternalMsgId;
    const available = () => {
      const health = this.getAxHealth();
      const phase = health?.continuity?.phase;
      return (
        this.connections.get("wecom-local") === conn &&
        this.hasAxGuard() &&
        conn.capabilities.dry_run === false &&
        conn.capabilities.send_text === true &&
        !!phase &&
        phase !== "blocked" &&
        phase !== "paused" &&
        health?.ownerMode !== "conflict"
      );
    };
    if (
      !available() ||
      action?.channelId !== "wecom-local" ||
      !["buffering", "pending"].includes(action.status) ||
      !trigger
    )
      return denied;
    const contact = this.repo.getContactById(action.contactId);
    const externalId = contact?.externalId;
    if (
      !contact ||
      !externalId?.startsWith("ax2_") ||
      !trigger.startsWith("axm_" + externalId.slice(4) + "_") ||
      this.repo.isRetiredWeComBinding(contact.id) ||
      this.repo.hasDispatchClaim(contact.id, trigger)
    )
      return denied;
    const result = await this.sendReview(conn, { kind: "check_approval", externalId, trigger });
    const current = this.repo.getPendingActionById(actionId, false);
    if (
      !result.ok ||
      !available() ||
      current?.updatedAt !== action.updatedAt ||
      current.status !== action.status ||
      current.triggerExternalMsgId !== trigger ||
      this.repo.hasDispatchClaim(contact.id, trigger) ||
      this.repo.isRetiredWeComBinding(contact.id)
    )
      return denied;
    return { ...denied, ready: true };
  }

  async reviewWeCom(request: WeComReviewRequest): Promise<ReviewResult> {
    const conn = this.connections.get("wecom-local");
    if (!conn?.bridgeName || conn.socket.readyState !== 1) return reviewFailure("BRIDGE_OFFLINE");
    if (conn.capabilities.ax_guard !== true) return reviewFailure("AX_GUARD_REQUIRED");
    if (request.kind === "acknowledge") {
      const alerts = this.getAxHealth()?.continuity;
      if (!alerts?.unresolved || alerts.reviewId !== request.reviewId)
        return reviewFailure("AX_REVIEW_STALE");
    } else {
      const snapshot = await this.listWeComLiveContacts(true);
      if (conn !== this.connections.get("wecom-local") || conn.socket.readyState !== 1) {
        return reviewFailure("BRIDGE_DISCONNECTED");
      }
      if (!snapshot.ok) return reviewFailure(snapshot.errorCode);
      const live = this.getVerifiedLiveBinding(request.externalId, snapshot);
      const contact = this.repo.getContactByExternalId("wecom-local", request.externalId);
      if (
        !live?.selected ||
        live.chatType !== "direct" ||
        snapshot.contacts.filter((c) => c.selected).length !== 1 ||
        !contact ||
        contact.chatType !== "direct" ||
        !this.repo.isCurrentWeComBinding(contact.id) ||
        live.displayName !== contact.displayName ||
        live.disambiguationHint !== contact.disambiguationHint
      )
        return reviewFailure("AX_REVIEW_UNAVAILABLE");
      if (conn.awaitingReviewInput.has(request.externalId) || this.repo.contactHasMessages(contact.id)) {
        return reviewFailure("AX_REVIEW_EXISTS");
      }
      conn.awaitingReviewInput.add(request.externalId);
    }
    return this.sendReview(conn, request);
  }

  private sendReview(
    conn: ConnectedBridge,
    request: ServerWeComReviewFrame["request"],
  ): Promise<ReviewResult> {
    const commandId = `review_${randomUUID()}`;
    const timeout =
      request.kind === "check_approval" ? Math.min(2000, this.sendTimeoutMs) : this.sendTimeoutMs;
    return new Promise<ReviewResult>((resolve) => {
      const timer = setTimeout(() => this.finishReview(commandId, reviewFailure("BRIDGE_TIMEOUT")), timeout);
      this.pendingReviews.set(commandId, {
        socket: conn.socket,
        request,
        deadline: Date.now() + timeout,
        resolve,
        timer,
      });
      try {
        this.sendFrame(conn.socket, { type: "wecom.review", command_id: commandId, request });
      } catch {
        this.finishReview(commandId, reviewFailure("BRIDGE_DISCONNECTED"));
      }
    });
  }

  private finishReview(id: string, result: ReviewResult): void {
    const pending = this.pendingReviews.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingReviews.delete(id);
    if (!result.ok && pending.request.kind === "latest") {
      const current = this.connections.get("wecom-local");
      if (current?.socket === pending.socket) current.awaitingReviewInput.delete(pending.request.externalId);
    }
    pending.resolve(result);
  }

  private handleReviewResult(frame: BridgeWeComReviewResultFrame, conn: ConnectedBridge): boolean {
    const pending = this.pendingReviews.get(frame.command_id);
    if (
      !pending ||
      conn.channelId !== "wecom-local" ||
      conn.capabilities.ax_guard !== true ||
      pending.socket !== conn.socket ||
      conn.socket.readyState !== 1 ||
      Date.now() >= pending.deadline ||
      (frame.ok && frame.error_code != null)
    )
      return false;
    this.finishReview(frame.command_id, frame.ok ? { ok: true } : reviewFailure(frame.error_code));
    return true;
  }

  async listWeComLiveContacts(refresh = true): Promise<LiveWeComContactsResult> {
    const conn = this.connections.get("wecom-local");
    if (!conn || !conn.bridgeName || conn.socket.readyState !== 1) {
      return {
        ok: false,
        bridgeOnline: false,
        bridgeDryRun: true,
        contacts: [],
        conflictCount: 0,
        errorCode: "BRIDGE_OFFLINE",
      };
    }
    const bridgeDryRun = conn.capabilities.dry_run !== false || conn.capabilities.send_text !== true;
    if (conn.capabilities.ax_guard !== true) {
      return {
        ok: false,
        bridgeOnline: true,
        bridgeDryRun,
        contacts: [],
        conflictCount: 0,
        errorCode: "AX_GUARD_REQUIRED",
      };
    }

    const commandId = `clist_${randomUUID()}`;
    const timeoutMs = Math.min(this.sendTimeoutMs, 10_000);
    const frame: ServerContactsListFrame = {
      type: "contacts.list",
      command_id: commandId,
      refresh,
    };

    return new Promise<LiveWeComContactsResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingContactLists.delete(commandId);
        conn.liveBindings.clear();
        resolve({
          ok: false,
          bridgeOnline: true,
          bridgeDryRun,
          contacts: [],
          conflictCount: 0,
          errorCode: "BRIDGE_TIMEOUT",
        });
      }, timeoutMs);

      this.pendingContactLists.set(commandId, {
        commandId,
        socket: conn.socket,
        deadline: Date.now() + timeoutMs,
        bridgeDryRun,
        resolve,
        timer,
      });

      try {
        this.sendFrame(conn.socket, frame);
      } catch {
        clearTimeout(timer);
        this.pendingContactLists.delete(commandId);
        conn.liveBindings.clear();
        resolve({
          ok: false,
          bridgeOnline: false,
          bridgeDryRun,
          contacts: [],
          conflictCount: 0,
          errorCode: "BRIDGE_DISCONNECTED",
        });
      }
    });
  }

  handleConnection(channelId: string, socket: WebSocket, req: FastifyRequest): void {
    const token = this.extractBearerToken(req);
    if (!token || token !== this.options.bridgeToken) {
      this.repo.createAuditLog({
        eventType: "bridge_auth_rejected",
        channelId,
        detail: { reason: "invalid_or_missing_bearer_token" },
      });
      socket.close(1008, "Unauthorized");
      return;
    }

    const registered = this.repo.getChannelById(channelId);
    if (registered && registered.adapterType !== "external_bridge") {
      socket.close(1008, "Channel belongs to a different adapter");
      return;
    }

    // Leave the active bridge and its outstanding receipts intact until the
    // new peer has actually completed a compatible protocol handshake.
    const conn: ConnectedBridge = {
      channelId,
      socket,
      bridgeName: null,
      capabilities: {},
      genericTargets: new Map(),
      liveBindings: new Map(),
      awaitingReviewInput: new Set(),
    };
    this.handshakes.set(socket, conn);
    const helloTimeout = setTimeout(() => {
      if (this.handshakes.delete(socket)) socket.close(1008, "Bridge handshake timeout");
    }, 10_000);
    helloTimeout.unref();

    socket.on("message", (rawData: WebSocket.RawData) => {
      void this.handleRawMessage(channelId, socket, rawData);
    });

    socket.on("close", () => {
      clearTimeout(helloTimeout);
      this.handshakes.delete(socket);
      this.handleDisconnect(channelId, socket);
    });

    socket.on("error", (err: Error) => {
      if (!this.handshakes.has(socket) && this.connections.get(channelId)?.socket !== socket) return;
      this.repo.createAuditLog({
        eventType: "bridge_error",
        channelId,
        detail: { message: err.message },
      });
    });
  }

  private async handleRawMessage(
    channelId: string,
    socket: WebSocket,
    rawData: WebSocket.RawData,
  ): Promise<void> {
    const current = this.handshakes.get(socket) ?? this.connections.get(channelId);
    if (!current || current.socket !== socket) return;
    let parsedJson: unknown;
    try {
      const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
      parsedJson = JSON.parse(text);
    } catch {
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: "unknown",
        ok: false,
        message: "Invalid JSON payload",
      });
      return;
    }

    const parsed = BridgeInboundFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: "invalid_frame",
        ok: false,
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
      return;
    }

    const frame = parsed.data;
    const now = new Date().toISOString();

    if (frame.type === "bridge.hello") {
      // Freeze capabilities for the life of this socket.
      if (current.bridgeName !== null) {
        socket.close(1008, "Duplicate handshake");
        return;
      }
      let channel = this.repo.getChannelById(channelId);
      if (channel && (channel.adapterType !== "external_bridge" || channel.platform !== frame.platform)) {
        socket.close(1008, "Channel platform mismatch");
        return;
      }
      if (channelId !== "wecom-local" || frame.platform !== "wecom") {
        delete frame.capabilities.ax_guard;
      }
      this.handshakes.delete(socket);
      current.bridgeName = frame.bridge_name;
      current.handshakeAt = Date.now();
      current.capabilities = frame.capabilities;
      const previous = this.connections.get(channelId);
      this.connections.set(channelId, current);
      if (previous && previous.socket !== socket) {
        this.failPending(previous.socket);
        this.retireObservation(previous);
        previous.socket.close(1000, "Replaced by newer bridge connection");
      }

      if (!channel) {
        channel = this.repo.upsertChannel({
          id: channelId,
          platform: frame.platform,
          adapterType: "external_bridge",
          displayName: frame.bridge_name,
          status: "online",
          privacyDomain: "work",
          defaultMode: "draft",
          config: {
            bridgeName: frame.bridge_name,
            protocolVersion: frame.protocol_version,
            capabilities: frame.capabilities,
          },
          lastHeartbeat: now,
        });
      } else {
        channel =
          this.repo.updateChannelStatus(channelId, "online", now, {
            bridgeName: frame.bridge_name,
            protocolVersion: frame.protocol_version,
            capabilities: frame.capabilities,
          }) ?? channel;
      }

      this.repo.createAuditLog({
        eventType: "bridge_connected",
        channelId,
        detail: {
          bridgeName: frame.bridge_name,
          platform: frame.platform,
          capabilities: frame.capabilities,
        },
      });

      this.eventBus.emit({ type: "channel.updated", payload: maskChannelForResponse(channel) });
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: "bridge.hello",
        ok: true,
        ...(frame.capabilities.ax_guard ? { ax_guard: true } : {}),
        message: "Bridge handshake accepted",
      });
      return;
    }

    if (current.bridgeName === null) {
      socket.close(1008, "Handshake required");
      return;
    }

    if (frame.type === "bridge.heartbeat") {
      if (current.capabilities.ax_guard === true) {
        const previous = current.axHealth?.value.continuity;
        const previousPhase = previous?.phase;
        const parsedHealth = AxHealthSchema.safeParse(frame.stats?.ax_health);
        // Never downgrade to cache-only binding if this socket subsequently
        // omits its health, reports malformed data or goes stale.
        if (parsedHealth.success && parsedHealth.data.continuity) current.continuityAware = true;
        current.axHealth = parsedHealth.success
          ? { value: parsedHealth.data, receivedAt: Date.now() }
          : undefined;
        const observation = current.axHealth?.value.continuity;
        const phase = observation?.phase;
        // The anonymous revision travels on this socket only. Never include
        // it in public health, event payloads, logs or persistent config.
        const revision = frame.stats?.ax_bindings_revision;
        let bindingsChanged = false;
        if (
          observation && phase !== "paused" &&
          typeof revision === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(revision)
        ) {
          bindingsChanged = current.bindingRevision !== undefined && current.bindingRevision !== revision;
          current.bindingRevision = revision;
        }
        if (
          (previousPhase !== phase && (phase === "paused" || phase === "blocked")) ||
          parsedHealth.data?.ownerMode === "conflict"
        ) {
          this.options.onAxInterruption?.();
        }
        if (
          !current.axHealth ||
          bindingsChanged ||
          phase === "paused" ||
          parsedHealth.data?.status === "sidebar_unavailable" ||
          parsedHealth.data?.status === "identity_conflict" ||
          parsedHealth.data?.ownerMode === "conflict"
        ) {
          current.liveBindings.clear();
        }
        // Invalidate the display, never grant send permission. A new sample
        // timestamp alone must not trigger another diagnostics round trip.
        if (
          channelId === "wecom-local" &&
          (bindingsChanged ||
            previousPhase !== phase ||
            previous?.reason !== observation?.reason ||
            !!previous?.passiveVerifiedAt !== !!observation?.passiveVerifiedAt)
        ) {
          // This one hold still permits a live roster. Publish no native
          // identifiers, counts, permissions or message context.
          const payload = phase === "blocked" && observation?.reason === "not_at_bottom"
            ? { phase, reason: observation.reason }
            : { phase: phase ?? null };
          this.eventBus.emit({
            type: "wecom.observation.changed",
            payload: bindingsChanged ? { ...payload, bindingsChanged: true } : payload,
          });
        }
      }
      const channel = this.repo.updateChannelStatus(channelId, "online", frame.ts || now);
      if (channel) {
        this.eventBus.emit({ type: "channel.updated", payload: maskChannelForResponse(channel) });
      }
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: "bridge.heartbeat",
        ok: true,
      });
      return;
    }

    if (frame.type === "message.received") {
      const native = frame.meta.source === "wecom_native_ax";
      const guarded = current.capabilities.ax_guard === true;
      const bound = channelId === "wecom-local" && frame.contact.external_id.trim().startsWith("ax2_");
      const reserved = channelId === "wecom-local" && frame.external_msg_id.trim().startsWith("axm_");
      if (native || guarded || bound || reserved) {
        const direction = (parsedJson as Record<string, unknown>).direction;
        const prefix = "axm_" + frame.contact.external_id.slice(4) + "_";
        if (
          !native ||
          !guarded ||
          !bound ||
          !direction ||
          !reserved ||
          !/^ax2_[a-zA-Z0-9_-]+$/.test(frame.contact.external_id) ||
          !frame.external_msg_id.startsWith(prefix) ||
          !/^[1-9][0-9]*$/.test(frame.external_msg_id.slice(prefix.length)) ||
          frame.event_id !== "evt_" + frame.external_msg_id
        ) {
          this.sendFrame(socket, {
            type: "server.ack",
            ref_id: frame.event_id,
            ok: false,
            message: "AX_GUARD_REQUIRED",
          });
          return;
        }
        // Never persist or publish helper-local identity and tail evidence.
        const reviewing = current.awaitingReviewInput.has(frame.contact.external_id);
        // Native AX and this server run on the same machine. The bridge stamps
        // capture time before committing to its outbox, not when retransmitting.
        const capturedAt = Date.parse(frame.timestamp);
        const backlog =
          !Number.isFinite(capturedAt) ||
          current.handshakeAt === undefined ||
          capturedAt < current.handshakeAt ||
          capturedAt > Date.now();
        frame.meta = {
          source: "wecom_native_ax",
          // The sole extra attribute can only restrict automatic delivery.
          ...(backlog ||
          reviewing ||
          frame.meta.wecom_recovered === true ||
          current.axHealth?.value.continuity?.phase === "blocked" ||
          current.axHealth?.value.continuity?.phase === "paused"
            ? { wecom_recovered: true }
            : {}),
        };
      }
      try {
        if (channelId === "wecom-local") {
          const existing = this.repo.getMessageByExternalId(channelId, frame.external_msg_id);
          const contact = this.repo.getContactByExternalId(channelId, frame.contact.external_id);
          if (
            existing &&
            (existing.contactId !== contact?.id ||
              existing.direction !== frame.direction ||
              (frame.direction === "inbound" &&
                (existing.content !== frame.content ||
                  existing.msgType !== frame.msg_type ||
                  existing.senderName !== frame.sender_name)))
          ) {
            throw new Error("BRIDGE_EVENT_CONFLICT");
          }
          if (
            !guarded &&
            (frame.contact.external_id.trim() === frame.contact.display_name.trim() ||
              (contact && this.repo.isLegacyAxHistory(contact.id)))
          ) {
            throw new Error("AX_GUARD_REQUIRED");
          }
        }
        await this.options.onInboundMessage(channelId, frame);
        if (guarded && frame.direction === "inbound")
          current.awaitingReviewInput.delete(frame.contact.external_id);
        if (channelId === "wecom-local" && !guarded) {
          current.genericTargets.set(
            frame.contact.external_id,
            JSON.stringify([
              frame.contact.display_name,
              frame.contact.disambiguation_hint,
              frame.direction === "inbound" ? frame.external_msg_id : null,
            ]),
          );
        }
        this.sendFrame(socket, {
          type: "server.ack",
          ref_id: frame.event_id,
          ok: true,
        });
      } catch (err) {
        const message =
          channelId === "wecom-local"
            ? "WECOM_INGEST_REJECTED"
            : err instanceof Error
              ? err.message
              : String(err);
        this.repo.createAuditLog({
          eventType: "bridge_error",
          channelId,
          detail: { eventId: frame.event_id, error: message },
        });
        this.sendFrame(socket, {
          type: "server.ack",
          ref_id: frame.event_id,
          ok: false,
          message,
        });
      }
      return;
    }

    if (frame.type === "wecom.review.result") {
      const accepted = this.handleReviewResult(frame, current);
      this.sendFrame(socket, { type: "server.ack", ref_id: frame.command_id, ok: accepted });
      return;
    }

    if (frame.type === "contacts.snapshot") {
      const accepted = this.handleContactsSnapshot(frame, channelId, socket, current);
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: frame.command_id,
        ok: accepted,
      });
      return;
    }

    if (frame.type === "delivery.receipt") {
      const accepted = this.handleDeliveryReceipt(frame, channelId, socket);
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: frame.command_id,
        ok: accepted,
      });
    }
  }

  private handleDeliveryReceipt(
    receipt: BridgeDeliveryReceiptFrame,
    channelId: string,
    socket: WebSocket,
  ): boolean {
    const pending = this.pendingCommands.get(receipt.command_id);
    if (
      !pending ||
      pending.channelId !== channelId ||
      pending.socket !== socket ||
      pending.key !== receipt.idempotency_key ||
      Date.now() >= pending.deadline
    )
      return false;
    if (pending.digest && pending.digest !== receipt.request_digest) return false;
    const hold = pending.digest && receipt.error_code ? axApprovalHolds.get(receipt.error_code) : undefined;
    // A contradictory, authenticated report ends this attempt. A second receipt
    // for the same command must never convert it into a safe-to-retry refusal.
    if (hold) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(receipt.command_id);
      if (
        receipt.ok !== false ||
        receipt.external_sent_id !== null ||
        receipt.delivery_state !== "not_attempted" ||
        (hold.manualOnly && pending.mode !== "human_approved")
      ) {
        pending.resolve(unknownSendOutcome());
        return false;
      }
      pending.resolve({
        ok: false,
        externalSentId: null,
        errorCode: receipt.error_code,
        errorMessage: hold.message,
        verifiedAxNotAttempted: true,
      });
      return true;
    }
    // Legacy v1 peers may omit delivery_state. A supplied state must agree with the receipt.
    if (receipt.ok) {
      if (
        ((pending.digest || receipt.delivery_state) && receipt.delivery_state !== "local_visible") ||
        !receipt.external_sent_id?.trim() ||
        receipt.error_code !== null ||
        receipt.error_message !== null
      )
        return false;
    } else if (
      (pending.digest && !receipt.delivery_state) ||
      receipt.delivery_state === "local_visible" ||
      receipt.external_sent_id !== null ||
      !receipt.error_code?.trim()
    ) {
      return false;
    }

    clearTimeout(pending.timer);
    this.pendingCommands.delete(receipt.command_id);
    if (pending.digest && !receipt.ok) {
      const code = receipt.error_code!;
      const description = nativeRefusals.get(code);
      pending.resolve(
        receipt.delivery_state === "unknown" || !description
          ? unknownSendOutcome()
          : {
              ok: false,
              externalSentId: null,
              errorCode: code,
              errorMessage: description,
            },
      );
      return true;
    }
    pending.resolve(
      receipt.delivery_state === "unknown"
        ? unknownSendOutcome()
        : {
            ok: receipt.ok,
            externalSentId: receipt.external_sent_id,
            errorCode: receipt.error_code,
            errorMessage: receipt.error_message,
          },
    );
    return true;
  }

  private handleContactsSnapshot(
    snapshot: BridgeContactsSnapshotFrame,
    channelId: string,
    socket: WebSocket,
    conn: ConnectedBridge,
  ): boolean {
    const pending = this.pendingContactLists.get(snapshot.command_id);
    if (
      !pending ||
      channelId !== "wecom-local" ||
      conn.capabilities.ax_guard !== true ||
      pending.socket !== socket ||
      Date.now() >= pending.deadline
    ) {
      return false;
    }

    clearTimeout(pending.timer);
    this.pendingContactLists.delete(snapshot.command_id);
    // A failed or invalid refresh must not keep the previous picker options
    // eligible for a new binding. Persisted contacts and rules stay intact.
    conn.liveBindings.clear();

    if (!snapshot.ok) {
      pending.resolve({
        ok: false,
        bridgeOnline: true,
        bridgeDryRun: pending.bridgeDryRun,
        contacts: [],
        conflictCount: snapshot.conflict_count ?? 0,
        errorCode: snapshot.error_code ?? "AX_UNAVAILABLE",
      });
      return true;
    }

    const validated: LiveWeComBinding[] = [];
    const nextMap = new Map<string, LiveWeComBinding>();
    for (const item of snapshot.contacts) {
      if (!/^ax2_[a-zA-Z0-9_-]+$/.test(item.external_id) || !item.display_name.trim()) {
        pending.resolve({
          ok: false,
          bridgeOnline: true,
          bridgeDryRun: pending.bridgeDryRun,
          contacts: [],
          conflictCount: 0,
          errorCode: "AX_GUARD_REQUIRED",
        });
        return false;
      }
      const entry: LiveWeComBinding = {
        externalId: item.external_id,
        displayName: item.display_name,
        disambiguationHint: item.disambiguation_hint ?? "",
        chatType: item.chat_type === "group" ? "group" : "direct",
        selected: item.selected === true,
        unreadCount: item.unread_count ?? 0,
      };
      validated.push(entry);
      nextMap.set(entry.externalId, entry);
    }

    conn.liveBindings = nextMap;
    pending.resolve({
      ok: true,
      bridgeOnline: true,
      bridgeDryRun: pending.bridgeDryRun,
      contacts: validated,
      conflictCount: snapshot.conflict_count ?? 0,
      errorCode: null,
    });
    return true;
  }

  private failPending(socket: WebSocket): void {
    for (const [id, pending] of this.pendingReviews) {
      if (pending.socket === socket) this.finishReview(id, reviewFailure("BRIDGE_DISCONNECTED"));
    }
    for (const [id, pending] of this.pendingContactLists) {
      if (pending.socket !== socket) continue;
      clearTimeout(pending.timer);
      this.pendingContactLists.delete(id);
      pending.resolve({
        ok: false,
        bridgeOnline: false,
        bridgeDryRun: pending.bridgeDryRun,
        contacts: [],
        conflictCount: 0,
        errorCode: "BRIDGE_DISCONNECTED",
      });
    }
    for (const [id, pending] of this.pendingCommands) {
      if (pending.socket !== socket) continue;
      clearTimeout(pending.timer);
      this.pendingCommands.delete(id);
      pending.resolve(unknownSendOutcome());
    }
  }

  private retireObservation(conn: ConnectedBridge): void {
    if (conn.capabilities.ax_guard !== true) return;
    this.options.onAxInterruption?.();
    // A replacement socket may skip the offline channel state entirely.
    // Its first healthy heartbeat must not keep the previous picker consent.
    this.eventBus.emit({ type: "wecom.observation.changed", payload: { phase: null } });
  }

  private handleDisconnect(channelId: string, socket: WebSocket): void {
    const active = this.connections.get(channelId);
    if (!active || active.socket !== socket) {
      return;
    }

    this.connections.delete(channelId);

    this.failPending(socket);
    this.retireObservation(active);

    const updated = this.repo.updateChannelStatus(channelId, "offline");
    if (updated) {
      this.eventBus.emit({ type: "channel.updated", payload: maskChannelForResponse(updated) });
    }

    this.repo.createAuditLog({
      eventType: "bridge_disconnected",
      channelId,
      detail: { bridgeName: active.bridgeName },
    });
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const conn = this.connections.get(params.channel.id);
    if (!conn || !conn.bridgeName || conn.socket.readyState !== 1) {
      // A timer can run after the socket starts closing and before its close
      // event. Revoke the interrupted trigger while dispatch is still local.
      if (conn?.capabilities.ax_guard === true) {
        this.handleDisconnect(params.channel.id, conn.socket);
        const cancelled = params.beforeDispatch?.();
        if (cancelled) return cancelled;
      }
      return {
        ok: false,
        externalSentId: null,
        errorCode: "BRIDGE_OFFLINE",
        errorMessage: `External bridge channel '${params.channel.id}' is currently offline`,
      };
    }

    const guarded = conn.capabilities.ax_guard === true;
    if (
      !guarded &&
      (conn.capabilities.send_text !== true ||
        conn.capabilities.dry_run === true ||
        params.channel.id === "wechat-isolated")
    ) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: params.channel.id === "wechat-isolated" ? "ISOLATED_READONLY_CHANNEL" : "BRIDGE_READ_ONLY",
        errorMessage: "桥接通道处于只读或试运行模式，未发送。",
      };
    }
    const bound = params.channel.id === "wecom-local" && params.contact.externalId.startsWith("ax2_");
    const unattested =
      params.channel.id === "wecom-local" &&
      !guarded &&
      (!params.triggerExternalMsgId ||
        this.repo.isLegacyAxHistory(params.contact.id) ||
        conn.genericTargets.get(params.contact.externalId) !==
          JSON.stringify([
            params.contact.displayName,
            params.contact.disambiguationHint ?? "",
            params.triggerExternalMsgId,
          ]));
    if (bound !== guarded || (guarded && !params.triggerExternalMsgId) || unattested) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "AX_GUARD_REQUIRED",
        errorMessage: "请在新版企微桥确认新来信和联系人。历史记录不能直接触发发送。",
      };
    }
    if (guarded && (conn.capabilities.dry_run !== false || conn.capabilities.send_text !== true)) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "AX_READ_ONLY",
        errorMessage: "企微桥处于只读或试运行模式，未发送。",
      };
    }
    const cancelled = params.beforeDispatch?.();
    if (cancelled) return cancelled;
    const deadline = Date.now() + this.sendTimeoutMs;
    const commandId = `cmd_${randomUUID()}`;
    const frame: ServerMessageSendFrame = {
      type: "message.send",
      command_id: commandId,
      idempotency_key: params.idempotencyKey,
      target: {
        external_id: params.contact.externalId,
        display_name: params.contact.displayName,
        disambiguation_hint: params.contact.disambiguationHint ?? "",
      },
      text: params.text,
      mode: params.mode,
    };
    if (guarded) {
      frame.trigger_external_msg_id = params.triggerExternalMsgId!;
      frame.deadline_ms = deadline;
      frame.request_digest = createHash("sha256").update(axRequestMaterial(frame)).digest("hex");
    }

    return new Promise<SendMessageResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        resolve(unknownSendOutcome());
      }, this.sendTimeoutMs);

      this.pendingCommands.set(commandId, {
        commandId,
        channelId: params.channel.id,
        socket: conn.socket,
        key: frame.idempotency_key,
        mode: frame.mode,
        digest: frame.request_digest,
        deadline,
        resolve,
        timer,
      });

      try {
        this.sendFrame(conn.socket, frame);
      } catch {
        clearTimeout(timer);
        this.pendingCommands.delete(commandId);
        resolve(unknownSendOutcome());
      }
    });
  }

  closeAll(): void {
    for (const id of this.pendingReviews.keys()) this.finishReview(id, reviewFailure("SERVER_SHUTDOWN"));
    for (const socket of this.handshakes.keys()) socket.close(1001, "Server shutting down");
    this.handshakes.clear();
    for (const [cmdId, pending] of this.pendingContactLists.entries()) {
      clearTimeout(pending.timer);
      this.pendingContactLists.delete(cmdId);
      pending.resolve({
        ok: false,
        bridgeOnline: false,
        bridgeDryRun: pending.bridgeDryRun,
        contacts: [],
        conflictCount: 0,
        errorCode: "SERVER_SHUTDOWN",
      });
    }
    for (const [cmdId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(cmdId);
      pending.resolve(unknownSendOutcome());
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
