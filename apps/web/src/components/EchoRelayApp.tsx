"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AuditLog,
  Channel,
  Contact,
  LearningSuggestion,
  Memory,
  PendingAction,
  PresenceMode,
  ServerSseEvent,
  StyleFeedback,
  SystemSettings,
  WorkDashboardResponse,
} from "@echo-relay/shared";
import { AlertCircle, AlertOctagon, Loader2, X } from "lucide-react";
import {
  getApiBaseUrl,
  type SseConnectionStatus,
  clearSimulatorDemoActions,
  getAction,
  getActions,
  getAuditLogs,
  getChannels,
  getContacts,
  getFeedback,
  getLearningSuggestions,
  getMemories,
  getSettings,
  getWorkDashboard,
  initializeRuntimeApiConfig,
  setKillSwitch,
  subscribeEvents,
  updateSettings,
} from "@/lib/api";
import {
  PRESENCE_MODE_LABELS,
  hasRealModelBinding,
  isActiveAction,
  isQueueOpenAction,
  isWeComPrewriteHold,
  needsSendVerification,
  sortActionsByPriority,
} from "@/lib/labels";
import { ContactsView } from "@/components/ContactsView";
import { MemoriesView } from "@/components/MemoriesView";
import { QuickDraftModal } from "@/components/QuickDraftModal";
import {
  SettingsAuditView,
  type SettingsSubTab,
} from "@/components/SettingsAuditView";
import { SetupWizardModal } from "@/components/SetupWizardModal";
import { SimulatorDrawer } from "@/components/SimulatorDrawer";
import {
  type AppTab,
  type QueueCounts,
  type QueueFilter,
  Sidebar,
} from "@/components/TopBar";
import { WorkbenchView } from "@/components/WorkbenchView";
import { notifyWeComWindow, useWeComDiagnostics, WeComContinuity } from "./WeComContinuity";
import {
  formatQuickDraftShortcut,
  getClientPlatformInfo,
  reportDesktopViewReady,
  type ClientOs,
} from "@/lib/desktop-bridge";

interface ToastItem {
  id: string;
  message: string;
  tone: "success" | "error" | "info";
}

export function mergeAction(
  prev: PendingAction | undefined,
  next: PendingAction,
): PendingAction {
  if (!prev) return next;
  // A delayed detail fetch or mutation response can arrive after a newer SSE
  // event. Never reopen a finished task or restart a cancelled countdown.
  const stale =
    Date.parse(next.updatedAt) < Date.parse(prev.updatedAt) ||
    (!isQueueOpenAction(prev.status) && isQueueOpenAction(next.status)) ||
    (prev.status !== "buffering" && next.status === "buffering") ||
    (prev.updatedAt === next.updatedAt && next.status === "pending" &&
      (prev.status === "sending" || (isWeComPrewriteHold(prev) && !isWeComPrewriteHold(next))));
  const latest = stale ? prev : next;
  const older = stale ? next : prev;
  return {
    ...latest,
    contact: latest.contact ?? older.contact,
    channel: latest.channel ?? older.channel,
    recentMessages:
      latest.recentMessages && latest.recentMessages.length > 0
        ? latest.recentMessages
        : older.recentMessages,
  };
}

export function mergeActionList(
  previous: PendingAction[],
  beforeRequest: PendingAction[],
  fetched: PendingAction[],
) {
  const byId = new Map(previous.map((action) => [action.id, action]));
  const seen = new Set([...beforeRequest, ...fetched].map((action) => action.id));
  // Preserve events that arrived while the bounded HTTP snapshot was in flight.
  return [
    ...previous.filter((action) => !seen.has(action.id)),
    ...fetched.map((action) => mergeAction(byId.get(action.id), action)),
  ];
}

// A delayed mutation, action hydration or full refresh can follow a newer
// saved rule. A full snapshot may omit a contact created during its read.
export function mergeContactUpdates(previous: Contact[], incoming: Contact[], beforeRequest?: Contact[]) {
  const rows = new Map(incoming.map((row) => [row.id, row]));
  const replaced = beforeRequest && new Set(beforeRequest);
  for (const row of previous) {
    const fetched = rows.get(row.id);
    if (fetched ? Date.parse(row.updatedAt) > Date.parse(fetched.updatedAt) : !replaced?.has(row)) {
      rows.set(row.id, row);
    }
  }
  return [...rows.values()];
}

