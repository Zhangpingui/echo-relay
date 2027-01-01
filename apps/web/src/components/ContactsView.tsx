"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BindWeComContactRequest,
  Channel,
  Contact,
  PendingAction,
  Platform,
  RelationTag,
  ReplyMode,
  SystemSettings,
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
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import {
  ApiError,
  bindWeComContact,
  draftLatestForContact,
  getContacts,
  getWeComLiveChats,
  updateContact,
  type WeComLiveChatItem,
  type WeComLiveChatsResponse,
} from "@/lib/api";
import { suggestedRuleLabel, WeComRebindPanel, weComPickerProfile } from "./WeComRebindPanel";
import { observeWeComWindow, useWeComDiagnostics, WeComContinuity, type WeComWake } from "./WeComContinuity";
import { latestReviewTarget, needsIntakeRefresh, WeComReviewAction } from "./WeComReview";
import {
  contactBindingKind,
  channelSendHold,
  hasRealModelBinding,
  RELATION_LABELS,
  REPLY_MODE_SHORT,
  TONE_LABELS,
  weComPickerIssue,
  weComMacButtonHint,
  weComSidebarBlocked,
  WECOM_SCROLL_HINT,
} from "@/lib/labels";

interface ContactsViewProps {
  contacts: Contact[];
  channels: Channel[];
  settings?: SystemSettings | null;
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

export function autoReplyHold(channel: Channel | undefined, settings?: SystemSettings | null): string | null {
  if (!channel) return "通道状态待核对";
  const hold = channelSendHold(channel);
  if (hold) return hold;
  if (channel.platform !== "simulator" && settings && !hasRealModelBinding(channel, settings)) {
    return "Mock 模型需人工确认";
  }
  if (settings?.globalKillSwitch) return "已全局熔断";
  if (settings?.presenceMode === "focus" || (settings?.presenceMode === "active" && settings.l1OnlyWhenAway)) {
    return "当前在位状态暂停自动回复";
  }
  return null;
}

// Keep saved profile links, but revoke every decision based on the old sidebar.
export function discardWeComRows(list: WeComLiveChatsResponse | null): WeComLiveChatsResponse | null {
  return list && {
    ...list,
    ok: false,
    chats: [],
    activeExternalIds: null,
    staleBoundContactIds: [],
    conflictCount: 0,
    axHealth: null,
    errorCode: null,
  };
}

export function verifiedWeComRows(list: WeComLiveChatsResponse): WeComLiveChatsResponse {
  const ids = new Set(list.activeExternalIds);
  if (list.ok && list.bridgeOnline && !weComSidebarBlocked(list.axHealth) &&
      list.activeExternalIds?.length === list.chats.length && list.chats.every((row) => ids.delete(row.externalId))) {
    return list;
  }
  return {
    ...discardWeComRows(list)!,
    axHealth: list.axHealth,
    errorCode: list.errorCode ?? (list.axHealth?.continuity?.reason === "minimized" ? "AX_WINDOW_MINIMIZED" : null),
  };
}

// A committed write outlives the picker and even this page. Re-read the
// affected saved rows together without reviving live candidates or consent.
export async function reconcileSavedWeComContacts(ids: string[], publish: (contact: Contact) => void) {
  const { contacts } = await getContacts();
  for (const row of contacts) {
    if (row.channelId === "wecom-local" && ids.includes(row.id)) publish(row);
  }
}

// A list and its saved contacts arrive independently. Do not present an old
// grant (or revocation) as current while fetching the corresponding record.
export function unverifiedWeComRules(list: WeComLiveChatsResponse, contacts: Contact[]) {
  const saved = new Map(contacts.map((row) => [row.id, row]));
  return list.chats.flatMap((chat) => {
    if (!chat.boundContactId) return [];
    const row = saved.get(chat.boundContactId);
    return row && row.replyMode === chat.replyMode && row.autoWhitelist === chat.autoWhitelist ? [] : [chat.boundContactId];
  });
}

// The page may first open after a pause, with no interruption event of its
// own. A recovery can request new evidence, but cannot bless those old rows.
export function nextWeComListRead(
  list: WeComLiveChatsResponse | null,
  wake: WeComWake,
  { online, pickerOpen, interrupted, refreshIntake }: {
    online: boolean; pickerOpen: boolean; interrupted: boolean; refreshIntake: boolean;
  },
): "cached" | "refresh" | null {
  if (interrupted) return pickerOpen && online ? "refresh" : "cached";
  if (!online) return null;
  if (wake === "observation" && !list?.ok) return pickerOpen ? "refresh" : "cached";
  if (pickerOpen && (refreshIntake ||
      (list?.bridgeOnline && !list.ok && weComPickerIssue(list.errorCode).retryOnFocus))) return "refresh";
  return null;
}

export function ContactsView({
  contacts,
  channels,
  settings,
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
  const [liveChats, setLiveChats] = useState<WeComLiveChatsResponse | null>(null);
  const liveChatRequest = useRef(0);
  const interruptedThrough = useRef(0);
  const [listWake, setListWake] = useState<WeComWake | null>(null);
  const [listSuspended, setListSuspended] = useState(false);
  const [pickerScrollBlock, setPickerScrollBlock] = useState<boolean | null>(null);
  const [freshListRevision, setFreshListRevision] = useState<number | null>(null);
  const [liveChatsLoading, setLiveChatsLoading] = useState<boolean>(false);
  const [liveChatsError, setLiveChatsError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState<boolean>(false);
  const [pickerQuery, setPickerQuery] = useState<string>("");
  const [rebindFromId, setRebindFromId] = useState<string | null>(null);
  const rebindFrom = contacts.find((contact) => contact.id === rebindFromId);
  const [bindingExternalId, setBindingExternalId] = useState<string | null>(null);

  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);

  const wecomLocalChannel = channelMap.get("wecom-local");
  const wecomLocalOnline = wecomLocalChannel?.status === "online";
  const hasLocal = Boolean(wecomLocalChannel);
  const showLocal = hasLocal && (appFilter === "all" || appFilter === "wecom");
  const { diagnostics } = useWeComDiagnostics(showLocal && wecomLocalOnline && !pickerOpen);
  const wecomBridgeDryRun = useMemo(() => {
    if (liveChats?.bridgeOnline) return liveChats.bridgeDryRun;
    if (!wecomLocalChannel || wecomLocalChannel.status !== "online") return false;
    const caps = wecomLocalChannel.config?.capabilities;
    if (!caps || typeof caps !== "object") return false;
    const rec = caps as Record<string, unknown>;
    return rec.dry_run !== false || rec.send_text !== true;
  }, [liveChats, wecomLocalChannel]);

  const bridgeOnline = wecomLocalOnline && (diagnostics?.bridgeOnline ?? liveChats?.bridgeOnline ?? true);
  const axHealth = diagnostics ? diagnostics.axHealth : liveChats?.axHealth ?? null;
  const macButtonHint = wecomLocalOnline && !wecomBridgeDryRun
    ? weComMacButtonHint(pickerOpen ? (liveChatsLoading ? null : liveChats) : diagnostics)
    : null;
  const bindingById = useMemo(() => {
    const evidence = liveChats && { ...liveChats, bridgeOnline: bridgeOnline && liveChats.bridgeOnline, axHealth };
    const pending = new Set(liveChats && unverifiedWeComRules(liveChats, contacts));
    return new Map(contacts.map((contact) => {
      // A fresh diagnostic may restrict a snapshot, never rehabilitate one
      // whose own window or identity checks failed.
      const original = contactBindingKind(contact, [], liveChats);
      const kind = original === "bound" || original === "stale"
        ? contactBindingKind(contact, [], evidence) : original;
      return [contact.id, kind === "bound" && (!evidence || pending.has(contact.id)) ? "pending" : kind] as const;
    }));
  }, [bridgeOnline, axHealth, liveChats, contacts]);

  const wecomAutoHold = wecomBridgeDryRun
    ? "本机桥只读，暂不代发"
    : autoReplyHold(wecomLocalChannel, settings);

  const loadWeComLiveChats = useCallback(async (refresh = true) => {
    if (document.hidden || listSuspended) return;
    const request = ++liveChatRequest.current;
    setListWake(null);
    setPickerScrollBlock(null);
    setFreshListRevision(null);
    setLiveChatsLoading(true);
    setLiveChatsError(null);
    try {
      const res = verifiedWeComRows(await getWeComLiveChats(refresh));
      if (request !== liveChatRequest.current || request <= interruptedThrough.current) return;
      const changed = unverifiedWeComRules(res, contacts);
      if (changed.length) {
        await reconcileSavedWeComContacts(changed, onContactUpdated);
        if (request !== liveChatRequest.current || request <= interruptedThrough.current) return;
      }
      setLiveChats(res);
      if (refresh && res.ok) setFreshListRevision(request);
    } catch (err) {
      if (request !== liveChatRequest.current || request <= interruptedThrough.current) return;
      setLiveChats(discardWeComRows);
      setLiveChatsError(err instanceof Error ? err.message : "读取企微会话列表失败");
    } finally {
      if (request === liveChatRequest.current) setLiveChatsLoading(false);
    }
  }, [listSuspended, contacts, onContactUpdated]);

  useEffect(() => {
    interruptedThrough.current = liveChatRequest.current;
    setFreshListRevision(null);
    if (!hasLocal) {
      liveChatRequest.current += 1;
      setLiveChatsLoading(false);
      setLiveChats(null);
      setListSuspended(false);
      setListWake(null);
      return;
    }
    setLiveChats(discardWeComRows);
    setListWake("visible");
  }, [wecomLocalOnline, hasLocal]);

  const pickerIssue = liveChats?.bridgeOnline && !liveChats.ok ? weComPickerIssue(liveChats.errorCode) : null;
  const listState = liveChats?.axHealth?.continuity;
  const clipped = listState?.phase === "blocked" && listState.reason === "not_at_bottom";
  const readingHistory = pickerScrollBlock ?? clipped;
  useEffect(() => {
    if (!hasLocal) return;
    const interrupt = (reason: "paused" | "blocked" | "bindings" | null) => {
      interruptedThrough.current = liveChatRequest.current;
      setListWake(null);
      setListSuspended(reason !== "bindings");
      setFreshListRevision(null);
      setLiveChats(discardWeComRows);
      setLiveChatsError(
        reason === "bindings"
          ? "企微会话列表已变化，请按最新列表重新核对绑定。"
          : reason === "paused"
            ? "企微窗口已最小化或暂时不可读。请还原窗口并切到「消息」页，恢复后会自动刷新。"
            : reason === "blocked"
              ? "暂时无法核对当前会话。请先处理企微草稿或退出搜索，恢复后再核对目标。"
              : "暂时失去企微窗口状态。重新连接后会刷新列表，请再次核对目标。",
      );
    };
    const wake = (why: WeComWake) => {
      setListSuspended(false);
      setListWake((queued) => queued === "observation" ? queued : why);
    };
    const stop = observeWeComWindow(wake, "contacts", window, document, interrupt, setPickerScrollBlock);
    return () => {
      stop();
      interruptedThrough.current = liveChatRequest.current;
    };
  }, [hasLocal]);

  // Reading history invalidates intake consent, not a verified sidebar pair.
  useEffect(() => {
    if (pickerScrollBlock && !rebindFromId) setFreshListRevision(null);
  }, [pickerScrollBlock, rebindFromId]);

  const refreshIntake = !readingHistory && !rebindFromId && liveChats?.ok && (!freshListRevision || clipped) &&
    liveChats.chats.some((item) => item.selected && item.chatType === "direct" && item.boundContactId && item.hasMessages === false);

  // Coalesce focus, visibility and restore events. An in-flight read or bind
  // settles first, but can never reinstate the invalidated list.
  useEffect(() => {
    if (!listWake || listSuspended || liveChatsLoading || bindingExternalId || savingId || (!showLocal && !pickerOpen)) return;
    setListWake(null);
    const read = nextWeComListRead(liveChats, listWake, {
      online: wecomLocalOnline, pickerOpen, refreshIntake: !!refreshIntake,
      interrupted: liveChatRequest.current === interruptedThrough.current,
    });
    if (!read) return;
    // A recovery can arrive during the first GET, followed by the tab
    // becoming hidden before that GET settles. Keep the read due on return.
    if (document.hidden) interruptedThrough.current = liveChatRequest.current;
    else void loadWeComLiveChats(read === "refresh");
  }, [listWake, listSuspended, showLocal, pickerOpen, liveChats, refreshIntake,
    wecomLocalOnline, liveChatsLoading, bindingExternalId, savingId, loadWeComLiveChats]);

  const openWeComPicker = (source?: Contact) => {
    setRebindFromId(source?.id ?? null);
    setPickerQuery(source?.displayName ?? "");
    setPickerOpen(true);
    interruptedThrough.current = liveChatRequest.current;
    setFreshListRevision(null);
    setLiveChats(discardWeComRows);
    setListWake("visible");
  };

  const handleBindLiveChat = (item: WeComLiveChatItem, replyMode: ReplyMode, autoWhitelist: boolean) =>
    bindContact({
      externalId: item.externalId, displayName: item.displayName,
      disambiguationHint: item.disambiguationHint, replyMode, autoWhitelist,
    });

  const reconcileSaved = (...ids: string[]) =>
    reconcileSavedWeComContacts(ids, onContactUpdated).catch(() =>
      onNotify("企微联系人已保存，暂时无法同步最新设置，请刷新工作台核对。", "info"));

  const bindContact = async (request: BindWeComContactRequest) => {
    const revision = liveChatRequest.current;
    if (revision <= interruptedThrough.current || !wecomLocalOnline || !liveChats?.ok ||
        (request.rebindFromContactId && revision !== freshListRevision)) return;
    setBindingExternalId(request.externalId);
    try {
      const { contact, profileId } = await bindWeComContact(request);
      if (revision <= interruptedThrough.current || revision !== liveChatRequest.current) {
        await reconcileSaved(contact.id, ...(request.rebindFromContactId ? [request.rebindFromContactId] : []));
        return;
      }
      onContactUpdated(contact);
      resetRowDraft(contact.id);
      if (request.rebindFromContactId) {
        setPickerOpen(false);
        resetRowDraft(request.rebindFromContactId);
        setExpandedId(contact.id);
        // The server downgrades the previous binding in the same transaction.
        // Refresh only that record, without probing the desktop again.
        void reconcileSaved(request.rebindFromContactId);
      }
      setLiveChats((prev) =>
        prev
          ? {
              ...prev,
              profileIdByContactId: { ...prev.profileIdByContactId, [contact.id]: profileId },
              currentContactIdByProfileId: { ...prev.currentContactIdByProfileId, [profileId]: contact.id },
              suggestedRulesByProfileId: request.rebindFromContactId && !contact.autoWhitelist
                ? prev.suggestedRulesByProfileId
                : { ...prev.suggestedRulesByProfileId, [profileId]: {
                    replyMode: contact.replyMode, autoWhitelist: contact.autoWhitelist,
                  } },
              chats: prev.chats.map((c) =>
                c.externalId === contact.externalId
                  ? {
                      ...c,
                      boundContactId: contact.id,
                      replyMode: contact.replyMode,
                      autoWhitelist: contact.autoWhitelist,
                    }
                  : c,
              ),
            }
          : prev,
      );
      if (revision > interruptedThrough.current && !request.rebindFromContactId && needsIntakeRefresh(liveChats, contact.externalId)) {
        void loadWeComLiveChats(true);
      }
      onNotify(
        contact.replyMode === "auto" && contact.autoWhitelist
          ? `已保存「${contact.displayName}」的托管规则，${wecomAutoHold ?? "仅符合条件的 L1 消息可自动回复"}。`
          : `${request.rebindFromContactId ? "已重新绑定档案" : "已绑定"}「${contact.displayName}」（${REPLY_MODE_SHORT[contact.replyMode]}）`,
        "success",
      );
    } catch (err) {
      if (revision <= interruptedThrough.current || revision !== liveChatRequest.current) return;
      const msg = err instanceof Error ? err.message : "绑定企微联系人失败";
      onNotify(msg, "error");
      if (revision > interruptedThrough.current) void loadWeComLiveChats(true);
    } finally {
      setBindingExternalId(null);
    }
  };

  const filteredLiveChats = useMemo(() => {
    const items = liveChats?.chats ?? [];
    const q = pickerQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (c) =>
        c.displayName.toLowerCase().includes(q) ||
        c.disambiguationHint.toLowerCase().includes(q),
    );
  }, [liveChats, pickerQuery]);

  const intake = wecomLocalOnline && pickerOpen && !readingHistory && !rebindFromId && !bindingExternalId && !liveChatsLoading
    ? latestReviewTarget(liveChats, contacts, freshListRevision) : null;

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
        const historyOrder = Number(bindingById.get(a.id) === "history") - Number(bindingById.get(b.id) === "history");
        return historyOrder || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [contacts, appFilter, chatTypeFilter, modeFilter, searchText, channelMap, bindingById]);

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

