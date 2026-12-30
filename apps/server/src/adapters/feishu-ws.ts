import { randomUUID } from "node:crypto";
import * as lark from "@larksuiteoapi/node-sdk";
import type {
  ChannelStatus,
  ChatType,
  FeishuConnectRequest,
  MsgType,
  PendingAction,
  PolishPreset,
} from "@echo-relay/shared";
import { HttpStatusError } from "../pipeline/orchestrator.js";
import { unknownSendOutcome, type ChannelAdapter, type SendMessageParams, type SendMessageResult } from "./base.js";

// ── Feishu Event Normalization (FR-12.1, SEC-13, TC-108) ───────────────────────

export interface FeishuReceiveEventPayload {
  schema?: string;
  token?: string;
  challenge?: string;
  header?: {
    event_id?: string;
    event_type?: string;
    create_time?: string;
    token?: string;
    app_id?: string;
    tenant_key?: string;
  };
  event?: {
    sender?: {
      sender_id?: {
        open_id?: string;
        union_id?: string;
        user_id?: string;
      };
      sender_type?: string;
      sender_name?: string;
      tenant_key?: string;
    };
    message?: {
      message_id: string;
      root_id?: string;
      parent_id?: string;
      chat_id: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      create_time?: string;
      mentions?: Array<{
        key?: string;
        id?: { open_id?: string; union_id?: string; user_id?: string };
        name?: string;
      }>;
    };
  };
}

export interface FeishuNormalizedInbound {
  channelId: string;
  externalMsgId: string;
  chatType: ChatType;
  contactExternalId: string;
  contactName: string;
  senderName: string;
  msgType: MsgType;
  content: string;
  timestamp: string;
  meta: {
    eventId?: string;
    chatId: string;
    senderOpenId?: string;
    mentionedMe: boolean;
    mentions: Array<{ key?: string; openId?: string; name?: string }>;
    rawMessageType: string;
  };
}

function normalizeFeishuMsgType(rawType?: string): MsgType {
  switch (rawType) {
    case "text":
      return "text";
    case "image":
      return "image";
    case "audio":
    case "voice":
      return "voice";
    case "file":
      return "file";
    case "interactive":
    case "share_chat":
    case "share_user":
      return "card";
    default:
      return "unknown";
  }
}

export function parseFeishuReceiveEvent(
  payload: FeishuReceiveEventPayload,
  options: { channelId?: string; botOpenId?: string } = {},
): FeishuNormalizedInbound | null {
  const eventType = payload.header?.event_type;
  if (eventType && eventType !== "im.message.receive_v1") {
    return null;
  }

  const sender = payload.event?.sender;
  const message = payload.event?.message;
  if (typeof message?.message_id !== "string" || !message.message_id.trim() ||
      typeof message.chat_id !== "string" || !message.chat_id.trim()) {
    return null;
  }

  // SEC-13: Strictly drop bot/app self-echo events to prevent infinite reply loops
  const senderType = (sender?.sender_type ?? "").toLowerCase();
  const senderOpenId = sender?.sender_id?.open_id;
  if (senderType === "app" || senderType === "bot") {
    return null;
  }
  if (options.botOpenId && senderOpenId && senderOpenId === options.botOpenId) {
    return null;
  }

  const chatType: ChatType = message.chat_type === "group" || message.chat_type === "topic" ? "group" : "direct";
  const rawMessageType = message.message_type ?? "unknown";
  const msgType = normalizeFeishuMsgType(rawMessageType);

  let textContent = "";
  if (msgType === "text") {
    const rawContent = message.content ?? "";
    try {
      const parsed = JSON.parse(rawContent) as { text?: unknown };
      textContent = typeof parsed.text === "string" ? parsed.text : rawContent;
    } catch {
      textContent = rawContent;
    }
  } else {
    // Non-text attachments stay empty so PolicyGate flags UNSUPPORTED_MEDIA_TYPE
    textContent = "";
  }

  const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
  const normalizedMentions = rawMentions.map((m) => ({
    key: m.key,
    openId: m.id?.open_id,
    name: m.name,
  }));

  // P1-4: Only treat as mentionedMe when botOpenId is explicitly configured & matched
  const mentionedMe = options.botOpenId
    ? normalizedMentions.some((m) => m.openId === options.botOpenId)
    : false;

  // Strip Feishu mention placeholder tokens like "@_user_1" from text body
  if (msgType === "text" && rawMentions.length > 0) {
    for (const m of rawMentions) {
      if (m.key) {
        textContent = textContent.split(m.key).join("").trim();
      }
    }
  }

  const senderName =
    sender?.sender_name?.trim() ||
    (senderOpenId ? `飞书用户(${senderOpenId.slice(-6)})` : "飞书用户");
  const contactExternalId =
    chatType === "group" ? message.chat_id : (senderOpenId ?? message.chat_id);
  const contactName =
    chatType === "group" ? `飞书群聊(${message.chat_id.slice(-6)})` : senderName;

  // Normalize 10-digit Unix seconds timestamps to milliseconds
  const rawCreateTime = Number(message.create_time ?? payload.header?.create_time);
  const normalizedMs =
    Number.isFinite(rawCreateTime) && rawCreateTime > 0
      ? rawCreateTime < 1e11
        ? rawCreateTime * 1000
        : rawCreateTime
      : null;
  const timestamp =
    normalizedMs !== null && normalizedMs <= 8.64e15 ? new Date(normalizedMs).toISOString() : new Date().toISOString();

  return {
    channelId: options.channelId ?? "feishu-main",
    externalMsgId: message.message_id,
    chatType,
    contactExternalId,
    contactName,
    senderName,
    msgType,
    content: textContent,
    timestamp,
    meta: {
      eventId: payload.header?.event_id,
      chatId: message.chat_id,
      senderOpenId,
      mentionedMe,
      mentions: normalizedMentions,
      rawMessageType,
    },
  };
}

