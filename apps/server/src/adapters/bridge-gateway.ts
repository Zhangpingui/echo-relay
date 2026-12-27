import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type WebSocket from "ws";
import {
  BridgeInboundFrameSchema,
  type BridgeDeliveryReceiptFrame,
  type BridgeMessageReceivedFrame,
  type ServerAckFrame,
  type ServerMessageSendFrame,
} from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import type { EventBus } from "../pipeline/event-bus.js";
import { maskChannelForResponse } from "../utils/masking.js";
import type { ChannelAdapter, SendMessageParams, SendMessageResult } from "./base.js";

export interface BridgeGatewayOptions {
  bridgeToken: string;
  sendTimeoutMs?: number;
  onInboundMessage: (channelId: string, frame: BridgeMessageReceivedFrame) => Promise<void>;
}

interface PendingCommand {
  commandId: string;
  channelId: string;
  resolve: (result: SendMessageResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ConnectedBridge {
  channelId: string;
  socket: WebSocket;
  bridgeName: string | null;
  capabilities: Record<string, unknown>;
}

export class BridgeGateway implements ChannelAdapter {
  readonly id = "external_bridge";

  private readonly connections = new Map<string, ConnectedBridge>();
  private readonly pendingCommands = new Map<string, PendingCommand>();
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

  private sendFrame(socket: WebSocket, frame: ServerAckFrame | ServerMessageSendFrame): void {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify(frame));
    }
  }

  isConnected(channelId: string): boolean {
    const conn = this.connections.get(channelId);
    return Boolean(conn && conn.socket.readyState === 1);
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

    // Replace existing connection for the same channelId cleanly
    const existing = this.connections.get(channelId);
    if (existing && existing.socket !== socket) {
      try {
        existing.socket.close(1000, "Replaced by newer bridge connection");
      } catch {
        // ignore
      }
    }

    const conn: ConnectedBridge = {
      channelId,
      socket,
      bridgeName: null,
      capabilities: {},
    };
    this.connections.set(channelId, conn);

    socket.on("message", (rawData: WebSocket.RawData) => {
      void this.handleRawMessage(channelId, socket, rawData);
    });

    socket.on("close", () => {
      this.handleDisconnect(channelId, socket);
    });

    socket.on("error", (err: Error) => {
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
      const conn = this.connections.get(channelId);
      if (conn && conn.socket === socket) {
        conn.bridgeName = frame.bridge_name;
        conn.capabilities = frame.capabilities;
      }

      let channel = this.repo.getChannelById(channelId);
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
        message: "Bridge handshake accepted",
      });
      return;
    }

    if (frame.type === "bridge.heartbeat") {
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
      try {
        await this.options.onInboundMessage(channelId, frame);
        this.sendFrame(socket, {
          type: "server.ack",
          ref_id: frame.event_id,
          ok: true,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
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

    if (frame.type === "delivery.receipt") {
      this.handleDeliveryReceipt(frame);
      this.sendFrame(socket, {
        type: "server.ack",
        ref_id: frame.command_id,
        ok: true,
      });
    }
  }

  private handleDeliveryReceipt(receipt: BridgeDeliveryReceiptFrame): void {
    const pending = this.pendingCommands.get(receipt.command_id);
    if (!pending) return;

    clearTimeout(pending.timer);
    this.pendingCommands.delete(receipt.command_id);
    pending.resolve({
      ok: receipt.ok,
      externalSentId: receipt.external_sent_id,
      errorCode: receipt.error_code,
      errorMessage: receipt.error_message,
    });
  }

  private handleDisconnect(channelId: string, socket: WebSocket): void {
    const active = this.connections.get(channelId);
    if (!active || active.socket !== socket) {
      return;
    }

    this.connections.delete(channelId);

    // Fail any in-flight commands targeting this disconnected bridge
    for (const [cmdId, pending] of this.pendingCommands.entries()) {
      if (pending.channelId === channelId) {
        clearTimeout(pending.timer);
        this.pendingCommands.delete(cmdId);
        pending.resolve({
          ok: false,
          externalSentId: null,
          errorCode: "BRIDGE_DISCONNECTED",
          errorMessage: "Bridge connection closed while waiting for delivery receipt",
        });
      }
    }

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
    if (!conn || conn.socket.readyState !== 1) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "BRIDGE_OFFLINE",
        errorMessage: `External bridge channel '${params.channel.id}' is currently offline`,
      };
    }

    const commandId = `cmd_${randomUUID().slice(0, 12)}`;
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

    return new Promise<SendMessageResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        resolve({
          ok: false,
          externalSentId: null,
          errorCode: "BRIDGE_TIMEOUT",
          errorMessage: `Timed out waiting for delivery receipt (${this.sendTimeoutMs}ms)`,
        });
      }, this.sendTimeoutMs);

      this.pendingCommands.set(commandId, {
        commandId,
        channelId: params.channel.id,
        resolve,
        timer,
      });

      this.sendFrame(conn.socket, frame);
    });
  }

  closeAll(): void {
    for (const [cmdId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(cmdId);
      pending.resolve({
        ok: false,
        externalSentId: null,
        errorCode: "SERVER_SHUTDOWN",
        errorMessage: "Server is shutting down",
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