function isLocalNowInQuietHours(startHHMM: string, endHHMM: string): boolean {
  const parseMin = (hhmm: string): number | null => {
    const m = hhmm.match(/^(\d{2}):(\d{2})$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const s = parseMin(startHHMM);
  const e = parseMin(endHHMM);
  if (s === null || e === null || s === e) return false;
  const now = new Date();
  const curr = now.getHours() * 60 + now.getMinutes();
  return s < e ? curr >= s && curr < e : curr >= s || curr < e;
}

export function EchoRelayApp() {
  const [activeTab, setActiveTab] = useState<AppTab>("workbench");
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all_active");
  const [actions, setActions] = useState<PendingAction[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [memories, setMemories] = useState<Memory[]>([]);
  const [feedback, setFeedback] = useState<StyleFeedback[]>([]);
  const [suggestions, setSuggestions] = useState<LearningSuggestion[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [settings, setSettings] = useState<SystemSettings | null>(null);
  const [workDashboard, setWorkDashboard] = useState<WorkDashboardResponse | null>(null);
  const [workDashboardLoading, setWorkDashboardLoading] = useState<boolean>(true);
  const [workDashboardError, setWorkDashboardError] = useState<string | null>(null);
  const workDashReqSeqRef = useRef<number>(0);

  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [quickDraftOpen, setQuickDraftOpen] = useState<boolean>(false);
  const [clientOs, setClientOs] = useState<ClientOs>("unknown");
  const [simulatorOpen, setSimulatorOpen] = useState<boolean>(false);
  const [wizardOpen, setWizardOpen] = useState<boolean>(false);
  // Keep modal initialization independent of parent SSE and countdown renders.
  const closeWizard = useCallback(() => setWizardOpen(false), []);
  const closeQuickDraft = useCallback(() => setQuickDraftOpen(false), []);
  const closeSimulator = useCallback(() => setSimulatorOpen(false), []);
  const [simulatedMessage, setSimulatedMessage] = useState<{
    channelId: string;
    externalMsgId: string;
  } | null>(null);
  const [pendingAutoRunReplay, setPendingAutoRunReplay] =
    useState<boolean>(false);
  const [pendingFocusApiKey, setPendingFocusApiKey] = useState<boolean>(false);
  const [pendingSettingsSubTab, setPendingSettingsSubTab] =
    useState<SettingsSubTab | null>(null);

  const [sseStatus, setSseStatus] = useState<SseConnectionStatus>("connecting");
  const [killSwitchBusy, setKillSwitchBusy] = useState<boolean>(false);
  const [presenceBusy, setPresenceBusy] = useState<boolean>(false);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const contactsRef = useRef<Contact[]>([]);
  contactsRef.current = contacts;
  const actionsRef = useRef<PendingAction[]>([]);
  actionsRef.current = actions;
  const settingsRef = useRef<SystemSettings | null>(null);
  settingsRef.current = settings;
  const prevFilterRef = useRef<QueueFilter>(queueFilter);
  const queueFilterRef = useRef<QueueFilter>(queueFilter);
  queueFilterRef.current = queueFilter;
  const selectedActionRef = useRef<string | null>(selectedActionId);
  selectedActionRef.current = selectedActionId;
  const loadSequence = useRef(0);

  // P1-4: Resync full dataset after SSE disconnect or initial fetch error
  const hadDisconnectOrErrorRef = useRef<boolean>(false);
  // P2-7: Deduplicate kill-switch refresh & toast between HTTP handler and SSE event
  const lastKillSwitchSyncRef = useRef<{ key: string; ts: number } | null>(
    null,
  );

  const notify = useCallback(
    (message: string, tone: "success" | "error" | "info" = "info") => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3800);
    },
    [],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const replaceActions = useCallback((snapshot: PendingAction[], beforeRequest: PendingAction[]) => {
    setNowMs(Date.now());
    setActions((prev) => mergeActionList(prev, beforeRequest, snapshot));
  }, []);

  const loadAllData = useCallback(async () => {
    const request = ++loadSequence.current;
    const beforeRequest = actionsRef.current;
    const beforeContacts = contactsRef.current;
    setRefreshing(true);
    try {
      const [
        actionsRes,
        contactsRes,
        memoriesRes,
        feedbackRes,
        suggestionsRes,
        channelsRes,
        logsRes,
        settingsRes,
        workDashRes,
      ] = await Promise.all([
        getActions(),
        getContacts(),
        getMemories(),
        getFeedback(),
        getLearningSuggestions().catch(() => ({
          suggestions: [] as LearningSuggestion[],
        })),
        getChannels(),
        getAuditLogs(),
        getSettings(),
        getWorkDashboard()
          .then((data) => ({ ok: true as const, data }))
          .catch((err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : "加载工作大盘失败",
          })),
      ]);

      if (request !== loadSequence.current) return actionsRef.current;
      settingsRef.current = settingsRes.settings;
      replaceActions(actionsRes.actions, beforeRequest);
      setContacts((prev) => mergeContactUpdates(prev, contactsRes.contacts, beforeContacts));
      setMemories(memoriesRes.memories);
      setFeedback(feedbackRes.feedback);
      setSuggestions(suggestionsRes.suggestions);
      setChannels(channelsRes.channels);
      setAuditLogs(logsRes.logs);
      setSettings(settingsRes.settings);
      workDashReqSeqRef.current += 1;
      if (workDashRes.ok) {
        setWorkDashboard(workDashRes.data);
        setWorkDashboardError(null);
      } else {
        setWorkDashboardError(workDashRes.error);
      }
      setWorkDashboardLoading(false);
      setConnectionError(null);
      return actionsRes.actions;
    } catch (err) {
      if (request !== loadSequence.current) return actionsRef.current;
      hadDisconnectOrErrorRef.current = true;
      const msg =
        err instanceof Error
          ? err.message
          : `无法加载后端数据 (${getApiBaseUrl()})`;
      setConnectionError(msg);
      return [] as PendingAction[];
    } finally {
      if (request === loadSequence.current) {
        setInitialLoading(false);
        setRefreshing(false);
      }
    }
  }, [replaceActions]);

  const refreshWorkDashboard = useCallback(async () => {
    const seq = ++workDashReqSeqRef.current;
    setWorkDashboardLoading(true);
    try {
      const dash = await getWorkDashboard();
      if (seq !== workDashReqSeqRef.current) return;
      setWorkDashboard(dash);
      setWorkDashboardError(null);
    } catch (err) {
      if (seq !== workDashReqSeqRef.current) return;
      setWorkDashboardError(err instanceof Error ? err.message : "刷新工作大盘失败");
    } finally {
      if (seq === workDashReqSeqRef.current) {
        setWorkDashboardLoading(false);
      }
    }
  }, []);

  const refreshAuditLogs = useCallback(async () => {
    try {
      const { logs } = await getAuditLogs();
      setAuditLogs(logs);
    } catch {
      // ignore transient background refresh error
    }
  }, []);

  const refreshFeedbackAndAudit = useCallback(async () => {
    try {
      const [fbRes, logRes] = await Promise.all([
        getFeedback(),
        getAuditLogs(),
      ]);
      setFeedback(fbRes.feedback);
      setAuditLogs(logRes.logs);
    } catch {
      // ignore transient background refresh error
    }
  }, []);

  const refreshContactsAndAudit = useCallback(async () => {
    const before = contactsRef.current;
    try {
      const [contactsRes, logRes] = await Promise.all([
        getContacts(),
        getAuditLogs(),
      ]);
      setContacts((prev) => mergeContactUpdates(prev, contactsRes.contacts, before));
      setAuditLogs(logRes.logs);
    } catch {
      // ignore transient background refresh error
    }
  }, []);

  const upsertAction = useCallback((incoming: PendingAction) => {
    // Refresh in the same batch as SSE / detail updates, before first paint.
    if (incoming.status === "buffering") setNowMs(Date.now());
    setActions((prev) => {
      const idx = prev.findIndex((a) => a.id === incoming.id);
      if (idx === -1) {
        return [incoming, ...prev];
      }
      const next = [...prev];
      next[idx] = mergeAction(prev[idx], incoming);
      return next;
    });
  }, []);

  const upsertContact = useCallback((incoming: Contact) => {
    setContacts((prev) => mergeContactUpdates(prev, [incoming]));
  }, []);

  const upsertMemory = useCallback((incoming: Memory) => {
    setMemories((prev) => {
      const idx = prev.findIndex((m) => m.id === incoming.id);
      if (idx === -1) {
        return [incoming, ...prev];
      }
      const next = [...prev];
      next[idx] = incoming;
      return next;
    });
  }, []);

  const upsertChannel = useCallback((incoming: Channel) => {
    setChannels((prev) => {
      const idx = prev.findIndex((c) => c.id === incoming.id);
      if (idx === -1) return [...prev, incoming];
      const next = [...prev];
      next[idx] = incoming;
      return next;
    });
  }, []);

  // P1-4 + P2-7: Unified, deduplicated Kill Switch sync handler
  const handleKillSwitchSync = useCallback(
    (enabled: boolean, cancelledBufferingCount: number) => {
      if (settingsRef.current === null) {
        void getSettings()
          .then(({ settings: fresh }) => setSettings(fresh))
          .catch(() => {});
      } else {
        setSettings((prev) =>
          prev ? { ...prev, globalKillSwitch: enabled } : prev,
        );
      }

      const key = `${enabled}:${cancelledBufferingCount}`;
      const now = Date.now();
      const prevSync = lastKillSwitchSyncRef.current;
      if (prevSync && prevSync.key === key && now - prevSync.ts < 1500) {
        return;
      }
      lastKillSwitchSyncRef.current = { key, ts: now };

      const beforeRequest = actionsRef.current;
      void getActions()
        .then(({ actions: refreshed }) => replaceActions(refreshed, beforeRequest))
        .catch(() => {});
      void refreshAuditLogs();

      notify(
        enabled
          ? cancelledBufferingCount > 0
            ? `全局熔断已激活，已瞬间撤回 ${cancelledBufferingCount} 条缓冲任务`
            : "全局熔断已激活：所有通道物理阻断自动发送"
          : "全局熔断已解除，恢复正常分级策略",
        enabled ? "error" : "success",
      );
    },
    [notify, refreshAuditLogs, replaceActions],
  );

  // Hydrate newly arrived SSE action if contact/recentMessages are absent
  const hydrateActionIfNeeded = useCallback(
    async (action: PendingAction) => {
      const missingHydration =
        !action.contact ||
        !action.channel ||
        !action.recentMessages ||
        action.recentMessages.length === 0;

      if (missingHydration) {
        try {
          const { action: full } = await getAction(action.id);
          upsertAction(full);
          if (full.contact) {
            upsertContact(full.contact);
          }
        } catch {
          // keep SSE payload as-is
        }
      }

      const knownContact = contactsRef.current.some(
        (c) => c.id === action.contactId,
      );
      if (!knownContact) {
        try {
          const before = contactsRef.current;
          const { contacts: fresh } = await getContacts();
          setContacts((prev) => mergeContactUpdates(prev, fresh, before));
        } catch {
          // ignore
        }
      }
    },
    [upsertAction, upsertContact],
  );

  // Initial fetch & URL ?action=<id> deep-link + Tauri open-action listener
  useEffect(() => {
    let cancelled = false;
    const applyDeepLink = (
      targetId: string | null,
      loadedActions?: PendingAction[],
    ) => {
      if (cancelled || !targetId) return;
      const list = loadedActions ?? actionsRef.current;
      setActiveTab("workbench");
      setSimulatedMessage(null);
      setSelectedActionId(targetId);
      const found = list.find((a) => a.id === targetId);
      if (found) {
        setQueueFilter(isQueueOpenAction(found.status) ? "all_active" : "processed");
        return;
      }
      // The list is paged. A desktop notification can point outside it.
      void getAction(targetId)
        .then(({ action }) => {
          if (cancelled) return;
          upsertAction(action);
          if (selectedActionRef.current === targetId) {
            setQueueFilter(isQueueOpenAction(action.status) ? "all_active" : "processed");
          }
        })
        .catch(() => {
          if (!cancelled && selectedActionRef.current === targetId) {
            notify("无法打开指定待办，请同步后从侧栏选择。", "error");
          }
        });
    };

    const initialActionId =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("action")
        : null;

    void initializeRuntimeApiConfig()
      .then(() => cancelled ? [] : loadAllData())
      .then((loadedActions) => {
        if (initialActionId) {
          applyDeepLink(initialActionId, loadedActions);
        }
      });

    const onDesktopOpenAction = (ev: Event) => {
      const actionId = (ev as CustomEvent<{ actionId?: string | null }>).detail
        ?.actionId;
      if (actionId) {
        applyDeepLink(actionId);
      } else {
        setActiveTab("workbench");
      }
    };
    const onDesktopOpenQuickDraft = () => {
      setWizardOpen(false);
      setSimulatorOpen(false);
      setQuickDraftOpen(true);
    };
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "k"
      ) {
        e.preventDefault();
        setWizardOpen(false);
        setSimulatorOpen(false);
        setQuickDraftOpen((prev) => !prev);
      }
    };

    void getClientPlatformInfo().then((info) => {
      setClientOs(info.os);
    });

    window.addEventListener("echorelay:open-action", onDesktopOpenAction);
    window.addEventListener(
      "echorelay:open-quick-draft",
      onDesktopOpenQuickDraft,
    );
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener("echorelay:open-action", onDesktopOpenAction);
      window.removeEventListener(
        "echorelay:open-quick-draft",
        onDesktopOpenQuickDraft,
      );
      window.removeEventListener("keydown", onGlobalKeyDown);
    };
  }, [loadAllData, notify, upsertAction]);

  // Dynamic browser tab unread count badge: "(N) EchoRelay"
  useEffect(() => {
    if (typeof document === "undefined") return;
    const openCount = actions.filter((a) => isQueueOpenAction(a.status)).length;
    document.title = openCount > 0 ? `(${openCount}) EchoRelay` : "EchoRelay";
  }, [actions]);

  // Live SSE stream subscription
  useEffect(() => {
    const unsubscribe = subscribeEvents({
      onStatusChange: (status) => {
        setSseStatus(status);
        if (status === "reconnecting" || status === "disconnected") {
          if (!hadDisconnectOrErrorRef.current) notifyWeComWindow(null);
          hadDisconnectOrErrorRef.current = true;
        }
        if (status === "connected") {
          if (hadDisconnectOrErrorRef.current) {
            hadDisconnectOrErrorRef.current = false;
            notifyWeComWindow("reconnected");
            void loadAllData();
          }
        }
      },
      onEvent: (event: ServerSseEvent) => {
        switch (event.type) {
          case "action.created": {
            upsertAction(event.payload);
            // P2-5: Auto-select if current selection is null or already processed
            setSelectedActionId((curr) => {
              if (queueFilterRef.current !== "all_active" || !isQueueOpenAction(event.payload.status)) {
                return curr;
              }
              if (!curr) return event.payload.id;
              const currentAction = actionsRef.current.find(
                (a) => a.id === curr,
              );
              if (currentAction && !isQueueOpenAction(currentAction.status)) {
                return event.payload.id;
              }
              return curr;
            });
            void hydrateActionIfNeeded(event.payload);
            void refreshAuditLogs();

            // Browser Web Notification fallback when tab is hidden & permission granted
            const currSettings = settingsRef.current;
            const inQuietNow = Boolean(
              currSettings?.quietHoursEnabled &&
                isLocalNowInQuietHours(
                  currSettings.quietHoursStart,
                  currSettings.quietHoursEnd,
                ),
            );
            if (
              typeof window !== "undefined" &&
              typeof Notification !== "undefined" &&
              document.hidden &&
              Notification.permission === "granted" &&
              (currSettings?.desktopOverlayEnabled ?? true) &&
              !(
                (currSettings?.desktopSuppressInFocus ?? true) &&
                (currSettings?.presenceMode === "focus" || inQuietNow)
              ) &&
              !(
                event.payload.status === "buffering" &&
                currSettings?.desktopNotifyL1 === false
              )
            ) {
              const privacy = currSettings?.desktopPrivacyMode ?? "sender_only";
              const sender =
                event.payload.contact?.displayName ?? "新待确认联系人";
              const title =
                privacy === "count_only"
                  ? "EchoRelay · 收到新待确认消息"
                  : event.payload.riskLevel === "L3"
                    ? `EchoRelay · 高危拦截 (${sender})`
                    : `EchoRelay · ${sender}`;
              const body =
                privacy === "full"
                  ? event.payload.triggerSummary.slice(0, 100)
                  : "点击查看并确认 AI 回复草稿";
              try {
                const n = new Notification(title, {
                  body,
                  tag: `echorelay-${event.payload.id}`,
                });
                n.onclick = () => {
                  window.focus();
                  setQueueFilter("all_active");
                  setSimulatedMessage(null);
                  setActiveTab("workbench");
                  setSelectedActionId(event.payload.id);
                  n.close();
                };
              } catch {
                // Ignore Notification errors on restricted contexts
              }
            }
            break;
          }
          case "action.updated": {
            upsertAction(event.payload);
            if (needsSendVerification(event.payload)) {
              notify("发送结果待核对，请查看原会话。助手不会重试。", "error");
            }
            if (!isActiveAction(event.payload.status)) {
              void refreshFeedbackAndAudit();
            } else {
              void refreshAuditLogs();
            }
            break;
          }
          case "message.created": {
            const msg = event.payload;
            setActions((prev) =>
              prev.map((a) => {
                if (a.contactId !== msg.contactId) return a;
                const existing = a.recentMessages ?? [];
                if (existing.some((m) => m.id === msg.id)) return a;
                return {
                  ...a,
                  recentMessages: [...existing, msg].slice(-25),
                };
              }),
            );
            break;
          }
          case "channel.updated": {
            upsertChannel(event.payload);
            break;
          }
          case "wecom.observation.changed": {
            notifyWeComWindow(event.payload);
            break;
          }
          case "settings.updated": {
            setSettings(event.payload);
            break;
          }
          case "work.updated": {
            void refreshWorkDashboard();
            break;
          }
          case "kill_switch.updated": {
            const { enabled, cancelledBufferingCount } = event.payload;
            handleKillSwitchSync(enabled, cancelledBufferingCount);
            break;
          }
          case "heartbeat":
            break;
        }
      },
    });

    return unsubscribe;
  }, [
    handleKillSwitchSync,
    hydrateActionIfNeeded,
    notify,
    loadAllData,
    refreshAuditLogs,
    refreshFeedbackAndAudit,
    refreshWorkDashboard,
    upsertAction,
    upsertChannel,
  ]);

  // Unified live ticker shared by Sidebar thread countdowns & WorkbenchView buffering bar
  const hasBuffering = useMemo(
    () => actions.some((a) => a.status === "buffering"),
    [actions],
  );

  useEffect(() => {
    const tick = () => setNowMs(Date.now());
    const timer = setInterval(tick, hasBuffering ? 100 : 15000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("pageshow", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("pageshow", tick);
    };
  }, [hasBuffering]);

  // P2-3: Live contactMap for Sidebar and WorkbenchView
  const contactMap = useMemo(() => {
    const map = new Map<string, Contact>();
    for (const c of contacts) map.set(c.id, c);
    return map;
  }, [contacts]);

  const sortedActions = useMemo(
    () => sortActionsByPriority(actions),
    [actions],
  );

  // P1-5: Cancelled L1 (status="pending", riskLevel="L1") categorized under L2 so zero orphans
  const queueCounts: QueueCounts = useMemo(() => {
    let allActive = 0;
    let l3 = 0;
    let l1Buffering = 0;
    let l2 = 0;
    let processed = 0;
    let unverified = 0;
    for (const a of sortedActions) {
      if (isQueueOpenAction(a.status)) {
        allActive += 1;
        if (isActiveAction(a.status) && a.riskLevel === "L3") l3 += 1;
        if (a.status === "buffering") l1Buffering += 1;
        if (
          a.status === "pending" &&
          (a.riskLevel === "L2" || a.riskLevel === "L1")
        ) {
          l2 += 1;
        }
      } else {
        processed += 1;
        if (needsSendVerification(a)) unverified += 1;
      }
    }
    return { allActive, l3, l1Buffering, l2, processed, unverified };
  }, [sortedActions]);

  useEffect(() => {
    if (settings && !initialLoading && !connectionError && sseStatus === "connected") {
      reportDesktopViewReady(queueCounts.allActive);
    }
  }, [settings, initialLoading, connectionError, sseStatus, queueCounts.allActive]);

  const filteredActions = useMemo(() => {
    return sortedActions.filter((a) => {
      switch (queueFilter) {
        case "all_active":
          return isQueueOpenAction(a.status);
        case "l3":
          return isActiveAction(a.status) && a.riskLevel === "L3";
        case "l1_buffering":
          return a.status === "buffering";
        case "l2":
          return (
            a.status === "pending" &&
            (a.riskLevel === "L2" || a.riskLevel === "L1")
          );
        case "processed":
          return !isQueueOpenAction(a.status);
      }
    });
  }, [sortedActions, queueFilter]);

  const inboxAction = selectedActionId ? actions.find((item) => item.id === selectedActionId) : filteredActions[0];
  const { diagnostics: inboxWeCom, refresh: refreshInboxWeCom } = useWeComDiagnostics(
    activeTab === "workbench" && channels.some((channel) => channel.id === "wecom-local" && channel.status === "online"),
    simulatedMessage ? undefined : inboxAction,
  );

  // P2-5: Keep selection synced when filter changes or nothing is selected yet
  useEffect(() => {
    const filterChanged = prevFilterRef.current !== queueFilter;
    prevFilterRef.current = queueFilter;

    if (filterChanged) {
      const inFiltered = selectedActionId
        ? filteredActions.some((a) => a.id === selectedActionId)
        : false;
      if (!inFiltered) {
        setSelectedActionId(filteredActions[0]?.id ?? null);
      }
      return;
    }

    if (!selectedActionId && filteredActions.length > 0) {
      setSelectedActionId(filteredActions[0].id);
    }
  }, [queueFilter, filteredActions, selectedActionId]);

  const handleToggleKillSwitch = async (nextEnabled: boolean) => {
    setKillSwitchBusy(true);
    try {
      const res = await setKillSwitch({
        enabled: nextEnabled,
        reason: nextEnabled
          ? "机主在 Web 工作台侧栏触发一键全局熔断"
          : "机主在 Web 工作台手动解除全局熔断",
      });
      handleKillSwitchSync(res.enabled, res.cancelledBufferingCount);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "切换全局熔断失败";
      notify(msg, "error");
    } finally {
      setKillSwitchBusy(false);
    }
  };

  const handleChangePresenceMode = async (mode: PresenceMode) => {
    if (settings?.presenceMode === mode) return;
    setPresenceBusy(true);
    try {
      const { settings: updated } = await updateSettings({
        presenceMode: mode,
      });
      setSettings(updated);
      const meta = PRESENCE_MODE_LABELS[mode];
      notify(`已切换至「${meta.label}」：${meta.desc}`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "切换在位状态失败";
      notify(msg, "error");
    } finally {
      setPresenceBusy(false);
    }
  };

  const handleSelectThread = useCallback((actionId: string) => {
    setSimulatedMessage(null);
    setSelectedActionId(actionId);
    setActiveTab("workbench");
  }, []);

  useEffect(() => {
    if (!simulatedMessage) return;
    const match = actions.find((a) =>
      a.channelId === simulatedMessage.channelId &&
      a.triggerExternalMsgId === simulatedMessage.externalMsgId,
    );
    if (!match) return;
    setQueueFilter(isQueueOpenAction(match.status) ? "all_active" : "processed");
    setSelectedActionId(match.id);
    setSimulatedMessage(null);
  }, [actions, simulatedMessage]);

  useEffect(() => {
    if (!simulatedMessage) return;
    // The immediate HTTP response often precedes debounce and drafting. If the
    // stream missed the event, only look up the matching synthetic message.
    const timer = setTimeout(() => {
      void getActions().then(({ actions: snapshot }) => {
        const match = snapshot.find((action) =>
          action.channelId === simulatedMessage.channelId &&
          action.triggerExternalMsgId === simulatedMessage.externalMsgId,
        );
        if (match) upsertAction(match);
      }).catch(() => {});
    }, (settings?.debounceMs ?? 3000) + 1000);
    const timeout = setTimeout(() => {
      setSimulatedMessage(null);
      notify("暂未找到这条模拟来信的草稿，请稍后同步工作台查看。", "info");
    }, (settings?.debounceMs ?? 3000) + 15000);
    return () => {
      clearTimeout(timer);
      clearTimeout(timeout);
    };
  }, [simulatedMessage, settings?.debounceMs, notify, upsertAction]);

  const pendingBadgeCount = queueCounts.allActive;

  const hasL3Pending = queueCounts.l3 > 0;

  const pendingSuggestionsCount = useMemo(
    () => suggestions.filter((s) => s.status === "pending").length,
    [suggestions],
  );

  const realChannels = useMemo(
    () =>
      channels.filter(
        (c) => c.platform === "wecom" || c.platform === "feishu",
      ),
    [channels],
  );

  const onlineChannelCount = useMemo(
    () => realChannels.filter((c) => c.status === "online").length,
    [realChannels],
  );

  const activeContactPlatformCount = useMemo(() => {
    const chMap = new Map<string, Channel>();
    for (const c of channels) chMap.set(c.id, c);
    const platforms = new Set<string>();
    for (const ct of contacts) {
      const p = chMap.get(ct.channelId)?.platform;
      if (p) platforms.add(p);
    }
    return platforms.size;
  }, [channels, contacts]);

  const killSwitchEnabled = Boolean(settings?.globalKillSwitch);

  const hasDemoPendingActions = useMemo(
    () =>
      actions.some(
        (a) =>
          isQueueOpenAction(a.status) &&
          (a.channelId === "sim-work" || a.channelId === "sim-personal"),
      ),
    [actions],
  );

  const handleClearDemoActions = async () => {
    try {
      const res = await clearSimulatorDemoActions();
      const beforeRequest = actionsRef.current;
      const { actions: fresh } = await getActions();
      replaceActions(fresh, beforeRequest);
      notify(
        res.clearedCount > 0
          ? `已清理 ${res.clearedCount} 条模拟演示待办`
          : "当前无模拟演示待办",
        "info",
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "清理演示数据失败", "error");
    }
  };

  const handleDraftCreated = useCallback(
    (action: PendingAction) => {
      upsertAction(action);
      setSimulatedMessage(null);
      setQueueFilter("all_active");
      setSelectedActionId(action.id);
      setActiveTab("workbench");
    },
    [upsertAction],
  );

  const secondaryHeaderMeta: Record<
    Exclude<AppTab, "workbench">,
    { title: string; subtitle: string }
  > = {
    contacts: {
      title: "联系人",
      subtitle:
        activeContactPlatformCount > 0
          ? `${contacts.length} 位 · ${activeContactPlatformCount} 个应用`
          : `${contacts.length} 位`,
    },
    memories: {
      title: "记忆库",
      subtitle: `${memories.length} 条规则 · ${feedback.length} 条改稿样本`,
    },
    settings: {
      title: "设置",
      subtitle: `${onlineChannelCount}/${realChannels.length} 通道在线`,
    },
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-white text-zinc-950">
      {/* Left Sidebar (Codex Thread Rail + Primary Nav + Kill Switch) */}
      <Sidebar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setSimulatedMessage(null);
          setActiveTab(tab);
        }}
        channels={channels}
        sseStatus={sseStatus}
        refreshing={refreshing}
        onRefresh={() => void loadAllData()}
        pendingBadgeCount={pendingBadgeCount}
        hasL3Pending={hasL3Pending}
        contactsCount={contacts.length}
        memoriesTotalCount={
          memories.length + feedback.length + pendingSuggestionsCount
        }
        pendingSuggestionsCount={pendingSuggestionsCount}
        onlineChannelCount={onlineChannelCount}
        queueFilter={queueFilter}
        onQueueFilterChange={(filter) => {
          setSimulatedMessage(null);
          setActiveTab("workbench");
          setQueueFilter(filter);
        }}
        queueCounts={queueCounts}
        filteredActions={filteredActions}
        contactMap={contactMap}
        selectedActionId={selectedActionId}
        onSelectThread={handleSelectThread}
        nowMs={nowMs}
        l1BufferSeconds={settings?.l1BufferSeconds ?? 8}
        presenceMode={settings?.presenceMode ?? "away"}
        presenceBusy={presenceBusy || !settings}
        onChangePresenceMode={(mode) => void handleChangePresenceMode(mode)}
        killSwitchEnabled={killSwitchEnabled}
        killSwitchBusy={killSwitchBusy || !settings}
        onToggleKillSwitch={(next) => void handleToggleKillSwitch(next)}
        hasDemoPendingActions={hasDemoPendingActions}
        onClearDemoActions={() => void handleClearDemoActions()}
        onOpenQuickDraft={() => setQuickDraftOpen(true)}
        quickDraftShortcut={formatQuickDraftShortcut(clientOs)}
        onOpenSimulator={() => setSimulatorOpen(true)}
        onOpenWizard={() => setWizardOpen(true)}
      />

      {/* Right Main Canvas */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-white">
        {/* Subtle Muted Rose Kill Switch Strip */}
        {killSwitchEnabled && (
          <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-rose-200/80 bg-rose-50/90 px-7 text-[12.5px] text-rose-900">
            <div className="flex min-w-0 items-center gap-2">
              <AlertOctagon
                className="h-3.5 w-3.5 shrink-0 text-rose-600"
                strokeWidth={1.75}
              />
              <span className="truncate">
                全局熔断已开启，当前仅人工审批发送
              </span>
            </div>
            <button
              type="button"
              disabled={killSwitchBusy}
              onClick={() => void handleToggleKillSwitch(false)}
              className="shrink-0 rounded-md border border-rose-200 bg-white px-2.5 py-0.5 text-[12px] font-medium text-rose-700 transition-colors hover:bg-rose-100/60 disabled:opacity-50"
            >
              解除熔断
            </button>
          </div>
        )}

        {/* Connection Error Bar */}
        {connectionError && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-5 py-2 text-xs text-amber-900">
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle
                className="h-3.5 w-3.5 shrink-0 text-amber-600"
                strokeWidth={1.75}
              />
              <span className="truncate">{connectionError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadAllData()}
              className="shrink-0 rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-medium text-amber-900 transition-colors hover:bg-amber-100/70"
            >
              重试
            </button>
          </div>
        )}

        {/* Mock-Mode Quick API Key Onboarding Strip (Hidden once any real LLM is bound) */}
        {!initialLoading &&
          settings &&
          activeTab !== "settings" &&
          !channels.some((ch) => ch.platform !== "simulator" && hasRealModelBinding(ch, settings)) && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-[#fafafa] px-5 py-2 text-xs text-zinc-700">
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
                <span className="truncate">
                  真实通道尚未绑定可用的非 Mock 模型，回复需人工确认。可先模拟来信。
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActiveTab("settings");
                  setPendingFocusApiKey(true);
                }}
                className="shrink-0 rounded-md bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-zinc-800"
              >
                配置大模型 API Key
              </button>
            </div>
          )}

        {/* Main View Area */}
        {initialLoading ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 bg-white">
            <Loader2
              className="h-4 w-4 animate-spin text-zinc-400"
              strokeWidth={1.75}
            />
            <p className="font-mono text-xs text-zinc-400">
              正在连接 EchoRelay 服务 ({getApiBaseUrl()})...
            </p>
          </div>
        ) : !settings && connectionError ? (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-2 bg-white px-6 text-center">
            <h2 className="text-base font-medium">工作台数据未加载</h2>
            <p className="text-sm text-neutral-500">请确认 EchoRelay 服务正在运行，连接恢复后点击上方「重试」。</p>
          </div>
        ) : (
          <>
            {/* P2-4: Keep WorkbenchView mounted across tab switches to preserve drafts & undo stacks */}
            <div
              className={
                activeTab === "workbench"
                  ? "flex min-h-0 flex-1 flex-col"
                  : "hidden"
              }
            >
              {inboxWeCom && <WeComContinuity surface="inbox" bridgeOnline={inboxWeCom.bridgeOnline}
                axHealth={inboxWeCom.axHealth} />}
              <WorkbenchView
                weComDiagnostics={inboxWeCom}
                onRefreshWeCom={refreshInboxWeCom}
                actions={actions}
                contacts={contacts}
                channels={channels}
                settings={settings}
                workItems={workDashboard?.items ?? []}
                onRefreshWorkDashboard={refreshWorkDashboard}
                l1BufferSeconds={settings?.l1BufferSeconds ?? 8}
                selectedActionId={selectedActionId}
                waitingForSimulation={Boolean(simulatedMessage)}
                fallbackActionId={filteredActions[0]?.id ?? null}
                nowMs={nowMs}
                onActionUpdated={upsertAction}
                onApprovedSuccess={() => void refreshFeedbackAndAudit()}
                onGoToContacts={() => setActiveTab("contacts")}
                onGoToSettingsModels={() => {
                  setPendingSettingsSubTab("models");
                  setPendingFocusApiKey(true);
                  setActiveTab("settings");
                }}
                onGoToSettingsChannels={() => {
                  setPendingSettingsSubTab("channels");
                  setActiveTab("settings");
                }}
                onGoToMemories={() => setActiveTab("memories")}
                onOpenSimulator={() => setSimulatorOpen(true)}
                onNotify={notify}
              />
            </div>

            {activeTab !== "workbench" && (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
                {/* Clean 52px Native Header */}
                <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b border-black/[0.06] bg-white px-8">
                  <div className="flex min-w-0 items-baseline gap-2.5">
                    <h1 className="truncate text-[15px] font-semibold tracking-tight text-neutral-950">
                      {secondaryHeaderMeta[activeTab].title}
                    </h1>
                    <span className="hidden truncate text-[12.5px] text-neutral-400 sm:inline">
                      {secondaryHeaderMeta[activeTab].subtitle}
                    </span>
                  </div>
                </header>

                <div className="flex-1 overflow-y-auto px-8 py-6">
                  <div className="mx-auto max-w-[820px]">
                    {activeTab === "contacts" && (
                      <ContactsView
                        contacts={contacts}
                        channels={channels}
                        settings={settings}
                        workItems={workDashboard?.items ?? []}
                        onContactUpdated={upsertContact}
                        onDraftCreated={handleDraftCreated}
                        onGoToSettingsChannels={() => {
                          setPendingSettingsSubTab("channels");
                          setActiveTab("settings");
                        }}
                        onNotify={notify}
                      />
                    )}

                    {activeTab === "memories" && (
                      <MemoriesView
                        memories={memories}
                        feedback={feedback}
                        suggestions={suggestions}
                        contacts={contacts}
                        workDashboard={workDashboard}
                        workDashboardLoading={workDashboardLoading}
                        workDashboardError={workDashboardError}
                        onWorkDashboardChanged={(next) => {
                          setWorkDashboard(next);
                          setWorkDashboardError(null);
                          setWorkDashboardLoading(false);
                        }}
                        onRefreshWorkDashboard={refreshWorkDashboard}
                        onMemoryCreated={upsertMemory}
                        onMemoryUpdated={upsertMemory}
                        onMemoryDeleted={(memId) =>
                          setMemories((prev) =>
                            prev.filter((m) => m.id !== memId),
                          )
                        }
                        onContactUpdated={upsertContact}
                        onSuggestionsUpdated={setSuggestions}
                        onNotify={notify}
                      />
                    )}

                    {activeTab === "settings" && (
                      <SettingsAuditView
                        channels={channels}
                        settings={settings}
                        auditLogs={auditLogs}
                        initialSubTab={pendingSettingsSubTab}
                        onInitialSubTabConsumed={() =>
                          setPendingSettingsSubTab(null)
                        }
                        autoRunReplay={pendingAutoRunReplay}
                        onAutoRunReplayConsumed={() =>
                          setPendingAutoRunReplay(false)
                        }
                        autoFocusApiKey={pendingFocusApiKey}
                        onAutoFocusApiKeyConsumed={() =>
                          setPendingFocusApiKey(false)
                        }
                        onSettingsUpdated={setSettings}
                        onChannelUpdated={upsertChannel}
                        onRefreshAuditLogs={refreshAuditLogs}
                        onArchiveImported={refreshContactsAndAudit}
                        onOpenQuickDraft={() => setQuickDraftOpen(true)}
                        onOpenSimulator={() => setSimulatorOpen(true)}
                        onNotify={notify}
                      />
                    )}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Simulator Slide-Over Drawer */}
      <SimulatorDrawer
        open={simulatorOpen}
        onClose={closeSimulator}
        channels={channels}
        contacts={contacts}
        settings={settings}
        onContactUpserted={upsertContact}
        onInjected={(summary, result) => {
          notify(summary, "info");
          if (result?.action) upsertAction(result.action);
          if (result && !result.skippedReason && !result.deduplicated && (result.queued || result.action)) {
            setSimulatedMessage({
              channelId: result.message.channelId,
              externalMsgId: result.message.externalMsgId,
            });
            closeSimulator();
            setQueueFilter("all_active");
            setActiveTab("workbench");
          }
        }}
        onOutboundSynced={(summary) => {
          notify(summary, "success");
          closeSimulator();
          setSimulatedMessage(null);
          const beforeRequest = actionsRef.current;
          void getActions()
            .then(({ actions: refreshed }) => replaceActions(refreshed, beforeRequest))
            .catch(() => {});
          void refreshFeedbackAndAudit();
          setActiveTab("workbench");
        }}
      />

      {/* Setup Wizard Modal */}
      <SetupWizardModal
        open={wizardOpen}
        onClose={closeWizard}
        settings={settings}
        channels={channels}
        onGoToSettings={(tab) => {
          setActiveTab("settings");
          setPendingSettingsSubTab(tab);
          setPendingFocusApiKey(tab === "models");
        }}
        onOpenQuickDraft={() => setQuickDraftOpen(true)}
        onOpenSimulator={() => setSimulatorOpen(true)}
        onRunReplayCalibration={() => {
          setActiveTab("settings");
          setPendingAutoRunReplay(true);
        }}
      />

      {/* Quick-Draft Stateless Clipboard Modal */}
      <QuickDraftModal
        open={quickDraftOpen}
        onClose={closeQuickDraft}
        contacts={contacts}
        channels={channels}
        settings={settings}
        clientOs={clientOs}
        onNotify={notify}
      />

      {/* Top-Right Compact Toasts (Never Blocking Bottom Composer) */}
      {toasts.length > 0 && (
        <div className="pointer-events-none fixed right-5 top-14 z-50 flex w-80 flex-col gap-1.5">
          {toasts.map((toast) => (
            <div
              key={toast.id}
              className="pointer-events-auto flex items-start gap-2.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-xs text-zinc-800 shadow-md"
            >
              <span
                className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${
                  toast.tone === "success"
                    ? "bg-emerald-500"
                    : toast.tone === "error"
                      ? "bg-red-500"
                      : "bg-zinc-400"
                }`}
              />
              <span className="flex-1 leading-relaxed">{toast.message}</span>
              <button
                type="button"
                onClick={() => dismissToast(toast.id)}
                className="text-zinc-400 transition-colors hover:text-zinc-700"
                aria-label="关闭通知"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
