"use client";

import React, { useMemo, useState } from "react";
import type {
  Channel,
  Contact,
  PendingAction,
  Platform,
  RelationTag,
  ReplyMode,
  TonePreset,
  UpdateContactRequest,
  WorkItem,
} from "@echo-relay/shared";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import { draftLatestForContact, updateContact } from "@/lib/api";
import {
  RELATION_LABELS,
  REPLY_MODE_SHORT,
  TONE_LABELS,
} from "@/lib/labels";

interface ContactsViewProps {
  contacts: Contact[];
  channels: Channel[];
  workItems?: WorkItem[];
  onContactUpdated: (updated: Contact) => void;
  onDraftCreated?: (action: PendingAction) => void;
  onGoToSettingsChannels?: () => void;
  onNotify: (message: string, tone?: "success" | "error" | "info") => void;
}

interface ContactDraftFields {
  relationTag: RelationTag;
  replyMode: ReplyMode;
  autoWhitelist: boolean;
  tonePreset: TonePreset;
  disambiguationHint: string;
  customInstructions: string;
  allowedProjectIds: string[];
}

type ChatTypeFilter = "all" | "direct" | "group";

interface PlatformAppMeta {
  label: string;
  short: string;
  accentDotClass: string;
  badgeClass: string;
  connectHint: string;
}

const CORE_PLATFORM_ORDER: ReadonlyArray<Exclude<Platform, "simulator">> = [
  "wecom",
  "feishu",
];

const OPTIONAL_PLATFORM_ORDER: ReadonlyArray<Platform> = [
  "qq",
  "wechat",
  "simulator",
];

const PLATFORM_APP_META: Record<Platform, PlatformAppMeta> = {
  wecom: {
    label: "企业微信",
    short: "企微",
    accentDotClass: "bg-emerald-500",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200/80",
    connectHint: "支持本机企业微信桌面端桥接或企微官方应用接入",
  },
  feishu: {
    label: "飞书",
    short: "飞书",
    accentDotClass: "bg-sky-500",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200/80",
    connectHint: "填写飞书自建应用 App ID / Secret 即可通过长连接实时收发",
  },
  qq: {
    label: "QQ",
    short: "QQ",
    accentDotClass: "bg-indigo-500",
    badgeClass: "bg-indigo-50 text-indigo-700 border-indigo-200/80",
    connectHint: "通过 NapCat / LLOneBot (OneBot v11 WS) 接入私聊与群聊",
  },
  wechat: {
    label: "微信",
    short: "微信",
    accentDotClass: "bg-green-500",
    badgeClass: "bg-green-50 text-green-700 border-green-200/80",
    connectHint: "个人微信目前保持只读安全隔离，不自动外发",
  },
  simulator: {
    label: "仿真调试",
    short: "仿真",
    accentDotClass: "bg-neutral-400",
    badgeClass: "bg-neutral-100 text-neutral-600 border-neutral-200",
    connectHint: "内置本地仿真测试通道",
  },
};

const RELATION_OPTIONS: RelationTag[] = [
  "boss",
  "colleague",
  "client",
  "friend",
  "family",
  "unknown",
];
const REPLY_MODE_OPTIONS: ReplyMode[] = ["auto", "draft", "observe", "mute"];
const TONE_OPTIONS: TonePreset[] = [
  "formal",
  "polite",
  "concise",
  "casual",
  "natural",
];

function extractDraft(contact: Contact): ContactDraftFields {
  return {
    relationTag: contact.relationTag,
    replyMode: contact.replyMode,
    autoWhitelist: contact.autoWhitelist,
    tonePreset: contact.tonePreset,
    disambiguationHint: contact.disambiguationHint,
    customInstructions: contact.customInstructions,
    allowedProjectIds: [...(contact.allowedProjectIds ?? [])],
  };
}