  const reflectSavedRules = (updated: Contact) => {
    setLiveChats((prev) => {
      if (!prev) return prev;
      const profile = prev.profileIdByContactId?.[updated.id];
      if (profile && prev.currentContactIdByProfileId?.[profile] !== updated.id) return prev;
      const rule = { replyMode: updated.replyMode, autoWhitelist: updated.autoWhitelist };
      return {
        ...prev,
        chats: prev.chats.map((row) => row.boundContactId === updated.id ? { ...row, ...rule } : row),
        suggestedRulesByProfileId: profile
          ? { ...prev.suggestedRulesByProfileId, [profile]: rule }
          : prev.suggestedRulesByProfileId,
      };
    });
  };

  const removeFromWhitelist = async (contact: Contact) => {
    const kind = bindingById.get(contact.id);
    if ((kind !== "pending" && kind !== "stale") || !contact.autoWhitelist || savingId || bindingExternalId) return;
    const revision = liveChatRequest.current;
    setSavingId(contact.id);
    try {
      // While the live identity is unavailable, only take away authority on
      // this saved row. Never submit any other fields from a stale editor.
      const { contact: updated } = await updateContact(contact.id, { autoWhitelist: false });
      onContactUpdated(updated);
      setDrafts((prev) => prev[contact.id]
        ? { ...prev, [contact.id]: { ...prev[contact.id], autoWhitelist: false } }
        : prev);
      reflectSavedRules(updated);
      if (revision !== liveChatRequest.current) await reconcileSaved(contact.id);
      onNotify(`已将 ${updated.displayName} 的这条记录移出白名单。已交给企微的回复请在原会话核对。`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "撤销白名单失败，请刷新核对", "error");
    } finally {
      setSavingId(null);
    }
  };

