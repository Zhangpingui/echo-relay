"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AX_PREWRITE_HOLD } from "@echo-relay/shared";
import type {
  PendingAction,
  PolishPreset,
  TraySummary,
  TraySummaryItem,
} from "@echo-relay/shared";
import {
  AlertOctagon,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Loader2,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import {
  approveAction,
  cancelBufferAction,
  getAction,
  getTraySummary,
  getWeComLocalDiagnostics,
  initializeRuntimeApiConfig,
  polishAction,
  rejectAction,
  subscribeEvents,
} from "@/lib/api";
import {
  hideDesktopOverlay,
  listenForOverlayRefresh,
  openMainWorkbench,
  reportDesktopViewReady,
  setOverlayExpanded,
} from "@/lib/desktop-bridge";

import { actionOutcomeLabel, bufferCountdown, channelSendHold, isActiveAction, isWeComPrewriteHold, weComSendHold } from "@/lib/labels";
import { DraftConflict, hasDraftConflict, resolveDraftChoice } from "./DraftConflict";

const PLATFORM_META: Record<
  string,
  { label: string; dotClass: string }
> = {
  wecom: { label: "企业微信", dotClass: "bg-emerald-500" },
  feishu: { label: "飞书", dotClass: "bg-sky-500" },
  qq: { label: "QQ", dotClass: "bg-indigo-500" },
  wechat: { label: "微信", dotClass: "bg-green-500" },
  simulator: { label: "仿真", dotClass: "bg-neutral-400" },
};

const QUICK_POLISH: ReadonlyArray<{
  preset: Exclude<PolishPreset, "custom">;
  label: string;
}> = [
  { preset: "polite", label: "委婉" },
  { preset: "concise", label: "简短" },
  { preset: "decline", label: "婉拒" },
];

const prewriteNotice = "未发送，草稿已保留。请在工作台核对企微原会话后重新确认。";
const isPrewriteLabel = (label: string) => label === AX_PREWRITE_HOLD.message || label === AX_PREWRITE_HOLD.code;

// The tray has labels only. Always recheck the full action before approving
// even when a stale or redacted summary was missing the marker.
function trayPrewriteHold(item: TraySummaryItem) {
  return item.platform === "wecom" && item.status === "pending" &&
    item.policyHitLabels.some(isPrewriteLabel);
}

export function overlayCanApprove(item: TraySummaryItem, now: number) {
  return !item.redacted && item.riskLevel !== "L3" && !trayPrewriteHold(item) && (
    item.status === "pending" ||
    bufferCountdown(item, now).remainingSec > 0
  );
}

// The tray summary gives only the platform. Use the fetched action to keep
// the native guard specific to the local bridge, including on keyboard submit.
export async function overlaySendHold(action: PendingAction, item?: TraySummaryItem) {
  if (isWeComPrewriteHold(action)) return prewriteNotice;
  if (item && (item.actionId !== action.id || item.contactId !== action.contactId ||
      item.updatedAt !== action.updatedAt || item.selectedDraft !== action.selectedDraft ||
      item.status !== action.status || item.riskLevel !== action.riskLevel)) {
    return "待办已变化，请重新核对最新草稿。";
  }
  const hold = action.channel ? channelSendHold(action.channel) : null;
  if (hold || action.channelId !== "wecom-local") return hold;
  return weComSendHold(await getWeComLocalDiagnostics(action.id).catch(() => null), action);
}

export function OverlayView() {
  const [summary, setSummary] = useState<TraySummary | null>(null);
  const [expanded, setExpanded] = useState<boolean>(false);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [draftsById, setDraftsById] = useState<Record<string, { text: string; sourceDraft: string; tag: string }>>({});
  const [polishingId, setPolishingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [flashMsg, setFlashMsg] = useState<{ text: string; tone: "ok" | "err" } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const mountedRef = useRef(true);
  const requestSequence = useRef(0);
  const visibleAction = useRef<TraySummaryItem | null>(null);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;

  const showFlash = useCallback((text: string, tone: "ok" | "err" = "ok") => {
    setFlashMsg({ text, tone });
    setTimeout(() => {
      if (mountedRef.current) setFlashMsg(null);
    }, 1500);
  }, []);

  const refreshSummary = useCallback(async (wantDrafts?: boolean) => {
    const sequence = ++requestSequence.current;
    try {
      const includeDrafts = wantDrafts ?? expandedRef.current;
      const data = await getTraySummary({ limit: 15, includeDrafts });
      if (!mountedRef.current || sequence !== requestSequence.current) return;
      setNowMs(Date.now());
      setSummary(data);
      // Reordering the queue must not change the recipient being edited.
      const sameItem = includeDrafts
        ? data.items.findIndex((item) => item.actionId === visibleAction.current?.actionId)
        : -1;
      setActiveIndex((idx) =>
        sameItem >= 0 ? sameItem : data.items.length === 0 ? 0 : Math.min(idx, data.items.length - 1),
      );

      // Auto-collapse when queue empties
      if (data.totalActiveCount === 0 && expandedRef.current) {
        setExpanded(false);
        void setOverlayExpanded(false, 64);
        if (!data.desktopOverlayPinIdle) {
          setTimeout(() => {
            if (mountedRef.current && !expandedRef.current && sequence === requestSequence.current) {
              void hideDesktopOverlay();
            }
          }, 900);
        }
      }
    } catch {
      // Transient backend reconnect handled via SSE reconnect
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    // Allow transparent Tauri overlay background
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";

    const params = new URLSearchParams(window.location.search);
    if (params.get("mode") === "card" || params.get("expanded") === "1") {
      setExpanded(true);
      expandedRef.current = true;
    }

    let unsubscribe = () => {};
    let stopListening = () => {};
    let cancelled = false;
    void initializeRuntimeApiConfig().then(() => {
      if (cancelled || !mountedRef.current) return;
      const sync = () => {
        setNowMs(Date.now());
        void refreshSummary(expandedRef.current);
      };
      stopListening = listenForOverlayRefresh(sync);
      sync();
      unsubscribe = subscribeEvents({
        onStatusChange: (status) => {
          if (status === "connected") sync();
        },
        onEvent: (ev) => {
          if (
            ev.type === "action.created" ||
            ev.type === "action.updated" ||
            ev.type === "settings.updated" ||
            ev.type === "kill_switch.updated"
          ) {
            void refreshSummary(expandedRef.current);
          }
        },
      });
    });

    const onExpandEvent = (e: Event) => {
      const detail = (e as CustomEvent<{ expanded?: boolean }>).detail;
      const next = Boolean(detail?.expanded);
      setExpanded(next);
      expandedRef.current = next;
      void setOverlayExpanded(next, next ? 460 : 64);
      void refreshSummary(next);
    };
    window.addEventListener("echorelay:overlay-mode", onExpandEvent);

    const tick = () => setNowMs(Date.now());
    const timer = setInterval(tick, 500);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      stopListening();
      unsubscribe();
      window.removeEventListener("echorelay:overlay-mode", onExpandEvent);
      clearInterval(timer);
    };
  }, [refreshSummary]);

  useEffect(() => {
    if (summary) reportDesktopViewReady(summary.totalActiveCount);
  }, [summary]);

  const items = summary?.items ?? [];
  const currentItem: TraySummaryItem | null = items[activeIndex] ?? items[0] ?? null;
  const prewriteHold = currentItem && !currentItem.redacted && trayPrewriteHold(currentItem);
  const firstRisk = currentItem?.policyHitLabels.find((label) => !isPrewriteLabel(label));
  visibleAction.current = currentItem;
  const local = currentItem && !currentItem.redacted ? draftsById[currentItem.actionId] : undefined;
  const conflict = currentItem && local && hasDraftConflict(currentItem.selectedDraft, local);
  const working = busyId !== null || polishingId !== null;
  const canApprove = currentItem && !working && !conflict && overlayCanApprove(currentItem, nowMs) &&
    Boolean((local?.text ?? currentItem.selectedDraft).trim());

  const toggleExpand = useCallback(
    async (next: boolean) => {
      setExpanded(next);
      expandedRef.current = next;
      await setOverlayExpanded(next, next ? 460 : 64);
      await refreshSummary(next);
    },
    [refreshSummary],
  );

  const handlePolish = useCallback(
    async (item: TraySummaryItem, preset: Exclude<PolishPreset, "custom">) => {
      if (item.status !== "pending" || item.redacted || item.riskLevel === "L3" || trayPrewriteHold(item)) return;
      const edit = draftsById[item.actionId];
      if (hasDraftConflict(item.selectedDraft, edit)) return;
      const text = (edit?.text ?? item.selectedDraft).trim();
      if (!text) return;
      setPolishingId(item.actionId);
      try {
        const res = await polishAction(item.actionId, {
          preset,
          currentText: text,
          expectedUpdatedAt: item.updatedAt,
        });
        setDraftsById((prev) => ({
          ...prev,
          [item.actionId]: { text: res.polishedText, sourceDraft: res.polishedText, tag: preset },
        }));
      } catch (err) {
        showFlash(err instanceof Error ? err.message : "润色失败", "err");
      } finally {
        await refreshSummary();
        setPolishingId(null);
      }
    },
    [draftsById, refreshSummary, showFlash],
  );

  const handleApproveL1OrL2 = useCallback(
    async (item: TraySummaryItem) => {
      // SEC-501: Overlay NEVER approves L3 directly
      if (item.riskLevel === "L3" || trayPrewriteHold(item)) {
        await openMainWorkbench(item.actionId);
        return;
      }
      if (!overlayCanApprove(item, Date.now())) return;
      const edit = draftsById[item.actionId];
      if (hasDraftConflict(item.selectedDraft, edit)) return;
      const finalText = (edit?.text ?? item.selectedDraft).trim();
      if (!finalText) {
        showFlash("回复内容不能为空", "err");
        return;
      }
      setBusyId(item.actionId);
      try {
        if (item.platform === "wecom" || item.platform === "wechat") {
          const { action } = await getAction(item.actionId);
          const hold = await overlaySendHold(action, item);
          const shown = visibleAction.current;
          if (hold || !isActiveAction(action.status) || action.riskLevel === "L3" ||
              !mountedRef.current || !expandedRef.current || shown?.actionId !== item.actionId ||
              shown.updatedAt !== item.updatedAt || !overlayCanApprove(shown, Date.now())) {
            showFlash(hold || "待办已变化，请在工作台复核。", "err");
            await refreshSummary(true);
            return;
          }
        }
        const res = await approveAction(item.actionId, {
          finalText,
          expectedUpdatedAt: item.updatedAt,
          polishTag: edit?.tag,
        });
        if (!res.ok || res.action.status !== "approved") {
          showFlash(res.errorMessage || actionOutcomeLabel(res.action), "err");
        } else {
          showFlash(actionOutcomeLabel(res.action), "ok");
        }
        await refreshSummary(true);
      } catch (err) {
        showFlash(err instanceof Error ? err.message : "未确认发送结果，请核对原会话。", "err");
        await refreshSummary(true);
      } finally {
        setBusyId(null);
      }
    },
    [draftsById, refreshSummary, showFlash],
  );

  const handleCancelBuffer = useCallback(
    async (item: TraySummaryItem) => {
      setBusyId(item.actionId);
      try {
        await cancelBufferAction(item.actionId);
        showFlash("已拦下，转为人工草稿", "ok");
        await refreshSummary(true);
      } catch (err) {
        showFlash(err instanceof Error ? err.message : "撤回失败", "err");
        await refreshSummary(true);
      } finally {
        setBusyId(null);
      }
    },
    [refreshSummary, showFlash],
  );

  const handleReject = useCallback(
    async (item: TraySummaryItem) => {
      setBusyId(item.actionId);
      try {
        await rejectAction(item.actionId, { reason: "桌面浮窗快捷忽略" });
        showFlash("已忽略", "ok");
        await refreshSummary(true);
      } catch (err) {
        showFlash(err instanceof Error ? err.message : "忽略失败", "err");
        await refreshSummary(true);
      } finally {
        setBusyId(null);
      }
    },
    [refreshSummary, showFlash],
  );

  // Keyboard shortcuts (Esc collapse, Cmd/Ctrl+Enter approve L2, [ / ] switch)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (expandedRef.current) {
          void toggleExpand(false);
        } else {
          void hideDesktopOverlay();
        }
        return;
      }
      if (!expandedRef.current || !currentItem) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.isComposing && !e.repeat) {
        if (canApprove) {
          e.preventDefault();
          void handleApproveL1OrL2(currentItem);
        }
        return;
      }
      if (
        document.activeElement?.tagName !== "TEXTAREA" &&
        document.activeElement?.tagName !== "INPUT"
      ) {
        if (e.key === "[" && items.length > 1) {
          setActiveIndex((i) => (i - 1 + items.length) % items.length);
        } else if (e.key === "]" && items.length > 1) {
          setActiveIndex((i) => (i + 1) % items.length);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canApprove, currentItem, handleApproveL1OrL2, items.length, toggleExpand]);

  const l1RemainingSec = currentItem?.status === "buffering"
    ? Math.ceil(bufferCountdown(currentItem, nowMs).remainingSec)
    : null;

  const platformMeta =
    PLATFORM_META[currentItem?.platform ?? "wecom"] ?? PLATFORM_META.simulator;

  // Collapsed Pill View (356×62)
  if (!expanded) {
    const total = summary?.totalActiveCount ?? 0;
    const hasL3 = (summary?.l3PendingCount ?? 0) > 0;
    const privacyMode = summary?.desktopPrivacyMode ?? "sender_only";

    let pillLine = "EchoRelay · 暂无待办";
    if (total > 0 && currentItem) {
      if (privacyMode === "count_only") {
        pillLine = `收到 ${total} 条待确认消息（点击展开）`;
      } else if (privacyMode === "sender_only") {
        pillLine = `${currentItem.contactName} · ${platformMeta.label}发来新消息`;
      } else {
        pillLine = currentItem.incomingSnippet
          ? `${currentItem.contactName}：${currentItem.incomingSnippet}`
          : `${currentItem.contactName} · ${platformMeta.label}发来新消息`;
      }
    }

    return (
      <div className="flex h-screen w-full items-start justify-end p-1.5 select-none">
        <button
          type="button"
          onClick={() => {
            if (total > 0) {
              void toggleExpand(true);
            } else {
              void openMainWorkbench();
            }
          }}
          className="group flex w-full max-w-[344px] items-center justify-between gap-2.5 rounded-full border border-neutral-200 bg-white px-3 py-2 text-left shadow-[0_10px_28px_rgba(15,23,42,0.16)] transition hover:border-neutral-300"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white ${
                hasL3
                  ? "bg-rose-600"
                  : total > 0
                    ? "bg-neutral-900"
                    : "bg-neutral-400"
              }`}
            >
              {total > 99 ? "99" : total}
            </span>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                total > 0 ? platformMeta.dotClass : "bg-neutral-300"
              }`}
            />
            <span className="truncate text-[12.5px] font-medium text-neutral-900">
              {pillLine}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {total > 0 && currentItem && (
              <span
                className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                  currentItem.riskLevel === "L3"
                    ? "bg-rose-50 text-rose-700"
                    : currentItem.status === "buffering"
                      ? "bg-emerald-50 text-emerald-700"
                      : "bg-amber-50 text-amber-800"
                }`}
              >
                {currentItem.riskLevel === "L3"
                  ? "L3 高危"
                  : currentItem.status === "buffering"
                    ? `L1 ${l1RemainingSec ?? 0}s`
                    : "待确认"}
              </span>
            )}
            <ArrowUpRight className="h-3.5 w-3.5 text-neutral-400 transition group-hover:text-neutral-700" />
          </div>
        </button>
      </div>
    );
  }

  // Expanded Mini Quick-Approval Card (356×460)
  return (
    <div className="flex h-screen w-full items-start justify-end p-1.5">
      <div className="flex max-h-full w-full max-w-[344px] flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-[0_16px_40px_rgba(15,23,42,0.22)]">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-neutral-100 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${platformMeta.dotClass}`} />
            <span className="truncate text-[13px] font-semibold text-neutral-950">
              {currentItem ? currentItem.contactName : "EchoRelay"}
            </span>
            {currentItem && (
              <span className="shrink-0 text-[11px] text-neutral-400">
                {platformMeta.label}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {items.length > 1 && (
              <div className="mr-1 flex items-center gap-0.5 rounded-md bg-neutral-100 px-1 py-0.5 text-[11px] text-neutral-600">
                <button
                  type="button"
                  aria-label="上一条"
                  onClick={() =>
                    setActiveIndex((i) => (i - 1 + items.length) % items.length)
                  }
                  className="rounded p-0.5 hover:bg-white"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <span className="px-1 font-mono text-[10.5px]">
                  {activeIndex + 1}/{items.length}
                </span>
                <button
                  type="button"
                  aria-label="下一条"
                  onClick={() => setActiveIndex((i) => (i + 1) % items.length)}
                  className="rounded p-0.5 hover:bg-white"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}
            <button
              type="button"
              title="收起为悬浮图标 (Esc)"
              onClick={() => void toggleExpand(false)}
              className="rounded-md p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Flash banner */}
        {flashMsg && (
          <div
            className={`flex items-center gap-1.5 px-3.5 py-1.5 text-[11.5px] font-medium ${
              flashMsg.tone === "ok"
                ? "bg-emerald-50 text-emerald-700"
                : "bg-rose-50 text-rose-700"
            }`}
          >
            {flashMsg.tone === "ok" ? <Check className="h-3.5 w-3.5" /> : <AlertOctagon className="h-3.5 w-3.5" />}
            <span>{flashMsg.text}</span>
          </div>
        )}

        {/* Body */}
        {!currentItem ? (
          <div className="flex flex-col items-center justify-center px-5 py-8 text-center">
            <p className="text-[13px] font-medium text-neutral-800">
              全部待办已处理完毕
            </p>
            <p className="mt-1 text-[11.5px] text-neutral-400">
              新消息到达时会自动弹出提醒
            </p>
            <button
              type="button"
              onClick={() => void openMainWorkbench()}
              className="mt-3 rounded-lg border border-neutral-200 px-3 py-1.5 text-[12px] font-medium text-neutral-700 hover:bg-neutral-50"
            >
              打开主工作台
            </button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
            {/* L1 countdown bar */}
            {currentItem.status === "buffering" && (
              <div className="flex items-center justify-between rounded-lg bg-emerald-50 px-2.5 py-1.5 text-[11.5px] text-emerald-800">
                <span className="font-medium">
                  {l1RemainingSec ? `L1 · ${l1RemainingSec}s 后自动发出` : "正在核对发送状态…"}
                </span>
                <button
                  type="button"
                  disabled={working || !l1RemainingSec}
                  onClick={() => void handleCancelBuffer(currentItem)}
                  className="font-semibold text-rose-700 underline underline-offset-2 hover:text-rose-800"
                >
                  拦下
                </button>
              </div>
            )}

            {/* L3 hard block warning (SEC-501) */}
            {currentItem.riskLevel === "L3" && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11.5px] text-rose-800">
                <div className="flex items-center gap-1.5 font-semibold">
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                  <span>L3 高危拦截 · 禁止小窗直接发送</span>
                </div>
                {firstRisk && (
                  <p className="mt-1 line-clamp-2 text-[11px] text-rose-700">
                    {firstRisk}
                  </p>
                )}
                {local?.text && (
                  <div className="mt-1">
                    <p>本次改稿尚未发送，请在工作台核对后再使用。</p>
                    <p className="select-text whitespace-pre-wrap break-words text-neutral-800">{local.text}</p>
                  </div>
                )}
              </div>
            )}

            {prewriteHold && (
              <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11.5px] text-amber-900">
                {prewriteNotice}
                {currentItem.riskLevel !== "L3" && local?.text && (
                  <p className="mt-1 select-text whitespace-pre-wrap break-words text-neutral-800">
                    小窗改稿供核对 · {local.text}
                  </p>
                )}
              </div>
            )}
            {/* L2 pending reason chip so owner knows why manual approval is requested */}
            {currentItem.riskLevel === "L2" && currentItem.status === "pending" && firstRisk && (
              <div className="rounded-lg border border-amber-200/90 bg-amber-50 px-2.5 py-1.5 text-[11px] leading-snug text-amber-900">
                <span className="font-semibold">需人工确认：</span>
                <span>{firstRisk}</span>
              </div>
            )}

            {/* Incoming snippet */}
            <div className="rounded-lg border border-neutral-200/80 bg-neutral-50 px-2.5 py-2 text-[12px] leading-relaxed text-neutral-700">
              <div className="mb-0.5 text-[10.5px] font-medium text-neutral-400">
                对方原话
              </div>
              <p className="line-clamp-3 break-words">
                {currentItem.incomingSnippet || "（无正文摘要）"}
              </p>
            </div>

            {/* Draft editor (only editable on L1/L2) */}
            {currentItem.riskLevel !== "L3" && !prewriteHold && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px] text-neutral-400">
                  <span>{currentItem.status === "buffering" ? "点击「拦下」后可修改草稿" : "AI 拟稿（可直接修改）"}</span>
                  {currentItem.disclosureTag && (
                    <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                      自动带 {currentItem.disclosureTag}
                    </span>
                  )}
                </div>
                {conflict && !working && (
                  <DraftConflict latest={currentItem.selectedDraft} onChoose={(choice) => {
                    setDraftsById((prev) =>
                      resolveDraftChoice(prev, currentItem.actionId, currentItem.selectedDraft, choice));
                  }} />
                )}
                <textarea
                  rows={3}
                  readOnly={currentItem.status !== "pending" || working || !!conflict || currentItem.redacted}
                  value={local?.text ?? currentItem.selectedDraft}
                  onChange={(e) => {
                    const text = e.currentTarget.value;
                    setDraftsById((prev) => ({
                      ...prev,
                      [currentItem.actionId]: { text, sourceDraft: currentItem.selectedDraft, tag: "manual_edit" },
                    }));
                  }}
                  className="w-full resize-none rounded-lg border border-neutral-200 bg-white px-2.5 py-2 text-[12.5px] leading-relaxed text-neutral-900 outline-none focus:border-neutral-400"
                />
                <div className="flex items-center gap-1.5">
                  <Sparkles className="h-3 w-3 text-neutral-400" />
                  {QUICK_POLISH.map((p) => (
                    <button
                      key={p.preset}
                      type="button"
                      disabled={working || !!conflict || currentItem.status !== "pending" || currentItem.redacted}
                      onClick={() => void handlePolish(currentItem, p.preset)}
                      className="rounded-full border border-neutral-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-neutral-600 hover:border-neutral-300 hover:bg-neutral-50 disabled:opacity-50"
                    >
                      {polishingId === currentItem.actionId ? "..." : p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer actions */}
        {currentItem && (
          <div className="flex items-center justify-between gap-2 border-t border-neutral-100 bg-neutral-50/80 px-3.5 py-2.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={working || currentItem.redacted || (currentItem.status === "buffering" && !l1RemainingSec)}
                onClick={() => void handleReject(currentItem)}
                className="rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-neutral-600 hover:bg-neutral-50 disabled:opacity-50"
              >
                忽略
              </button>
              <button
                type="button"
                onClick={() => void openMainWorkbench(currentItem.actionId)}
                className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-neutral-600 hover:bg-neutral-50"
              >
                <span>完整页</span>
                <ExternalLink className="h-3 w-3" />
              </button>
            </div>

            {currentItem.riskLevel === "L3" || prewriteHold ? (
              <button
                type="button"
                data-testid={currentItem.riskLevel === "L3" ? "overlay-l3-open-main" : "overlay-prewrite-open-main"}
                onClick={() => void openMainWorkbench(currentItem.actionId)}
                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-rose-700"
              >
                <AlertOctagon className="h-3.5 w-3.5" />
                <span>去工作台复核</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="overlay-approve-btn"
                disabled={!canApprove}
                onClick={(event) => {
                  if (event.detail > 1 && currentItem.platform === "wecom") return;
                  void handleApproveL1OrL2(currentItem);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-1.5 text-[11.5px] font-semibold text-white hover:bg-neutral-800 disabled:opacity-50"
              >
                {busyId === currentItem.actionId && (
                  <Loader2 className="h-3 w-3 animate-spin" />
                )}
                <span>
                  {currentItem.platform === "simulator" ? "模拟发送" : currentItem.status === "buffering" ? "立即发送" : "确认发送"}
                </span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
