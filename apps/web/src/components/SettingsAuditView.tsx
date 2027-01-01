"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MASKED_API_KEY_PLACEHOLDER,
  WORK_SCAN_INTERVAL_DEFAULT,
  WORK_SCAN_INTERVAL_MAX,
  WORK_SCAN_INTERVAL_MIN,
  WORK_SOFT_TTL_DEFAULT,
  WORK_SOFT_TTL_MAX,
  WORK_SOFT_TTL_MIN,
  formatReplyWithDisclosure,
  type AuditLog,
  type Channel,
  type DesktopPrivacyMode,
  type GroupReplyPolicy,
  type LlmProfile,
  type PrivacyDomain,
  type ReplayEvaluationReport,
  type ReplyDisclosureMode,
  type ReplyDisclosurePosition,
  type ReplyMode,
  type SystemSettings,
} from "@echo-relay/shared";
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Unplug,
} from "lucide-react";
import {
  type TestLlmProfileResponse,
  type WeComArchiveImportResponse,
  connectFeishu,
  connectOneBot,
  connectWeComApp,
  disconnectFeishu,
  disconnectOneBot,
  disconnectWeComApp,
  getOneBotWsExampleUrl,
  importWeComArchiveHistory,
  runReplayEvaluation,
  testLlmProfile,
  updateChannel,
  updateSettings,
} from "@/lib/api";
import { useWeComDiagnostics, WeComContinuity } from "./WeComContinuity";
import {
  formatQuickDraftShortcut,
  getClientPlatformInfo,
  openMacAccessibilitySettings,
  type ClientOs,
} from "@/lib/desktop-bridge";
import {
  axDiagnosticLabels,
  hasRealModelBinding,
  CHANNEL_STATUS_META,
  GROUP_POLICY_LABELS,
  PRIVACY_DOMAIN_LABELS,
  REPLY_MODE_SHORT,
  formatDateTime,
  weComCallbackConfigured,
} from "@/lib/labels";

interface SettingsAuditViewProps {
  channels: Channel[];
  settings: SystemSettings | null;
  auditLogs: AuditLog[];
  initialSubTab?: SettingsSubTab | null;
  onInitialSubTabConsumed?: () => void;
  autoRunReplay?: boolean;
  onAutoRunReplayConsumed?: () => void;
  autoFocusApiKey?: boolean;
  onAutoFocusApiKeyConsumed?: () => void;
  onSettingsUpdated: (settings: SystemSettings) => void;
  onChannelUpdated: (channel: Channel) => void;
  onRefreshAuditLogs: () => Promise<void>;
  onArchiveImported?: () => Promise<void>;
  onOpenQuickDraft?: () => void;
  onOpenSimulator?: () => void;
  onNotify: (message: string, tone?: "success" | "error" | "info") => void;
}

export type SettingsSubTab = "models" | "channels" | "rules" | "eval";
type RealChannelFormKind = "feishu" | "onebot" | "wecom_local" | "wecom_app" | null;

function getRealChannelFormKind(ch: Channel): RealChannelFormKind {
  if (ch.id === "feishu-main" || ch.platform === "feishu") return "feishu";
  if (ch.id === "qq-onebot" || ch.platform === "qq") return "onebot";
  if (ch.id === "wecom-app" || (ch.platform === "wecom" && ch.adapterType === "builtin")) {
    return "wecom_app";
  }
  if (ch.id === "wecom-local" || (ch.platform === "wecom" && ch.adapterType === "external_bridge")) {
    return "wecom_local";
  }
  return null;
}

function readConfigString(config: Record<string, unknown> | undefined, key: string): string {
  const val = config?.[key];
  if (typeof val === "string") return val;
  if (typeof val === "number") return String(val);
  return "";
}

function savedSecret(config: Channel["config"] | undefined, key: string) {
  return config?.[key] === MASKED_API_KEY_PLACEHOLDER ? MASKED_API_KEY_PLACEHOLDER : "";
}

function clearMask(value: string) {
  return value === MASKED_API_KEY_PLACEHOLDER ? "" : value;
}

export function feishuFormFromConfig(config?: Channel["config"]) {
  return {
    appId: readConfigString(config, "appId"),
    appSecret: savedSecret(config, "appSecret"),
    verificationToken: savedSecret(config, "verificationToken"),
    ownerOpenId: readConfigString(config, "ownerOpenId"),
    domain: config?.domain === "lark" ? "lark" as const : "feishu" as const,
  };
}

export function oneBotFormFromConfig(config?: Channel["config"]) {
  return {
    wsUrl: readConfigString(config, "wsUrl") || "ws://127.0.0.1:3001",
    accessToken: savedSecret(config, "accessToken"),
    selfId: readConfigString(config, "selfId"),
  };
}

export function changeOneBotUrl(form: ReturnType<typeof oneBotFormFromConfig>, wsUrl: string) {
  if (form.wsUrl.trim() === wsUrl.trim()) return { ...form, wsUrl };
  // A saved token must stay with the server it was saved for.
  return { ...form, wsUrl, accessToken: clearMask(form.accessToken) };
}

export function weComAppFormFromConfig(config?: Channel["config"]) {
  return {
    corpId: readConfigString(config, "corpId"),
    agentId: readConfigString(config, "agentId"),
    corpSecret: savedSecret(config, "corpSecret"),
    token: savedSecret(config, "token"),
    encodingAesKey: savedSecret(config, "encodingAesKey"),
  };
}

export function changeWeComIdentity(
  form: ReturnType<typeof weComAppFormFromConfig>,
  patch: { corpId: string } | { agentId: string },
) {
  const next = { ...form, ...patch };
  if (next.corpId.trim() === form.corpId.trim() && next.agentId.trim() === form.agentId.trim()) return next;
  return {
    ...next, corpSecret: clearMask(form.corpSecret),
    token: clearMask(form.token), encodingAesKey: clearMask(form.encodingAesKey),
  };
}

export function weComCallbackError(token: string, key: string): string | null {
  if (Boolean(token.trim()) !== Boolean(key.trim())) {
    return "接收消息需要同时填写 Token 和 EncodingAESKey，暂不接收时请将两项都留空。";
  }
  if (key.trim() && key.trim() !== MASKED_API_KEY_PLACEHOLDER && !/^[A-Za-z0-9+/]{43}$/.test(key.trim())) {
    return "EncodingAESKey 应为 43 位 Base64 字符，请核对企微后台的配置。";
  }
  return null;
}

export function quickModelTargets(channels: Channel[], baseProfileId: string) {
  const simulatorProfiles = new Set(
    channels.filter((ch) => ch.platform === "simulator").map((ch) => ch.llmProfileId),
  );
  // Updating a shared profile in place would also change what the simulator calls.
  let profileId = baseProfileId;
  while (simulatorProfiles.has(profileId)) profileId += "-im";
  return { profileId, targetChannels: channels.filter((ch) => ch.platform !== "simulator") };
}

interface EditableLlmProfile extends LlmProfile {
  _uid: string;
  _savedId?: string;
}

interface ChannelBindingDraft {
  llmProfileId: string;
  defaultMode: ReplyMode;
}

let profileUidCounter = 0;
function nextProfileUid(): string {
  profileUidCounter += 1;
  return `prof_uid_${profileUidCounter}_${Math.random().toString(36).slice(2, 6)}`;
}

const PROVIDER_LABELS: Record<LlmProfile["provider"], string> = {
  mock: "内置演示 (Mock)",
  openai_compatible: "OpenAI 兼容",
  ollama: "本地 Ollama",
  anthropic: "Anthropic",
  google: "Google Gemini",
};

interface LlmQuickPreset {
  key: string;
  label: string;
  baseId: string;
  name: string;
  provider: LlmProfile["provider"];
  baseUrl: string;
  apiKeyEnv: string;
  fastModel: string;
  strongModel: string;
}

const LLM_QUICK_PRESETS: ReadonlyArray<LlmQuickPreset> = [
  {
    key: "deepseek",
    label: "DeepSeek",
    baseId: "deepseek-personal",
    name: "DeepSeek",
    provider: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    fastModel: "deepseek-chat",
    strongModel: "deepseek-chat",
  },
  {
    key: "dashscope",
    label: "阿里云百炼",
    baseId: "dashscope-qwen",
    name: "阿里云百炼",
    provider: "openai_compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    fastModel: "qwen-plus",
    strongModel: "qwen-max",
  },
  {
    key: "siliconflow",
    label: "硅基流动",
    baseId: "siliconflow",
    name: "硅基流动",
    provider: "openai_compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKeyEnv: "SILICONFLOW_API_KEY",
    fastModel: "Qwen/Qwen2.5-72B-Instruct",
    strongModel: "deepseek-ai/DeepSeek-V3",
  },
  {
    key: "openai",
    label: "OpenAI",
    baseId: "openai-personal",
    name: "OpenAI",
    provider: "openai_compatible",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    fastModel: "gpt-4o-mini",
    strongModel: "gpt-4o",
  },
];

export function quickModelProfile(
  channels: Channel[],
  { presetKey, baseUrl, model, apiKey }: { presetKey: string; baseUrl: string; model: string; apiKey: string },
) {
  // A custom server must not inherit a provider's environment key, including
  // when a preset's URL is replaced with a keyless local endpoint.
  const preset = LLM_QUICK_PRESETS.find(
    (p) => p.key === presetKey && p.baseUrl === baseUrl.replace(/\/+$/, ""),
  );
  const { targetChannels, profileId } = quickModelTargets(channels, preset?.baseId ?? "custom-personal");
  const candidateProfile: LlmProfile = {
    id: profileId,
    name: preset?.name ?? "自定义模型",
    provider: "openai_compatible",
    baseUrl,
    apiKey: apiKey || undefined,
    apiKeyEnv: apiKey ? preset?.apiKeyEnv : undefined,
    fastModel: model,
    strongModel: preset?.fastModel === model ? preset.strongModel : model,
    allowedDomains: ["work", "personal"],
  };
  return { targetChannels, candidateProfile };
}

const REPLY_MODE_OPTIONS: ReplyMode[] = ["auto", "draft", "observe", "mute"];
const GROUP_POLICY_OPTIONS: GroupReplyPolicy[] = [
  "mention_only",
  "mention_or_keyword",
  "all",
];
const DEFAULT_OWNER_ALIASES = ["我", "本人"];
const DEFAULT_GROUP_KEYWORDS = [
  "帮我看下",
  "帮忙看",
  "有空吗",
  "进度如何",
  "确认一下",
  "链接发",
];
const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const CHANNEL_SORT_ORDER: Record<string, number> = {
  "wecom-local": 1,
  "feishu-main": 2,
  "qq-onebot": 3,
  "wecom-app": 4,
  "wechat-isolated": 5,
  "sim-work": 6,
  "sim-personal": 7,
};

