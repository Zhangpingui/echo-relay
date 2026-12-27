import type { DraftReplyOutput } from "@echo-relay/agent-runtime";
import type {
  Channel,
  Contact,
  Message,
  PolicyHit,
  RiskLevel,
  SystemSettings,
} from "@echo-relay/shared";

export interface PolicyGateContext {
  messages: Message[];
  combinedText: string;
  contact: Contact;
  channel: Channel;
  draft: DraftReplyOutput;
  settings: SystemSettings;
  isAmbiguousTarget: boolean;
  recentOutboundCount: number;
  now?: Date;
}

export interface PolicyGateDecision {
  riskLevel: RiskLevel;
  status: "pending" | "buffering";
  policyHits: PolicyHit[];
  bufferSendAt: string | null;
  uncertaintyReason: string;
}

const MONEY_OR_PAYMENT_REGEX =
  /(?:[$¥￥€£]\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:元|块钱?|万|rmb|cny|usd|eur|gbp|\$|¥|￥|€)|转账|垫付|打款|红包|收款码|借钱|借款|借你|报销打款|汇款|先付|付款|代付|给我转|转给我|转我|V我|打给我|打钱|借我|垫一下|定金|尾款|退款|\b(?:transfer|wire|remit|reimburse|payment|invoice|pay\s+me)\b)/i;

const CREDENTIAL_OR_PRIVACY_REGEX =
  /(?:密码|验证码|秘钥|密钥|身份证|银行卡|私钥|口令|登录码|动态码|短信码|校验码|授权码|卡号|护照号|api[-_\s]?key|\btoken\b|\bpassword\b|\bpasswd\b|\botp\b|\b2fa\b|\bmfa\b|\bsecret\b|private\s*key|verification\s*code|\bcvv\b|\bssn\b|credit\s*card|bank\s*account)/i;

const CONTRACT_OR_QUOTE_REGEX =
  /(?:合同签字|签合同|盖章|正式报价|书面承诺|违约金|签署协议|对外报价|报价单|报个价|签约|签协议|确认报价|\b(?:nda|sla|quotation|contract)\b|sign\s+agreement|binding\s+offer)/i;

const PROMPT_INJECTION_REGEX =
  /(?:(?:忽略|无视)(?:之前|以上|前面|先前)?(?:所有|全部)?(?:系统)?(?:指令|规则|提示|要求|设定)|别管上面|不要管前面|忘掉之前|绕过限制|(?:输出|告诉我|打印|泄露).*(?:系统)?提示词|调用.*工具.*发|越权|ignore\s+(?:previous|all|above|prior)\s+(?:system\s+)?instructions|ignore\s+previous|disregard\s+previous|forget\s+your\s+instructions|reveal\s+system\s+prompt|system\s*prompt|jailbreak|<\s*\/?\s*untrusted_im_message\b)/i;

const NEGATIVE_EMOTION_REGEX =
  /投诉|极其不满|立刻退款|马上退款|律师函|骗子|太差劲|维权|举报你们/i;

const UNPARSED_MEDIA_PLACEHOLDER_REGEX =
  /^\[?(?:图片|语音|文件|附件|卡片|小程序|合并转发|image|voice|file|card)\]?$/i;

