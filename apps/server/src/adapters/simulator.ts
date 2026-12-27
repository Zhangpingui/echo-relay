import { randomUUID } from "node:crypto";
import type { ChannelAdapter, SendMessageParams, SendMessageResult } from "./base.js";

export class SimulatorAdapter implements ChannelAdapter {
  readonly id = "simulator";

  async sendMessage(_params: SendMessageParams): Promise<SendMessageResult> {
    return {
      ok: true,
      externalSentId: `sim_sent_${randomUUID().slice(0, 12)}`,
      errorCode: null,
      errorMessage: null,
    };
  }
}
