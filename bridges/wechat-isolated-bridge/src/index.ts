/**
 * EchoRelay · WeChat Isolated Read-Only Bridge Reference Implementation (FR-31, TC-306).
 *
 * Open-Source Compliance & Safety Notice:
 * - This bridge contains ZERO WeChat protocol reverse-engineering, memory hooks, or DB decryption.
 * - It operates strictly in HARD-ISOLATED READ-ONLY mode (`capabilities.send_text = false`).
 * - Every `message.send` command is unconditionally rejected with `ISOLATED_READONLY_CHANNEL`
 *   so personal WeChat accounts bear ZERO automated outbound ban risk.
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import WebSocket from "ws";
import {
  ServerOutboundFrameSchema,
  type BridgeDeliveryReceiptFrame,
  type BridgeHeartbeatFrame,
  type BridgeHelloFrame,
  type BridgeMessageReceivedFrame,
  type ServerMessageSendFrame,
  type ServerOutboundFrame,
} from "@echo-relay/shared";

export const ISOLATED_READONLY_ERROR_CODE = "ISOLATED_READONLY_CHANNEL";
export const ISOLATED_READONLY_ERROR_MESSAGE =
  "个人微信通道处于只读隔离模式，物理禁止自动外发，请复制草稿手动核实后发送";

export interface WeChatIsolatedBridgeOptions {
  serverUrl?: string;
  bridgeToken?: string;
  bridgeName?: string;
  heartbeatIntervalMs?: number;
}

export class WeChatIsolatedBridge {
  private readonly serverUrl: string;
  private readonly bridgeToken: string;
  private readonly bridgeName: string;
  private readonly heartbeatIntervalMs: number;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly ackWaiters = new Map<string, () => void>();
  public readonly rejectedSendCommandIds: string[] = [];

  constructor(options: WeChatIsolatedBridgeOptions = {}) {
    this.serverUrl =
      options.serverUrl ??
      (process.env.ECHORELAY_WECHAT_SERVER_URL?.trim() ||
       `ws://127.0.0.1:${process.env.PORT || "4100"}/ws/bridge/wechat-isolated`);
    this.bridgeToken =
      options.bridgeToken?.trim() || process.env.ECHORELAY_BRIDGE_TOKEN?.trim()
      || process.env.BRIDGE_TOKEN?.trim() || "";
    this.bridgeName = options.bridgeName ?? "wechat-isolated-readonly-bridge";
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
  }

  /**
   * HARD-CODED READ-ONLY INVARIANT (FR-31.1, TC-306):
   * Unconditionally rejects EVERY outbound `message.send` command.
   */
  handleSendCommand(frame: ServerMessageSendFrame): BridgeDeliveryReceiptFrame {
    this.rejectedSendCommandIds.push(frame.command_id);
    return {
      type: "delivery.receipt",
      command_id: frame.command_id,
      idempotency_key: frame.idempotency_key,
      ok: false,
      external_sent_id: null,
      error_code: ISOLATED_READONLY_ERROR_CODE,
      error_message: ISOLATED_READONLY_ERROR_MESSAGE,
    };
  }

  async connect(): Promise<void> {
    if (!this.bridgeToken) throw new Error("请配置 ECHORELAY_BRIDGE_TOKEN 并重启服务");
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
          reject(new Error(`WeChatIsolatedBridge WS closed before handshake (${code}: ${reason.toString()})`));
        }
      };

      ws.once("error", onError);
      ws.on("close", onClose);

      ws.on("open", () => {
        const hello: BridgeHelloFrame = {
          type: "bridge.hello",
          protocol_version: "1.0",
          bridge_name: this.bridgeName,
          platform: "wechat",
          capabilities: {
            send_text: false,
            fetch_history: false,
            supports_disambiguation: true,
            max_rate_per_minute: 1,
          },
        };
        ws.send(JSON.stringify(hello));
      });

      ws.on("message", (raw) => {
        this.handleServerFrame(raw, () => {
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

  private handleServerFrame(raw: WebSocket.RawData, onHelloAck: () => void): void {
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
      const receipt = this.handleSendCommand(frame);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(receipt));
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const hb: BridgeHeartbeatFrame = {
        type: "bridge.heartbeat",
        ts: new Date().toISOString(),
        stats: {
          mode: "isolated_readonly",
          rejectedSendCount: this.rejectedSendCommandIds.length,
        },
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
      throw new Error("WeChatIsolatedBridge is not connected");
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

async function runCli(): Promise<void> {
  const path = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(path) && process.env.ECHORELAY_SKIP_DOTENV !== "true") process.loadEnvFile(path);
  const bridge = new WeChatIsolatedBridge();
  await bridge.connect();
  console.log("[WeChatIsolatedBridge] Connected in HARD-ISOLATED READ-ONLY mode (send_text=false)");

  const shutdown = async () => {
    await bridge.disconnect();
    process.exit(0);
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error("[WeChatIsolatedBridge] Fatal error:", err);
    process.exit(1);
  });
}
