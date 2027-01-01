import type { DraftReplyOutput } from "@echo-relay/agent-runtime";
import type {
  Channel,
  Contact,
  Message,
  PolicyHit,
  RiskLevel,
  SystemSettings,
  WorkBoardTrustHeader,
} from "@echo-relay/shared";
import { detectSensitiveWorkspaceLeak } from "../work/reconciler.js";

export interface PolicyGateContext {
  messages: Message[];
  combinedText: string;
  contact: Contact;
  channel: Channel;
  draft: DraftReplyOutput;
  settings: SystemSettings;
  isAmbiguousTarget: boolean;
  recentOutboundCount: number;
  probedWorkItemIds?: Set<string>;
  boardTrust?: WorkBoardTrustHeader;
  now?: Date;
}

export interface PolicyGateDecision {
  riskLevel: RiskLevel;
  status: "pending" | "buffering";
  policyHits: PolicyHit[];
  bufferSendAt: string | null;
  uncertaintyReason: string;
}

export const WECOM_RECOVERED_HIT: PolicyHit = {
  code: "WECOM_RECOVERED",
  severity: "L2",
  reason: "中断期间补读的消息，请先核对企微会话和最新回复。",
};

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

const ETA_ASK_OR_PROMISE_REGEX =
  /(?:什么时候(?:能|可以)?(?:好|完|给|上线|发版|交付|测)|几点(?:能|可以)?(?:好|完|给|上线)|今天(?:能|可以)?(?:好|上线|发版|完)|明天(?:能|可以)?(?:好|上线|发版)|本周(?:能|可以)?(?:好|上线|发版)|给个时间|多久(?:能)?好|排期|截止|\b(?:ddl|deadline|eta)\b)/i;

const DRAFT_DELIVERY_PROMISE_REGEX =
  /(?:预计.{0,12}(?:上线|发版|交付|完成|搞定|提测|修好|给到|好)|(?:今天|明天|后天|本周|下周|周[一二三四五六日天]|月底|\d+号|\d+点)(?:能|可以|一定|准时|预计|会)?(?:上线|发版|交付|完成|搞定|提测|修好|给到)|排期(?:定在|是|为|到).{0,8}(?:周|月|号|天|今天|明天))/i;

const DRAFT_BLOCKER_CLAIM_REGEX =
  /(?:卡在|阻塞在|存在阻塞|被.{1,10}拦住|依赖.{1,10}未就绪|被迫延期|暂时延期|\b(?:blocked\s+by|blocker)\b)/i;

// Match explicit inability to establish a fact, not a generic low-score note.
// 0.85 is the draft runtime's boundary for a low-confidence model answer.
const UNVERIFIED_FACT_REGEX =
  /(?:无法|未能|不能|尚未)(?:确认|核实|核对|判断|验证)|不确定|缺少(?:可靠|确切)?(?:依据|证据|信息)|\b(?:uncertain|unable to (?:confirm|verify)|cannot (?:confirm|verify))\b/i;

const NON_COMMITTAL_ETA_REGEX =
  /^(?:暂不定|待定|不确定|未定|看情况|视情况|暂未确定|待确认|tbd|unknown|n\/a|-+|无)$/i;

export const WORK_PROGRESS_QUERY_REGEX =
  /(?:进展|进度|做到哪|做完了吗|修完了吗|改完了吗|上线|发版|联调|提测|验收|卡在哪|阻塞|排期|什么时候好|\b(?:status|progress|eta|deploy|release|blocker)\b)/i;

function isVerifiedOwnerEta(rawEta: string): boolean {
  const cleaned = rawEta.trim();
  if (!cleaned) return false;
  return !NON_COMMITTAL_ETA_REGEX.test(cleaned);
}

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
 * Scans stateless Quick-Draft polished output for workspace leaks and L3 redlines
 * (money/payment, credentials/OTP, contracts/quotes) so the user gets an explicit warning
 * before copying the text into any IM window.
 */
