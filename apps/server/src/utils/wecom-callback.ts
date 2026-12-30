import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import type { WeComAppAdapter } from "../adapters/wecom-app.js";
import { HttpStatusError } from "../pipeline/orchestrator.js";

export type WeComQuery = Partial<Record<"timestamp" | "nonce" | "msg_signature" | "echostr", string>>;

function invalid(): never {
  throw new HttpStatusError(401, "企微回调校验失败", "WECOM_CALLBACK_INVALID");
}

export function extractCiphertext(body: unknown): string {
  if (typeof body !== "string") return invalid();
  // Read only the encrypted envelope. No XML entities, inner fields or URL decoding here.
  const match = /<Encrypt>\s*(?:<!\[CDATA\[([A-Za-z0-9+/=]+)\]\]>|([A-Za-z0-9+/=]+))\s*<\/Encrypt>/.exec(body);
  return match?.[1] || match?.[2] || invalid();
}

/**
 * Enterprise WeCom URL verification and incoming application messages share the
 * same signed envelope. Its padding unit is 32 bytes, not AES's 16-byte block.
 * Protocol: https://developer.work.weixin.qq.com/document/path/90968
 */
export function openWeComCallback(
  app: WeComAppAdapter,
  query: WeComQuery,
  ciphertext: string | undefined,
): string {
  const { token, encodingAesKey, corpId } = app;
  if (!app.isConnected() || !corpId || !token || !encodingAesKey) {
    throw new HttpStatusError(403, "企微应用未启用加密回调", "WECOM_CALLBACK_DISABLED");
  }
  const { timestamp, nonce, msg_signature: signature } = query;
  if (
    typeof timestamp !== "string" || !/^\d{10}$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    typeof nonce !== "string" || !nonce || nonce.length > 256 ||
    typeof signature !== "string" || !/^[0-9a-f]{40}$/i.test(signature) ||
    typeof ciphertext !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)
  ) return invalid();

  // The platform specifies SHA-1 here. Authenticate before any decryption.
  const expected = createHash("sha1").update([token, timestamp, nonce, ciphertext].sort().join("")).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return invalid();
  const key = Buffer.from(encodingAesKey, "base64");
  const encrypted = Buffer.from(ciphertext, "base64");
  if (key.length !== 32 || !encrypted.length || encrypted.length % 32 !== 0) return invalid();

  try {
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
    decipher.setAutoPadding(false);
    const bytes = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    const padding = bytes[bytes.length - 1];
    if (!padding || padding > 32 || !bytes.subarray(-padding).equals(Buffer.alloc(padding, padding))) return invalid();
    // 16 bytes random prefix | 4 bytes network-order length | payload | receiveid
    const end = bytes.length - padding;
    const payloadEnd = 20 + bytes.readUInt32BE(16);
    if (payloadEnd >= end || !bytes.subarray(payloadEnd, end).equals(Buffer.from(corpId))) return invalid();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, payloadEnd));
  } catch {
    return invalid();
  }
}
