import { AX_PREWRITE_HOLD, isWeComAxBinding } from "@echo-relay/shared";
import type { WeComLiveChatsResponse, WeComLocalDiagnosticsResponse } from "./api";
import type {
  ActionStatus,
  AxHealth,
  AdapterType,
  Channel,
  ChannelStatus,
  Contact,
  ExecutionPath,
  GroupReplyPolicy,
  LearningSuggestionType,
  MemoryType,
  MsgType,
  PendingAction,
  Platform,
  PolicyHitCode,
  PresenceMode,
  PrivacyDomain,
  RelationTag,
  ReplyMode,
  RiskLevel,
  SystemSettings,
  TonePreset,
  WorkItemHealth,
  WorkItemKind,
  WorkVisibility,
} from "@echo-relay/shared";

export const RELATION_LABELS: Record<RelationTag, string> = {
  boss: "上级 / 老板",
  colleague: "同事",
  client: "客户 / 合作方",
  friend: "朋友",
  family: "家人",
  unknown: "未分类",
};

export const RELATION_BADGE_CLASSES: Record<RelationTag, string> = {
  boss: "bg-zinc-100 text-zinc-800 border-zinc-200",
  colleague: "bg-zinc-100 text-zinc-700 border-zinc-200",
  client: "bg-zinc-100 text-zinc-800 border-zinc-200",
  friend: "bg-zinc-100 text-zinc-700 border-zinc-200",
  family: "bg-zinc-100 text-zinc-700 border-zinc-200",
  unknown: "bg-zinc-50 text-zinc-500 border-zinc-200",
};

export const REPLY_MODE_LABELS: Record<ReplyMode, string> = {
  auto: "自动托管 (auto)",
  draft: "人工审批草稿 (draft)",
  observe: "仅观察记忆 (observe)",
  mute: "静默忽略 (mute)",
};

export const REPLY_MODE_SHORT: Record<ReplyMode, string> = {
  auto: "自动托管",
  draft: "仅草稿",
  observe: "仅观察",
  mute: "静默",
};

export const TONE_LABELS: Record<TonePreset, string> = {
  formal: "正式严谨",
  polite: "礼貌委婉",
  concise: "干练直接",
  casual: "轻松随和",
  natural: "自然贴合",
};

export const RISK_META: Record<
  RiskLevel,
  {
    label: string;
    shortLabel: string;
    badgeClass: string;
    accentBarClass: string;
    dotClass: string;
  }
> = {
  L1: {
    label: "L1 绿灯缓冲",
    shortLabel: "L1 绿灯",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
    accentBarClass: "bg-emerald-500",
    dotClass: "bg-emerald-500",
  },
  L2: {
    label: "L2 黄灯待确认",
    shortLabel: "L2 黄灯",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
    accentBarClass: "bg-amber-400",
    dotClass: "bg-amber-500",
  },
  L3: {
    label: "L3 红灯熔断",
    shortLabel: "L3 红灯",
    badgeClass: "bg-red-50 text-red-700 border-red-200",
    accentBarClass: "bg-red-500",
    dotClass: "bg-red-500",
  },
};

export const ACTION_STATUS_META: Record<
  ActionStatus,
  { label: string; badgeClass: string }
