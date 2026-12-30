import { MASKED_API_KEY_PLACEHOLDER, type Channel } from "@echo-relay/shared";

export const CHANNEL_SECRET_CONFIG_KEYS = new Set<string>([
  "appSecret",
  "corpSecret",
  "accessToken",
  "verificationToken",
  "token",
  "encodingAesKey",
]);

export function maskChannelConfig(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (
      CHANNEL_SECRET_CONFIG_KEYS.has(key) &&
      typeof value === "string" &&
      value.trim().length > 0
    ) {
      out[key] = MASKED_API_KEY_PLACEHOLDER;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function maskChannelForResponse(channel: Channel): Channel {
  return {
    ...channel,
    config: maskChannelConfig(channel.config),
  };
}

export function preserveMaskedChannelSecrets(
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...incoming };
  for (const key of CHANNEL_SECRET_CONFIG_KEYS) {
    if (out[key] === MASKED_API_KEY_PLACEHOLDER) {
      if (existing[key] !== undefined) {
        out[key] = existing[key];
      } else {
        delete out[key];
      }
    }
  }
  return out;
}
