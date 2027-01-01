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
  type ServerAckFrame,
  type ServerContactsListFrame,
  type ServerMessageSendFrame,
} from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import type { EventBus } from "../pipeline/event-bus.js";
import { maskChannelForResponse } from "../utils/masking.js";
import { unknownSendOutcome, type ChannelAdapter, type SendMessageParams, type SendMessageResult } from "./base.js";

export interface BridgeGatewayOptions {
  bridgeToken: string;
  sendTimeoutMs?: number;
  onInboundMessage: (channelId: string, frame: BridgeMessageReceivedFrame) => Promise<void>;
}

interface PendingCommand {
  commandId: string;
  channelId: string;
  socket: WebSocket;
  key: string;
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
  bridgeDryRun: boolean;
  resolve: (result: LiveWeComContactsResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedBridge {
  channelId: string;
  socket: WebSocket;
  bridgeName: string | null;
  capabilities: Record<string, unknown>;
  // Generic v1 IDs must be attested by inbound traffic on this connection.
  genericTargets: Map<string, string>;
  // Live ax2_* bindings attested by the current authenticated ax_guard bridge socket.
  liveBindings: Map<string, LiveWeComBinding>;
  axHealth?: { value: AxHealth; receivedAt: number };
}

export class BridgeGateway implements ChannelAdapter {
  readonly id = "external_bridge";

  private readonly connections = new Map<string, ConnectedBridge>();
  private readonly handshakes = new Map<WebSocket, ConnectedBridge>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly pendingContactLists = new Map<string, PendingContactList>();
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
    frame: ServerAckFrame | ServerMessageSendFrame | ServerContactsListFrame,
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

  getVerifiedLiveBinding(externalId: string): LiveWeComBinding | null {
    const conn = this.connections.get("wecom-local");
    if (!conn || !conn.bridgeName || conn.socket.readyState !== 1 || conn.capabilities.ax_guard !== true) {
      return null;
    }
    return conn.liveBindings.get(externalId) ?? null;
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
        bridgeDryRun,
        resolve,
        timer,
      });

      this.sendFrame(conn.socket, frame);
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
      current.capabilities = frame.capabilities;
      const previous = this.connections.get(channelId);
      this.connections.set(channelId, current);
      if (previous && previous.socket !== socket) {
        this.failPending(previous.socket);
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
        const parsedHealth = AxHealthSchema.safeParse(frame.stats?.ax_health);
        current.axHealth = parsedHealth.success
          ? { value: parsedHealth.data, receivedAt: Date.now() }
          : undefined;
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
        frame.meta = { source: "wecom_native_ax" };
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
    // Legacy v1 peers may omit delivery_state. A supplied state must agree with the receipt.
    if (receipt.ok) {
      if (
        ((pending.digest || receipt.delivery_state) && receipt.delivery_state !== "local_visible") ||
        !receipt.external_sent_id?.trim() ||
        receipt.error_code !== null ||
        receipt.error_message !== null
      ) return false;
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
      pending.socket !== socket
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

  private handleDisconnect(channelId: string, socket: WebSocket): void {
    const active = this.connections.get(channelId);
    if (!active || active.socket !== socket) {
      return;
    }

    this.connections.delete(channelId);

    this.failPending(socket);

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
      return {
        ok: false,
        externalSentId: null,
        errorCode: "BRIDGE_OFFLINE",
        errorMessage: `External bridge channel '${params.channel.id}' is currently offline`,
      };
    }

    const guarded = conn.capabilities.ax_guard === true;
    if (!guarded && (conn.capabilities.send_text !== true || conn.capabilities.dry_run === true ||
        params.channel.id === "wechat-isolated")) {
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