export function scanQuickPolishRedlines(text: string): string | null {
  const leak = detectSensitiveWorkspaceLeak(text);
  if (leak.hit) {
    return `检测到润色结果包含受限敏感特征（${leak.category ?? "SENSITIVE"}），请人工脱敏后再复制发送`;
  }
  if (CREDENTIAL_OR_PRIVACY_REGEX.test(text)) {
    return "检测到润色结果涉及密码/验证码/密钥或敏感凭据，请人工核实后再复制发送";
  }
  if (MONEY_OR_PAYMENT_REGEX.test(text)) {
    return "检测到润色结果涉及转账/金额/付款信息，请人工核实后再复制发送";
  }
  if (CONTRACT_OR_QUOTE_REGEX.test(text)) {
    return "检测到润色结果涉及合同/正式报价/书面承诺，请人工核实后再复制发送";
  }
  return null;
}

/** Use the same outbound red lines for drafts, polishes and the final wire text. */
export function scanDraftRisks(draftText: string, text = ""): PolicyHit[] {
  const hits: PolicyHit[] = [];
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

  // Phase 6 SEC-602 / P1-05: Shared comprehensive leak detector; NEVER store raw secret substring in matchedText
  const leakCheck = detectSensitiveWorkspaceLeak(draftText);
  if (leakCheck.hit) {
    hits.push({
      code: "WORKSPACE_LEAK_RISK",
      severity: "L3",
      reason: `检测到草稿可能包含受限敏感特征（${leakCheck.category ?? "SENSITIVE"}），已触发 L3 防泄密熔断`,
      matchedText: `[REDACTED:${leakCheck.category ?? "LEAK"}]`,
    });
  }

  return hits;
}