// ── Feishu Interactive Approval Card (FR-12.2, TC-109) ─────────────────────────

export interface FeishuApprovalCard {
  config: { wide_screen_mode: boolean };
  header: {
    template: "red" | "orange" | "green" | "blue" | "grey";
    title: { tag: "plain_text"; content: string };
  };
  elements: Array<Record<string, unknown>>;
}

export function buildFeishuApprovalCard(
  action: PendingAction,
  statusBanner?: string,
): FeishuApprovalCard {
  const contactName = action.contact?.displayName ?? action.contactId;
  const template: FeishuApprovalCard["header"]["template"] =
    statusBanner
      ? action.status === "approved" || action.status === "auto_sent"
        ? "green"
        : "grey"
      : action.riskLevel === "L3"
        ? "red"
        : action.riskLevel === "L2"
          ? "orange"
          : "green";

  const riskBadge =
    action.riskLevel === "L3"
      ? "🔴 L3 高风险强拦截"
      : action.riskLevel === "L2"
        ? "🟡 L2 待人工确认"
        : "🟢 L1 低风险草稿";

  const policySummary =
    action.policyHits.length > 0
      ? action.policyHits.map((h) => `\`${h.code}\``).join(" · ")
      : "无红线命中";

  // P1-13: Suppress raw drafts and sensitive citations on L3 / leak / credential blocks
  const suppressSensitiveOutbound =
    action.riskLevel === "L3" ||
    action.policyHits.some(
      (h) =>
        h.code === "WORKSPACE_LEAK_RISK" ||
        h.code === "CREDENTIAL_OR_PRIVACY_RISK" ||
        h.code === "PROMPT_INJECTION_DETECTED",
    );

  const citationsMd = suppressSensitiveOutbound
    ? "🔒 已隐藏敏感/高危引用摘要，请在本机 EchoRelay 工作台查看。"
    : action.citations.length > 0
      ? action.citations
          .slice(0, 3)
          .map((c, idx) => `${idx + 1}. **${c.title}**: ${c.excerpt.slice(0, 80)}`)
          .join("\n")
      : "暂无历史引用";

  const draftMd = suppressSensitiveOutbound
    ? "🔒 高危/防泄密拦截草稿已禁止外发至远程卡片，请在本机 EchoRelay 工作台复核。"
    : action.selectedDraft;

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: [
          `**状态**: ${statusBanner ?? riskBadge}  |  **置信度**: ${Math.round(action.confidence * 100)}%`,
          `**策略标签**: ${policySummary}`,
          action.uncertaintyReason ? `**提示原因**: ${action.uncertaintyReason}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    },
    { tag: "hr" },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: suppressSensitiveOutbound
          ? "🔒 已隐藏高风险来信，请在本机工作台查看。"
          : `**对方来信（${contactName}）**:\n> ${action.triggerSummary.replace(/\n/g, "\n> ")}`,
      },
    },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**引用依据**:\n${citationsMd}`,
      },
    },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**推荐草稿**:\n${draftMd}`,
      },
    },
  ];

  if (!statusBanner && (action.status === "pending" || action.status === "buffering")) {
    const actions: Array<Record<string, unknown>> = [];

    if (action.riskLevel === "L3") {
      elements.push({
        tag: "note",
        elements: [
          {
            tag: "plain_text",
            content: "⚠️ L3 高风险强拦截：已禁用飞书卡片一键发送，请前往 Web 工作台核实或显式二次确认。",
          },
        ],
      });
    } else {
      actions.push({
        tag: "button",
        text: { tag: "plain_text", content: "确认发送" },
        type: "primary",
        value: {
          op: "approve",
          actionId: action.id,
        },
      });
    }

    actions.push(
      {
        tag: "button",
        text: { tag: "plain_text", content: "更委婉重拟" },
        type: "default",
        value: {
          op: "polish",
          actionId: action.id,
          preset: "polite",
        },
      },
      {
        tag: "button",
        text: { tag: "plain_text", content: "忽略" },
        type: "danger",
        value: {
          op: "reject",
          actionId: action.id,
          reason: "feishu_card_reject",
        },
      },
    );

    elements.push({
      tag: "action",
      actions,
    });
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template,
      title: {
        tag: "plain_text",
        content: `[EchoRelay · ${action.riskLevel}] ${contactName} 回复审批`,
      },
    },
    elements,
  };
}

// ── Feishu Card Callback Handler (FR-12.3, TC-110) ─────────────────────────────

export interface FeishuCardActionOrchestrator {
  getAction(actionId: string): PendingAction | null;
  approveAction(
    actionId: string,
    req: { finalText: string; polishTag?: string; userInstruction?: string },
  ): Promise<{
    ok: boolean;
    action: PendingAction;
    errorCode?: string | null;
    errorMessage?: string | null;
  }>;
  polishAction(
    actionId: string,
    req: { preset: PolishPreset; instruction?: string; currentText: string },
  ): Promise<{
    polishedText: string;
    presetUsed: PolishPreset;
    note: string;
    action: PendingAction;
  }>;
  rejectAction(actionId: string, reason?: string): Promise<PendingAction>;
}

export interface FeishuCardActionPayload {
  challenge?: string;
  token?: string;
  header?: { token?: string };
  operator?: { open_id?: string };
  open_id?: string;
  event?: Pick<FeishuCardActionPayload, "operator" | "action">;
  action?: {
    value?: {
      op?: string;
      actionId?: string;
      finalText?: string;
      confirmL3?: boolean;
      preset?: PolishPreset;
      instruction?: string;
      currentText?: string;
      reason?: string;
    };
  };
  // Convenience flat shape also accepted for direct webhook tests
  op?: string;
  actionId?: string;
  finalText?: string;
  confirmL3?: boolean;
  preset?: PolishPreset;
  instruction?: string;
  currentText?: string;
  reason?: string;
}

export interface FeishuCardActionResult {
  statusCode: number;
  body: Record<string, unknown>;
}

function getHttpStatusCode(err: unknown): number | null {
  if (
    err &&
    typeof err === "object" &&
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
  ) {
    return (err as { statusCode: number }).statusCode;
  }
  return null;
}

export async function handleFeishuCardAction(
  payload: FeishuCardActionPayload,
  orchestrator: FeishuCardActionOrchestrator,
  verificationToken?: string,
  ownerOpenId?: string,
): Promise<FeishuCardActionResult> {
  // P1-4: Verify token BEFORE answering challenge
  const incomingToken = payload.header?.token ?? payload.token;
  if (verificationToken && incomingToken !== verificationToken) {
    return {
      statusCode: 401,
      body: { ok: false, error: "Invalid Feishu verification token" },
    };
  }

  if (payload.challenge) {
    return { statusCode: 200, body: { challenge: payload.challenge } };
  }

  const operator = payload.event?.operator?.open_id ?? payload.operator?.open_id ?? payload.open_id;
  if (ownerOpenId && operator !== ownerOpenId) {
    return { statusCode: 403, body: { ok: false, error: "只有指定的飞书审批人可以操作此卡片。" } };
  }

  const val = payload.event?.action?.value ?? payload.action?.value ?? {
    op: payload.op,
    actionId: payload.actionId,
    finalText: payload.finalText,
    confirmL3: payload.confirmL3,
    preset: payload.preset,
    instruction: payload.instruction,
    currentText: payload.currentText,
    reason: payload.reason,
  };

  if (!val.op || !val.actionId) {
    return {
      statusCode: 400,
      body: { ok: false, error: "Missing action.value.op or action.value.actionId" },
    };
  }

  const existing = orchestrator.getAction(val.actionId);
  if (!existing || existing.channelId !== "feishu-main") {
    return {
      statusCode: 404,
      body: { ok: false, error: `Action '${val.actionId}' not found` },
    };
  }

  try {
    if (val.op === "approve") {
      // P1-4: Block L3 one-click card approve unless explicitly confirmed with confirmL3 === true
      if (existing.riskLevel === "L3" && val.confirmL3 !== true) {
        return {
          statusCode: 403,
          body: {
            ok: false,
            error: "L3 high-risk action cannot be one-click approved via Feishu card without confirmL3=true",
            action: existing,
            card: buildFeishuApprovalCard(existing, "🔴 L3 高风险强拦截：禁止卡片一键发送"),
          },
        };
      }

      // P1-4: Never trust arbitrary `val.finalText` injected in card callback payload — always send server-side `existing.selectedDraft`
      const res = await orchestrator.approveAction(val.actionId, {
        finalText: existing.selectedDraft,
        polishTag: "feishu_card_approve",
      });
      const banner = res.ok
        ? "✅ 已审批并发送"
        : res.errorCode === "SEND_OUTCOME_UNKNOWN"
          ? "⚠️ 发送结果待核对，请查看原会话，勿重复发送。"
          : `⚠️ 发送失败（${res.errorCode ?? "ERROR"}）`;
      const card = buildFeishuApprovalCard(res.action, banner);
      return {
        statusCode: 200,
        body: {
          ok: res.ok,
          op: "approve",
          action: res.action,
          card,
        },
      };
    }

    if (val.op === "polish") {
      const preset: PolishPreset = val.preset ?? "polite";
      const res = await orchestrator.polishAction(val.actionId, {
        preset,
        instruction: val.instruction,
        currentText: existing.selectedDraft,
      });
      const card = buildFeishuApprovalCard(res.action);
      return {
        statusCode: 200,
        body: {
          ok: true,
          op: "polish",
          polishedText: res.polishedText,
          presetUsed: res.presetUsed,
          action: res.action,
          card,
        },
      };
    }

    if (val.op === "reject") {
      const updated = await orchestrator.rejectAction(
        val.actionId,
        val.reason ?? "feishu_card_reject",
      );
      const card = buildFeishuApprovalCard(updated, "🚫 已忽略此消息");
      return {
        statusCode: 200,
        body: {
          ok: true,
          op: "reject",
          action: updated,
          card,
        },
      };
    }

    return {
      statusCode: 400,
      body: { ok: false, error: `Unsupported Feishu card op '${val.op}'` },
    };
  } catch (err) {
    if (getHttpStatusCode(err) === 409) {
      const latest = orchestrator.getAction(val.actionId) ?? existing;
      return {
        statusCode: 200,
        body: {
          ok: false,
          conflict: true,
          error: err instanceof Error ? err.message : "Action already processed",
          action: latest,
          card: buildFeishuApprovalCard(latest, `ℹ️ 当前状态已变更（${latest.status}）`),
        },
      };
    }
    throw err;
  }
}

// ── Feishu Channel Adapter (FR-12.4 + Official WSClient Long-Connection) ──────

const FEISHU_HTTP_TIMEOUT_MS = 10_000;

export interface FeishuWSClientLike {
  start(params: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
  getConnectionStatus?(): { state: string };
}

export type FeishuWSClientFactory = (params: {
  appId: string;
  appSecret: string;
  domain: lark.Domain;
  loggerLevel: lark.LoggerLevel;
  onReady: () => void;
  onError: (err: Error) => void;
  onReconnecting: () => void;
  onReconnected: () => void;
  handshakeTimeoutMs: number;
}) => FeishuWSClientLike;

export interface FeishuLongConnectionHooks {
  onInbound: (normalized: FeishuNormalizedInbound) => Promise<void>;
  onCardAction: (payload: FeishuCardActionPayload) => Promise<FeishuCardActionResult>;
  onStatusChange?: (status: ChannelStatus, meta?: Record<string, unknown>) => void;
}

export interface FeishuApprovalCardPushResult {
  ok: boolean;
  skipped?: boolean;
  messageId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface FeishuAdapterOptions {
  appId?: string;
  appSecret?: string;
  ownerOpenId?: string;
  verificationToken?: string;
  botOpenId?: string;
  domain?: "feishu" | "lark";
  allowOfflineMock?: boolean;
  sendFn?: (params: SendMessageParams) => Promise<SendMessageResult>;
  wsClientFactory?: FeishuWSClientFactory;
  fetchFn?: typeof fetch;
}

interface CachedTenantToken {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  token: string;
  expiresAtMs: number;
}

export class FeishuAdapter implements ChannelAdapter {
  readonly id = "feishu";
  appId: string | undefined;
  appSecret: string | undefined;
  ownerOpenId: string | undefined;
  verificationToken: string | undefined;
  botOpenId: string | undefined;
  domain: "feishu" | "lark";
  readonly allowOfflineMock: boolean;
  private readonly sendFn?: (params: SendMessageParams) => Promise<SendMessageResult>;
  private readonly wsClientFactory?: FeishuWSClientFactory;
  private readonly fetchFn?: typeof fetch;
  private readonly configuredBotOpenId?: string;
  private wsClient: FeishuWSClientLike | null = null;
  private eventDispatcher: lark.EventDispatcher | null = null;
  private statusChangeHook?: (status: ChannelStatus, meta?: Record<string, unknown>) => void;
  private cachedToken: CachedTenantToken | null = null;
  private connected = false;
  private stopped = false;
  private generation = 0;
  private connectAttempt = 0;
  private cancelHandshake?: () => void;

  constructor(options: FeishuAdapterOptions = {}) {
    this.appId = options.appId ?? process.env.FEISHU_APP_ID;
    this.appSecret = options.appSecret ?? process.env.FEISHU_APP_SECRET;
    this.ownerOpenId = options.ownerOpenId ?? process.env.FEISHU_OWNER_OPEN_ID;
    this.verificationToken = options.verificationToken ?? process.env.FEISHU_VERIFICATION_TOKEN;
    this.configuredBotOpenId = (options.botOpenId ?? process.env.FEISHU_BOT_OPEN_ID)?.trim() || undefined;
    this.botOpenId = this.configuredBotOpenId;
    this.domain =
      options.domain ?? (process.env.FEISHU_DOMAIN === "lark" ? "lark" : "feishu");
    this.allowOfflineMock = options.allowOfflineMock ?? false;
    this.sendFn = options.sendFn;
    this.wsClientFactory = options.wsClientFactory;
    this.fetchFn = options.fetchFn;
  }

  private getFetch(): typeof fetch {
    return this.fetchFn ?? globalThis.fetch;
  }

  private getApiBaseUrl(domain: "feishu" | "lark" = this.domain): string {
    return domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  }

  isConfigured(): boolean {
    return Boolean(this.appId && this.appSecret);
  }

  isLongConnectionActive(): boolean {
    return this.connected && this.wsClient !== null;
  }

  verifyEventToken(payload: { token?: string; header?: { token?: string } }): boolean {
    if (this.stopped) return false;
    if (!this.verificationToken) return true;
    const token = payload.token ?? payload.header?.token;
    return token === this.verificationToken;
  }

  parseReceiveEvent(payload: FeishuReceiveEventPayload, channelId = "feishu-main") {
    return parseFeishuReceiveEvent(payload, {
      channelId,
      botOpenId: this.botOpenId,
    });
  }

  buildApprovalCard(action: PendingAction, statusBanner?: string) {
    return buildFeishuApprovalCard(action, statusBanner);
  }

  async handleCardAction(
    payload: FeishuCardActionPayload,
    orchestrator: FeishuCardActionOrchestrator,
  ): Promise<FeishuCardActionResult> {
    if (this.stopped) return { statusCode: 403, body: { ok: false, error: "飞书连接已断开。" } };
    if (!payload.challenge && !this.allowOfflineMock && !this.ownerOpenId?.trim()) {
      return { statusCode: 403, body: { ok: false, error: "请先指定飞书审批人，或在主工作台操作。" } };
    }
    return handleFeishuCardAction(payload, orchestrator, this.verificationToken, this.ownerOpenId);
  }

  private async fetchTenantAccessToken(
    appId: string,
    appSecret: string,
    domain: "feishu" | "lark",
  ): Promise<CachedTenantToken> {
    const fetchImpl = this.getFetch();
    const baseUrl = this.getApiBaseUrl(domain);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FEISHU_HTTP_TIMEOUT_MS);

    try {
      const tokenRes = await fetchImpl(
        `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            app_id: appId,
            app_secret: appSecret,
          }),
          signal: controller.signal,
        },
      );
      const tokenJson = (await tokenRes.json()) as {
        code?: number;
        tenant_access_token?: string;
        expire?: number;
        msg?: string;
      };
      if (!tokenRes.ok || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
        const detail = tokenJson.msg ?? `HTTP ${tokenRes.status}`;
        const codePart = tokenJson.code !== undefined ? ` (code=${tokenJson.code})` : "";
        throw new HttpStatusError(400, `飞书凭证校验失败${codePart}: ${detail}`);
      }

      const expireSec =
        typeof tokenJson.expire === "number" && tokenJson.expire > 0 ? tokenJson.expire : 7200;
      return {
        appId,
        appSecret,
        domain,
        token: tokenJson.tenant_access_token,
        expiresAtMs: Date.now() + Math.max(0, expireSec - Math.min(300, expireSec / 2)) * 1000,
      };
    } catch (err) {
      if (err instanceof HttpStatusError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpStatusError(400, `连接飞书鉴权接口失败: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async getValidTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!this.appId || !this.appSecret) {
      throw new HttpStatusError(400, "飞书应用凭证未配置");
    }
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.appId === this.appId &&
      this.cachedToken.appSecret === this.appSecret &&
      this.cachedToken.domain === this.domain &&
      Date.now() < this.cachedToken.expiresAtMs
    ) {
      return this.cachedToken.token;
    }
    const generation = this.generation;
    const fresh = await this.fetchTenantAccessToken(this.appId, this.appSecret, this.domain);
    if (generation !== this.generation) throw new HttpStatusError(409, "飞书连接已变更");
    this.cachedToken = fresh;
    return fresh.token;
  }

  private async getBotOpenId(token: CachedTenantToken | null): Promise<string | undefined> {
    if (this.configuredBotOpenId || !token) return this.configuredBotOpenId;
    try {
      const response = await this.getFetch()(`${this.getApiBaseUrl(token.domain)}/open-apis/bot/v3/info`, {
        headers: { Authorization: `Bearer ${token.token}` },
        signal: AbortSignal.timeout(3_000),
      });
      const info = (await response.json()) as { code?: number; bot?: { open_id?: string } };
      if (response.ok && info.code === 0 && typeof info.bot?.open_id === "string") {
        return info.bot.open_id.trim() || undefined;
      }
    } catch {
      // Direct messages remain usable. Do not treat arbitrary group mentions as ours.
    }
    return undefined;
  }

  async connectLongConnection(
    req: FeishuConnectRequest,
    hooks: FeishuLongConnectionHooks,
  ): Promise<{ appId: string; domain: "feishu" | "lark"; ownerOpenId?: string }> {
    const attempt = ++this.connectAttempt;
    this.cancelHandshake?.();
    const domain: "feishu" | "lark" = req.domain === "lark" ? "lark" : "feishu";
    const appId = req.appId.trim();
    const appSecret = req.appSecret.trim();
    const ownerOpenId = req.ownerOpenId?.trim() || undefined;
    const verificationToken = req.verificationToken?.trim() || undefined;

    let verifiedToken: CachedTenantToken | null = null;
    if (req.validateRemote !== false) {
      verifiedToken = await this.fetchTenantAccessToken(appId, appSecret, domain);
    }
    if (attempt !== this.connectAttempt) throw new HttpStatusError(409, "飞书连接已取消");
    const botOpenId = await this.getBotOpenId(verifiedToken);
    if (attempt !== this.connectAttempt) throw new HttpStatusError(409, "飞书连接已取消");

    const eventDispatcher = new lark.EventDispatcher({
      verificationToken: verificationToken ?? "",
    }).register({
      "im.message.receive_v1": async (data) => {
        if (this.wsClient !== wsClient || !this.connected) return;
        const wrapped: FeishuReceiveEventPayload = {
          schema: "2.0",
          header: {
            event_id: data.event_id,
            event_type: data.event_type ?? "im.message.receive_v1",
            create_time: data.create_time,
            token: data.token,
            app_id: data.app_id,
            tenant_key: data.tenant_key,
          },
          event: {
            sender: data.sender,
            message: data.message,
          },
        };
        const normalized = this.parseReceiveEvent(wrapped, "feishu-main");
        if (normalized) {
          await hooks.onInbound(normalized);
        }
      },
      "card.action.trigger": async (data: FeishuCardActionPayload) => {
        if (this.wsClient !== wsClient || !this.connected) {
          return { toast: { type: "warning", content: "飞书连接已变更，操作未执行。" } };
        }
        // SDK event.token is a card-update token, not the webhook verification token.
        const res = await hooks.onCardAction({
          ...data,
          token: verificationToken,
          operator: data.event?.operator ?? data.operator,
          action: data.event?.action ?? data.action,
        });
        if (res.body && typeof res.body === "object" && "card" in res.body) {
          return {
            toast: {
              type: res.body.ok ? "success" : "warning",
              content: res.body.ok ? "审批操作已生效" : String(res.body.error ?? "操作未执行"),
            },
            card: {
              type: "raw",
              data: res.body.card,
            },
          };
        }
        return res.body;
      },
    });

    // SDK start() returns after scheduling the handshake. Only onReady proves
    // that Feishu accepted it. Keep the previous session until this one is ready.
    let ready!: () => void;
    let fail!: (err: Error) => void;
    const handshake = new Promise<void>((resolve, reject) => {
      ready = resolve;
      fail = reject;
    });
    const changeStatus = (status: ChannelStatus) => {
      if (this.wsClient !== wsClient) return;
      this.connected = status === "online";
      this.stopped = !this.connected;
      this.generation++;
      hooks.onStatusChange?.(status, { mode: "ws_long_connection" });
    };
    const options: Parameters<FeishuWSClientFactory>[0] = {
      appId,
      appSecret,
      domain: domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.warn,
      handshakeTimeoutMs: FEISHU_HTTP_TIMEOUT_MS,
      onReady: ready,
      onError: () => {
        fail(new HttpStatusError(502, "飞书长连接握手失败，请检查订阅方式和应用权限。"));
        changeStatus("offline");
      },
      onReconnecting: () => changeStatus("degraded"),
      onReconnected: () => changeStatus("online"),
    };
    const wsClient: FeishuWSClientLike = this.wsClientFactory
      ? this.wsClientFactory(options)
      : new lark.WSClient(options);
    const timer = setTimeout(() => {
      fail(new HttpStatusError(504, "飞书长连接握手超时，请检查网络和订阅方式。"));
    }, options.handshakeTimeoutMs);
    const cancel = () => fail(new HttpStatusError(409, "飞书连接已取消"));
    this.cancelHandshake = cancel;

    try {
      void wsClient.start({ eventDispatcher }).then(() => {
        // Earlier embedded clients complete the handshake in start() itself.
        if (!wsClient.getConnectionStatus || wsClient.getConnectionStatus().state === "connected") ready();
      }).catch(fail);
      await handshake;
      if (attempt !== this.connectAttempt) throw new HttpStatusError(409, "飞书连接已取消");
    } catch (err) {
      wsClient.close({ force: true });
      if (err instanceof HttpStatusError) throw err;
      throw new HttpStatusError(502, "飞书长连接启动失败，请检查配置。");
    } finally {
      clearTimeout(timer);
      if (this.cancelHandshake === cancel) this.cancelHandshake = undefined;
    }

    const previous = this.wsClient;
    this.generation++;
    this.stopped = false;
    this.appId = appId;
    this.appSecret = appSecret;
    this.ownerOpenId = ownerOpenId;
    this.botOpenId = botOpenId;
    this.verificationToken = verificationToken;
    this.domain = domain;
    this.cachedToken = verifiedToken;
    this.wsClient = wsClient;
    this.eventDispatcher = eventDispatcher;
    this.statusChangeHook = hooks.onStatusChange;
    this.connected = true;
    previous?.close({ force: true });

    hooks.onStatusChange?.("online", {
      appId,
      domain,
      ownerOpenId,
      mode: "ws_long_connection",
    });

    return { appId, domain, ownerOpenId };
  }

  stopLongConnection(): void {
    this.connectAttempt++;
    this.cancelHandshake?.();
    this.generation++;
    this.stopped = true;
    const existing = this.wsClient;
    this.wsClient = null;
    this.eventDispatcher = null;
    this.connected = false;
    this.cachedToken = null;

    if (existing) {
      try {
        existing.close({ force: true });
      } catch {
        // ignore close failure
      }
    }

    this.statusChangeHook?.("offline", { mode: "ws_long_connection" });
    this.statusChangeHook = undefined;
  }

  async pushApprovalCardToOwner(action: PendingAction): Promise<FeishuApprovalCardPushResult> {
    if (!this.connected || !this.ownerOpenId || !this.isConfigured()) {
      return { ok: false, skipped: true };
    }

    try {
      const generation = this.generation;
      const token = await this.getValidTenantAccessToken(false);
      if (generation !== this.generation) return { ok: false, skipped: true };
      const card = buildFeishuApprovalCard(action);
      const fetchImpl = this.getFetch();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FEISHU_HTTP_TIMEOUT_MS);

      try {
        const res = await fetchImpl(
          `${this.getApiBaseUrl()}/open-apis/im/v1/messages?receive_id_type=open_id`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              receive_id: this.ownerOpenId,
              msg_type: "interactive",
              content: JSON.stringify(card),
              uuid: `card_${action.id}`,
            }),
            signal: controller.signal,
          },
        );
        const json = (await res.json()) as {
          code?: number;
          data?: { message_id?: string };
          msg?: string;
        };
        if (!res.ok || json.code !== 0 || !json.data?.message_id?.trim()) {
          return {
            ok: false,
            errorCode: json.code === 0 ? "FEISHU_CARD_NO_RECEIPT" : `FEISHU_CARD_ERR_${json.code ?? res.status}`,
            errorMessage: json.msg ?? "Failed to push Feishu approval card",
          };
        }
        return {
          ok: true,
          messageId: json.data?.message_id ?? null,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        errorCode: "FEISHU_CARD_PUSH_ERROR",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const offline: SendMessageResult = {
      ok: false, externalSentId: null, errorCode: "FEISHU_OFFLINE",
      errorMessage: "飞书连接已断开或切换，请重新确认连接。",
    };
    if (this.stopped) return offline;
    if (this.sendFn) {
      return params.beforeDispatch?.() ?? this.sendFn(params);
    }

    // P1-4: Gate simulated offline send explicitly behind `allowOfflineMock`
    if (!this.isConfigured()) {
      if (this.allowOfflineMock) {
        return {
          ok: true,
          externalSentId: `feishu_local_${randomUUID().slice(0, 12)}`,
          errorCode: null,
          errorMessage: null,
        };
      }
      return {
        ok: false,
        externalSentId: null,
        errorCode: "FEISHU_NOT_CONFIGURED",
        errorMessage: "飞书应用凭证（FEISHU_APP_ID / FEISHU_APP_SECRET）未配置，无法外发消息",
      };
    }

    if (!this.connected) return offline;
    try {
      const generation = this.generation;
      const token = await this.getValidTenantAccessToken(false);
      if (generation !== this.generation) return offline;
      const cancelled = params.beforeDispatch?.();
      if (cancelled) return cancelled;

      // P1-4: Use chat_id whenever chatType === 'group' OR externalId starts with 'oc_'
      const receiveIdType =
        params.contact.chatType === "group" || params.contact.externalId.startsWith("oc_")
          ? "chat_id"
          : "open_id";
      const fetchImpl = this.getFetch();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FEISHU_HTTP_TIMEOUT_MS);

      try {
        const sendRes = await fetchImpl(
          `${this.getApiBaseUrl()}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              receive_id: params.contact.externalId,
              msg_type: "text",
              content: JSON.stringify({ text: params.text }),
              uuid: params.idempotencyKey,
            }),
            signal: controller.signal,
          },
        );
        const sendJson = (await sendRes.json()) as {
          code?: number;
          data?: { message_id?: string };
          msg?: string;
        };
        if (!Number.isInteger(sendJson.code)) return unknownSendOutcome();
        if (sendJson.code !== 0) {
          return {
            ok: false,
            externalSentId: null,
            errorCode: `FEISHU_ERR_${sendJson.code ?? sendRes.status}`,
            errorMessage: sendJson.msg ?? "Feishu send message failed",
          };
        }

        const messageId = sendJson.data?.message_id;
        if (!sendRes.ok || typeof messageId !== "string" || !messageId.trim()) return unknownSendOutcome();
        return { ok: true, externalSentId: messageId, errorCode: null, errorMessage: null };
      } catch {
        return unknownSendOutcome();
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        externalSentId: null,
        errorCode:
          err instanceof HttpStatusError ? "FEISHU_AUTH_FAILED" : "FEISHU_NETWORK_ERROR",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
