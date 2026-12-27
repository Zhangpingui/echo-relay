import { randomUUID } from "node:crypto";
import type { MsgType, WeComAppConnectRequest } from "@echo-relay/shared";
import { HttpStatusError, type IngestMessageInput } from "../pipeline/orchestrator.js";
import type { ChannelAdapter, SendMessageParams, SendMessageResult } from "./base.js";

const WECOM_API_BASE = "https://qyapi.weixin.qq.com";
const WECOM_HTTP_TIMEOUT_MS = 10_000;

export interface WeComAppAdapterOptions {
  corpId?: string;
  agentId?: string;
  corpSecret?: string;
  token?: string;
  encodingAesKey?: string;
  fetchFn?: typeof fetch;
}

interface CachedAccessToken {
  token: string;
  expiresAtMs: number;
}

function normalizeWeComMsgType(rawType?: string): MsgType | null {
  switch ((rawType ?? "").trim().toLowerCase()) {
    case "text":
      return "text";
    case "image":
      return "image";
    case "voice":
    case "audio":
      return "voice";
    case "file":
    case "video":
      return "file";
    case "link":
    case "news":
    case "miniprogram":
    case "markdown":
      return "card";
    case "event":
      return null;
    default:
      return "unknown";
  }
}

function parseSimpleXml(xml: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tagRegex = /<([A-Za-z0-9_]+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(xml)) !== null) {
    const key = match[1];
    const value = match[2] !== undefined ? match[2] : (match[3] ?? "");
    result[key] = value.trim();
  }
  return result;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return String(val);
    }
  }
  return undefined;
}

export class WeComAppAdapter implements ChannelAdapter {
  readonly id = "wecom-app";

  corpId: string | undefined;
  agentId: string | undefined;
  corpSecret: string | undefined;
  token: string | undefined;
  encodingAesKey: string | undefined;

  private readonly fetchFn?: typeof fetch;
  private cachedToken: CachedAccessToken | null = null;
  private connected = false;

  constructor(options: WeComAppAdapterOptions = {}) {
    this.corpId = options.corpId ?? process.env.WECOM_CORP_ID;
    this.agentId = options.agentId ?? process.env.WECOM_AGENT_ID;
    this.corpSecret = options.corpSecret ?? process.env.WECOM_CORP_SECRET;
    this.token = options.token ?? process.env.WECOM_CALLBACK_TOKEN;
    this.encodingAesKey = options.encodingAesKey ?? process.env.WECOM_ENCODING_AES_KEY;
    this.fetchFn = options.fetchFn;
  }

  isConfigured(): boolean {
    return Boolean(this.corpId && this.agentId && this.corpSecret);
  }

  isConnected(): boolean {
    return this.connected && this.isConfigured();
  }

  private getFetch(): typeof fetch {
    return this.fetchFn ?? globalThis.fetch;
  }

  private async fetchAccessToken(corpId: string, corpSecret: string): Promise<CachedAccessToken> {
    const fetchImpl = this.getFetch();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WECOM_HTTP_TIMEOUT_MS);