  const handleSaveRow = async (contact: Contact) => {
    const draft = getRowDraft(contact);
    const binding = bindingById.get(contact.id);
    const revision = liveChatRequest.current;
    if (binding && (binding !== "bound" || revision <= interruptedThrough.current)) return;
    const modeChanged = draft.replyMode !== contact.replyMode || draft.autoWhitelist !== contact.autoWhitelist;
    const body: UpdateContactRequest = {
      relationTag: draft.relationTag,
      ...(modeChanged ? { replyMode: draft.replyMode, autoWhitelist: draft.autoWhitelist } : {}),
      tonePreset: draft.tonePreset,
      ...(binding ? {} : { disambiguationHint: draft.disambiguationHint.trim() }),
      customInstructions: draft.customInstructions,
      allowedProjectIds: draft.allowedProjectIds,
    };
    setSavingId(contact.id);
    try {
      const { contact: updated } = await updateContact(contact.id, body);
      if (binding && revision <= interruptedThrough.current) {
        await reconcileSaved(contact.id);
        return;
      }
      onContactUpdated(updated);
      if (binding === "bound") {
        const profile = liveChats?.profileIdByContactId?.[updated.id];
        if (!profile) void loadWeComLiveChats(false);
        else if (modeChanged) reflectSavedRules(updated);
      }
      resetRowDraft(contact.id);
      setSavedFlashId(contact.id);
      setTimeout(
        () => setSavedFlashId((curr) => (curr === contact.id ? null : curr)),
        1500,
      );
      const hold = updated.channelId === "wecom-local"
        ? wecomAutoHold
        : autoReplyHold(channelMap.get(updated.channelId), settings);
      const detail = updated.replyMode !== "auto" ? ""
        : !updated.autoWhitelist ? "，未勾选白名单，仍需人工确认"
        : hold ? `，${hold}` : "，仅符合条件的 L1 消息可自动回复";
      onNotify(`已保存 ${updated.displayName}${detail}`, "success");
    } catch (err) {
      if (binding && revision === liveChatRequest.current && revision > interruptedThrough.current &&
          err instanceof ApiError && (err.details as { errorCode?: string } | null)?.errorCode === "AX_BINDING_STALE") {
        setFreshListRevision(null);
        setLiveChats(discardWeComRows);
        setLiveChatsError("企微绑定已变化，托管权限未保存。请刷新绑定后重新核对。");
      }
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

      {showLocal && (
        <div className="space-y-1.5">
          <WeComContinuity bridgeOnline={bridgeOnline} axHealth={axHealth} />
          {!pickerOpen && macButtonHint && (
            <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-5 text-amber-900">
              {macButtonHint}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-neutral-500">
            <span>{liveChatsError || (liveChatsLoading ? "正在核对企微会话列表…" : pickerIssue?.title)
              || "档案与绑定分开保存。会话暂时不可见时，原规则保留待核对。"}</span>
            <button type="button" className="btn-ghost py-1 text-[12px]"
              disabled={listSuspended || liveChatsLoading || !!bindingExternalId || !!savingId}
              onClick={() => void loadWeComLiveChats(true)}>
              <RefreshCw className={`h-3 w-3 ${liveChatsLoading ? "animate-spin" : ""}`} /> 刷新绑定
            </button>
          </div>
        </div>
      )}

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
                  ? appFilter === "wecom" && wecomLocalOnline
                    ? "企微窗口可读时，可以从当前会话列表选择联系人绑定。"
                    : "通道已在线，收到消息或导入历史会话后会自动归类到这里。"
                  : PLATFORM_APP_META[appFilter].connectHint}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {appFilter === "wecom" && wecomLocalChannel && (
                  <button
                    type="button"
                    onClick={() => openWeComPicker()}
                    className="btn-primary"
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    <span>从企微列表绑定</span>
                  </button>
                )}
                {onGoToSettingsChannels && (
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
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="text-[13.5px] text-neutral-500">
                {hasSubFilters
                  ? "没有符合当前筛选条件的联系人"
                  : "暂无已同步联系人"}
              </div>
              {!hasSubFilters && (
                <div className="flex flex-wrap justify-center gap-2">
                  {wecomLocalChannel && (
                    <button type="button" onClick={() => openWeComPicker()} className="btn-secondary">
                      <Link2 className="h-3.5 w-3.5" />从企微列表绑定
                    </button>
                  )}
                  {onGoToSettingsChannels && (
                    <button type="button" onClick={onGoToSettingsChannels} className="btn-secondary">配置消息通道</button>
                  )}
                </div>
              )}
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
                <div className="flex items-center gap-2.5">
                  {section.platform === "wecom" && wecomLocalChannel && (
                    <button
                      type="button"
                      onClick={() => openWeComPicker()}
                      className="btn-secondary py-1 text-[12px]"
                      title="直接从当前企业微信侧栏会话列表中选择任意联系人绑定，无需等对方先发消息"
                    >
                      <Link2 className="h-3.5 w-3.5 text-neutral-600" />
                      <span>从企微列表绑定</span>
                    </button>
                  )}
                  <div className="font-mono text-[11.5px] tabular-nums text-neutral-400">
                    {section.items.length} 位
                    {section.directCount > 0 && section.groupCount > 0
                      ? ` · ${section.directCount} 私聊 · ${section.groupCount} 群聊`
                      : section.groupCount > 0
                        ? " · 群聊"
                        : ""}
                  </div>
                </div>
              </div>

              {section.platform === "wecom" && wecomBridgeDryRun && (
                <div className="flex items-center gap-2 border-b border-amber-200/70 bg-amber-50/80 px-4 py-2 text-[12px] text-amber-900">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>
                    企微本机桥只读。可以绑定联系人并保存托管规则，暂不代发消息。
                  </span>
                </div>
              )}

              {/* Contacts Under This App */}
              <div className="divide-y divide-black/[0.06]">
                {section.items.map((contact) => {
                  const draft = getRowDraft(contact);
                  const dirty = isRowDirty(contact, drafts[contact.id]);
                  const expanded = expandedId === contact.id;
                  const channel = channelMap.get(contact.channelId);
                  const platform = resolvePlatform(contact);
                  const sourceLabel = formatChannelSource(channel);
                  const binding = bindingById.get(contact.id);
                  const historical = binding === "history";
                  const staleBinding = binding === "stale";
                  const pendingBinding = binding === "pending";
                  const readOnly = historical || staleBinding || pendingBinding;
                  const suggestion = binding && !historical
                    ? suggestedRuleLabel(contact, liveChats, staleBinding || pendingBinding) : null;
                  const ambiguityReason = binding ? null : getAmbiguityReason(
                    contact,
                    draft.disambiguationHint,
                  );
                  const isSaving = savingId === contact.id;
                  const justSaved = savedFlashId === contact.id;
                  const isGroup = contact.chatType === "group";
                  const autoHold = contact.channelId === "wecom-local"
                    ? wecomAutoHold
                    : autoReplyHold(channel, settings);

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
                              {binding && (
                                <span
                                  className={
                                    historical
                                      ? "rounded bg-neutral-100 px-1.5 py-px text-[11px] text-neutral-500"
                                      : staleBinding || pendingBinding
                                        ? "rounded bg-amber-50 px-1.5 py-px text-[11px] text-amber-800"
                                        : "rounded bg-sky-50 px-1.5 py-px text-[11px] text-sky-700"
                                  }
                                  title={
                                    staleBinding
                                      ? "原编号暂未出现在会话列表中。请先在企微中打开该会话，再刷新绑定。"
                                      : undefined
                                  }
                                >
                                  {historical
                                    ? "历史记录"
                                    : staleBinding
                                      ? "原编号暂不可见"
                                      : pendingBinding ? "绑定待核对" : "本机绑定"}
                                </span>
                              )}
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
                              {readOnly
                                ? ""
                                : dirty
                                  ? " · 有改动待保存"
                                : !historical && draft.replyMode === "auto"
                                  ? !draft.autoWhitelist
                                    ? " · 未勾选白名单，仍需确认"
                                    : ambiguityReason ? " · 重名待核实"
                                    : autoHold ? ` · ${autoHold}` : " · 白名单规则已保存，仅限符合条件的 L1 消息"
                                  : ""}
                            </div>
                            {suggestion && <div className="mt-0.5 text-[11.5px] text-neutral-500">{suggestion}</div>}
                          </div>
                        </button>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={draftingId !== null || dirty || isSaving}
                            onClick={() => void handleDraftLatest(contact)}
                            className="btn-secondary py-1 text-[12px]"
                            title={dirty ? "请先保存或撤销联系人改动" : "为最新来信起草回复"}
                          >
                            {draftingId === contact.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Sparkles className="h-3 w-3 text-neutral-500" />
                            )}
                            <span>拟草稿</span>
                          </button>

                          {(staleBinding || pendingBinding) && contact.autoWhitelist && (
                            <button
                              type="button"
                              disabled={!!savingId || !!bindingExternalId}
                              onClick={() => void removeFromWhitelist(contact)}
                              className="btn-secondary py-1 text-[12px]"
                              title="仅撤销这条记录的自动回复权限，保留消息、审批和未提交的其他改动"
                            >
                              移出白名单
                            </button>
                          )}

                          {historical ? (
                            <span className="text-xs text-neutral-500">仅供参考</span>
                          ) : staleBinding ? (
                            <button
                              type="button"
                              disabled={!!savingId || !!bindingExternalId || liveChatsLoading || dirty}
                              onClick={() => openWeComPicker(contact)}
                              className="btn-secondary border-amber-300 bg-amber-50/80 py-1 text-[12px] text-amber-900 hover:bg-amber-100/80"
                            >
                              <Link2 className="h-3 w-3" />
                              <span>重新绑定</span>
                            </button>
                          ) : pendingBinding ? (
                            <span className="text-xs text-neutral-500">待刷新</span>
                          ) : <select
                            aria-label={`${contact.displayName} 托管模式`}
                            value={draft.replyMode}
                            disabled={isSaving}
                            onChange={(e) => {
                              const replyMode = e.currentTarget.value as ReplyMode;
                              patchRowDraft(contact, {
                                replyMode,
                                ...(replyMode !== "auto" ? { autoWhitelist: false } : {}),
                              });
                              if (replyMode === "auto") setExpandedId(contact.id);
                            }}
                            className="workbench-select py-1 text-[12px]"
                          >
                            {REPLY_MODE_OPTIONS.map((m) => (
                              <option key={m} value={m}>
                                {REPLY_MODE_SHORT[m]}
                              </option>
                            ))}
                          </select>}

                          {dirty && (
                            <>
                              <button
                                type="button"
                                disabled={isSaving}
                                onClick={() => resetRowDraft(contact.id)}
                                className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-800"
                                title="撤销"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={readOnly || savingId !== null || bindingExternalId !== null}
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
                        <fieldset disabled={isSaving || readOnly} className="mt-4 space-y-3 border-t border-black/[0.06] pt-4 pl-7">
                          {binding && (
                            <p className="text-[12.5px] leading-5 text-neutral-600">
                              {historical
                                ? "旧历史可查看、拟稿。原有托管设置不会转给新会话，请在新的本机绑定上授权。"
                                : staleBinding
                                  ? "请在企微中打开原会话，刷新绑定。如果编号已变，请点「重新绑定」核对新旧会话。"
                                  : pendingBinding ? "暂时无法核对原会话。还原企微窗口并打开目标会话后，请刷新绑定。"
                                  : "本机会话默认只拟草稿。要自动回复，请先核对姓名和部门，选择自动托管并勾选白名单，再保存。"}
                            </p>
                          )}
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
                                readOnly={binding !== null}
                                onChange={(e) =>
                                  patchRowDraft(contact, {
                                    disambiguationHint: e.target.value,
                                  })
                                }
                                placeholder={binding ? "企微未显示部门" : "如：研发一部"}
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

                          {!readOnly && draft.replyMode === "auto" && <div className="space-y-1">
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
                              加入白名单，允许符合条件的 L1 消息在缓冲后自动回复
                            </span>
                          </label>
                          <p className="text-[12px] text-amber-800">
                            {!draft.autoWhitelist ? "未勾选白名单，保存后仍需人工确认。" :
                              autoHold ? `${autoHold}。托管规则将保存，条件满足后才可能自动回复。` :
                              "保存后，其他风险级别的消息仍需人工确认。"}
                          </p>
                          </div>}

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
                        </fieldset>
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

      {/* 4. Proactive Live WeCom Contact Binding Picker Modal */}
      {pickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
          onClick={() => { if (!bindingExternalId) setPickerOpen(false); }}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-2xl"
            role="dialog" aria-modal="true" aria-labelledby="wecom-picker-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-black/[0.06] px-5 py-4">
              <div>
                <h3 id="wecom-picker-title" className="text-[15px] font-semibold text-neutral-950">
                  {rebindFromId ? "重新绑定企微档案" : "从企业微信列表绑定联系人"}
                </h3>
                <p className="mt-0.5 text-[12px] text-neutral-500">
                  {rebindFromId ? "核对新旧会话后，重新选择回复方式。" : "当前打开的私聊绑定后如暂无记录，可手动补入最新文字来信。"}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={listSuspended || liveChatsLoading || bindingExternalId !== null}
                  onClick={() => void loadWeComLiveChats(true)}
                  className="btn-secondary py-1 text-[12px]"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${liveChatsLoading ? "animate-spin" : ""}`}
                  />
                  <span>刷新列表</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPickerOpen(false)}
                  disabled={!!bindingExternalId}
                  aria-label="关闭弹窗"
                  className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-800"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="space-y-2.5 border-b border-black/[0.06] bg-[#fafaf9] px-5 py-3">
              {!rebindFromId && <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder="按姓名或部门筛选企微会话..."
                  className="workbench-input bg-white py-1.5 pl-8 text-[13px]"
                />
              </div>}
              <p className="text-[11.5px] leading-relaxed text-neutral-500">
                仅显示企微列表中可见、无同名冲突的会话。找不到时，请先在企微中打开目标会话，再点「刷新列表」。
              </p>
              {readingHistory && wecomLocalOnline && liveChats?.ok && liveChats.bridgeOnline && (
                <p role="status" className="text-[11.5px] leading-relaxed text-amber-900">
                  仍可查找和绑定联系人。{WECOM_SCROLL_HINT}，再核对来信。
                </p>
              )}
              {macButtonHint && (
                <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11.5px] leading-5 text-amber-900">
                  {macButtonHint}
                </p>
              )}
              {liveChats?.bridgeOnline && liveChats.bridgeDryRun && (
                <div className="flex items-center gap-1.5 rounded-lg border border-amber-200/80 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-900">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>
                    企微桥只读，可保存托管规则。发送权限、模型和风险条件均满足后才能自动回复。
                  </span>
                </div>
              )}
              {(liveChats?.conflictCount ?? 0) > 0 && (
                <div className="text-[11.5px] text-amber-800">
                  检测到 {liveChats?.conflictCount} 组同名会话，为防止误发已暂不列出。
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-3">
              {liveChatsLoading && !liveChatsError ? (
                <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-neutral-500">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在读取企业微信会话列表...</span>
                </div>
              ) : liveChatsError ? (
                <div className="py-10 text-center text-[13px] text-rose-600">
                  {liveChatsError}
                </div>
              ) : !wecomLocalOnline || !liveChats?.bridgeOnline ? (
                <div className="space-y-1.5 py-10 text-center">
                  <div className="text-[13.5px] font-medium text-neutral-800">
                    企微本机桥未连接
                  </div>
                  <p className="text-[12px] text-neutral-500">
                    请确认企业微信桌面端与 EchoRelay 企微桥正在运行后再刷新。
                  </p>
                </div>
              ) : pickerIssue ? (
                <div role="status" className="space-y-1.5 py-10 text-center">
                  <div className="text-[13.5px] font-medium text-neutral-800">
                    {pickerIssue.title}
                  </div>
                  <p className="text-[12px] text-neutral-600">{pickerIssue.hint}</p>
                  {liveChats.errorCode && <p className="font-mono text-[11px] text-neutral-500">{liveChats.errorCode}</p>}
                </div>
              ) : rebindFromId ? (
                rebindFrom ? <WeComRebindPanel key={freshListRevision} contact={rebindFrom} snapshot={liveChats}
                  busy={!!bindingExternalId} onBind={bindContact} onIndependent={() => setRebindFromId(null)} />
                  : <p role="alert" className="text-[13px] text-amber-900">未找到原档案，请关闭后重新选择。</p>
              ) : filteredLiveChats.length === 0 ? (
                <div className="py-10 text-center text-[13px] text-neutral-500">
                  {pickerQuery.trim()
                    ? `当前企微可见列表中没有匹配「${pickerQuery.trim()}」的会话，请先在企微中滚动或打开该会话后再点刷新`
                    : "当前企业微信左侧未识别到可绑定的联系人会话"}
                </div>
              ) : (
                <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.08]">
                  {filteredLiveChats.map((item) => {
                    const profile = weComPickerProfile(item, liveChats, contacts);
                    const isBusy = bindingExternalId === item.externalId;
                    const isAutoBound =
                      Boolean(item.boundContactId) &&
                      item.replyMode === "auto" &&
                      item.autoWhitelist;
                    const isBound = Boolean(item.boundContactId);

                    return (
                      <div
                        key={item.externalId}
                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-[12px] font-medium text-neutral-700">
                            {item.chatType === "group" ? (
                              <Users className="h-3.5 w-3.5 text-neutral-500" />
                            ) : (
                              item.displayName.slice(0, 1)
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13.5px] font-medium text-neutral-950">
                                {item.displayName}
                              </span>
                              {item.selected && (
                                <span className="rounded bg-emerald-50 px-1.5 py-px text-[10.5px] text-emerald-700">
                                  当前打开
                                </span>
                              )}
                              {item.chatType === "group" && (
                                <span className="rounded bg-neutral-100 px-1.5 py-px text-[10.5px] text-neutral-500">
                                  群聊
                                </span>
                              )}
                              {item.disambiguationHint && (
                                <span className="text-[12px] text-neutral-400">
                                  {item.disambiguationHint}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-neutral-400">
                              {profile === "history" ? "原编号已被替换，请查看档案当前绑定"
                                : profile === "namesake" ? "已有同名档案。这里会独立绑定，如需沿用档案，请在原记录点「重新绑定」。"
                                : isAutoBound
                                ? `白名单规则已保存 · ${wecomAutoHold ?? "仅限符合条件的 L1 消息"}`
                                : isBound
                                  ? `已建立本机绑定 · 当前模式：${item.replyMode ? REPLY_MODE_SHORT[item.replyMode] : "仅草稿"}`
                                  : item.hasLegacyHistory
                                    ? "未绑定本机会话（存在同名旧历史，绑定后独立授权）"
                                    : "未绑定本机会话"}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {profile === "history" ? (
                            <span className="text-xs text-neutral-500">历史记录 · 仅供参考</span>
                          ) : isAutoBound ? (
                            <>
                              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11.5px] font-medium text-emerald-700">
                                <Check className="h-3 w-3" />
                                已存托管规则
                              </span>
                              <button
                                type="button"
                                disabled={bindingExternalId !== null}
                                onClick={() =>
                                  void handleBindLiveChat(item, "draft", false)
                                }
                                className="btn-ghost py-1 text-[11.5px]"
                              >
                                改为仅草稿
                              </button>
                            </>
                          ) : isBound ? (
                            <button
                              type="button"
                              disabled={bindingExternalId !== null}
                              onClick={() =>
                                void handleBindLiveChat(item, "auto", true)
                              }
                              className="btn-primary py-1 text-[12px]"
                            >
                              {isBusy && (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              )}
                              <span>开启自动托管</span>
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={bindingExternalId !== null}
                                onClick={() =>
                                  void handleBindLiveChat(item, "draft", false)
                                }
                                className="btn-secondary py-1 text-[12px]"
                              >
                                仅绑定
                              </button>
                              <button
                                type="button"
                                disabled={bindingExternalId !== null}
                                onClick={() =>
                                  void handleBindLiveChat(item, "auto", true)
                                }
                                className="btn-primary py-1 text-[12px]"
                              >
                                {isBusy && (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                )}
                                <span>绑定并开启自动托管</span>
                              </button>
                            </>
                          )}
                        </div>
                        {item.selected && intake && (
                          <div className="w-full rounded-lg bg-[#fafaf9] px-3 py-2 text-neutral-700">
                            <WeComReviewAction target={intake} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