function isRowDirty(
  contact: Contact,
  draft: ContactDraftFields | undefined,
): boolean {
  if (!draft) return false;
  const origAllowed = [...(contact.allowedProjectIds ?? [])].sort().join(",");
  const nextAllowed = [...draft.allowedProjectIds].sort().join(",");
  return (
    draft.relationTag !== contact.relationTag ||
    draft.replyMode !== contact.replyMode ||
    draft.autoWhitelist !== contact.autoWhitelist ||
    draft.tonePreset !== contact.tonePreset ||
    draft.disambiguationHint !== contact.disambiguationHint ||
    draft.customInstructions !== contact.customInstructions ||
    nextAllowed !== origAllowed
  );
}

function formatChannelSource(channel: Channel | undefined): string {
  if (!channel) return "";
  if (channel.id === "wecom-local") return "本机桥";
  if (channel.id === "wecom-app") return "官方应用";
  if (channel.id === "feishu-main") return "长连接";
  if (channel.id === "qq-onebot") return "OneBot";
  if (channel.id === "wechat-isolated") return "只读隔离";
  return channel.displayName.replace(/\s*\([^)]*\)\s*/g, "").trim();
}

export function ContactsView({
  contacts,
  channels,
  workItems = [],
  onContactUpdated,
  onDraftCreated,
  onGoToSettingsChannels,
  onNotify,
}: ContactsViewProps) {
  const [appFilter, setAppFilter] = useState<Platform | "all">("all");
  const [searchText, setSearchText] = useState<string>("");
  const [chatTypeFilter, setChatTypeFilter] = useState<ChatTypeFilter>("all");
  const [modeFilter, setModeFilter] = useState<ReplyMode | "all">("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ContactDraftFields>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [draftingId, setDraftingId] = useState<string | null>(null);
  const [savedFlashId, setSavedFlashId] = useState<string | null>(null);

  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);

  const resolvePlatform = (contact: Contact): Platform =>
    channelMap.get(contact.channelId)?.platform ?? "wecom";

  // Count contacts & live online state per IM application
  const platformStats = useMemo(() => {
    const countByPlatform: Record<Platform, number> = {
      wecom: 0,
      feishu: 0,
      qq: 0,
      wechat: 0,
      simulator: 0,
    };
    const onlineByPlatform: Record<Platform, boolean> = {
      wecom: false,
      feishu: false,
      qq: false,
      wechat: false,
      simulator: false,
    };

    for (const ch of channels) {
      if (ch.status === "online") {
        onlineByPlatform[ch.platform] = true;
      }
    }
    for (const c of contacts) {
      const p = channelMap.get(c.channelId)?.platform ?? "wecom";
      countByPlatform[p] += 1;
    }

    const tabs: Platform[] = [...CORE_PLATFORM_ORDER];
    for (const opt of OPTIONAL_PLATFORM_ORDER) {
      if (countByPlatform[opt] > 0) {
        tabs.push(opt);
      }
    }

    return { countByPlatform, onlineByPlatform, tabs };
  }, [channels, contacts, channelMap]);

  const siblingGroupsByKey = useMemo(() => {
    const groups = new Map<string, Contact[]>();
    for (const c of contacts) {
      const key = `${c.channelId}::${c.displayName.trim().toLowerCase()}`;
      const list = groups.get(key);
      if (list) list.push(c);
      else groups.set(key, [c]);
    }
    return groups;
  }, [contacts]);

  const getAmbiguityReason = (
    contact: Contact,
    draftHint: string,
  ): string | null => {
    const key = `${contact.channelId}::${contact.displayName.trim().toLowerCase()}`;
    const siblings = siblingGroupsByKey.get(key);
    if (!siblings || siblings.length < 2) return null;
    const targetHint = draftHint.trim().toLowerCase();
    if (!targetHint) return "同通道有重名联系人，请填写区分备注";
    const effectiveHints = siblings.map((s) =>
      (s.id === contact.id
        ? draftHint
        : (drafts[s.id]?.disambiguationHint ?? s.disambiguationHint)
      )
        .trim()
        .toLowerCase(),
    );
    if (effectiveHints.filter((h) => h === targetHint).length > 1) {
      return "区分备注重复";
    }
    if (effectiveHints.some((h) => h === "")) {
      return "同通道另有重名缺少备注";
    }
    return null;
  };

  const filteredContacts = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return [...contacts]
      .filter((c) => {
        const platform = channelMap.get(c.channelId)?.platform ?? "wecom";
        if (appFilter !== "all" && platform !== appFilter) return false;
        if (chatTypeFilter !== "all" && c.chatType !== chatTypeFilter) {
          return false;
        }
        if (modeFilter !== "all" && c.replyMode !== modeFilter) return false;
        if (!q) return true;
        return (
          c.displayName.toLowerCase().includes(q) ||
          c.disambiguationHint.toLowerCase().includes(q) ||
          c.customInstructions.toLowerCase().includes(q) ||
          PLATFORM_APP_META[platform].label.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Keep direct chats and groups cleanly ordered by recent update
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [contacts, appFilter, chatTypeFilter, modeFilter, searchText, channelMap]);

  // Group filtered contacts by application platform in canonical order
  const groupedSections = useMemo(() => {
    const byPlatform = new Map<Platform, Contact[]>();
    for (const c of filteredContacts) {
      const p = channelMap.get(c.channelId)?.platform ?? "wecom";
      const list = byPlatform.get(p);
      if (list) list.push(c);
      else byPlatform.set(p, [c]);
    }

    const order: Platform[] =
      appFilter === "all" ? platformStats.tabs : [appFilter];

    return order
      .map((platform) => {
        const items = byPlatform.get(platform) ?? [];
        const directCount = items.filter((i) => i.chatType !== "group").length;
        const groupCount = items.filter((i) => i.chatType === "group").length;
        return {
          platform,
          meta: PLATFORM_APP_META[platform],
          online: platformStats.onlineByPlatform[platform],
          items,
          directCount,
          groupCount,
        };
      })
      .filter((sec) => sec.items.length > 0);
  }, [filteredContacts, appFilter, platformStats, channelMap]);

  const emptyRealPlatforms = useMemo(
    () =>
      CORE_PLATFORM_ORDER.filter(
        (p) => platformStats.countByPlatform[p] === 0,
      ),
    [platformStats.countByPlatform],
  );

  const hasSubFilters =
    searchText.trim() !== "" ||
    chatTypeFilter !== "all" ||
    modeFilter !== "all";

  const handleDraftLatest = async (contact: Contact) => {
    setDraftingId(contact.id);
    try {
      const { action } = await draftLatestForContact(contact.id);
      onNotify(`已为 ${contact.displayName} 生成回复草稿`, "success");
      onDraftCreated?.(action);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "起草失败", "error");
    } finally {
      setDraftingId(null);
    }
  };

  const getRowDraft = (contact: Contact): ContactDraftFields =>
    drafts[contact.id] ?? extractDraft(contact);

  const patchRowDraft = (
    contact: Contact,
    patch: Partial<ContactDraftFields>,
  ) => {
    setDrafts((prev) => ({
      ...prev,
      [contact.id]: {
        ...(prev[contact.id] ?? extractDraft(contact)),
        ...patch,
      },
    }));
  };

  const resetRowDraft = (contactId: string) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[contactId];
      return next;
    });
  };

  const handleSaveRow = async (contact: Contact) => {
    const draft = getRowDraft(contact);
    const body: UpdateContactRequest = {
      relationTag: draft.relationTag,
      replyMode: draft.replyMode,
      autoWhitelist: draft.autoWhitelist,
      tonePreset: draft.tonePreset,
      disambiguationHint: draft.disambiguationHint,
      customInstructions: draft.customInstructions,
      allowedProjectIds: draft.allowedProjectIds,
    };
    setSavingId(contact.id);
    try {
      const { contact: updated } = await updateContact(contact.id, body);
      onContactUpdated(updated);
      resetRowDraft(contact.id);
      setSavedFlashId(contact.id);
      setTimeout(
        () => setSavedFlashId((curr) => (curr === contact.id ? null : curr)),
        1500,
      );
      onNotify(`已保存 ${updated.displayName}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* 1. Application Platform Tabs (Per-App Separation) */}
      <div className="flex flex-wrap items-center gap-6 border-b border-black/[0.06]">
        <button
          type="button"
          onClick={() => setAppFilter("all")}
          className={`-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 pb-3 text-[13.5px] transition-colors ${
            appFilter === "all"
              ? "border-neutral-950 font-medium text-neutral-950"
              : "border-transparent text-neutral-500 hover:text-neutral-900"
          }`}
        >
          <span>全部应用</span>
          <span className="font-mono text-[11.5px] tabular-nums text-neutral-400">
            {contacts.length}
          </span>
        </button>

        {platformStats.tabs.map((platform) => {
          const meta = PLATFORM_APP_META[platform];
          const count = platformStats.countByPlatform[platform];
          const online = platformStats.onlineByPlatform[platform];
          const active = appFilter === platform;

          return (
            <button
              key={platform}
              type="button"
              onClick={() => setAppFilter(platform)}
              className={`-mb-px inline-flex shrink-0 items-center gap-2 border-b-2 pb-3 text-[13.5px] transition-colors ${
                active
                  ? "border-neutral-950 font-medium text-neutral-950"
                  : "border-transparent text-neutral-500 hover:text-neutral-900"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  online ? meta.accentDotClass : "bg-neutral-300"
                }`}
                title={online ? `${meta.label} 在线` : `${meta.label} 未连接`}
              />
              <span>{meta.label}</span>
              <span className="font-mono text-[11.5px] tabular-nums text-neutral-400">
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* 2. Search + Chat Type + Reply Mode Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[200px] flex-1 max-w-xs">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400"
            strokeWidth={1.75}
          />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder={
              appFilter === "all"
                ? "搜索联系人或备注..."
                : `在${PLATFORM_APP_META[appFilter].label}中搜索...`
            }
            className="workbench-input py-1.5 pl-8 text-[13px]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Direct / Group Switcher */}
          <div className="flex items-center gap-0.5 rounded-lg bg-black/[0.04] p-0.5 text-[12px]">
            {(
              [
                { id: "all", label: "全部" },
                { id: "direct", label: "私聊" },
                { id: "group", label: "群聊" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setChatTypeFilter(opt.id)}
                className={`rounded-md px-2 py-1 transition-colors ${
                  chatTypeFilter === opt.id
                    ? "bg-white font-medium text-neutral-900 shadow-sm"
                    : "text-neutral-500 hover:text-neutral-900"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Reply Mode Filter */}
          <div className="flex items-center gap-0.5 rounded-lg bg-black/[0.04] p-0.5 text-[12px]">
            <button
              type="button"
              onClick={() => setModeFilter("all")}
              className={`rounded-md px-2 py-1 transition-colors ${
                modeFilter === "all"
                  ? "bg-white font-medium text-neutral-900 shadow-sm"
                  : "text-neutral-500 hover:text-neutral-900"
              }`}
            >
              全部模式
            </button>
            {REPLY_MODE_OPTIONS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setModeFilter(m)}
                className={`rounded-md px-2 py-1 transition-colors ${
                  modeFilter === m
                    ? "bg-white font-medium text-neutral-900 shadow-sm"
                    : "text-neutral-500 hover:text-neutral-900"
                }`}
              >
                {REPLY_MODE_SHORT[m]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 3. Per-App Grouped Contact Sections */}
      {groupedSections.length === 0 ? (
        <div className="rounded-xl border border-black/[0.08] bg-white px-6 py-14 text-center">
          {appFilter !== "all" && !hasSubFilters ? (
            <div className="mx-auto max-w-sm space-y-2.5">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-neutral-100 text-neutral-400">
                <Users className="h-4 w-4" strokeWidth={1.75} />
              </div>
              <div className="text-[14px] font-medium text-neutral-900">
                {PLATFORM_APP_META[appFilter].label}暂无联系人
              </div>
              <p className="text-[12.5px] leading-relaxed text-neutral-500">
                {platformStats.onlineByPlatform[appFilter]
                  ? "通道已在线，收到消息或导入历史会话后会自动归类到这里。"
                  : PLATFORM_APP_META[appFilter].connectHint}
              </p>
              {onGoToSettingsChannels && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={onGoToSettingsChannels}
                    className="btn-secondary"
                  >
                    <span>
                      前往配置{PLATFORM_APP_META[appFilter].label}
                    </span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[13.5px] text-neutral-500">
                {hasSubFilters
                  ? "没有符合当前筛选条件的联系人"
                  : "暂无已同步联系人"}
              </div>
              {hasSubFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchText("");
                    setChatTypeFilter("all");
                    setModeFilter("all");
                  }}
                  className="btn-ghost text-[12px]"
                >
                  重置筛选条件
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          {groupedSections.map((section) => (
            <section
              key={section.platform}
              className="overflow-hidden rounded-xl border border-black/[0.08] bg-white"
            >
              {/* Clean App Section Header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-black/[0.06] bg-[#fafaf9] px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2 w-2 rounded-full ${
                      section.online
                        ? section.meta.accentDotClass
                        : "bg-neutral-300"
                    }`}
                  />
                  <h2 className="text-[13px] font-semibold text-neutral-900">
                    {section.meta.label}
                  </h2>
                  <span className="text-[11.5px] text-neutral-400">
                    {section.online ? "在线" : "离线"}
                  </span>
                </div>
                <div className="font-mono text-[11.5px] tabular-nums text-neutral-400">
                  {section.items.length} 位
                  {section.directCount > 0 && section.groupCount > 0
                    ? ` · ${section.directCount} 私聊 · ${section.groupCount} 群聊`
                    : section.groupCount > 0
                      ? " · 群聊"
                      : ""}
                </div>
              </div>

              {/* Contacts Under This App */}
              <div className="divide-y divide-black/[0.06]">
                {section.items.map((contact) => {
                  const draft = getRowDraft(contact);
                  const dirty = isRowDirty(contact, drafts[contact.id]);
                  const expanded = expandedId === contact.id;
                  const channel = channelMap.get(contact.channelId);
                  const platform = resolvePlatform(contact);
                  const sourceLabel = formatChannelSource(channel);
                  const ambiguityReason = getAmbiguityReason(
                    contact,
                    draft.disambiguationHint,
                  );
                  const isSaving = savingId === contact.id;
                  const justSaved = savedFlashId === contact.id;
                  const isGroup = contact.chatType === "group";

                  return (
                    <div key={contact.id} className="px-4 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedId(expanded ? null : contact.id)
                          }
                          className="flex min-w-0 flex-1 items-center gap-3 text-left"
                        >
                          {expanded ? (
                            <ChevronDown className="h-4 w-4 shrink-0 text-neutral-400" />
                          ) : (
                            <ChevronRight className="h-4 w-4 shrink-0 text-neutral-400" />
                          )}
                          <div
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12.5px] font-medium ${
                              isGroup
                                ? "bg-neutral-900/[0.06] text-neutral-700"
                                : "bg-neutral-100 text-neutral-700"
                            }`}
                          >
                            {isGroup ? (
                              <Users className="h-3.5 w-3.5 text-neutral-500" />
                            ) : (
                              contact.displayName.slice(0, 1)
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13.5px] font-medium text-neutral-950">
                                {contact.displayName}
                              </span>
                              {isGroup && (
                                <span className="rounded bg-neutral-100 px-1.5 py-px text-[10.5px] text-neutral-500">
                                  群聊
                                </span>
                              )}
                              {draft.disambiguationHint && (
                                <span className="text-[12px] text-neutral-400">
                                  {draft.disambiguationHint}
                                </span>
                              )}
                              {ambiguityReason && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-600">
                                  <AlertTriangle className="h-3 w-3" />
                                  重名冲突
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[12px] text-neutral-400">
                              {PLATFORM_APP_META[platform].short}
                              {sourceLabel ? ` · ${sourceLabel}` : ""} ·{" "}
                              {RELATION_LABELS[draft.relationTag]} ·{" "}
                              {TONE_LABELS[draft.tonePreset]}
                              {draft.autoWhitelist && draft.replyMode === "auto"
                                ? " · 白名单自动发"
                                : ""}
                            </div>
                          </div>
                        </button>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={draftingId !== null}
                            onClick={() => void handleDraftLatest(contact)}
                            className="btn-secondary py-1 text-[12px]"
                            title="基于该联系人最新消息立即调用大模型起草回复"
                          >
                            {draftingId === contact.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Sparkles className="h-3 w-3 text-neutral-500" />
                            )}
                            <span>拟草稿</span>
                          </button>

                          <select
                            aria-label={`${contact.displayName} 托管模式`}
                            value={draft.replyMode}
                            onChange={(e) =>
                              patchRowDraft(contact, {
                                replyMode: e.target.value as ReplyMode,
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
                            <>
                              <button
                                type="button"
                                onClick={() => resetRowDraft(contact.id)}
                                className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-800"
                                title="撤销"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={isSaving}
                                onClick={() => void handleSaveRow(contact)}
                                className="btn-primary py-1 text-[12px]"
                              >
                                {isSaving ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Save className="h-3 w-3" />
                                )}
                                <span>保存</span>
                              </button>
                            </>
                          )}

                          {justSaved && !dirty && (
                            <span className="inline-flex items-center gap-1 text-[12px] text-emerald-700">
                              <Check className="h-3.5 w-3.5" />
                              已保存
                            </span>
                          )}
                        </div>
                      </div>

                      {expanded && (
                        <div className="mt-4 space-y-3 border-t border-black/[0.06] pt-4 pl-7">
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <div>
                              <label className="mb-1 block text-[12px] text-neutral-500">
                                关系
                              </label>
                              <select
                                value={draft.relationTag}
                                onChange={(e) =>
                                  patchRowDraft(contact, {
                                    relationTag: e.target.value as RelationTag,
                                  })
                                }
                                className="workbench-input py-1.5 text-[13px]"
                              >
                                {RELATION_OPTIONS.map((tag) => (
                                  <option key={tag} value={tag}>
                                    {RELATION_LABELS[tag]}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div>
                              <label className="mb-1 block text-[12px] text-neutral-500">
                                默认语气
                              </label>
                              <select
                                value={draft.tonePreset}
                                onChange={(e) =>
                                  patchRowDraft(contact, {
                                    tonePreset: e.target.value as TonePreset,
                                  })
                                }
                                className="workbench-input py-1.5 text-[13px]"
                              >
                                {TONE_OPTIONS.map((t) => (
                                  <option key={t} value={t}>
                                    {TONE_LABELS[t]}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div>
                              <label className="mb-1 block text-[12px] text-neutral-500">
                                部门 / 区分备注
                              </label>
                              <input
                                type="text"
                                value={draft.disambiguationHint}
                                onChange={(e) =>
                                  patchRowDraft(contact, {
                                    disambiguationHint: e.target.value,
                                  })
                                }
                                placeholder="如：研发一部"
                                className={`workbench-input py-1.5 text-[13px] ${
                                  ambiguityReason
                                    ? "border-rose-300 bg-rose-50/40"
                                    : ""
                                }`}
                              />
                              {ambiguityReason && (
                                <div className="mt-1 text-[11.5px] text-rose-600">
                                  {ambiguityReason}
                                </div>
                              )}
                            </div>
                          </div>

                          <div>
                            <label className="mb-1 block text-[12px] text-neutral-500">
                              专属注意事项 / 禁忌
                            </label>
                            <input
                              type="text"
                              value={draft.customInstructions}
                              onChange={(e) =>
                                patchRowDraft(contact, {
                                  customInstructions: e.target.value,
                                })
                              }
                              placeholder="例如：涉及排期与预算必须先经我本人确认"
                              className="workbench-input py-1.5 text-[13px]"
                            />
                          </div>

                          <label className="inline-flex cursor-pointer items-center gap-2 text-[12.5px] text-neutral-700">
                            <input
                              type="checkbox"
                              checked={draft.autoWhitelist}
                              onChange={(e) =>
                                patchRowDraft(contact, {
                                  autoWhitelist: e.target.checked,
                                })
                              }
                              className="h-3.5 w-3.5 rounded accent-neutral-900"
                            />
                            <span>
                              允许白名单 L1 缓冲自动回复（需配合「自动托管」模式）
                            </span>
                          </label>

                          {workItems.length > 0 && (() => {
                            const contactChannel = channels.find((ch) => ch.id === contact.channelId);
                            const domainItems = workItems.filter(
                              (w) =>
                                w.active &&
                                w.visibility !== "private_only" &&
                                (!contactChannel || w.privacyDomain === contactChannel.privacyDomain),
                            );
                            const canBindInternal =
                              contact.chatType === "direct" &&
                              (draft.relationTag === "colleague" || draft.relationTag === "boss");
                            return (
                              <div className="space-y-1.5 pt-1">
                                <div className="text-[12px] text-neutral-500">
                                  授权查看的工作大盘项目（仅限同隐私域的直聊同事/上级）
                                </div>
                                {!canBindInternal ? (
                                  <div className="text-[11.5px] text-neutral-400">
                                    群聊、外部客户、朋友或未分类联系人默认仅允许读取已签发的「对外安全口径」，不开放内部项目授权。
                                  </div>
                                ) : domainItems.length === 0 ? (
                                  <div className="text-[11.5px] text-neutral-400">
                                    当前隐私域暂无可授权的非私密项目。
                                  </div>
                                ) : (
                                  <div className="flex flex-wrap gap-1.5">
                                    {domainItems.map((w) => {
                                      const checked = draft.allowedProjectIds.includes(w.id);
                                      return (
                                        <button
                                          key={w.id}
                                          type="button"
                                          onClick={() => {
                                            const next = checked
                                              ? draft.allowedProjectIds.filter((id) => id !== w.id)
                                              : [...draft.allowedProjectIds, w.id];
                                            patchRowDraft(contact, { allowedProjectIds: next });
                                          }}
                                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] transition ${
                                            checked
                                              ? "border-neutral-900 bg-neutral-900 text-white"
                                              : "border-black/[0.08] bg-neutral-50 text-neutral-600 hover:bg-neutral-100"
                                          }`}
                                        >
                                          {checked && <Check className="h-3 w-3" />}
                                          <span>{w.name}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}

          {/* Quiet Footer Strip for Unconnected Apps When Viewing All */}
          {appFilter === "all" &&
            !hasSubFilters &&
            emptyRealPlatforms.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-black/[0.08] bg-[#fafaf9] px-4 py-3 text-[12.5px] text-neutral-500">
                <span>
                  其他应用尚未接入联系人：
                  {emptyRealPlatforms
                    .map((p) => PLATFORM_APP_META[p].label)
                    .join(" · ")}
                </span>
                {onGoToSettingsChannels && (
                  <button
                    type="button"
                    onClick={onGoToSettingsChannels}
                    className="inline-flex items-center gap-1 font-medium text-neutral-700 transition-colors hover:text-neutral-950"
                  >
                    <span>前往接入</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
        </div>
      )}
    </div>
  );
}