    try {
      const url = `${WECOM_API_BASE}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`;
      const res = await fetchImpl(url, {
        method: "GET",
        signal: controller.signal,
      });

      const json = (await res.json()) as {
        errcode?: number;
        errmsg?: string;
        access_token?: string;
        expires_in?: number;
      };

      if (!res.ok || json.errcode !== 0 || !json.access_token) {
        const errCode = json.errcode !== undefined ? `errcode=${json.errcode}` : `HTTP ${res.status}`;
        throw new HttpStatusError(
          400,
          `企业微信应用凭证校验失败 (${errCode}): ${json.errmsg ?? "无法获取 access_token"}`,
        );
      }

      const expiresInSec = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 7200;
      return {
        token: json.access_token,
        expiresAtMs: Date.now() + Math.max(60, expiresInSec - 300) * 1000,
      };
    } catch (err) {
      if (err instanceof HttpStatusError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpStatusError(400, `连接企业微信 gettoken 接口失败: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async getValidAccessToken(forceRefresh = false): Promise<string> {
    if (!this.corpId || !this.corpSecret) {
      throw new HttpStatusError(400, "企业微信应用凭证未配置");
    }
    if (!forceRefresh && this.cachedToken && Date.now() < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    const fresh = await this.fetchAccessToken(this.corpId, this.corpSecret);
    this.cachedToken = fresh;
    return fresh.token;
  }

  async verifyAndConnect(req: WeComAppConnectRequest): Promise<{
    ok: true;
    tokenExpiresAt: string | null;
  }> {
    let tokenInfo: CachedAccessToken | null = null;
    if (req.validateRemote !== false) {
      tokenInfo = await this.fetchAccessToken(req.corpId, req.corpSecret);
    }

    this.corpId = req.corpId.trim();
    this.agentId = req.agentId.trim();
    this.corpSecret = req.corpSecret.trim();
    this.token = req.token?.trim() || undefined;
    this.encodingAesKey = req.encodingAesKey?.trim() || undefined;
    this.cachedToken = tokenInfo;
    this.connected = true;

    return {
      ok: true,
      tokenExpiresAt: tokenInfo ? new Date(tokenInfo.expiresAtMs).toISOString() : null,
    };
  }

  disconnect(): void {
    this.cachedToken = null;
    this.connected = false;
  }

  parseCallbackPayload(
    payload: string | Record<string, unknown> | null | undefined,
    channelId: string = "wecom-app",
  ): IngestMessageInput | null {
    if (!payload) return null;

    let data: Record<string, unknown>;
    if (typeof payload === "string") {
      const trimmed = payload.trim();
      if (!trimmed) return null;
      if (trimmed.startsWith("<")) {
        data = parseSimpleXml(trimmed);
      } else {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
          data = parsed as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    } else if (typeof payload === "object" && !Array.isArray(payload)) {
      data = payload;
    } else {
      return null;
    }

    const fromUserName = pickString(data, "FromUserName", "fromUserName", "from_user", "senderId");
    if (!fromUserName) {
      return null;
    }

    const rawMsgType = pickString(data, "MsgType", "msgType", "msg_type") ?? "text";
    const msgType = normalizeWeComMsgType(rawMsgType);
    if (!msgType) {
      // Ignore system event callbacks (e.g. enter_agent, subscribe)
      return null;
    }

    const toUserName = pickString(data, "ToUserName", "toUserName");
    const chatId = pickString(data, "ChatId", "chatId", "chat_id");
    const senderName =
      pickString(data, "SenderName", "senderName", "sender_name") ?? fromUserName;
    const msgId = pickString(data, "MsgId", "msgId", "msg_id");
    const agentId = pickString(data, "AgentID", "agentId", "agent_id");
    const rawContent = pickString(data, "Content", "content", "text") ?? "";

    const rawCreateTime = Number(pickString(data, "CreateTime", "createTime", "create_time"));
    const timestamp =
      Number.isFinite(rawCreateTime) && rawCreateTime > 0
        ? new Date(rawCreateTime < 1e11 ? rawCreateTime * 1000 : rawCreateTime).toISOString()
        : new Date().toISOString();

    return {
      channelId,
      externalMsgId: msgId ?? `wecom_cb_${randomUUID().slice(0, 12)}`,
      chatType: chatId ? "group" : "direct",
      contactExternalId: chatId ?? fromUserName,
      contactName: chatId ? `企微群聊(${chatId})` : senderName,
      senderName,
      msgType,
      content: msgType === "text" ? rawContent : "",
      timestamp,
      meta: {
        source: "wecom_app_callback",
        fromUserName,
        toUserName,
        agentId,
        rawMsgType,
      },
    };
  }

  private async dispatchTextMessage(
    accessToken: string,
    params: SendMessageParams,
  ): Promise<{ ok: boolean; errcode?: number; errmsg?: string; msgid?: string; status: number }> {
    const fetchImpl = this.getFetch();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WECOM_HTTP_TIMEOUT_MS);

    try {
      const numericAgentId =
        this.agentId && /^\d+$/.test(this.agentId) ? Number(this.agentId) : this.agentId;
      const url = `${WECOM_API_BASE}/cgi-bin/message/send?access_token=${encodeURIComponent(accessToken)}`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          touser: params.contact.externalId,
          msgtype: "text",
          agentid: numericAgentId,
          text: { content: params.text },
          safe: 0,
          enable_duplicate_check: 1,
        }),
        signal: controller.signal,
      });

      const json = (await res.json()) as {
        errcode?: number;
        errmsg?: string;
        msgid?: string;
      };
      return {
        ok: res.ok && json.errcode === 0,
        errcode: json.errcode,
        errmsg: json.errmsg,
        msgid: json.msgid,
        status: res.status,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "WECOM_APP_NOT_CONFIGURED",
        errorMessage: "企业微信官方应用凭证（CorpID / AgentID / Secret）未配置，无法外发消息",
      };
    }

    try {
      let accessToken = await this.getValidAccessToken(false);
      let result = await this.dispatchTextMessage(accessToken, params);

      // Retry once with a fresh token if WeCom reports invalid/expired access_token
      if (!result.ok && (result.errcode === 40014 || result.errcode === 42001)) {
        this.cachedToken = null;
        accessToken = await this.getValidAccessToken(true);
        result = await this.dispatchTextMessage(accessToken, params);
      }

      if (!result.ok) {
        return {
          ok: false,
          externalSentId: null,
          errorCode: `WECOM_ERR_${result.errcode ?? result.status}`,
          errorMessage: result.errmsg ?? "企业微信官方应用消息发送失败",
        };
      }

      return {
        ok: true,
        externalSentId: result.msgid ?? `wecom_app_${randomUUID().slice(0, 12)}`,
        errorCode: null,
        errorMessage: null,
      };
    } catch (err) {
      return {
        ok: false,
        externalSentId: null,
        errorCode: "WECOM_APP_ERROR",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
