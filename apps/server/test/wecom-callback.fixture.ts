import { createCipheriv, createHash, randomBytes } from "node:crypto";

// Construct an independent, encrypted wire fixture. No developer credentials or network.
export const callbackKey = randomBytes(32).toString("base64").slice(0, 43);
export const callbackToken = "testCallbackOnly";

export function callbackFixture(
  text: string,
  { corp = "ww123456", token = callbackToken, timestamp = Math.floor(Date.now() / 1000), key = callbackKey } = {},
) {
  const data = Buffer.from(text);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const plain = Buffer.concat([randomBytes(16), size, data, Buffer.from(corp)]);
  const pad = 32 - plain.length % 32;
  const secret = Buffer.from(key, "base64");
  const cipher = createCipheriv("aes-256-cbc", secret, secret.subarray(0, 16));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), cipher.final(),
  ]).toString("base64");
  const nonce = "78901234";
  const signature = createHash("sha1").update([token, String(timestamp), nonce, encrypted].sort().join("")).digest("hex");
  const query = new URLSearchParams({ msg_signature: signature, timestamp: String(timestamp), nonce });
  const url = "/api/v1/adapters/wecom/events?" + query;
  return {
    url, encrypted,
    challenge: url + "&echostr=" + encodeURIComponent(encrypted),
    body: "<xml><Encrypt><![CDATA[" + encrypted + "]]></Encrypt></xml>",
  };
}
