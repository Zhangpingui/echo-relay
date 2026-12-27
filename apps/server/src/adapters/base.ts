import type { Channel, Contact } from "@echo-relay/shared";

export interface SendMessageParams {
  actionId: string;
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
    const byId = this.byKey.get(channel.id);
    if (byId) return byId;

    if (channel.adapterType === "external_bridge") {
      const bridge = this.byKey.get("external_bridge");
      if (bridge) return bridge;
    }

    if (channel.adapterType === "onebot_v11") {
      const onebot = this.byKey.get("onebot_v11");
      if (onebot) return onebot;
    }

    return this.byKey.get(channel.platform) ?? null;
  }
}