> = {
  pending: {
    label: "待人工确认",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
  buffering: {
    label: "自动缓冲倒计时",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  sending: {
    label: "发送中...",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200",
  },
  approved: {
    label: "已确认发送",
    badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
  },
  auto_sent: {
    label: "已自动发出",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  resolved_by_owner: {
    label: "机主已在原生端回复",
    badgeClass: "bg-emerald-50/70 text-emerald-700 border-emerald-200",
  },
  rejected: {
    label: "已忽略",
    badgeClass: "bg-slate-100 text-slate-600 border-slate-200",
  },
  expired: {
    label: "已撤回 / 重入作废",
    badgeClass: "bg-slate-100 text-slate-600 border-slate-200",
  },
  failed: {
    label: "发送失败",
    badgeClass: "bg-red-50 text-red-700 border-red-200",
  },
};

export function getActionRiskDisplay(action: PendingAction): {
  label: string;
  shortLabel: string;
  badgeClass: string;
  accentBarClass: string;
  dotClass: string;
} {
  if (action.riskLevel === "L3") {
    return RISK_META.L3;
  }
  if (action.riskLevel === "L1") {
    if (action.status === "buffering") {
      return RISK_META.L1;
    }
    if (action.status === "pending") {
      return {
        label: "人工待确认",
        shortLabel: "人工待确认",
        badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
        accentBarClass: "bg-amber-400",
        dotClass: "bg-amber-500",
      };
    }
    return {
      label: action.status === "auto_sent" ? "L1 自动发送" : "L1 绿灯",
      shortLabel: "L1 绿灯",
      badgeClass: RISK_META.L1.badgeClass,
      accentBarClass: RISK_META.L1.accentBarClass,
      dotClass: RISK_META.L1.dotClass,
    };
  }
  return RISK_META.L2;
}

export const EXECUTION_PATH_META: Record<
  ExecutionPath,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  workflow: {
    label: "Workflow 快速直出",
    shortLabel: "Workflow",
    badgeClass: "bg-zinc-100 text-zinc-700 border-zinc-200",
  },
  pi_agent_readonly: {
    label: "Pi Agent 只读查证",
    shortLabel: "Pi 只读",
    badgeClass: "bg-zinc-900 text-zinc-100 border-zinc-900",
  },
};

export const POLICY_HIT_LABELS: Record<PolicyHitCode, string> = {
  MONEY_OR_PAYMENT_RISK: "资金与付款红线",
  CREDENTIAL_OR_PRIVACY_RISK: "密码与隐私凭据红线",
  CONTRACT_OR_QUOTE_RISK: "合同与正式报价承诺",
  PROMPT_INJECTION_DETECTED: "Prompt 注入攻击拦截",
  UNSUPPORTED_MEDIA_TYPE: "未解析非文本附件",
  AMBIGUOUS_TARGET: "重名联系人目标歧义",
  AX_PREWRITE_HOLD: "企微写入前核验中断",
  SEND_OUTCOME_UNKNOWN: "发送结果待核对，请查看原会话",
  WECOM_RECOVERED: "中断期间补读，请人工核对",
  NEGATIVE_EMOTION_RISK: "负向情绪冲突风险",
  WORKSPACE_LEAK_RISK: "工作区路径或密钥防泄密熔断",
  GLOBAL_KILL_SWITCH: "全局熔断开关已开启",
  PRESENCE_MODE_HOLD: "当前在线模式暂缓自动回复",
  QUIET_HOURS_HOLD: "处于夜间静默时段，暂缓自动发",
  NOT_WHITELISTED: "非自动白名单联系人",
  LOW_CONFIDENCE: "模型置信度低于自动阈值",
  RATE_LIMIT_EXCEEDED: "触发单联系人频控上限",
  MAX_TURNS_REACHED: "Pi 只读查证达步数上限",
  STALE_WORK_STATE: "工作大盘快照已陈旧，转人工核对",
  WORK_BOARD_DEGRADED: "工作大盘数据源不完整，转人工核对",
  UNVERIFIED_ETA_OR_BLOCKER: "追问排期但无人工锁定 ETA，转人工确认",
  ON_DEMAND_WORKSPACE_PROBE: "本次使用了受控 Git 浅探，强制人工确认",
};

export const WORK_KIND_LABELS: Record<WorkItemKind, string> = {
  product: "产品研发",
  business: "业务推进",
  infra: "基础设施",
  personal: "个人事项",
};

export const WORK_VISIBILITY_LABELS: Record<WorkVisibility, string> = {
  private_only: "仅机主可见（不进 IM）",
  team_internal: "授权同事可见",
  cross_dept_summary: "跨部门脱敏摘要",
  external_safe: "对外安全口径",
};

export const WORK_HEALTH_META: Record<
  WorkItemHealth,
  { label: string; dotClass: string; badgeClass: string }
> = {
  green: {
    label: "正常推进",
    dotClass: "bg-emerald-500",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  amber: {
    label: "需关注",
    dotClass: "bg-amber-500",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
  red: {
    label: "异常 / 阻塞",
    dotClass: "bg-rose-500",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200",
  },
  frozen: {
    label: "已冻结 / 完结",
    dotClass: "bg-neutral-400",
    badgeClass: "bg-neutral-100 text-neutral-600 border-neutral-200",
  },
};

export const PLATFORM_LABELS: Record<Platform, string> = {
  simulator: "模拟器",
  feishu: "飞书",
  wecom: "企微桥",
  qq: "QQ OneBot",
  wechat: "微信隔离",
};

export const ADAPTER_TYPE_LABELS: Record<AdapterType, string> = {
  builtin: "内置适配器",
  external_bridge: "外部 WS 桥接",
  onebot_v11: "OneBot v11 反向 WS",
};

export const LEARNING_SUGGESTION_TYPE_META: Record<
  LearningSuggestionType,
  { label: string; badgeClass: string }
> = {
  tone_preset: {
    label: "语气偏好",
    badgeClass: "bg-violet-50 text-violet-700 border-violet-200/90",
  },
  memory_rule: {
    label: "规则建议",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200/90",
  },
  faq_template: {
    label: "FAQ 模板",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200/90",
  },
};

export const CHANNEL_STATUS_META: Record<
  ChannelStatus,
  { label: string; dotClass: string; badgeClass: string }
> = {
  online: {
    label: "在线",
    dotClass: "bg-emerald-500",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  degraded: {
    label: "降级",
    dotClass: "bg-amber-500",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
  offline: {
    label: "离线",
    dotClass: "bg-slate-300",
    badgeClass: "bg-slate-100 text-slate-600 border-slate-200",
  },
};

export const PRIVACY_DOMAIN_LABELS: Record<PrivacyDomain, string> = {
  work: "工作域",
  personal: "个人域",
};

export const MEMORY_TYPE_META: Record<
  MemoryType,
  { label: string; badgeClass: string }
> = {
  rule: {
    label: "硬规则",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200/90",
  },
  faq: {
    label: "FAQ",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200/90",
  },
  fact: {
    label: "事实",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200/90",
  },
  persona: {
    label: "人设",
    badgeClass: "bg-violet-50 text-violet-700 border-violet-200/90",
  },
};

export const MSG_TYPE_LABELS: Record<MsgType, string> = {
  text: "文本",
  image: "图片",
  voice: "语音",
  file: "文件",
  card: "卡片",
  unknown: "未知媒体",
};

export const POLISH_TAG_LABELS: Record<string, string> = {
  polite: "更委婉",
  concise: "更干练",
  formal: "更正式",
  decline: "礼貌婉拒",
  custom: "口语指令改写",
  manual_edit: "手动编辑",
  accepted: "直接采纳",
  feishu_card_approve: "飞书卡片确认",
  native_human_reply: "原生端亲手回复",
  "": "直接采纳",
};

export const PRESENCE_MODE_LABELS: Record<
  PresenceMode,
  { label: string; short: string; desc: string }
> = {
  active: {
    label: "办公在位",
    short: "办公",
    desc: "正在电脑前办公，开启「仅离开托管自动发」时暂缓 L1 自动外发",
  },
  away: {
    label: "离开托管",
    short: "离开",
    desc: "离开工位，白名单 L1 按缓冲规则自动回复",
  },
  focus: {
    label: "专注免打扰",
    short: "专注",
    desc: "专注免打扰，暂缓自动外发并沉淀至人工待办",
  },
};

export const GROUP_POLICY_LABELS: Record<GroupReplyPolicy, string> = {
  mention_only: "仅 @我 或点名",
  mention_or_keyword: "@我 / 关键词 / 近期追问（推荐）",
  all: "全部群消息均响应",
};

export function formatScopeLabel(
  scope: string,
  contactMap?: Map<string, Contact>,
): { label: string; badgeClass: string } {
  if (scope === "global") {
    return {
      label: "全局",
      badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
    };
  }
  if (scope === "domain:work") {
    return {
      label: "工作域",
      badgeClass: "bg-blue-50 text-blue-700 border-blue-200/90",
    };
  }
  if (scope === "domain:personal") {
    return {
      label: "个人域",
      badgeClass: "bg-teal-50 text-teal-700 border-teal-200/90",
    };
  }
  if (scope.startsWith("contact:")) {
    const contactId = scope.slice(8);
    const contact = contactMap?.get(contactId);
    const display = contact
      ? contact.disambiguationHint
        ? `联系人: ${contact.displayName} (${contact.disambiguationHint})`
        : `联系人: ${contact.displayName}`
      : `联系人 (${contactId.slice(0, 8)})`;
    return {
      label: display,
      badgeClass: "bg-amber-50 text-amber-800 border-amber-200/90",
    };
  }
  return {
    label: scope,
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
  };
}

export function needsSendVerification(action: PendingAction): boolean {
  return (
    action.status === "failed" && action.policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN")
  );
}

// The marker can outlive an attempt. It says nothing about a later dispatch.
export function isWeComPrewriteHold(action: PendingAction): boolean {
  return action.channelId === "wecom-local" && action.status === "pending" &&
    action.policyHits.some((hit) => hit.code === AX_PREWRITE_HOLD.code) &&
    !action.policyHits.some((hit) => hit.code === "SEND_OUTCOME_UNKNOWN");
}

export function actionOutcomeLabel(action: PendingAction): string {
  if (needsSendVerification(action)) return "发送结果待核对";
  if (action.channel?.platform === "simulator" || (!action.channel && ["sim-work", "sim-personal"].includes(action.channelId))) {
    if (action.status === "approved" || action.status === "auto_sent") return "已模拟发送";
    if (action.status === "resolved_by_owner") return "已模拟本人回复";
  }
  if (
    (action.status === "approved" || action.status === "auto_sent") &&
    isWeComAxBinding(action.channelId, action.contact?.externalId ?? "")
  )
    return "企微本机已显示";
  return ACTION_STATUS_META[action.status].label;
}

export function hasRealModelBinding(channel: Channel, settings: SystemSettings | null): boolean {
  return Boolean(settings?.llmProfiles.some((profile) =>
    profile.id === channel.llmProfileId &&
    profile.provider !== "mock" &&
    profile.allowedDomains.includes(channel.privacyDomain),
  ));
}

/** Explain known channel restrictions without treating a live connection as permission to send. */
export function channelSendHold(channel: Channel): string | null {
  if (channel.platform === "simulator") return null;
  if (channel.id === "wechat-isolated") return "微信通道只读";
  if (channel.status === "offline") return "消息通道未连接";
  if (channel.adapterType !== "external_bridge") return null;
  const caps = channel.config?.capabilities as Record<string, unknown> | undefined;
  if (!caps || caps.send_text !== true || caps.dry_run === true ||
    (caps.ax_guard === true && caps.dry_run !== false)) {
    return caps?.dry_run === true || caps?.send_text === false
      ? "本机桥处于只读模式"
      : "本机桥尚未确认发送权限";
  }
  return null;
}

export type WeComDeliveryReport = Pick<WeComLocalDiagnosticsResponse,
  "bridgeOnline" | "bridgeDryRun" | "axGuardNegotiated" | "axHealth" | "approvalCheck">;

export const WECOM_SCROLL_HINT = "请将企微当前会话滚动到底部，让最后一条消息完整显示";

export function weComSendHold(
  report: WeComDeliveryReport | null,
  action: Pick<PendingAction, "id" | "updatedAt">,
): string | null {
  const health = report?.axHealth;
  const state = health?.continuity;
  if (!report?.bridgeOnline || !health || health.ownerMode === "conflict") {
    return "企微连接状态未确认，请恢复连接后重新核对原会话";
  }
  if (state?.reason === "minimized") return "企微已最小化，请还原窗口并重新核对原会话";
  if (report.bridgeDryRun !== false || report.axGuardNegotiated !== true) return "本机桥暂不可发送，请恢复发送条件后重新核对";
  if (state?.reason === "not_at_bottom") return `${WECOM_SCROLL_HINT}，然后重新核对`;
  const waiting = "企微正文尚未重新核验，请在窗口恢复后打开原会话，等待重新核对";
  if (!state || !state.visible || state.passiveVerifiedAt || state.phase === "paused" || state.phase === "blocked" ||
      state.reason === "unavailable" || state.reason === "user_draft" || state.reason === "unverified_anchor" ||
      health.status === "waiting" || health.status === "sidebar_unavailable") return waiting;

  // Only a fresh check of this particular pending action can distinguish its
  // verified chat from unrelated gaps in the bridge-wide counters.
  const check = report.approvalCheck;
  if (check !== undefined) {
    return check?.ready === true && check.actionId === action.id && check.updatedAt === action.updatedAt
      ? null : "此待办尚未通过核验，请在企微打开对应会话，刷新状态后重新核对";
  }
  // Older servers have no per-action evidence. Keep the conservative gate.
  if (state.phase !== "watching" || state.reason !== "none" ||
      health.status !== "observing" || health.pendingReads || state.pendingHints || state.offscreen ||
      state.unresolved || !state.lastVerifiedAt || !Number.isFinite(Date.parse(state.lastVerifiedAt))) {
    return waiting;
  }
  return null;
}

export function ambiguousRecipient(contact: Contact, peers: Contact[]): boolean {
  if (isWeComAxBinding(contact.channelId, contact.externalId)) {
    return contactBindingKind(contact, peers) === "history";
  }
  const name = contact.displayName.trim().toLowerCase();
  const hint = contact.disambiguationHint.trim().toLowerCase();
  return peers.some((other) =>
    other.id !== contact.id && other.channelId === contact.channelId &&
    other.displayName.trim().toLowerCase() === name &&
    (!hint || !other.disambiguationHint.trim() || other.disambiguationHint.trim().toLowerCase() === hint),
  );
}

// A clipped message invalidates the conversation tail, not a verified
// name, department and binding in the still-readable sidebar.
export function weComSidebarBlocked(health: AxHealth | null): boolean {
  const state = health?.continuity;
  return health?.ownerMode === "conflict" || health?.status === "sidebar_unavailable" ||
    state?.phase === "paused" || (state?.phase === "blocked" && state.reason !== "not_at_bottom");
}

export function contactBindingKind(
  contact: Contact,
  peers: Contact[],
  evidence?: ReadonlySet<string> | WeComLiveChatsResponse | null,
): "history" | "bound" | "stale" | "pending" | null {
  if (contact.channelId !== "wecom-local") return null;
  if (!isWeComAxBinding(contact.channelId, contact.externalId)) {
    return contact.displayName === contact.externalId ? "history" : null;
  }
  if (evidence && "activeExternalIds" in evidence) {
    // A hidden row has not been retired. Only the saved profile can tell us
    // that a different binding replaced it, even when WeCom is offline.
    const profile = evidence.profileIdByContactId?.[contact.id];
    const current = profile && evidence.currentContactIdByProfileId?.[profile];
    if (current && current !== contact.id) return "history";
    if (!evidence.bridgeOnline || !evidence.ok || !evidence.activeExternalIds?.length ||
        !evidence.chats.length || weComSidebarBlocked(evidence.axHealth)) return "pending";
    if (profile && !current) return "pending";
    if (evidence.activeExternalIds.includes(contact.externalId)) {
      const row = evidence.chats.find((chat) => chat.externalId === contact.externalId);
      return row && row.displayName === contact.displayName && row.disambiguationHint === contact.disambiguationHint &&
        row.chatType === contact.chatType && (!row.boundContactId || row.boundContactId === contact.id)
        ? "bound" : "pending";
    }
    return current === contact.id && evidence.staleBoundContactIds.includes(contact.id) ? "stale" : "pending";
  }
  const superseded = peers.some(
    (other) =>
      isWeComAxBinding(other.channelId, other.externalId) &&
      other.displayName.trim().toLowerCase() === contact.displayName.trim().toLowerCase() &&
      other.createdAt > contact.createdAt,
  );
  if (superseded) return "history";
  if (evidence && !evidence.has(contact.externalId)) {
    return "stale";
  }
  return "bound";
}

export function isActiveAction(status: ActionStatus): boolean {
  return status === "pending" || status === "buffering";
}

export function isQueueOpenAction(status: ActionStatus): boolean {
  return status === "pending" || status === "buffering" || status === "sending";
}

/**
 * Queue priority sort:
 * 1. L3 active (top priority red alert)
 * 2. L1 buffering (live ticking countdown)
 * 3. In-flight sending
 * 4. L2 / pending manual confirmation
 * 5. Processed terminal actions sorted by updatedAt desc
 */
export function sortActionsByPriority(actions: ReadonlyArray<PendingAction>): PendingAction[] {
  const rank = (a: PendingAction): number => {
    if (isQueueOpenAction(a.status)) {
      if (a.riskLevel === "L3" && a.status !== "sending") return 0;
      if (a.riskLevel === "L1" && a.status === "buffering") return 1;
      if (a.status === "sending") return 2;
      if (a.riskLevel === "L2" || a.status === "pending") return 3;
      return 4;
    }
    return 10;
  };

  return [...actions].sort((a, b) => {
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    if (a.status === "buffering" && b.status === "buffering") {
      const aSend = a.bufferSendAt ? Date.parse(a.bufferSendAt) : Number.MAX_SAFE_INTEGER;
      const bSend = b.bufferSendAt ? Date.parse(b.bufferSendAt) : Number.MAX_SAFE_INTEGER;
      if (aSend !== bSend) return aSend - bSend;
    }
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function weComCallbackConfigured(config?: Channel["config"]): boolean {
  return typeof config?.callbackEnabled === "boolean"
    ? config.callbackEnabled
    : Boolean(config?.token && config.encodingAesKey);
}

export function bufferCountdown(
  action: Pick<PendingAction, "status" | "createdAt" | "bufferSendAt">,
  nowMs: number,
  l1BufferSeconds = 8,
) {
  const deadline = action.bufferSendAt ? Date.parse(action.bufferSendAt) : NaN;
  if (action.status !== "buffering" || !Number.isFinite(deadline)) {
    return { remainingSec: 0, progressPct: 0 };
  }
  // The last idle tick can predate a new action. A delayed event, on the
  // other hand, must use the original deadline, never start a fresh buffer.
  const created = Date.parse(action.createdAt);
  const start = Number.isFinite(created) ? created : deadline - l1BufferSeconds * 1000;
  const remainingMs = Math.max(0, deadline - Math.max(start, nowMs));
  return {
    remainingSec: remainingMs / 1000,
    progressPct: (remainingMs / Math.max(1, deadline - start)) * 100,
  };
}

export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

export interface DiffToken {
  type: "same" | "removed" | "added";
  text: string;
}

/**
 * Lightweight character/clause diff (LCS-based with safe length cap) for Chinese & English feedback diffs.
 */
export function computeTextDiff(original: string, revised: string): {
  left: DiffToken[];
  right: DiffToken[];
} {
  if (original === revised) {
    return {
      left: [{ type: "same", text: original }],
      right: [{ type: "same", text: revised }],
    };
  }

  const a = Array.from(original);
  const b = Array.from(revised);

  // Guard against overly large inputs in O(n*m) table
  if (a.length * b.length > 60000) {
    return {
      left: [{ type: "removed", text: original }],
      right: [{ type: "added", text: revised }],
    };
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = nextRow[j + 1] + 1;
      } else {
        row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
  }

  const left: DiffToken[] = [];
  const right: DiffToken[] = [];

  const pushToken = (arr: DiffToken[], type: DiffToken["type"], ch: string) => {
    const last = arr[arr.length - 1];
    if (last && last.type === type) {
      last.text += ch;
    } else {
      arr.push({ type, text: ch });
    }
  };

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      pushToken(left, "same", a[i]);
      pushToken(right, "same", b[j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushToken(left, "removed", a[i]);
      i += 1;
    } else {
      pushToken(right, "added", b[j]);
      j += 1;
    }
  }

  while (i < m) {
    pushToken(left, "removed", a[i]);
    i += 1;
  }
  while (j < n) {
    pushToken(right, "added", b[j]);
    j += 1;
  }

  return { left, right };
}

const AX_OBSERVATIONS: Record<AxHealth["status"], string> = {
  waiting: "等待扫描",
  observing: "最近已扫描",
  sidebar_unavailable: "会话列表不可读",
  identity_conflict: "同名会话已暂停",
  gap: "上次读取有断档",
  observation_incomplete: "部分会话待复查",
  read_pending: "正在补读",
};

export function axObservation(bridgeOnline: boolean, health: AxHealth | null) {
  if (!bridgeOnline) return "桥未连接，正文读取暂停";
  if (!health) return "暂无近期报告";
  if (health.ownerMode === "conflict") return "旧桥未接入或已变更";
  const state = health.continuity;
  if (!state) return AX_OBSERVATIONS[health.status];
  if (state.reason === "minimized") return state.phase === "paused" && state.passiveVerifiedAt
    ? "窗口已最小化，已核验当前会话正文" : "窗口已最小化，仅观察提示";
  if (state.reason === "not_at_bottom") return "最新消息未完整显示，正文核验暂停";
  if (state.phase === "paused" || state.phase === "blocked") {
    return state.reason === "user_draft" ? "有未发送的草稿，暂停读取" : "正文读取暂停";
  }
  if (state.phase === "review") return "需人工核对";
  if (state.phase === "recovering") return "正文待补读";
  if (state.unresolved) return "需人工核对";
  if (health.status !== "observing") return AX_OBSERVATIONS[health.status];
  if (state.pendingHints || health.pendingReads) return "正文待补读";
  return state.lastVerifiedAt ? "最近已核验正文" : "观察中，正文尚未核验";
}

export function weComPickerIssue(code?: string | null) {
  switch (code) {
    case "AX_WINDOW_MINIMIZED":
      return {
        title: "企业微信主窗口已最小化",
        hint: "请还原企微主窗口，保持左侧会话列表可见。回到这里会自动刷新，也可点「刷新列表」。",
        retryOnFocus: true,
      };
    case "WECOM_NOT_RUNNING":
    case "WINDOW_NOT_FOUND":
      return {
        title: code === "WECOM_NOT_RUNNING" ? "未检测到企业微信" : "未找到企微主窗口",
        hint: "请打开并登录企业微信，切到「消息」页后回到这里刷新。",
        retryOnFocus: true,
      };
    case "CHAT_LIST_NOT_FOUND":
      return {
        title: "未找到企微左侧会话列表",
        hint: "请切到企微「消息」页，退出搜索或通讯录，再回到这里刷新。",
        retryOnFocus: true,
      };
    case "AX_NOT_TRUSTED":
      return {
        title: "企微桥没有读取窗口的权限",
        hint: "macOS 请检查「隐私与安全性 → 辅助功能」授权。Windows 请让企微与 EchoRelay 以相同权限级别运行。",
        retryOnFocus: true,
      };
    case "AX_OWNER_BUSY":
    case "BRIDGE_TIMEOUT":
      return { title: "企微桥暂时忙碌", hint: "请稍后点「刷新列表」。", retryOnFocus: false };
    default:
      return {
        title: "暂时无法读取企微会话列表",
        hint: "请确认企微主窗口没有最小化，切到「消息」页后点「刷新列表」。若仍失败，请检查设置中的企微桥状态。",
        retryOnFocus: code === "AX_SIDEBAR_UNAVAILABLE",
      };
  }
}

export const WECOM_WINDOWS_BRIDGE_GUIDE =
  "Windows 本机桥默认只读，可同步来信和拟稿。手动开启受控发送后，仍需逐条核验会话和最新来信。";

// This describes the open conversation only. It cannot decide whether a
// selected contact, a pending action or another chat has a working button.
export function weComMacButtonHint(
  state: (Pick<WeComLocalDiagnosticsResponse, "bridgeOnline" | "bridgeDryRun" | "axHealth"> &
    (Pick<WeComLocalDiagnosticsResponse, "hostPlatform" | "axGuardNegotiated"> | Pick<WeComLiveChatsResponse, "ok">)) | null,
): string | null {
  const health = state?.axHealth;
  if (!state?.bridgeOnline || state.bridgeDryRun !== false || !health ||
      health.macSendAction !== "button" || health.macButtonUnavailable !== true ||
      health.ownerMode === "conflict" || health.status === "identity_conflict" ||
      health.status === "sidebar_unavailable" || health.continuity?.phase === "paused") return null;
  if ("ok" in state ? !state.ok : !state.axGuardNegotiated || state.hostPlatform === "win32") return null;
  return "企微当前会话的发送按钮无法核验，暂不能用按钮发送。可保留绑定和草稿。确认单按 Return 会发送后，可在 Mac 托盘停止本机桥，选择「本次允许定向 Return」，再启动本机桥。";
}

export function axDiagnosticLabels(state: {
  bridgeOnline: boolean;
  bridgeDryRun: boolean;
  axProbed: boolean;
  axAuthorized: boolean;
  axGuardNegotiated: boolean;
  axHealth: AxHealth | null;
  hostPlatform?: string;
}) {
  return {
    connection: !state.bridgeOnline ? "未连接"
      : state.axHealth?.ownerMode === "paired" ? "已连接 · 归档已接入"
      : state.axHealth?.ownerMode === "standalone" ? "已连接 · 独立运行" : "已连接",
    permission: !state.axProbed ? "未探明" : state.axAuthorized ? "已授权" : "未授权",
    observation: axObservation(state.bridgeOnline, state.axHealth),
    mode: !state.bridgeOnline
      ? "桥未连接"
      : state.axHealth?.ownerMode === "conflict" ? "已暂停操作企微"
      : state.bridgeDryRun
        ? "只读试运行"
        : !state.axGuardNegotiated
          ? "未协商本机复核"
          : state.hostPlatform === "win32" ? "受控发送，须逐条核验"
          : state.axHealth?.macSendAction === "verified_return" ? "逐条复核 · 定向 Return"
          : state.axHealth?.macSendAction === "button" ? "逐条复核 · 仅用发送按钮"
          : "逐条复核，自动回复另需授权",
  };
}