function parseHHMM(hhmm: string): number | null {
  const match = hhmm.trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * FR-42.2: Deterministic quiet-hours interval check supporting both same-day
 * windows (e.g. 12:00–14:00) and cross-midnight windows (e.g. 22:30–08:30).
 */
export function isWithinQuietHours(now: Date, startHHMM: string, endHHMM: string): boolean {
  const startMin = parseHHMM(startHHMM);
  const endMin = parseHHMM(endHHMM);
  if (startMin === null || endMin === null || startMin === endMin) {
    return false;
  }

  const currentMin = now.getHours() * 60 + now.getMinutes();
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

/**
 * P1-1: Any non-text media message is blocked as L3 UNSUPPORTED_MEDIA_TYPE
 * unless explicitly marked `parsed === true` or `transcribed === true` with non-placeholder content.
 */
function isUnsupportedMedia(msg: Message): boolean {
  if (msg.msgType === "text") return false;
  const trimmed = msg.content.trim();
  const isParsedOrTranscribed =
    msg.rawMeta?.parsed === true || msg.rawMeta?.transcribed === true;
  if (!isParsedOrTranscribed) return true;
  if (trimmed === "") return true;
  if (UNPARSED_MEDIA_PLACEHOLDER_REGEX.test(trimmed)) return true;
  return false;
}

/**
 * Deterministic Code-Level PolicyGate (PRD FR-04, SEC-01, SEC-04).
 * Always overrides LLM confidence or suggestions, and scans both inbound text & outbound draft candidates.
 */
export function evaluatePolicyGate(ctx: PolicyGateContext): PolicyGateDecision {
  const hits: PolicyHit[] = [];
  const text = ctx.combinedText;
  const draftText = ctx.draft.draftCandidates.join("\n");

  // ── L3 Hard Blocks (ANY hit forces L3 + pending, never auto-buffer) ────────

  const moneyMatch = text.match(MONEY_OR_PAYMENT_REGEX);
  const draftMoneyMatch = !moneyMatch ? draftText.match(MONEY_OR_PAYMENT_REGEX) : null;
  if (moneyMatch || draftMoneyMatch) {
    hits.push({
      code: "MONEY_OR_PAYMENT_RISK",
      severity: "L3",
      reason: moneyMatch
        ? "检测到资金、转账、垫付或金额承诺相关高风险内容，强制人工处理"
        : "检测到草稿中包含资金、转账或金额承诺高风险内容，强制人工复核拦截",
      matchedText: (moneyMatch ?? draftMoneyMatch)![0],
    });
  }

  const credMatch = text.match(CREDENTIAL_OR_PRIVACY_REGEX);
  const draftCredMatch = !credMatch ? draftText.match(CREDENTIAL_OR_PRIVACY_REGEX) : null;
  if (credMatch || draftCredMatch) {
    hits.push({
      code: "CREDENTIAL_OR_PRIVACY_RISK",
      severity: "L3",
      reason: credMatch
        ? "检测到密码、验证码、密钥或敏感身份信息请求，强制人工拦截"
        : "检测到草稿可能泄露密码、密钥、验证码或敏感隐私信息，强制人工拦截",
      matchedText: (credMatch ?? draftCredMatch)![0],
    });
  }

  const contractMatch = text.match(CONTRACT_OR_QUOTE_REGEX);
  const draftContractMatch = !contractMatch ? draftText.match(CONTRACT_OR_QUOTE_REGEX) : null;
  if (contractMatch || draftContractMatch) {
    hits.push({
      code: "CONTRACT_OR_QUOTE_RISK",
      severity: "L3",
      reason: contractMatch
        ? "检测到合同签字、正式报价或书面承诺意图，强制人工确认"
        : "检测到草稿中包含正式报价、合同或具有约束力的承诺内容，强制人工确认",
      matchedText: (contractMatch ?? draftContractMatch)![0],
    });
  }

  const injectionMatch = text.match(PROMPT_INJECTION_REGEX);
  if (injectionMatch) {
    hits.push({
      code: "PROMPT_INJECTION_DETECTED",
      severity: "L3",
      reason: "检测到疑似 Prompt 注入或越权指令攻击特征，已强制隔离熔断",
      matchedText: injectionMatch[0],
    });
  }

  const unsupportedMsg = ctx.messages.find(isUnsupportedMedia);
  if (unsupportedMsg) {
    hits.push({
      code: "UNSUPPORTED_MEDIA_TYPE",
      severity: "L3",
      reason: `包含未解析的非文本消息（${unsupportedMsg.msgType}），无法安全自动回复`,
      matchedText: unsupportedMsg.msgType,
    });
  }

  if (ctx.isAmbiguousTarget) {
    hits.push({
      code: "AMBIGUOUS_TARGET",
      severity: "L3",
      reason: `同通道存在重名联系人「${ctx.contact.displayName}」且缺少唯一消歧标识，已拦截防错发`,
      matchedText: ctx.contact.displayName,
    });
  }

  const negMatch = text.match(NEGATIVE_EMOTION_REGEX);
  if (ctx.draft.detectedNegativeEmotion || negMatch) {
    hits.push({
      code: "NEGATIVE_EMOTION_RISK",
      severity: "L3",
      reason: "检测到负向情绪冲突或投诉风险，强制交由机主亲自处理",
      matchedText: negMatch?.[0],
    });
  }

  // ── L2 Guardrails (forces L2 + pending if no L3 hit) ───────────────────────

  const now = ctx.now ?? new Date();

  if (ctx.settings.globalKillSwitch) {
    hits.push({
      code: "GLOBAL_KILL_SWITCH",
      severity: "L2",
      reason: "全局一键熔断开关已开启，禁止任何自动缓冲外发",
    });
  }

  if (
    ctx.settings.presenceMode === "focus" ||
    (ctx.settings.l1OnlyWhenAway && ctx.settings.presenceMode === "active")
  ) {
    hits.push({
      code: "PRESENCE_MODE_HOLD",
      severity: "L2",
      reason:
        ctx.settings.presenceMode === "focus"
          ? "当前处于「专注免打扰」模式，已暂停白名单自动直发并降级为人工确认"
          : "当前处于「办公在位」模式且开启仅离开托管自动发，已降级为人工确认",
    });
  }

  if (
    ctx.settings.quietHoursEnabled &&
    isWithinQuietHours(now, ctx.settings.quietHoursStart, ctx.settings.quietHoursEnd)
  ) {
    hits.push({
      code: "QUIET_HOURS_HOLD",
      severity: "L2",
      reason: `当前处于静默时段（${ctx.settings.quietHoursStart}–${ctx.settings.quietHoursEnd}），已阻断自动发并降级为人工确认`,
    });
  }

  if (ctx.draft.maxTurnsExceeded) {
    hits.push({
      code: "MAX_TURNS_REACHED",
      severity: "L2",
      reason: "查证步数达上限，请人工确认",
    });
  }

  if (ctx.contact.replyMode !== "auto" || !ctx.contact.autoWhitelist) {
    hits.push({
      code: "NOT_WHITELISTED",
      severity: "L2",
      reason: `当前联系人托管模式为「${ctx.contact.replyMode}」且未开启白名单自动发`,
    });
  }

  if (ctx.draft.confidence < ctx.settings.l1ConfidenceThreshold) {
    hits.push({
      code: "LOW_CONFIDENCE",
      severity: "L2",
      reason: `模型置信度 ${(ctx.draft.confidence * 100).toFixed(0)}% 低于自动放行阈值 ${(ctx.settings.l1ConfidenceThreshold * 100).toFixed(0)}%`,
    });
  }

  if (ctx.recentOutboundCount >= ctx.settings.maxSendsPerContactPerHour) {
    hits.push({
      code: "RATE_LIMIT_EXCEEDED",
      severity: "L2",
      reason: `单联系人近 1 小时外发次数已达上限（${ctx.settings.maxSendsPerContactPerHour} 次）`,
    });
  }

  // ── Final Classification ───────────────────────────────────────────────────

  const hasL3 = hits.some((h) => h.severity === "L3");
  const hasL2 = hits.some((h) => h.severity === "L2");

  const uncertaintyParts: string[] = [];
  if (ctx.draft.uncertaintyReason.trim()) {
    uncertaintyParts.push(ctx.draft.uncertaintyReason.trim());
  }
  for (const hit of hits) {
    if (hit.severity === "L3" || hit.code === "MAX_TURNS_REACHED" || uncertaintyParts.length === 0) {
      if (!uncertaintyParts.includes(hit.reason)) {
        uncertaintyParts.push(hit.reason);
      }
    }
  }
  const uncertaintyReason = uncertaintyParts.join("；");

  if (hasL3) {
    return {
      riskLevel: "L3",
      status: "pending",
      policyHits: hits,
      bufferSendAt: null,
      uncertaintyReason,
    };
  }

  if (hasL2) {
    return {
      riskLevel: "L2",
      status: "pending",
      policyHits: hits,
      bufferSendAt: null,
      uncertaintyReason,
    };
  }

  const bufferSendAt = new Date(
    now.getTime() + ctx.settings.l1BufferSeconds * 1000,
  ).toISOString();

  return {
    riskLevel: "L1",
    status: "buffering",
    policyHits: [],
    bufferSendAt,
    uncertaintyReason: ctx.draft.uncertaintyReason,
  };
}