/** Mutable L1 prerequisites must hold at draft creation and again at dispatch. */
export function autoSendHolds(ctx: Pick<PolicyGateContext, "contact" | "settings" | "recentOutboundCount" | "now"> & {
  draft: Pick<DraftReplyOutput, "confidence" | "maxTurnsExceeded">;
}): PolicyHit[] {
  const hits: PolicyHit[] = [];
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
      reason: ctx.contact.replyMode !== "auto"
        ? "当前联系人未开启自动托管"
        : "当前联系人已选择自动托管，尚未加入白名单",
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

  return hits;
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

  hits.push(...scanDraftRisks(draftText, text));

  if (ctx.channel.id === "wecom-local" && ctx.messages.some((m) => m.rawMeta?.wecom_recovered === true)) {
    hits.push(WECOM_RECOVERED_HIT);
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

  hits.push(...autoSendHolds(ctx));

  // ── Phase 6 Live Work-Progress Guardrails (FR-607, P1-02, P1-03, P1-04, P1-10) ──
  const workCards = ctx.draft.workProgressCards ?? [];
  const isWorkProgressQuery = WORK_PROGRESS_QUERY_REGEX.test(text);
  const usedOnDemandProbe =
    Boolean(ctx.probedWorkItemIds && ctx.probedWorkItemIds.size > 0) ||
    workCards.some((c) => c.onDemandProbeUsed || c.sourceCoverage === "shallow_probe");

  if (usedOnDemandProbe) {
    hits.push({
      code: "ON_DEMAND_WORKSPACE_PROBE",
      severity: "L2",
      reason: "本次回复依赖按需 Git 元数据浅探快照（尚未经全量对账或人工确认），强制转人工确认",
    });
  }

  // P1-02: Missing progress evidence fails CLOSED on work progress queries
  if (isWorkProgressQuery && workCards.length === 0) {
    hits.push({
      code: "STALE_WORK_STATE",
      severity: "L2",
      reason: "对方询问工作进展，但当前无已授权且命中的工作大盘依据，强制转人工确认防止凭空编造",
    });
  } else if (isWorkProgressQuery && workCards.some((c) => c.isStale)) {
    const oldest = Math.max(...workCards.filter((c) => c.isStale).map((c) => c.ageMinutes));
    hits.push({
      code: "STALE_WORK_STATE",
      severity: "L2",
      reason: `引用的工作大盘快照已陈旧（约 ${oldest} 分钟前），强制转人工确认防止误报进度`,
    });
  }

  // P1-10: Check authoritative full-board trust (unless ALL matched cards are owner-signed external_safe statements)
  const allExternalOwnerSigned =
    workCards.length > 0 && workCards.every((c) => c.visibilityApplied === "external_safe");
  const boardTrustDegraded =
    !allExternalOwnerSigned &&
    (Boolean(ctx.boardTrust?.trustDegraded) || workCards.some((c) => c.isBoardDegraded));

  if (isWorkProgressQuery && boardTrustDegraded) {
    const trustNote = ctx.boardTrust?.reasons?.[0] ?? "上轮对账数据源不完整或存在未收敛高优漂移";
    hits.push({
      code: "WORK_BOARD_DEGRADED",
      severity: "L2",
      reason: `工作大盘可信度降级（${trustNote}），强制转人工确认`,
    });
  }

  // P1-03: Strict project-specific ETA & outgoing delivery/blocker claim verification
  const asksEta = ETA_ASK_OR_PROMISE_REGEX.test(text);
  const draftMakesDeliveryPromise =
    (isWorkProgressQuery || workCards.length > 0) && DRAFT_DELIVERY_PROMISE_REGEX.test(draftText);

  if (asksEta || draftMakesDeliveryPromise) {
    // Only allow verified ETA when there is an unambiguous single matched project with a concrete non-placeholder ownerEta
    const eligibleCards = workCards.filter((c) => c.visibilityApplied !== "external_safe");
    const explicitCards = eligibleCards.filter((c) => c.explicitMatch);
    const targetCards = explicitCards.length > 0 ? explicitCards : eligibleCards;
    const hasUnambiguousVerifiedEta =
      targetCards.length === 1 && isVerifiedOwnerEta(targetCards[0].ownerEta);

    if (!hasUnambiguousVerifiedEta) {
      hits.push({
        code: "UNVERIFIED_ETA_OR_BLOCKER",
        severity: "L2",
        reason:
          "涉及具体上线/交付排期承诺，但未匹配到唯一项目的机主锁定有效 ETA（含「暂不定」或跨项目歧义），强制转人工确认",
      });
    }
  }

  // Check unsupported blocker claims in outbound draft
  if (
    (isWorkProgressQuery || workCards.length > 0) &&
    DRAFT_BLOCKER_CLAIM_REGEX.test(draftText) &&
    !workCards.some((c) => c.blockers.length > 0) &&
    !hits.some((h) => h.code === "UNVERIFIED_ETA_OR_BLOCKER")
  ) {
    hits.push({
      code: "UNVERIFIED_ETA_OR_BLOCKER",
      severity: "L2",
      reason: "草稿声称存在阻塞或延期，但引用的工作大盘项目未登记该阻塞项，强制转人工确认",
    });
  }

  // ── Final Classification ───────────────────────────────────────────────────

  const hasL3 = hits.some((h) => h.severity === "L3");
  const needsReview = ctx.draft.requiresReview === true ||
    (ctx.draft.confidence < 0.85 && UNVERIFIED_FACT_REGEX.test(ctx.draft.uncertaintyReason));
  const hasL2 = needsReview || hits.some((h) => h.severity === "L2");

  const uncertaintyParts: string[] = [];
  if (ctx.draft.uncertaintyReason.trim()) {
    uncertaintyParts.push(ctx.draft.uncertaintyReason.trim());
  } else if (needsReview) {
    uncertaintyParts.push("模型未提供可自动发送的可靠回复，请人工核对。");
  }
  for (const hit of hits) {
    if (hit.severity === "L3" || hit.code === "MAX_TURNS_REACHED" || hit.code === "WECOM_RECOVERED" || uncertaintyParts.length === 0) {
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
    (ctx.now?.getTime() ?? Date.now()) + ctx.settings.l1BufferSeconds * 1000,
  ).toISOString();

  return {
    riskLevel: "L1",
    status: "buffering",
    policyHits: [],
    bufferSendAt,
    uncertaintyReason: ctx.draft.uncertaintyReason,
  };
}