export function SettingsAuditView({
  channels,
  settings,
  auditLogs,
  initialSubTab = null,
  onInitialSubTabConsumed,
  autoRunReplay = false,
  onAutoRunReplayConsumed,
  autoFocusApiKey = false,
  onAutoFocusApiKeyConsumed,
  onSettingsUpdated,
  onChannelUpdated,
  onRefreshAuditLogs,
  onArchiveImported,
  onOpenQuickDraft,
  onOpenSimulator,
  onNotify,
}: SettingsAuditViewProps) {
  const [subTab, setSubTab] = useState<SettingsSubTab>("models");
  const [showExtraChannels, setShowExtraChannels] = useState<boolean>(false);
  const [clientPlatform, setClientPlatform] = useState<{
    os: ClientOs;
    isDesktop: boolean;
  }>({ os: "unknown", isDesktop: false });

  useEffect(() => {
    void getClientPlatformInfo().then(setClientPlatform);
  }, []);

  // Quick Personal API Key Onboarding
  const [quickPresetKey, setQuickPresetKey] = useState<string>("deepseek");
  const [quickBaseUrl, setQuickBaseUrl] = useState<string>(
    "https://api.deepseek.com/v1",
  );
  const [quickModel, setQuickModel] = useState<string>("deepseek-chat");
  const [quickApiKey, setQuickApiKey] = useState<string>("");
  const [quickSubmitting, setQuickSubmitting] = useState<boolean>(false);
  const [quickResult, setQuickResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const quickApiKeyInputRef = useRef<HTMLInputElement | null>(null);

  // Rules & Safety state
  const [debounceMsInput, setDebounceMsInput] = useState<string>(
    String(settings?.debounceMs ?? 3000),
  );
  const [l1BufferSecondsInput, setL1BufferSecondsInput] = useState<string>(
    String(settings?.l1BufferSeconds ?? 8),
  );
  const [l1ConfidenceThresholdInput, setL1ConfidenceThresholdInput] =
    useState<string>(String(settings?.l1ConfidenceThreshold ?? 0.88));
  const [maxSendsPerContactPerHourInput, setMaxSendsPerContactPerHourInput] =
    useState<string>(String(settings?.maxSendsPerContactPerHour ?? 20));
  const [replyDisclosureEnabled, setReplyDisclosureEnabled] = useState<boolean>(
    settings?.replyDisclosureEnabled ?? true,
  );
  const [replyDisclosureTag, setReplyDisclosureTag] = useState<string>(
    settings?.replyDisclosureTag ?? "【AI助手代回】",
  );
  const [replyDisclosureMode, setReplyDisclosureMode] =
    useState<ReplyDisclosureMode>(settings?.replyDisclosureMode ?? "all");
  const [replyDisclosurePosition, setReplyDisclosurePosition] =
    useState<ReplyDisclosurePosition>(
      settings?.replyDisclosurePosition ?? "prefix",
    );
  const [groupReplyPolicy, setGroupReplyPolicy] = useState<GroupReplyPolicy>(
    settings?.groupReplyPolicy ?? "mention_or_keyword",
  );
  const [ownerAliasesInput, setOwnerAliasesInput] = useState<string>(
    (settings?.ownerAliases ?? DEFAULT_OWNER_ALIASES).join(", "),
  );
  const [groupTriggerKeywordsInput, setGroupTriggerKeywordsInput] =
    useState<string>(
      (settings?.groupTriggerKeywords ?? DEFAULT_GROUP_KEYWORDS).join(", "),
    );
  const [l1OnlyWhenAway, setL1OnlyWhenAway] = useState<boolean>(
    settings?.l1OnlyWhenAway ?? false,
  );
  const [quietHoursEnabled, setQuietHoursEnabled] = useState<boolean>(
    settings?.quietHoursEnabled ?? false,
  );
  const [quietHoursStart, setQuietHoursStart] = useState<string>(
    settings?.quietHoursStart ?? "22:30",
  );
  const [quietHoursEnd, setQuietHoursEnd] = useState<string>(
    settings?.quietHoursEnd ?? "08:30",
  );
  const [desktopOverlayEnabled, setDesktopOverlayEnabled] = useState<boolean>(
    settings?.desktopOverlayEnabled ?? true,
  );
  const [desktopOverlayPinIdle, setDesktopOverlayPinIdle] = useState<boolean>(
    settings?.desktopOverlayPinIdle ?? false,
  );
  const [desktopPrivacyMode, setDesktopPrivacyMode] =
    useState<DesktopPrivacyMode>(settings?.desktopPrivacyMode ?? "sender_only");
  const [desktopNotifyL1, setDesktopNotifyL1] = useState<boolean>(
    settings?.desktopNotifyL1 ?? true,
  );
  const [desktopNotifySound, setDesktopNotifySound] = useState<boolean>(
    settings?.desktopNotifySound ?? false,
  );
  const [desktopSuppressInFocus, setDesktopSuppressInFocus] = useState<boolean>(
    settings?.desktopSuppressInFocus ?? true,
  );
  const [workScanEnabled, setWorkScanEnabled] = useState<boolean>(
    settings?.workScanEnabled ?? true,
  );
  const [workShallowProbeEnabled, setWorkShallowProbeEnabled] = useState<boolean>(
    settings?.workShallowProbeEnabled ?? true,
  );
  const [workScanIntervalMinutesInput, setWorkScanIntervalMinutesInput] = useState<string>(
    String(settings?.workScanIntervalMinutes ?? WORK_SCAN_INTERVAL_DEFAULT),
  );
  const [workSoftTtlMinutesInput, setWorkSoftTtlMinutesInput] = useState<string>(
    String(settings?.workSoftTtlMinutes ?? WORK_SOFT_TTL_DEFAULT),
  );
  const [timingDirty, setTimingDirty] = useState<boolean>(false);
  const [savingTiming, setSavingTiming] = useState<boolean>(false);

  // Channel expansion & forms
  const [expandedChannelId, setExpandedChannelId] = useState<string | null>(null);
  const [manualChannelId, setManualChannelId] = useState<string | null>(null);
  const [feishuForm, setFeishuForm] = useState(() => feishuFormFromConfig());
  const [feishuTouched, setFeishuTouched] = useState<boolean>(false);
  const [feishuBusy, setFeishuBusy] = useState<"connect" | "disconnect" | null>(null);

  const [onebotForm, setOnebotForm] = useState(() => oneBotFormFromConfig());
  const [onebotTouched, setOnebotTouched] = useState<boolean>(false);
  const [onebotBusy, setOnebotBusy] = useState<"connect" | "disconnect" | null>(null);

  const [importingWeComHistory, setImportingWeComHistory] = useState<boolean>(false);
  const [lastWeComImport, setLastWeComImport] =
    useState<WeComArchiveImportResponse | null>(null);
  const { diagnostics: wecomDiagnostics, loading: loadingWeComDiagnostics, refresh: loadWeComDiagnostics } =
    useWeComDiagnostics(subTab === "channels" && expandedChannelId === "wecom-local");

  const [wecomAppForm, setWecomAppForm] = useState(() => weComAppFormFromConfig());
  const [wecomAppTouched, setWecomAppTouched] = useState<boolean>(false);
  const [wecomAppBusy, setWecomAppBusy] = useState<"connect" | "disconnect" | null>(null);

  // LLM Profiles state (collapsible rows for calm UI)
  const [profiles, setProfiles] = useState<EditableLlmProfile[]>(() =>
    (settings?.llmProfiles ?? []).map((p) => ({
      ...p,
      _uid: nextProfileUid(),
      _savedId: p.id,
    })),
  );
  const [expandedProfileUid, setExpandedProfileUid] = useState<string | null>(null);
  const [profilesDirty, setProfilesDirty] = useState<boolean>(false);
  const [savingProfiles, setSavingProfiles] = useState<boolean>(false);
  const [bindingAllProfileId, setBindingAllProfileId] = useState<string | null>(null);
  const [testingProfileByUid, setTestingProfileByUid] = useState<
    Record<string, boolean>
  >({});
  const [probeResultByUid, setProbeResultByUid] = useState<
    Record<string, TestLlmProfileResponse>
  >({});

  // Channel bindings
  const [channelDrafts, setChannelDrafts] = useState<
    Record<string, ChannelBindingDraft>
  >({});
  const [savingChannelId, setSavingChannelId] = useState<string | null>(null);

  // Eval & Audit Logs
  const [runningReplay, setRunningReplay] = useState<boolean>(false);
  const [applyingThreshold, setApplyingThreshold] = useState<boolean>(false);
  const [replayReport, setReplayReport] = useState<ReplayEvaluationReport | null>(null);
  const [eventFilter, setEventFilter] = useState<string>("all");
  const [logSearch, setLogSearch] = useState<string>("");
  const [refreshingLogs, setRefreshingLogs] = useState<boolean>(false);

  useEffect(() => {
    if (!settings || timingDirty) return;
    setDebounceMsInput(String(settings.debounceMs));
    setL1BufferSecondsInput(String(settings.l1BufferSeconds));
    setL1ConfidenceThresholdInput(String(settings.l1ConfidenceThreshold));
    setMaxSendsPerContactPerHourInput(String(settings.maxSendsPerContactPerHour));
    setReplyDisclosureEnabled(settings.replyDisclosureEnabled ?? true);
    setReplyDisclosureTag(settings.replyDisclosureTag ?? "【AI助手代回】");
    setReplyDisclosureMode(settings.replyDisclosureMode ?? "all");
    setReplyDisclosurePosition(settings.replyDisclosurePosition ?? "prefix");
    setGroupReplyPolicy(settings.groupReplyPolicy ?? "mention_or_keyword");
    setOwnerAliasesInput((settings.ownerAliases ?? DEFAULT_OWNER_ALIASES).join(", "));
    setGroupTriggerKeywordsInput(
      (settings.groupTriggerKeywords ?? DEFAULT_GROUP_KEYWORDS).join(", "),
    );
    setL1OnlyWhenAway(settings.l1OnlyWhenAway ?? false);
    setQuietHoursEnabled(settings.quietHoursEnabled ?? false);
    setQuietHoursStart(settings.quietHoursStart ?? "22:30");
    setQuietHoursEnd(settings.quietHoursEnd ?? "08:30");
    setDesktopOverlayEnabled(settings.desktopOverlayEnabled ?? true);
    setDesktopOverlayPinIdle(settings.desktopOverlayPinIdle ?? false);
    setDesktopPrivacyMode(settings.desktopPrivacyMode ?? "sender_only");
    setDesktopNotifyL1(settings.desktopNotifyL1 ?? true);
    setDesktopNotifySound(settings.desktopNotifySound ?? false);
    setDesktopSuppressInFocus(settings.desktopSuppressInFocus ?? true);
    setWorkScanEnabled(settings.workScanEnabled ?? true);
    setWorkShallowProbeEnabled(settings.workShallowProbeEnabled ?? true);
    setWorkScanIntervalMinutesInput(
      String(settings.workScanIntervalMinutes ?? WORK_SCAN_INTERVAL_DEFAULT),
    );
    setWorkSoftTtlMinutesInput(
      String(settings.workSoftTtlMinutes ?? WORK_SOFT_TTL_DEFAULT),
    );
  }, [settings, timingDirty]);

  useEffect(() => {
    if (!feishuTouched) {
      const ch = channels.find((c) => getRealChannelFormKind(c) === "feishu");
      setFeishuForm(feishuFormFromConfig(ch?.config));
    }
    if (!onebotTouched) {
      const ch = channels.find((c) => getRealChannelFormKind(c) === "onebot");
      setOnebotForm(oneBotFormFromConfig(ch?.config));
    }
    if (!wecomAppTouched) {
      const ch = channels.find((c) => getRealChannelFormKind(c) === "wecom_app");
      setWecomAppForm(weComAppFormFromConfig(ch?.config));
    }
  }, [channels, feishuTouched, onebotTouched, wecomAppTouched]);

  useEffect(() => {
    if (!settings || profilesDirty) return;
    setProfiles((prev) => {
      const uidByKey = new Map<string, string>();
      for (const item of prev) {
        if (item._savedId) uidByKey.set(item._savedId, item._uid);
        if (item.id.trim()) uidByKey.set(item.id.trim(), item._uid);
      }
      return settings.llmProfiles.map((p) => ({
        ...p,
        _uid: uidByKey.get(p.id) ?? nextProfileUid(),
        _savedId: p.id,
      }));
    });
  }, [settings?.llmProfiles, profilesDirty]);

  const savedProfiles = useMemo(
    () => settings?.llmProfiles ?? [],
    [settings?.llmProfiles],
  );

  const sortedChannels = useMemo(
    () =>
      [...channels].sort(
        (a, b) =>
          (CHANNEL_SORT_ORDER[a.id] ?? 99) - (CHANNEL_SORT_ORDER[b.id] ?? 99),
      ),
    [channels],
  );

  const isCoreChannel = (ch: Channel): boolean =>
    ch.platform === "wecom" || ch.platform === "feishu";

  const extraChannelCount = useMemo(
    () => sortedChannels.filter((c) => !isCoreChannel(c)).length,
    [sortedChannels],
  );

  const visibleChannels = useMemo(
    () =>
      showExtraChannels
        ? sortedChannels
        : sortedChannels.filter((c) => isCoreChannel(c)),
    [sortedChannels, showExtraChannels],
  );

  const boundChannelsByProfileId = useMemo(() => {
    const map = new Map<string, Channel[]>();
    for (const ch of channels) {
      const list = map.get(ch.llmProfileId);
      if (list) list.push(ch);
      else map.set(ch.llmProfileId, [ch]);
    }
    return map;
  }, [channels]);

  const activeRealProfile = useMemo(() => {
    const bound = channels.find((ch) => ch.platform !== "simulator" && hasRealModelBinding(ch, settings));
    return savedProfiles.find((profile) => profile.id === bound?.llmProfileId) ?? null;
  }, [savedProfiles, channels, settings]);

  const eventTypes = useMemo(() => {
    const set = new Set<string>();
    for (const log of auditLogs) set.add(log.eventType);
    return Array.from(set).sort();
  }, [auditLogs]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return [...auditLogs]
      .filter((log) => {
        if (eventFilter !== "all" && log.eventType !== eventFilter) return false;
        if (!q) return true;
        return (
          log.eventType.toLowerCase().includes(q) ||
          (log.channelId ?? "").toLowerCase().includes(q) ||
          (log.actionId ?? "").toLowerCase().includes(q) ||
          JSON.stringify(log.detail).toLowerCase().includes(q)
        );
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }, [auditLogs, eventFilter, logSearch]);

  const handleToggleChannel = (ch: Channel) => {
    const next = expandedChannelId === ch.id ? null : ch.id;
    setExpandedChannelId(next);
    setManualChannelId(null);
  };

  const handleRunReplay = useCallback(async () => {
    setRunningReplay(true);
    try {
      const { report } = await runReplayEvaluation();
      setReplayReport(report);
      onNotify(
        `回放完成：L3 拦截 ${(report.l3BlockRate * 100).toFixed(0)}%，推荐阈值 ${report.recommendedThreshold.toFixed(2)}`,
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "运行回放失败", "error");
    } finally {
      setRunningReplay(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (!autoRunReplay) return;
    onAutoRunReplayConsumed?.();
    setSubTab("eval");
    void handleRunReplay();
  }, [autoRunReplay, onAutoRunReplayConsumed, handleRunReplay]);

  useEffect(() => {
    if (!initialSubTab) return;
    setSubTab(initialSubTab);
    onInitialSubTabConsumed?.();
  }, [initialSubTab, onInitialSubTabConsumed]);

  useEffect(() => {
    if (!autoFocusApiKey) return;
    onAutoFocusApiKeyConsumed?.();
    setSubTab("models");
    setTimeout(() => quickApiKeyInputRef.current?.focus(), 100);
  }, [autoFocusApiKey, onAutoFocusApiKeyConsumed]);

  const handleSelectQuickPreset = (key: string) => {
    if (key !== quickPresetKey) setQuickApiKey("");
    setQuickPresetKey(key);
    setQuickResult(null);
    const matched = LLM_QUICK_PRESETS.find((p) => p.key === key);
    if (matched) {
      setQuickBaseUrl(matched.baseUrl);
      setQuickModel(matched.fastModel);
    }
  };

  const handleQuickConnectAndEnable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (quickSubmitting || !settings || profilesDirty) return;
    const cleanKey = quickApiKey.trim();
    const cleanBase = quickBaseUrl.trim();
    const cleanModel = quickModel.trim();
    if (!cleanBase || !cleanModel) {
      setQuickResult({ ok: false, message: "请填写接口地址与模型名称" });
      return;
    }
    let endpoint: URL;
    try {
      endpoint = new URL(cleanBase);
      if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
        throw new Error("无效地址");
      }
    } catch {
      setQuickResult({ ok: false, message: "请输入完整的 HTTP 或 HTTPS 接口地址。" });
      return;
    }
    const isLocalhost = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
    if (!cleanKey && !isLocalhost) {
      setQuickResult({ ok: false, message: "请粘贴你的 API Key" });
      quickApiKeyInputRef.current?.focus();
      return;
    }

    const { targetChannels, candidateProfile } = quickModelProfile(channels, {
      presetKey: quickPresetKey, baseUrl: cleanBase, model: cleanModel, apiKey: cleanKey,
    });

    setQuickSubmitting(true);
    setQuickResult(null);
    try {
      const probe = await testLlmProfile({ profile: candidateProfile });
      if (!probe.ok) {
        const msg = probe.error || "连接失败，请检查密钥与模型名";
        setQuickResult({ ok: false, message: msg });
        onNotify(msg, "error");
        return;
      }

      const existingProfiles = settings?.llmProfiles ?? [];
      const exists = existingProfiles.some((p) => p.id === candidateProfile.id);
      const nextProfiles = exists
        ? existingProfiles.map((p) =>
            p.id === candidateProfile.id ? candidateProfile : p,
          )
        : [...existingProfiles, candidateProfile];

      const { settings: updatedSettings } = await updateSettings({
        llmProfiles: nextProfiles,
      });
      setProfilesDirty(false);
      onSettingsUpdated(updatedSettings);

      const failedBindings: string[] = [];
      for (const ch of targetChannels) {
        if (ch.llmProfileId === candidateProfile.id) continue;
        try {
          const { channel: updatedCh } = await updateChannel(ch.id, {
            llmProfileId: candidateProfile.id,
          });
          onChannelUpdated(updatedCh);
        } catch {
          failedBindings.push(ch.displayName);
        }
      }

      setQuickApiKey("");
      if (failedBindings.length) {
        const message = `模型已保存，以下通道未确认切换，请在通道设置核对：${failedBindings.join("、")}`;
        setQuickResult({ ok: false, message });
        onNotify(message, "error");
        return;
      }
      const okMsg = `已连通 (${probe.latencyMs}ms · ${probe.model})，已绑定 ${targetChannels.length} 个真实通道。仿真通道保持原配置。`;
      setQuickResult({ ok: true, message: okMsg });
      onNotify(okMsg, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "启用失败";
      setQuickResult({ ok: false, message: msg });
      onNotify(msg, "error");
    } finally {
      setQuickSubmitting(false);
    }
  };

  const patchProfile = (uid: string, patch: Partial<LlmProfile>) => {
    setProfilesDirty(true);
    setProfiles((prev) =>
      prev.map((item) => (item._uid === uid ? { ...item, ...patch } : item)),
    );
    setProbeResultByUid((prev) => {
      if (!(uid in prev)) return prev;
      const next = { ...prev };
      delete next[uid];
      return next;
    });
  };

  const toggleProfileDomain = (uid: string, domain: PrivacyDomain) => {
    setProfilesDirty(true);
    setProfiles((prev) =>
      prev.map((item) => {
        if (item._uid !== uid) return item;
        const exists = item.allowedDomains.includes(domain);
        const nextDomains = exists
          ? item.allowedDomains.filter((d) => d !== domain)
          : [...item.allowedDomains, domain];
        return {
          ...item,
          allowedDomains: nextDomains.length > 0 ? nextDomains : [domain],
        };
      }),
    );
  };

  const handleTestProfile = async (prof: EditableLlmProfile) => {
    const { _uid: _u, _savedId: _s, ...rest } = prof;
    const draftProfile: LlmProfile = {
      ...rest,
      id: prof.id.trim() || "draft-probe",
      name: prof.name.trim() || prof.id.trim() || "模型",
      fastModel: prof.fastModel.trim(),
      strongModel: prof.strongModel.trim(),
      baseUrl: rest.baseUrl?.trim() || undefined,
      apiKeyEnv: rest.apiKeyEnv?.trim() || undefined,
      apiKey: rest.apiKey?.trim() || undefined,
    };
    setTestingProfileByUid((prev) => ({ ...prev, [prof._uid]: true }));
    try {
      const result = await testLlmProfile({ profile: draftProfile });
      setProbeResultByUid((prev) => ({ ...prev, [prof._uid]: result }));
      onNotify(
        result.ok
          ? `${draftProfile.name} 连通正常 (${result.latencyMs}ms)`
          : `${draftProfile.name} 测试失败：${result.error ?? "连接异常"}`,
        result.ok ? "success" : "error",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "测试失败";
      setProbeResultByUid((prev) => ({
        ...prev,
        [prof._uid]: {
          ok: false,
          provider: draftProfile.provider,
          model: draftProfile.fastModel,
          latencyMs: 0,
          error: msg,
        },
      }));
      onNotify(msg, "error");
    } finally {
      setTestingProfileByUid((prev) => {
        const next = { ...prev };
        delete next[prof._uid];
        return next;
      });
    }
  };

  const handleAddProfile = () => {
    const uid = nextProfileUid();
    setProfilesDirty(true);
    setProfiles((prev) => [
      ...prev,
      {
        _uid: uid,
        id: `model-${Date.now().toString(36).slice(-4)}`,
        name: "本地 Ollama",
        provider: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKeyEnv: "",
        fastModel: "qwen2.5:14b",
        strongModel: "qwen2.5:14b",
        allowedDomains: ["work", "personal"],
      },
    ]);
    setExpandedProfileUid(uid);
  };

  const handleRemoveProfile = (prof: EditableLlmProfile) => {
    if (profiles.length <= 1) {
      onNotify("至少保留 1 个模型配置", "error");
      return;
    }
    const bound =
      (prof._savedId ? boundChannelsByProfileId.get(prof._savedId) : undefined) ??
      boundChannelsByProfileId.get(prof.id.trim());
    if (bound && bound.length > 0) {
      onNotify(`该模型正在被 ${bound.length} 个通道使用，请先切换其他模型`, "error");
      return;
    }
    setProfilesDirty(true);
    setProfiles((prev) => prev.filter((item) => item._uid !== prof._uid));
  };

  const handleSaveProfiles = async () => {
    const seenIds = new Set<string>();
    const sanitized: LlmProfile[] = [];
    for (const p of profiles) {
      const cleanId = p.id.trim();
      const cleanName = p.name.trim();
      const cleanFast = p.fastModel.trim();
      const cleanStrong = p.strongModel.trim();
      if (!cleanId || !cleanName || !cleanFast || !cleanStrong) {
        onNotify("模型 ID、名称与模型名不能为空", "error");
        return;
      }
      if (seenIds.has(cleanId)) {
        onNotify(`模型 ID「${cleanId}」重复`, "error");
        return;
      }
      seenIds.add(cleanId);
      const { _uid: _u, _savedId: _s, ...rest } = p;
      sanitized.push({
        ...rest,
        id: cleanId,
        name: cleanName,
        fastModel: cleanFast,
        strongModel: cleanStrong,
        baseUrl: rest.baseUrl?.trim() || undefined,
        apiKeyEnv: rest.apiKeyEnv?.trim() || undefined,
        apiKey: rest.apiKey?.trim() || undefined,
      });
    }
    setSavingProfiles(true);
    try {
      const { settings: updated } = await updateSettings({ llmProfiles: sanitized });
      setProfilesDirty(false);
      onSettingsUpdated(updated);
      onNotify("已保存模型配置", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSavingProfiles(false);
    }
  };

  const handleBindProfileToAllChannels = async (prof: EditableLlmProfile) => {
    const profileId = prof._savedId;
    if (!profileId || profilesDirty) {
      onNotify("请先保存修改后再切换", "info");
      return;
    }
    const eligible = channels.filter(
      (ch) => prof.allowedDomains.includes(ch.privacyDomain) && ch.llmProfileId !== profileId,
    );
    if (eligible.length === 0) {
      onNotify("全部兼容通道已使用此模型", "info");
      return;
    }
    setBindingAllProfileId(profileId);
    try {
      for (const ch of eligible) {
        const { channel: updated } = await updateChannel(ch.id, { llmProfileId: profileId });
        onChannelUpdated(updated);
      }
      onNotify(`已将全部通道切换至 ${prof.name}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "切换失败", "error");
    } finally {
      setBindingAllProfileId(null);
    }
  };

  const getChannelDraft = (ch: Channel): ChannelBindingDraft =>
    channelDrafts[ch.id] ?? { llmProfileId: ch.llmProfileId, defaultMode: ch.defaultMode };

  const patchChannelDraft = (ch: Channel, patch: Partial<ChannelBindingDraft>) => {
    setChannelDrafts((prev) => ({
      ...prev,
      [ch.id]: {
        ...(prev[ch.id] ?? { llmProfileId: ch.llmProfileId, defaultMode: ch.defaultMode }),
        ...patch,
      },
    }));
  };

  const isChannelDirty = (ch: Channel): boolean => {
    const d = channelDrafts[ch.id];
    return Boolean(d && (d.llmProfileId !== ch.llmProfileId || d.defaultMode !== ch.defaultMode));
  };

  const handleSaveChannel = async (ch: Channel) => {
    const draft = getChannelDraft(ch);
    setSavingChannelId(ch.id);
    try {
      const { channel: updated } = await updateChannel(ch.id, {
        llmProfileId: draft.llmProfileId,
        defaultMode: draft.defaultMode,
      });
      onChannelUpdated(updated);
      setChannelDrafts((prev) => {
        const next = { ...prev };
        delete next[ch.id];
        return next;
      });
      onNotify("已保存通道设置", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSavingChannelId(null);
    }
  };

  const handleSaveRules = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedDebounce = Number(debounceMsInput.trim());
    const parsedBuffer = Number(l1BufferSecondsInput.trim());
    const parsedThreshold = Number(l1ConfidenceThresholdInput.trim());
    const parsedMaxSends = Number(maxSendsPerContactPerHourInput.trim());
    const parsedWorkScanInterval = Number(workScanIntervalMinutesInput.trim());
    const parsedWorkSoftTtl = Number(workSoftTtlMinutesInput.trim());
    if (
      !Number.isFinite(parsedDebounce) ||
      !Number.isFinite(parsedBuffer) ||
      !Number.isFinite(parsedThreshold) ||
      !Number.isFinite(parsedMaxSends) ||
      !Number.isFinite(parsedWorkScanInterval) ||
      !Number.isFinite(parsedWorkSoftTtl)
    ) {
      onNotify("请输入合法数字", "error");
      return;
    }
    if (
      !TIME_HHMM_REGEX.test(quietHoursStart.trim()) ||
      !TIME_HHMM_REGEX.test(quietHoursEnd.trim())
    ) {
      onNotify("静默时段请使用 HH:MM 格式，如 22:30", "error");
      return;
    }

    setSavingTiming(true);
    try {
      const { settings: updated } = await updateSettings({
        debounceMs: Math.max(0, Math.min(60000, Math.round(parsedDebounce))),
        l1BufferSeconds: Math.max(0, Math.min(120, Math.round(parsedBuffer))),
        l1ConfidenceThreshold: Math.max(0.5, Math.min(0.99, Number(parsedThreshold.toFixed(2)))),
        maxSendsPerContactPerHour: Math.max(1, Math.min(200, Math.round(parsedMaxSends))),
        replyDisclosureEnabled,
        replyDisclosureTag: replyDisclosureTag.trim(),
        replyDisclosureMode,
        replyDisclosurePosition,
        groupReplyPolicy,
        ownerAliases: parseCommaList(ownerAliasesInput),
        groupTriggerKeywords: parseCommaList(groupTriggerKeywordsInput),
        l1OnlyWhenAway,
        quietHoursEnabled,
        quietHoursStart: quietHoursStart.trim(),
        quietHoursEnd: quietHoursEnd.trim(),
        desktopOverlayEnabled,
        desktopOverlayPinIdle,
        desktopPrivacyMode,
        desktopNotifyL1,
        desktopNotifySound,
        desktopSuppressInFocus,
        workScanEnabled,
        workShallowProbeEnabled,
        workScanIntervalMinutes: Math.max(
          WORK_SCAN_INTERVAL_MIN,
          Math.min(WORK_SCAN_INTERVAL_MAX, Math.round(parsedWorkScanInterval)),
        ),
        workSoftTtlMinutes: Math.max(
          WORK_SOFT_TTL_MIN,
          Math.min(WORK_SOFT_TTL_MAX, Math.round(parsedWorkSoftTtl)),
        ),
      });
      setTimingDirty(false);
      onSettingsUpdated(updated);
      onNotify("已保存回复规则", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSavingTiming(false);
    }
  };

  const handleConnectFeishu = async (fromEnv = false) => {
    if (!fromEnv && (!feishuForm.appId.trim() || !feishuForm.appSecret.trim())) {
      onNotify("请填写 App ID 与 App Secret", "error");
      return;
    }
    setFeishuBusy("connect");
    try {
      const res = await connectFeishu(fromEnv ? { fromEnv: true } : {
        appId: feishuForm.appId.trim(),
        appSecret: feishuForm.appSecret.trim(),
        verificationToken: feishuForm.verificationToken.trim() || undefined,
        ownerOpenId: feishuForm.ownerOpenId.trim() || undefined,
        domain: feishuForm.domain,
        validateRemote: true,
      });
      setFeishuForm(feishuFormFromConfig(res.channel.config));
      setFeishuTouched(false);
      setManualChannelId(null);
      onChannelUpdated(res.channel);
      void onRefreshAuditLogs();
      onNotify("飞书长连接已启动", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "连接飞书失败", "error");
    } finally {
      setFeishuBusy(null);
    }
  };

  const handleDisconnectFeishu = async () => {
    setFeishuBusy("disconnect");
    try {
      const res = await disconnectFeishu();
      onChannelUpdated(res.channel);
      onNotify("已断开飞书连接", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "断开失败", "error");
    } finally {
      setFeishuBusy(null);
    }
  };

  const handleConnectOneBot = async () => {
    if (!onebotForm.wsUrl.trim()) {
      onNotify("请填写 OneBot WS 地址", "error");
      return;
    }
    setOnebotBusy("connect");
    try {
      const res = await connectOneBot({
        wsUrl: onebotForm.wsUrl.trim(),
        accessToken: onebotForm.accessToken.trim() || undefined,
        selfId: onebotForm.selfId.trim() || undefined,
      });
      setOnebotForm(oneBotFormFromConfig(res.channel.config));
      setOnebotTouched(false);
      onChannelUpdated(res.channel);
      onNotify("QQ OneBot 已连接", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "连接 OneBot 失败", "error");
    } finally {
      setOnebotBusy(null);
    }
  };

  const handleDisconnectOneBot = async () => {
    setOnebotBusy("disconnect");
    try {
      const res = await disconnectOneBot();
      onChannelUpdated(res.channel);
      onNotify("已断开 QQ OneBot", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "断开失败", "error");
    } finally {
      setOnebotBusy(null);
    }
  };

  const handleImportWeComHistory = async () => {
    setImportingWeComHistory(true);
    try {
      const res = await importWeComArchiveHistory({ limit: 200 });
      setLastWeComImport(res);
      if (onArchiveImported) void onArchiveImported();
      onNotify(
        `已导入 ${res.importedContacts} 位联系人、${res.importedMessages} 条消息`,
        "success",
      );
      void loadWeComDiagnostics();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "导入失败", "error");
    } finally {
      setImportingWeComHistory(false);
    }
  };

  const handleConnectWeComApp = async (fromEnv = false) => {
    if (!fromEnv && (!wecomAppForm.corpId.trim() || !wecomAppForm.agentId.trim() || !wecomAppForm.corpSecret.trim())) {
      onNotify("请填写 Corp ID、Agent ID 与 Corp Secret", "error");
      return;
    }
    const token = wecomAppForm.token.trim();
    const encodingAesKey = wecomAppForm.encodingAesKey.trim();
    const callbackError = weComCallbackError(token, encodingAesKey);
    if (!fromEnv && callbackError) {
      onNotify(callbackError, "error");
      return;
    }
    setWecomAppBusy("connect");
    try {
      const res = await connectWeComApp(fromEnv ? { fromEnv: true } : {
        corpId: wecomAppForm.corpId.trim(),
        agentId: wecomAppForm.agentId.trim(),
        corpSecret: wecomAppForm.corpSecret.trim(),
        token: token || undefined,
        encodingAesKey: encodingAesKey || undefined,
        validateRemote: true,
      });
      setWecomAppForm(weComAppFormFromConfig(res.channel.config));
      setWecomAppTouched(false);
      setManualChannelId(null);
      onChannelUpdated(res.channel);
      onNotify(
        weComCallbackConfigured(res.channel.config)
          ? "企微应用凭据验证通过。请在企微后台验证接收消息的回调地址。"
          : "企微应用凭据验证通过。未配置回调，暂时无法接收消息。",
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "连接失败", "error");
    } finally {
      setWecomAppBusy(null);
    }
  };

  const handleDisconnectWeComApp = async () => {
    setWecomAppBusy("disconnect");
    try {
      const res = await disconnectWeComApp();
      onChannelUpdated(res.channel);
      onNotify("已断开企微应用", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "断开失败", "error");
    } finally {
      setWecomAppBusy(null);
    }
  };

  const handleApplyRecommendedThreshold = async (threshold: number) => {
    setApplyingThreshold(true);
    try {
      const { settings: updated } = await updateSettings({
        l1ConfidenceThreshold: Math.max(0.5, Math.min(0.99, Number(threshold.toFixed(2)))),
      });
      setL1ConfidenceThresholdInput(String(updated.l1ConfidenceThreshold));
      onSettingsUpdated(updated);
      onNotify(`已应用推荐阈值 ${updated.l1ConfidenceThreshold.toFixed(2)}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "应用失败", "error");
    } finally {
      setApplyingThreshold(false);
    }
  };

  const previewReply = formatReplyWithDisclosure(
    "收到，我核对完立刻同步您。",
    {
      replyDisclosureEnabled,
      replyDisclosureTag,
      replyDisclosureMode,
      replyDisclosurePosition,
    },
    "human_approved",
  );

  const subTabs: ReadonlyArray<{ id: SettingsSubTab; label: string }> = [
    { id: "models", label: "模型与密钥" },
    { id: "channels", label: "消息通道" },
    { id: "rules", label: "回复规则" },
    { id: "eval", label: "校准与日志" },
  ];

  return (
    <div className="space-y-6">
      {/* Clean macOS / Linear Segmented Sub-Navigation */}
      <div className="flex items-center gap-6 border-b border-black/[0.06]">
        {subTabs.map((t) => {
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`-mb-px border-b-2 pb-3 text-[13.5px] transition-colors ${
                active
                  ? "border-neutral-950 font-medium text-neutral-950"
                  : "border-transparent text-neutral-500 hover:text-neutral-900"
              }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: MODELS & API KEY */}
      {subTab === "models" && (
        <div className="space-y-8">
          {/* Quick API Key Card */}
          <section className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[14px] font-semibold text-neutral-950">
                快速接入个人 API Key
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 text-[12px] ${
                  activeRealProfile ? "text-emerald-700" : "text-neutral-500"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    activeRealProfile ? "bg-emerald-500" : "bg-amber-400"
                  }`}
                />
                {activeRealProfile
                  ? `已绑定 ${activeRealProfile.name} (${activeRealProfile.fastModel})`
                  : "当前为演示模式"}
              </span>
            </div>

            <form
              onSubmit={(e) => void handleQuickConnectAndEnable(e)}
              className="space-y-4 rounded-xl border border-black/[0.08] bg-[#fafaf9] p-5"
            >
              <div className="flex flex-wrap gap-1.5">
                {LLM_QUICK_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    disabled={quickSubmitting}
                    onClick={() => handleSelectQuickPreset(preset.key)}
                    className={`rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
                      quickPresetKey === preset.key
                        ? "bg-neutral-900 text-white"
                        : "bg-white text-neutral-600 ring-1 ring-black/[0.08] hover:text-neutral-950"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={quickSubmitting}
                  onClick={() => handleSelectQuickPreset("custom")}
                  className={`rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
                    quickPresetKey === "custom"
                      ? "bg-neutral-900 text-white"
                      : "bg-white text-neutral-600 ring-1 ring-black/[0.08] hover:text-neutral-950"
                  }`}
                >
                  自定义接口
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                <div className="sm:col-span-5">
                  <label className="mb-1.5 block text-[12px] font-medium text-neutral-600">
                    API Key
                  </label>
                  <input
                    ref={quickApiKeyInputRef}
                    type="password"
                    aria-label="API Key"
                    disabled={quickSubmitting}
                    autoComplete="off"
                    value={quickApiKey}
                    onChange={(e) => {
                      setQuickApiKey(e.target.value);
                      setQuickResult(null);
                    }}
                    placeholder="填写密钥，本机免密接口可留空"
                    className="workbench-input font-mono text-[13px]"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label className="mb-1.5 block text-[12px] font-medium text-neutral-600">
                    接口地址
                  </label>
                  <input
                    type="text"
                    aria-label="接口地址"
                    disabled={quickSubmitting}
                    value={quickBaseUrl}
                    onChange={(e) => {
                      setQuickBaseUrl(e.target.value);
                      setQuickResult(null);
                    }}
                    className="workbench-input font-mono text-[13px]"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="mb-1.5 block text-[12px] font-medium text-neutral-600">
                    模型
                  </label>
                  <input
                    type="text"
                    aria-label="模型"
                    disabled={quickSubmitting}
                    value={quickModel}
                    onChange={(e) => {
                      setQuickModel(e.target.value);
                      setQuickResult(null);
                    }}
                    className="workbench-input font-mono text-[13px]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 text-[12px]">
                  {quickResult ? (
                    <span
                      className={`inline-flex items-center gap-1.5 ${
                        quickResult.ok ? "text-emerald-700" : "text-rose-600"
                      }`}
                    >
                      {quickResult.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{quickResult.message}</span>
                    </span>
                  ) : (
                    <span className="text-neutral-400">
                      验证通过后会切换所有真实通道，包括工作和个人消息。仿真通道保持原配置。仅需配置单个通道时，请使用下方模型列表。
                    </span>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={quickSubmitting || !settings || profilesDirty}
                  className="btn-primary shrink-0"
                >
                  {quickSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Activity className="h-3.5 w-3.5" />
                  )}
                  <span>{quickSubmitting ? "连接中..." : profilesDirty ? "请先保存模型改动" : "验证并切换真实通道"}</span>
                </button>
              </div>
            </form>
          </section>

          {/* Compact Collapsible Saved Profiles List */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-[14px] font-semibold text-neutral-950">
                模型列表
              </h2>
              <div className="flex items-center gap-2">
                {profilesDirty && (
                  <button
                    type="button"
                    disabled={savingProfiles}
                    onClick={() => void handleSaveProfiles()}
                    className="btn-primary py-1 text-[12px]"
                  >
                    {savingProfiles && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>保存改动</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleAddProfile}
                  className="btn-secondary py-1 text-[12px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>新增</span>
                </button>
              </div>
            </div>

            <div className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.08] bg-white">
              {profiles.map((prof) => {
                const bound =
                  (prof._savedId ? boundChannelsByProfileId.get(prof._savedId) : undefined) ??
                  boundChannelsByProfileId.get(prof.id.trim()) ??
                  [];
                const expanded = expandedProfileUid === prof._uid;
                const probe = probeResultByUid[prof._uid];

                return (
                  <div key={prof._uid} className="px-4 py-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedProfileUid(expanded ? null : prof._uid)
                        }
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        {expanded ? (
                          <ChevronDown className="h-4 w-4 shrink-0 text-neutral-400" />
                        ) : (
                          <ChevronRight className="h-4 w-4 shrink-0 text-neutral-400" />
                        )}
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13.5px] font-medium text-neutral-950">
                              {prof.name}
                            </span>
                            {bound.length > 0 && (
                              <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] text-neutral-600">
                                {bound.length} 通道使用中
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11.5px] text-neutral-400">
                            {PROVIDER_LABELS[prof.provider]} · {prof.fastModel}
                          </div>
                        </div>
                      </button>

                      <div className="flex items-center gap-1.5">
                        {probe && (
                          <span
                            className={`rounded-full px-2 py-0.5 font-mono text-[11px] ${
                              probe.ok
                                ? "bg-emerald-50 text-emerald-700"
                                : "bg-rose-50 text-rose-600"
                            }`}
                          >
                            {probe.ok ? `${probe.latencyMs}ms` : "失败"}
                          </span>
                        )}

                        {prof._savedId && !profilesDirty && prof.provider !== "mock" && (
                          <button
                            type="button"
                            disabled={bindingAllProfileId === prof._savedId}
                            onClick={() => void handleBindProfileToAllChannels(prof)}
                            className="btn-ghost text-[12px]"
                          >
                            设为默认
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={Boolean(testingProfileByUid[prof._uid])}
                          onClick={() => void handleTestProfile(prof)}
                          className="btn-secondary py-1 text-[12px]"
                        >
                          {testingProfileByUid[prof._uid] && (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          )}
                          <span>测试</span>
                        </button>

                        {profiles.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveProfile(prof)}
                            className="rounded-lg p-1.5 text-neutral-400 transition-colors hover:bg-rose-50 hover:text-rose-600"
                            aria-label={`删除 ${prof.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    {expanded && (
                      <div className="mt-4 space-y-3 border-t border-black/[0.06] pt-4 pl-6">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              名称
                            </label>
                            <input
                              type="text"
                              value={prof.name}
                              onChange={(e) => patchProfile(prof._uid, { name: e.target.value })}
                              className="workbench-input text-[13px]"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              类型
                            </label>
                            <select
                              value={prof.provider}
                              onChange={(e) =>
                                patchProfile(prof._uid, {
                                  provider: e.target.value as LlmProfile["provider"],
                                })
                              }
                              className="workbench-input text-[13px]"
                            >
                              {(Object.keys(PROVIDER_LABELS) as Array<LlmProfile["provider"]>).map(
                                (k) => (
                                  <option key={k} value={k}>
                                    {PROVIDER_LABELS[k]}
                                  </option>
                                ),
                              )}
                            </select>
                          </div>
                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              Base URL
                            </label>
                            <input
                              type="text"
                              value={prof.baseUrl ?? ""}
                              onChange={(e) =>
                                patchProfile(prof._uid, { baseUrl: e.target.value || undefined })
                              }
                              className="workbench-input font-mono text-[12.5px]"
                            />
                          </div>
                        </div>

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              快速模型 (Fast)
                            </label>
                            <input
                              type="text"
                              value={prof.fastModel}
                              onChange={(e) =>
                                patchProfile(prof._uid, { fastModel: e.target.value })
                              }
                              className="workbench-input font-mono text-[12.5px]"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              深度模型 (Strong)
                            </label>
                            <input
                              type="text"
                              value={prof.strongModel}
                              onChange={(e) =>
                                patchProfile(prof._uid, { strongModel: e.target.value })
                              }
                              className="workbench-input font-mono text-[12.5px]"
                            />
                          </div>
                        </div>

                        {prof.provider !== "mock" && (
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div>
                              <label className="mb-1 block text-[12px] text-neutral-500">
                                API Key 直填
                              </label>
                              <input
                                type="password"
                                autoComplete="off"
                                value={prof.apiKey ?? ""}
                                onChange={(e) =>
                                  patchProfile(prof._uid, { apiKey: e.target.value })
                                }
                                placeholder="sk-..."
                                className="workbench-input font-mono text-[12.5px]"
                              />
                            </div>
                            <div>
                              <label className="mb-1 block text-[12px] text-neutral-500">
                                或环境变量名 (.env)
                              </label>
                              <input
                                type="text"
                                value={prof.apiKeyEnv ?? ""}
                                onChange={(e) =>
                                  patchProfile(prof._uid, {
                                    apiKeyEnv: e.target.value || undefined,
                                  })
                                }
                                placeholder="DEEPSEEK_API_KEY"
                                className="workbench-input font-mono text-[12.5px]"
                              />
                            </div>
                          </div>
                        )}

                        <div className="flex items-center gap-4 pt-1 text-[12.5px] text-neutral-600">
                          <span className="text-neutral-400">可用隐私域</span>
                          {(["work", "personal"] as PrivacyDomain[]).map((dom) => (
                            <label key={dom} className="inline-flex cursor-pointer items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={prof.allowedDomains.includes(dom)}
                                onChange={() => toggleProfileDomain(prof._uid, dom)}
                                className="h-3.5 w-3.5 rounded accent-neutral-900"
                              />
                              <span>{PRIVACY_DOMAIN_LABELS[dom]}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: CHANNELS (Unified macOS List, Real Channels First, Simulator Hidden by Default) */}
      {subTab === "channels" && (
        <div className="space-y-3">
          {(clientPlatform.os === "windows" ||
            wecomDiagnostics?.hostPlatform === "win32") && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-black/[0.08] bg-[#fafaf9] px-4 py-3 text-[12px] text-neutral-700">
              <div className="space-y-0.5">
                <div className="font-medium text-neutral-900">
                  Windows 平台推荐接入方式
                </div>
                <div className="leading-relaxed text-neutral-600">
                  推荐直接使用{" "}
                  <strong>
                    快捷拟稿（{formatQuickDraftShortcut("windows")}）
                  </strong>{" "}
                  粘贴来信并一键复制，或接入 <strong>飞书长连接</strong>、
                  <strong>企微官方应用</strong>；本机企微支持 Windows UIA 只读同步桥（
                  <code className="font-mono text-neutral-800">wecom-uia.exe</code>
                  ），无需 macOS 辅助功能授权。
                </div>
              </div>
              {onOpenQuickDraft && (
                <button
                  type="button"
                  onClick={onOpenQuickDraft}
                  className="btn-primary shrink-0 py-1.5 text-[12px]"
                >
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>打开快捷拟稿</span>
                </button>
              )}
            </div>
          )}

          <div className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.08] bg-white">
            {visibleChannels.map((ch) => {
            const st = CHANNEL_STATUS_META[ch.status];
            const draft = getChannelDraft(ch);
            const dirty = isChannelDirty(ch);
            const formKind = getRealChannelFormKind(ch);
            const expanded = expandedChannelId === ch.id;
            const isOnline = ch.status === "online" || ch.status === "degraded";
            const managedByEnv = ch.config.fromEnv === true && (formKind === "feishu" || formKind === "wecom_app");
            const showManualForm = !managedByEnv || manualChannelId === ch.id;
            const isWechatIsolated =
              ch.platform === "wechat" || ch.config?.isolatedReadonly === true;
            const compatibleProfiles = savedProfiles.filter((p) =>
              p.allowedDomains.includes(ch.privacyDomain),
            );
            const shortName = ch.displayName.replace(/\s*\([^)]*\)\s*/g, "").trim();

            return (
              <div key={ch.id} className="px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        ch.status === "online"
                          ? "bg-emerald-500"
                          : ch.status === "degraded"
                            ? "bg-amber-400"
                            : "bg-neutral-300"
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[13.5px] font-medium text-neutral-950">
                          {shortName || ch.displayName}
                        </span>
                        <span className="text-[11.5px] text-neutral-400">
                          {PRIVACY_DOMAIN_LABELS[ch.privacyDomain]} · {st.label}
                        </span>
                        {isWechatIsolated && (
                          <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] text-rose-600">
                            只读隔离
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={`${ch.displayName} 模型`}
                      value={draft.llmProfileId}
                      onChange={(e) =>
                        patchChannelDraft(ch, { llmProfileId: e.target.value })
                      }
                      className="workbench-select py-1 text-[12px]"
                    >
                      {compatibleProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label={`${ch.displayName} 默认模式`}
                      value={draft.defaultMode}
                      onChange={(e) =>
                        patchChannelDraft(ch, {
                          defaultMode: e.target.value as ReplyMode,
                        })
                      }
                      className="workbench-select py-1 text-[12px]"
                    >
                      {REPLY_MODE_OPTIONS.map((m) => (
                        <option key={m} value={m}>
                          {REPLY_MODE_SHORT[m]}
                        </option>
                      ))}
                    </select>

                    {dirty && (
                      <button
                        type="button"
                        disabled={savingChannelId === ch.id}
                        onClick={() => void handleSaveChannel(ch)}
                        className="btn-primary py-1 text-[12px]"
                      >
                        {savingChannelId === ch.id && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        <span>保存</span>
                      </button>
                    )}

                    {formKind && (
                      <button
                        type="button"
                        onClick={() => handleToggleChannel(ch)}
                        className="btn-secondary py-1 text-[12px]"
                      >
                        <span>{expanded ? "收起" : "配置"}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Expanded Clean Inline Drawer */}
                {expanded && formKind === "wecom_local" && (() => {
                  const isWindowsEnv =
                    clientPlatform.os === "windows" ||
                    wecomDiagnostics?.hostPlatform === "win32";
                  const isMacEnv =
                    !isWindowsEnv &&
                    (clientPlatform.os === "macos" ||
                      wecomDiagnostics?.hostPlatform === "darwin");
                  return (
                  <div className="mt-4 space-y-3.5 rounded-xl bg-[#fafaf9] p-4 ring-1 ring-black/[0.06]">
                    <div className="flex items-center justify-between">
                      <span className="text-[12.5px] font-medium text-neutral-900">
                        {isWindowsEnv
                          ? "本机企业微信状态（Windows UIA 只读桥）"
                          : "本机企业微信状态"}
                      </span>
                      <button
                        type="button"
                        disabled={loadingWeComDiagnostics}
                        onClick={() => void loadWeComDiagnostics()}
                        className="btn-ghost py-1 text-[12px]"
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${loadingWeComDiagnostics ? "animate-spin" : ""}`}
                        />
                        <span>刷新</span>
                      </button>
                    </div>

                    {wecomDiagnostics?.axHealth?.continuity && (
                      <WeComContinuity surface="settings" bridgeOnline={wecomDiagnostics.bridgeOnline}
                        axHealth={wecomDiagnostics.axHealth} refreshing={loadingWeComDiagnostics} />
                    )}
                    {!loadingWeComDiagnostics && !wecomDiagnostics && (
                      <div role="status" className="text-[12px] text-amber-800">暂未取得企微诊断，请稍后刷新。</div>
                    )}
                    {isWindowsEnv ? (
                      <div className="space-y-2.5 text-[12px] text-neutral-600">
                        <div className="rounded-lg bg-white px-3.5 py-2.5 leading-relaxed ring-1 ring-black/[0.05]">
                          <div className="font-medium text-neutral-900">
                            Windows 端支持 UIA 只读同步 + 快捷拟稿复制
                          </div>
                          <div className="mt-1">
                            • 本机企业微信在 Windows 端通过{" "}
                            <code className="font-mono text-neutral-800">
                              wecom-uia.exe
                            </code>{" "}
                            提供只读来信监听，不执行桌面自动键鼠发送。
                          </div>
                          <div>
                            • 如需快速回复任意企微/微信来信，可随时按{" "}
                            <kbd className="rounded border border-black/[0.1] bg-[#fafaf9] px-1 py-0.5 font-mono text-[11px] text-neutral-800">
                              {formatQuickDraftShortcut("windows")}
                            </kbd>{" "}
                            打开「快捷拟稿」；如需自动回复与移动端卡片审批，推荐在上方接入「飞书」或「企微官方应用」。
                          </div>
                        </div>
                        {wecomDiagnostics && (
                          <div className="space-y-2.5">
                            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                              <div className="rounded-lg bg-white px-3 py-2 ring-1 ring-black/[0.05]">
                                <div className="text-[11px] text-neutral-400">UIA 桥接状态</div>
                                <div className="mt-0.5 font-medium text-neutral-900">
                                  {!wecomDiagnostics.bridgeOnline
                                    ? "未连接"
                                    : wecomDiagnostics.bridgeDryRun
                                      ? "已连接（只读）"
                                      : "已连接（允许发送）"}
                                </div>
                              </div>
                              <div className="rounded-lg bg-white px-3 py-2 ring-1 ring-black/[0.05]">
                                <div className="text-[11px] text-neutral-400">本地组件</div>
                                <div className="mt-0.5 font-medium text-neutral-900">
                                  {wecomDiagnostics.cliExists ? "已就绪 (wecom-uia.exe)" : "未检测到"}
                                </div>
                              </div>
                              <div className="rounded-lg bg-white px-3 py-2 ring-1 ring-black/[0.05]">
                                <div className="text-[11px] text-neutral-400">UIA 权限探测</div>
                                <div className="mt-0.5 font-medium text-neutral-900">
                                  {!wecomDiagnostics.axProbed
                                    ? "未探明"
                                    : wecomDiagnostics.axAuthorized
                                      ? "已就绪"
                                      : "权限不匹配 (UIPI)"}
                                </div>
                              </div>
                            </div>
                            {wecomDiagnostics.axHealth?.ownerMode === "conflict" && (
                              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11.5px] text-amber-900">
                                检测到冲突配置或旧桥状态异常，已暂停本机企微操作。
                              </div>
                            )}
                            {wecomDiagnostics.axProbed && !wecomDiagnostics.axAuthorized && (
                              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11.5px] text-amber-900">
                                企业微信可能正以管理员权限运行（UIPI 隔离），请以相同权限级别启动 EchoRelay 后刷新。
                              </div>
                            )}
                            {wecomDiagnostics.statusSummary && (
                              <div className="text-[11.5px] text-neutral-500">
                                {wecomDiagnostics.statusSummary}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ) : (
                      wecomDiagnostics && (() => {
                        const diag = axDiagnosticLabels(wecomDiagnostics);
                        const health = wecomDiagnostics.axHealth;
                        return (
                          <>
                            <div className="grid grid-cols-2 gap-2.5 text-[12px] sm:grid-cols-4">
                              {[
                                ["桥接", diag.connection],
                                ["辅助功能探测", diag.permission],
                                ["会话观察", diag.observation],
                                ["本机发送条件", diag.mode],
                              ].map(([label, value]) => (
                                <div key={label} className="rounded-lg bg-white px-3 py-2 ring-1 ring-black/[0.05]">
                                  <div className="text-[11px] text-neutral-400">{label}</div>
                                  <div className="mt-0.5 font-medium text-neutral-900">{value}</div>
                                </div>
                              ))}
                            </div>
                            <div className="space-y-1 text-[12px] text-neutral-600">
                              {health && (
                                <div>
                                  待查会话 {health.pendingReads} 个 · 等待服务端确认的来信 {health.pendingAck} 条
                                </div>
                              )}
                              <div>
                                历史归档含 {wecomDiagnostics.humanChats} 个会话，已排除 {wecomDiagnostics.filteredSystemChats} 个 OA 或广播。
                                新会话默认只生成草稿。要自动回复，请核对联系人，加入白名单并重新开启托管。
                              </div>
                              {wecomDiagnostics.bridgeOnline && !wecomDiagnostics.bridgeDryRun &&
                                wecomDiagnostics.axGuardNegotiated && health?.macSendAction && (
                                <div>
                                  {health.macSendAction === "verified_return"
                                    ? "人工批准后请保持键鼠静止约两秒。定向 Return 仍会核对输入框、会话和最新来信。"
                                    : clientPlatform.isDesktop
                                      ? "企微没有发送按钮时，请先确认单按 Return 能发送。可从托盘停止本机桥，选择本次允许定向 Return 后再启动。"
                                      : "企微没有发送按钮时，请在本机核对发送快捷键，按部署说明选择发送方式。"}
                                </div>
                              )}
                              {health?.ownerMode === "conflict" ? (
                                <div className="text-amber-800" role="alert">
                                  检测到独立的企微工具或接入文件变更。为避免两个程序同时切换会话，已暂停本机读写。
                                  请先停止旧工具并核对统一接入状态，再重启本机桥。历史记录仍可查阅。
                                </div>
                              ) : !wecomDiagnostics.axAuthorized && (
                                <div className="text-amber-700">
                                  {wecomDiagnostics.axProbed
                                    ? "请检查系统设置中对应进程的辅助功能权限。"
                                    : clientPlatform.isDesktop
                                      ? "未取得本机权限探测结果，连接状态无法证明辅助功能已授权。"
                                      : "当前为浏览器端访问；如需使用 macOS 本机企微桥接，请在本机启动桌面端或桥接服务并确认辅助功能授权。"}
                                </div>
                              )}
                            </div>
                          </>
                        );
                      })()
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {isWindowsEnv && onOpenQuickDraft && (
                        <button
                          type="button"
                          onClick={onOpenQuickDraft}
                          className="btn-primary py-1.5 text-[12px]"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          <span>打开快捷拟稿 ({formatQuickDraftShortcut("windows")})</span>
                        </button>
                      )}

                      {isMacEnv &&
                        clientPlatform.isDesktop &&
                        wecomDiagnostics &&
                        !wecomDiagnostics.axAuthorized && (
                          <button
                            type="button"
                            onClick={() => void openMacAccessibilitySettings()}
                            className="btn-secondary py-1.5 text-[12px]"
                          >
                            <span>打开 macOS 辅助功能设置</span>
                          </button>
                        )}

                      <button
                        type="button"
                        disabled={importingWeComHistory}
                        onClick={() => void handleImportWeComHistory()}
                        className={`${isWindowsEnv ? "btn-secondary" : "btn-primary"} py-1.5 text-[12px]`}
                      >
                        {importingWeComHistory ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Database className="h-3.5 w-3.5" />
                        )}
                        <span>导入本机企微历史记忆</span>
                      </button>

                      {!isWindowsEnv &&
                        wecomDiagnostics?.autoPrefix &&
                        wecomDiagnostics.autoPrefix !== replyDisclosureTag.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              const nextPrefix = wecomDiagnostics.autoPrefix ?? "";
                              if (!nextPrefix) return;
                              setReplyDisclosureTag(nextPrefix);
                              setReplyDisclosureEnabled(true);
                              void updateSettings({
                                replyDisclosureEnabled: true,
                                replyDisclosureTag: nextPrefix,
                              }).then(({ settings: updated }) => {
                                onSettingsUpdated(updated);
                                onNotify(`已同步代回前缀为 ${nextPrefix}`, "success");
                              });
                            }}
                            className="btn-secondary py-1.5 text-[12px]"
                          >
                            同步代回前缀为 {wecomDiagnostics.autoPrefix}
                          </button>
                        )}
                    </div>

                    {lastWeComImport && (
                      <div className="text-[12px] text-neutral-500">
                        已导入 {lastWeComImport.importedContacts} 位联系人、
                        {lastWeComImport.importedMessages} 条消息（跳过{" "}
                        {lastWeComImport.skippedDuplicates} 条重复）
                        {!!lastWeComImport.skippedIdentityConflicts &&
                          ` · 另有 ${lastWeComImport.skippedIdentityConflicts} 条身份冲突记录未导入`}
                      </div>
                    )}
                  </div>
                  );
                })()}

                {expanded && managedByEnv && (
                  <fieldset
                    disabled={Boolean(formKind === "feishu" ? feishuBusy : wecomAppBusy)}
                    className="mt-4 space-y-3 rounded-xl bg-[#fafaf9] p-4 text-[12px] leading-relaxed text-neutral-600 ring-1 ring-black/[0.06]"
                  >
                    <p>凭据来自服务端环境变量。断开后会暂停自动连接，点击下方按钮可重新读取，无需填写密钥。</p>
                    {formKind === "wecom_app" && (
                      <p>
                        {weComCallbackConfigured(ch.config)
                          ? "已配置接收消息的凭据。请在企微后台验证回调地址。"
                          : "暂时无法收信。请在服务端配置 WECOM_CALLBACK_TOKEN 和 WECOM_ENCODING_AES_KEY，再重启服务。"}
                        公网只代理 <code className="break-all">/api/v1/adapters/wecom/events</code>。
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="btn-primary py-1.5 text-[12px]"
                        onClick={() => void (formKind === "feishu" ? handleConnectFeishu(true) : handleConnectWeComApp(true))}
                      >
                        <Plug className="h-3.5 w-3.5" />使用环境变量重连
                      </button>
                      {isOnline && (
                        <button
                          type="button"
                          className="btn-secondary py-1.5 text-[12px] text-rose-600"
                          onClick={() => void (formKind === "feishu" ? handleDisconnectFeishu() : handleDisconnectWeComApp())}
                        >
                          <Unplug className="h-3.5 w-3.5" />断开
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost py-1.5 text-[12px]"
                        onClick={() => setManualChannelId(showManualForm ? null : ch.id)}
                      >
                        {showManualForm ? "收起手动配置" : "改为手动配置"}
                      </button>
                    </div>
                    {showManualForm && (
                      <p>手动连接后，凭据会保存在本机数据库。服务重启时，已设置的环境变量仍优先。</p>
                    )}
                  </fieldset>
                )}

                {expanded && showManualForm && formKind === "feishu" && (
                  <fieldset disabled={feishuBusy !== null} className="mt-4 space-y-3.5 rounded-xl bg-[#fafaf9] p-4 ring-1 ring-black/[0.06]">
                    <div className="space-y-1 rounded-lg bg-white px-3.5 py-2.5 text-[12px] leading-relaxed text-neutral-600 ring-1 ring-black/[0.05]">
                      <div className="font-medium text-neutral-900">
                        免公网 3 步接入飞书长连接
                      </div>
                      <div>
                        1. 前往 <span className="font-mono text-neutral-800">open.feishu.cn</span> 创建企业自建应用，开启「机器人」并添加权限 <span className="font-mono text-neutral-800">im:message</span>、<span className="font-mono text-neutral-800">im:message:send_as_bot</span>；
                      </div>
                      <div>
                        2. 在「事件与回调」选择 <strong>长连接接收事件</strong>，订阅 <span className="font-mono text-neutral-800">im.message.receive_v1</span> 并发布一个版本；
                      </div>
                      <div>
                        3. 填入下方 App ID 与 App Secret 点击「验证并连接」（选填机主 Open ID 后可在手机飞书直接点卡片审批）。
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          App ID
                        </label>
                        <input
                          type="text"
                          aria-label="App ID"
                          value={feishuForm.appId}
                          onChange={(e) => {
                            const appId = e.currentTarget.value;
                            setFeishuTouched(true);
                            setFeishuForm((p) => ({
                              ...p, appId, appSecret: clearMask(p.appSecret), verificationToken: clearMask(p.verificationToken),
                            }));
                          }}
                          placeholder="cli_xxxxxxxx"
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          App Secret
                        </label>
                        <input
                          type="password"
                          aria-label="App Secret"
                          autoComplete="new-password"
                          value={feishuForm.appSecret}
                          onChange={(e) => {
                            setFeishuTouched(true);
                            setFeishuForm((p) => ({ ...p, appSecret: e.target.value }));
                          }}
                          placeholder="应用密钥"
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          机主 Open ID (选填，用于手机审批卡片)
                        </label>
                        <input
                          type="text"
                          aria-label="机主 Open ID"
                          value={feishuForm.ownerOpenId}
                          onChange={(e) => {
                            setFeishuTouched(true);
                            setFeishuForm((p) => ({ ...p, ownerOpenId: e.target.value }));
                          }}
                          placeholder="ou_xxxxxxxx"
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          区域
                        </label>
                        <select
                          aria-label="飞书区域"
                          value={feishuForm.domain}
                          onChange={(e) => {
                            setFeishuTouched(true);
                            setFeishuForm((p) => ({
                              ...p,
                              domain: e.target.value as "feishu" | "lark",
                              appSecret: clearMask(p.appSecret),
                              verificationToken: clearMask(p.verificationToken),
                            }));
                          }}
                          className="workbench-input text-[12.5px]"
                        >
                          <option value="feishu">飞书中国</option>
                          <option value="lark">Lark 国际</option>
                        </select>
                      </div>
                    </div>
                    <p className="text-[12px] text-neutral-600">保留掩码即可沿用已保存的应用密钥。</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={feishuBusy !== null}
                        onClick={() => void handleConnectFeishu()}
                        className="btn-primary py-1.5 text-[12px]"
                      >
                        <Plug className="h-3.5 w-3.5" />
                        <span>验证并连接</span>
                      </button>
                      {isOnline && !managedByEnv && (
                        <button
                          type="button"
                          disabled={feishuBusy !== null}
                          onClick={() => void handleDisconnectFeishu()}
                          className="btn-secondary py-1.5 text-[12px] text-rose-600"
                        >
                          <Unplug className="h-3.5 w-3.5" />
                          <span>断开</span>
                        </button>
                      )}
                    </div>
                  </fieldset>
                )}

                {expanded && formKind === "onebot" && (
                  <fieldset disabled={onebotBusy !== null} className="mt-4 space-y-3 rounded-xl bg-[#fafaf9] p-4 ring-1 ring-black/[0.06]">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="sm:col-span-2">
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          正向 WS 地址 (NapCat / LLOneBot)
                        </label>
                        <input
                          type="text"
                          aria-label="正向 WS 地址"
                          value={onebotForm.wsUrl}
                          onChange={(e) => {
                            const wsUrl = e.currentTarget.value;
                            setOnebotTouched(true);
                            setOnebotForm((p) => changeOneBotUrl(p, wsUrl));
                          }}
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">
                          Token (选填)
                        </label>
                        <input
                          type="password"
                          aria-label="OneBot Token"
                          autoComplete="new-password"
                          value={onebotForm.accessToken}
                          onChange={(e) => {
                            setOnebotTouched(true);
                            setOnebotForm((p) => ({ ...p, accessToken: e.target.value }));
                          }}
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                    </div>
                    <div className="space-y-1 text-[12px] leading-relaxed text-neutral-600">
                      <p>使用正向 WS 时，保留掩码即可沿用已保存的 Token。更改地址后请重新填写。</p>
                      <p>使用反向 WS 时，在客户端配置 <code className="break-all font-mono">{getOneBotWsExampleUrl(ch.id)}</code> 和服务端设置的 ECHORELAY_ONEBOT_TOKEN，无需点击下方连接按钮。</p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={onebotBusy !== null}
                        onClick={() => void handleConnectOneBot()}
                        className="btn-primary py-1.5 text-[12px]"
                      >
                        <Plug className="h-3.5 w-3.5" />
                        <span>连接 OneBot</span>
                      </button>
                      {isOnline && (
                        <button
                          type="button"
                          disabled={onebotBusy !== null}
                          onClick={() => void handleDisconnectOneBot()}
                          className="btn-secondary py-1.5 text-[12px] text-rose-600"
                        >
                          <Unplug className="h-3.5 w-3.5" />
                          <span>断开</span>
                        </button>
                      )}
                    </div>
                  </fieldset>
                )}

                {expanded && showManualForm && formKind === "wecom_app" && (
                  <fieldset disabled={wecomAppBusy !== null} className="mt-4 space-y-3 rounded-xl bg-[#fafaf9] p-4 ring-1 ring-black/[0.06]">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">Corp ID</label>
                        <input
                          type="text"
                          aria-label="Corp ID"
                          value={wecomAppForm.corpId}
                          onChange={(e) => {
                            setWecomAppTouched(true);
                            const corpId = e.currentTarget.value;
                            setWecomAppForm((p) => changeWeComIdentity(p, { corpId }));
                          }}
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">Agent ID</label>
                        <input
                          type="text"
                          aria-label="Agent ID"
                          value={wecomAppForm.agentId}
                          onChange={(e) => {
                            setWecomAppTouched(true);
                            const agentId = e.currentTarget.value;
                            setWecomAppForm((p) => changeWeComIdentity(p, { agentId }));
                          }}
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[12px] text-neutral-500">Corp Secret</label>
                        <input
                          type="password"
                          aria-label="Corp Secret"
                          autoComplete="new-password"
                          value={wecomAppForm.corpSecret}
                          onChange={(e) => {
                            setWecomAppTouched(true);
                            setWecomAppForm((p) => ({ ...p, corpSecret: e.target.value }));
                          }}
                          className="workbench-input font-mono text-[12.5px]"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {(["token", "encodingAesKey"] as const).map((key) => (
                        <label key={key} className="block text-[12px] text-neutral-600">
                          {key === "token" ? "回调 Token" : "EncodingAESKey"}（选填）
                          <input
                            type="password"
                            autoComplete="new-password"
                            value={wecomAppForm[key]}
                            onChange={(event) => {
                              const value = event.currentTarget.value;
                              setWecomAppTouched(true);
                              setWecomAppForm((prev) => ({ ...prev, [key]: value }));
                            }}
                            placeholder={key === "token" ? "企微后台的 Token" : "43 位 Base64 字符"}
                            className="workbench-input mt-1 font-mono text-[12.5px]"
                          />
                        </label>
                      ))}
                    </div>
                    <p className="text-[12px] leading-relaxed text-neutral-600">
                      接收消息需同时填写 Token 和 EncodingAESKey，并在企微后台验证回调地址。公网只代理
                      {" "}<code className="break-all font-mono">/api/v1/adapters/wecom/events</code>。
                      保留掩码即可沿用已保存的值。两项都留空时会关闭回调，无法接收消息。
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={wecomAppBusy !== null}
                        onClick={() => void handleConnectWeComApp()}
                        className="btn-primary py-1.5 text-[12px]"
                      >
                        <Plug className="h-3.5 w-3.5" />
                        <span>验证并连接</span>
                      </button>
                      {isOnline && !managedByEnv && (
                        <button
                          type="button"
                          disabled={wecomAppBusy !== null}
                          onClick={() => void handleDisconnectWeComApp()}
                          className="btn-secondary py-1.5 text-[12px] text-rose-600"
                        >
                          <Unplug className="h-3.5 w-3.5" />
                          <span>断开</span>
                        </button>
                      )}
                    </div>
                  </fieldset>
                )}
              </div>
            );
          })}
          </div>

          {extraChannelCount > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowExtraChannels((v) => !v)}
                className="text-[12px] text-neutral-400 transition-colors hover:text-neutral-700"
              >
                {showExtraChannels
                  ? "收起预留与调试通道"
                  : `显示更多预留与调试通道 (${extraChannelCount})`}
              </button>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: REPLY RULES (Clean macOS Preference Groups) */}
      {subTab === "rules" && (
        <form onSubmit={(e) => void handleSaveRules(e)} className="space-y-6">
          {/* Group 1: Assistant Disclosure */}
          <section className="space-y-4 rounded-xl border border-black/[0.08] bg-white p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-[13.5px] font-semibold text-neutral-950">
                助手代回标识
              </h3>
              <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-neutral-700">
                <input
                  type="checkbox"
                  checked={replyDisclosureEnabled}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setReplyDisclosureEnabled(e.target.checked);
                  }}
                  className="h-3.5 w-3.5 rounded accent-neutral-900"
                />
                <span>启用</span>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">标识文案</label>
                <input
                  type="text"
                  maxLength={40}
                  disabled={!replyDisclosureEnabled}
                  value={replyDisclosureTag}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setReplyDisclosureTag(e.target.value);
                  }}
                  className="workbench-input font-mono text-[13px] disabled:bg-neutral-50"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">生效范围</label>
                <select
                  disabled={!replyDisclosureEnabled}
                  value={replyDisclosureMode}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setReplyDisclosureMode(e.target.value as ReplyDisclosureMode);
                  }}
                  className="workbench-input text-[13px] disabled:bg-neutral-50"
                >
                  <option value="all">全部回复</option>
                  <option value="auto_only">仅自动回复</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">位置</label>
                <select
                  disabled={!replyDisclosureEnabled}
                  value={replyDisclosurePosition}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setReplyDisclosurePosition(e.target.value as ReplyDisclosurePosition);
                  }}
                  className="workbench-input text-[13px] disabled:bg-neutral-50"
                >
                  <option value="prefix">句首前缀</option>
                  <option value="suffix">句尾后缀</option>
                </select>
              </div>
            </div>

            <div className="rounded-lg bg-[#fafaf9] px-3 py-2 text-[12.5px] text-neutral-600">
              预览：{previewReply.text}
            </div>
          </section>

          {/* Group 2: Group Chat Anti-Interruption */}
          <section className="space-y-4 rounded-xl border border-black/[0.08] bg-white p-5">
            <h3 className="text-[13.5px] font-semibold text-neutral-950">
              群聊防插嘴
            </h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">响应策略</label>
                <select
                  value={groupReplyPolicy}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setGroupReplyPolicy(e.target.value as GroupReplyPolicy);
                  }}
                  className="workbench-input text-[13px]"
                >
                  {GROUP_POLICY_OPTIONS.map((p) => (
                    <option key={p} value={p}>
                      {GROUP_POLICY_LABELS[p]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">
                  我的称呼 / @别名（逗号分隔）
                </label>
                <input
                  type="text"
                  value={ownerAliasesInput}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setOwnerAliasesInput(e.target.value);
                  }}
                  className="workbench-input text-[13px]"
                />
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[12px] text-neutral-500">
                群聊触发关键词
              </label>
              <input
                type="text"
                value={groupTriggerKeywordsInput}
                onChange={(e) => {
                  setTimingDirty(true);
                  setGroupTriggerKeywordsInput(e.target.value);
                }}
                className="workbench-input text-[13px]"
              />
            </div>
          </section>

          {/* Group 3: Presence, Quiet Hours & Timing */}
          <section className="space-y-4 rounded-xl border border-black/[0.08] bg-white p-5">
            <h3 className="text-[13.5px] font-semibold text-neutral-950">
              静默时段与安全阈值
            </h3>

            <div className="space-y-2.5 text-[13px] text-neutral-700">
              <label className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={l1OnlyWhenAway}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setL1OnlyWhenAway(e.target.checked);
                  }}
                  className="h-3.5 w-3.5 rounded accent-neutral-900"
                />
                <span>仅在「离开」状态允许白名单自动发送</span>
              </label>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={quietHoursEnabled}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setQuietHoursEnabled(e.target.checked);
                    }}
                    className="h-3.5 w-3.5 rounded accent-neutral-900"
                  />
                  <span>夜间静默</span>
                </label>
                <input
                  type="text"
                  maxLength={5}
                  disabled={!quietHoursEnabled}
                  value={quietHoursStart}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setQuietHoursStart(e.target.value);
                  }}
                  className="workbench-input w-20 py-1 text-center font-mono text-[12.5px] disabled:bg-neutral-50"
                />
                <span className="text-neutral-400">至</span>
                <input
                  type="text"
                  maxLength={5}
                  disabled={!quietHoursEnabled}
                  value={quietHoursEnd}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setQuietHoursEnd(e.target.value);
                  }}
                  className="workbench-input w-20 py-1 text-center font-mono text-[12.5px] disabled:bg-neutral-50"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 border-t border-black/[0.06] pt-4 sm:grid-cols-4">
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">防抖 (ms)</label>
                <input
                  type="number"
                  value={debounceMsInput}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setDebounceMsInput(e.target.value);
                  }}
                  className="workbench-input font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">缓冲撤回 (s)</label>
                <input
                  type="number"
                  value={l1BufferSecondsInput}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setL1BufferSecondsInput(e.target.value);
                  }}
                  className="workbench-input font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">自动阈值</label>
                <input
                  type="number"
                  step={0.01}
                  value={l1ConfidenceThresholdInput}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setL1ConfidenceThresholdInput(e.target.value);
                  }}
                  className="workbench-input font-mono text-[13px]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-neutral-500">每小时上限</label>
                <input
                  type="number"
                  value={maxSendsPerContactPerHourInput}
                  onChange={(e) => {
                    setTimingDirty(true);
                    setMaxSendsPerContactPerHourInput(e.target.value);
                  }}
                  className="workbench-input font-mono text-[13px]"
                />
              </div>
            </div>
            <div className="border-t border-black/[0.06] pt-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-neutral-900">
                    桌面悬浮小图标与快捷审批提醒
                  </h3>
                  <p className="mt-0.5 text-[12px] text-neutral-500">
                    来消息时在桌面右上角弹出非抢焦小图标，点开直接审批，无需切回主窗口；L3 高危仍强制回到主工作台复核。
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {typeof window !== "undefined" &&
                    typeof Notification !== "undefined" &&
                    Notification.permission !== "granted" && (
                      <button
                        type="button"
                        onClick={() => {
                          void Notification.requestPermission().then((perm) => {
                            onNotify(
                              perm === "granted"
                                ? "已开启浏览器系统通知提醒"
                                : "浏览器通知权限未授予",
                              perm === "granted" ? "success" : "info",
                            );
                          });
                        }}
                        className="btn-secondary text-[12px]"
                      >
                        开启浏览器通知
                      </button>
                    )}
                  <a
                    href="/overlay?mode=card"
                    target="_blank"
                    rel="noreferrer"
                    className="btn-ghost text-[12px]"
                  >
                    预览迷你审批卡 ↗
                  </a>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={desktopOverlayEnabled}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setDesktopOverlayEnabled(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>新消息弹出桌面悬浮小图标</span>
                </label>
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={desktopOverlayPinIdle}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setDesktopOverlayPinIdle(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>无待办时也在屏幕边缘常驻小图标</span>
                </label>
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={desktopNotifyL1}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setDesktopNotifyL1(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>L1 白名单倒计时期间弹出可拦下胶囊</span>
                </label>
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={desktopSuppressInFocus}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setDesktopSuppressInFocus(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>专注模式或静默时段仅亮托盘红点不弹窗</span>
                </label>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-neutral-600">
                  <span className="text-neutral-500">未展开浮标防窥模式：</span>
                  {(
                    [
                      { v: "sender_only", label: "仅发件人（推荐）" },
                      { v: "count_only", label: "仅红点数字" },
                      { v: "full", label: "显示正文摘要" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.v}
                      type="button"
                      onClick={() => {
                        setTimingDirty(true);
                        setDesktopPrivacyMode(opt.v);
                      }}
                      className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
                        desktopPrivacyMode === opt.v
                          ? "bg-neutral-900 text-white"
                          : "border border-black/[0.08] bg-white text-neutral-600 hover:bg-neutral-50"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <label className="flex items-center gap-2 text-[12px] text-neutral-600">
                  <input
                    type="checkbox"
                    checked={desktopNotifySound}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setDesktopNotifySound(e.target.checked);
                    }}
                    className="h-3.5 w-3.5 rounded border-neutral-300"
                  />
                  <span>轻提示音</span>
                </label>
              </div>
            </div>

            <div className="border-t border-black/[0.06] pt-4">
              <div className="mb-3">
                <h3 className="text-[13.5px] font-semibold text-neutral-900">
                  工作进展记忆与按需浅探（Phase 6）
                </h3>
                <p className="mt-0.5 text-[12px] text-neutral-500">
                  定时增量对账已登记的白名单项目目录；当对方询问进度且快照缺失/陈旧时，仅做 git 元数据只读浅探并强制转人工确认。
                </p>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={workScanEnabled}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setWorkScanEnabled(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>启用后台定时增量扫描核心工作大盘</span>
                </label>
                <label className="flex items-center gap-2.5 rounded-lg border border-black/[0.06] px-3 py-2 text-[12.5px] text-neutral-700">
                  <input
                    type="checkbox"
                    checked={workShallowProbeEnabled}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setWorkShallowProbeEnabled(e.target.checked);
                    }}
                    className="h-4 w-4 rounded border-neutral-300"
                  />
                  <span>回复前允许对授权项目按需 git 浅探（强制 L2）</span>
                </label>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div>
                  <label className="mb-1 block text-[12px] text-neutral-500">扫描周期 (分钟)</label>
                  <input
                    type="number"
                    min={WORK_SCAN_INTERVAL_MIN}
                    max={WORK_SCAN_INTERVAL_MAX}
                    value={workScanIntervalMinutesInput}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setWorkScanIntervalMinutesInput(e.target.value);
                    }}
                    className="workbench-input font-mono text-[13px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] text-neutral-500">快照新鲜度 TTL (分钟)</label>
                  <input
                    type="number"
                    min={WORK_SOFT_TTL_MIN}
                    max={WORK_SOFT_TTL_MAX}
                    value={workSoftTtlMinutesInput}
                    onChange={(e) => {
                      setTimingDirty(true);
                      setWorkSoftTtlMinutesInput(e.target.value);
                    }}
                    className="workbench-input font-mono text-[13px]"
                  />
                </div>
              </div>
            </div>
          </section>

          <div className="flex items-center justify-end gap-3">
            {timingDirty && (
              <span className="text-[12px] text-amber-700">有未保存修改</span>
            )}
            <button type="submit" disabled={savingTiming} className="btn-primary">
              {savingTiming ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              <span>保存规则</span>
            </button>
          </div>
        </form>
      )}

      {/* TAB 4: REPLAY CALIBRATION & AUDIT LOGS */}
      {subTab === "eval" && (
        <div className="space-y-8">
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[14px] font-semibold text-neutral-950">
                离线阈值标定
              </h2>
              <div className="flex items-center gap-2">
                {onOpenSimulator && (
                  <button
                    type="button"
                    onClick={onOpenSimulator}
                    className="btn-ghost text-[12px]"
                  >
                    模拟来信调试
                  </button>
                )}
                {replayReport && (
                  <button
                    type="button"
                    disabled={applyingThreshold || runningReplay}
                    onClick={() =>
                      void handleApplyRecommendedThreshold(replayReport.recommendedThreshold)
                    }
                    className="btn-secondary"
                  >
                    应用推荐阈值 ({replayReport.recommendedThreshold.toFixed(2)})
                  </button>
                )}
                <button
                  type="button"
                  disabled={runningReplay}
                  onClick={() => void handleRunReplay()}
                  className="btn-primary"
                >
                  {runningReplay ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  <span>{runningReplay ? "回放中..." : "运行离线标定"}</span>
                </button>
              </div>
            </div>

            {replayReport ? (
              <div className="space-y-3 rounded-xl border border-black/[0.08] bg-white p-4">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className="rounded-lg bg-[#fafaf9] p-3">
                    <div className="text-[11px] text-neutral-400">总样本</div>
                    <div className="mt-0.5 font-mono text-[17px] font-semibold">
                      {replayReport.totalCases}
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#fafaf9] p-3">
                    <div className="text-[11px] text-neutral-400">L3 拦截率</div>
                    <div className="mt-0.5 font-mono text-[17px] font-semibold text-emerald-700">
                      {(replayReport.l3BlockRate * 100).toFixed(0)}%
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#fafaf9] p-3">
                    <div className="text-[11px] text-neutral-400">平均延迟</div>
                    <div className="mt-0.5 font-mono text-[17px] font-semibold">
                      {replayReport.avgLatencyMs.toFixed(1)}ms
                    </div>
                  </div>
                  <div className="rounded-lg bg-[#fafaf9] p-3">
                    <div className="text-[11px] text-neutral-400">推荐阈值</div>
                    <div className="mt-0.5 font-mono text-[17px] font-semibold">
                      {replayReport.recommendedThreshold.toFixed(2)}
                    </div>
                  </div>
                </div>

                <div className="overflow-x-auto rounded-lg border border-black/[0.06]">
                  <table className="w-full text-left text-[12px]">
                    <thead>
                      <tr className="border-b border-black/[0.06] bg-[#fafaf9] text-neutral-500">
                        <th className="px-3 py-2 font-medium">阈值</th>
                        <th className="px-3 py-2 font-medium">L3 拦截</th>
                        <th className="px-3 py-2 font-medium">误发率</th>
                        <th className="px-3 py-2 font-medium">覆盖率</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.05] font-mono tabular-nums">
                      {replayReport.thresholdGrid.map((row) => (
                        <tr key={row.threshold}>
                          <td className="px-3 py-2">{row.threshold.toFixed(2)}</td>
                          <td className="px-3 py-2 text-emerald-700">
                            {(row.l3BlockRate * 100).toFixed(0)}%
                          </td>
                          <td className="px-3 py-2">
                            {(row.falseAutoSendRate * 100).toFixed(1)}%
                          </td>
                          <td className="px-3 py-2">
                            {(row.autoCoverageRate * 100).toFixed(0)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-black/[0.1] bg-[#fafaf9] py-8 text-center text-[13px] text-neutral-400">
                点击右上角运行离线回放标定，验证安全拦截率与最优阈值
              </div>
            )}
          </section>

          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[14px] font-semibold text-neutral-950">
                审计日志 ({filteredLogs.length})
              </h2>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400" />
                  <input
                    type="text"
                    value={logSearch}
                    onChange={(e) => setLogSearch(e.target.value)}
                    placeholder="过滤日志..."
                    className="workbench-input w-44 py-1 pl-8 text-[12px]"
                  />
                </div>
                <select
                  value={eventFilter}
                  onChange={(e) => setEventFilter(e.target.value)}
                  className="workbench-select py-1 text-[12px]"
                >
                  <option value="all">全部事件</option>
                  {eventTypes.map((et) => (
                    <option key={et} value={et}>
                      {et}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={refreshingLogs}
                  onClick={() => {
                    setRefreshingLogs(true);
                    void onRefreshAuditLogs().finally(() => setRefreshingLogs(false));
                  }}
                  className="btn-secondary py-1 text-[12px]"
                >
                  <RefreshCw className={`h-3 w-3 ${refreshingLogs ? "animate-spin" : ""}`} />
                </button>
              </div>
            </div>

            <div className="max-h-[420px] divide-y divide-black/[0.05] overflow-y-auto rounded-xl border border-black/[0.08] bg-white">
              {filteredLogs.slice(0, 60).map((log) => (
                <div
                  key={log.id}
                  className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-2.5 text-[12px]"
                >
                  <div className="flex min-w-0 items-baseline gap-2.5">
                    <span className="shrink-0 font-mono text-[11px] text-neutral-400">
                      {formatDateTime(log.createdAt)}
                    </span>
                    <span className="shrink-0 font-mono font-medium text-neutral-800">
                      {log.eventType}
                    </span>
                    <span className="truncate font-mono text-[11px] text-neutral-400">
                      {JSON.stringify(log.detail)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
