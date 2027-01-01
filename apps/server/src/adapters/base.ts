import type { Channel, Contact } from "@echo-relay/shared";

export interface SendMessageParams {
  actionId: string;
  /** Recheck the claim immediately before transport handoff, after any async preparation. */
  beforeDispatch?: () => SendMessageResult | null;
  triggerExternalMsgId?: string | null;
  idempotencyKey: string;
  channel: Channel;
  contact: Contact;
  text: string;
  mode: "human_approved" | "auto_whitelist";
}

export interface SendMessageResult {
  ok: boolean;
  externalSentId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** The guarded AX socket explicitly refused the matching command before any attempt. */
  verifiedAxNotAttempted?: true;
}

/** A command was handed to the transport, but we cannot prove acceptance or rejection. */
export function unknownSendOutcome(): SendMessageResult {
  return {
    ok: false,
    externalSentId: null,
    errorCode: "SEND_OUTCOME_UNKNOWN",
    errorMessage: "发送结果待核对，请先查看原会话。助手不会再次发送。",
  };
}

export interface ChannelAdapter {
  readonly id: string;
  sendMessage(params: SendMessageParams): Promise<SendMessageResult>;
}

export class ChannelAdapterRegistry {
  private readonly byKey = new Map<string, ChannelAdapter>();

  register(key: string, adapter: ChannelAdapter): void {
    this.byKey.set(key, adapter);
  }

  resolve(channel: Channel): ChannelAdapter | null {
    // A user-named bridge must never resolve to a built-in adapter by sharing its key.
    if (channel.adapterType === "external_bridge") {
      const bridge = this.byKey.get("external_bridge");
      if (bridge) return bridge;
    }

    if (channel.adapterType === "onebot_v11") {
      const onebot = this.byKey.get("onebot_v11");
      if (onebot) return onebot;
    }

    return this.byKey.get(channel.id) ?? this.byKey.get(channel.platform) ?? null;
  }
}
