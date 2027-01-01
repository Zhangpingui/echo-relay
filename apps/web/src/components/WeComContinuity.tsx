"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AxContinuity, AxHealth, PendingAction } from "@echo-relay/shared";
import { getWeComLocalDiagnostics, type WeComLocalDiagnosticsResponse } from "@/lib/api";
import { axObservation, formatDateTime, isActiveAction, WECOM_SCROLL_HINT } from "@/lib/labels";
import { alertReviewTarget, WeComReviewAction } from "./WeComReview";

const observationChanged = "echorelay:wecom-observation";
// The browser can miss a transition while SSE is down. A reconnect is a
// reason to ask the bridge again, never a claim that its window is ready.
type WindowSignal = AxContinuity["phase"] | "reconnected" | null;
type WindowChange = { phase: WindowSignal; reason?: AxContinuity["reason"]; bindingsChanged?: true };
export type WeComWake = "observation" | "visible";

export function notifyWeComWindow(change: WindowSignal | WindowChange, target: EventTarget = window) {
  const detail = change && typeof change === "object" ? change : { phase: change };
  target.dispatchEvent(new CustomEvent(observationChanged, { detail }));
}

export function observeWeComWindow(
  refresh: (why: WeComWake) => void,
  surface: "diagnostics" | "contacts" | "picker",
  target: EventTarget = window,
  page: EventTarget & { readonly hidden: boolean } = document,
  invalidate?: (reason: "paused" | "blocked" | "bindings" | null) => void,
  onScrollBlock?: (blocked: boolean) => void,
) {
  let suspended = false;
  let observed = false;
  const visible = () => {
    if (page.hidden || suspended) return;
    // Retain an observation received while hidden until the first visible read.
    refresh(observed ? "observation" : "visible");
    observed = false;
  };
  const changed = (event: Event) => {
    const { phase, reason, bindingsChanged } = (event as CustomEvent<WindowChange>).detail;
    const scrollOnly = phase === "blocked" && reason === "not_at_bottom";
    onScrollBlock?.(scrollOnly);
    // Other conversations may still need a read even after the sidebar
    // returns. Invalidate old consent immediately, including in a hidden tab.
    suspended = surface !== "diagnostics" && !scrollOnly && phase !== "watching" && phase !== "review"
      && phase !== "recovering" && phase !== "reconnected";
    observed = !suspended;
    if (suspended) invalidate?.(phase === "paused" || phase === "blocked" ? phase : null);
    else {
      // A switch can replace every binding without changing phase or count.
      // Retire evidence even if this window won't be visible until later.
      if (bindingsChanged) invalidate?.("bindings");
      visible();
    }
  };
  target.addEventListener(observationChanged, changed);
  target.addEventListener("focus", visible);
  page.addEventListener("visibilitychange", visible);
  return () => {
    target.removeEventListener(observationChanged, changed);
    target.removeEventListener("focus", visible);
    page.removeEventListener("visibilitychange", visible);
  };
}

// The server checks the heartbeat and local bridge state without driving AX.
export function useWeComDiagnostics(enabled: boolean, selected?: PendingAction) {
  const action = enabled && selected?.channelId === "wecom-local" && isActiveAction(selected.status) ? selected : undefined;
  const actionId = action?.id;
  const updatedAt = action?.updatedAt;
  // Keep even a legacy response (no approvalCheck) private to the selection
  // that requested it. Returning to A via B needs a new check of A.
  const scope = useMemo(() => ({ enabled, actionId, updatedAt }), [enabled, actionId, updatedAt]);
  const [sample, setSample] = useState<{ scope: typeof scope; result: WeComLocalDiagnosticsResponse } | null>(null);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    if (!scope.enabled) return null;
    const request = ++sequence.current;
    setLoading(true);
    try {
      const result = await getWeComLocalDiagnostics(scope.actionId);
      if (sequence.current !== request) return null;
      setSample({ scope, result });
      return result;
    } catch {
      if (sequence.current === request) setSample(null);
      return null;
    } finally {
      if (sequence.current === request) setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    if (!enabled) {
      setSample(null);
      setLoading(false);
      return;
    }
    // A native window wake can deliver focus, visibility and an observation
    // together. Keep manual approval checks separate from these passive reads.
    let queued = false;
    const readVisible = () => {
      if (document.hidden || queued) return;
      queued = true;
      queueMicrotask(() => {
        if (queued && !document.hidden) void refresh();
        queued = false;
      });
    };
    readVisible();
    const timer = window.setInterval(readVisible, 30_000);
    const stop = observeWeComWindow(readVisible, "diagnostics");
    return () => {
      queued = false;
      sequence.current += 1;
      window.clearInterval(timer);
      stop();
    };
  }, [enabled, refresh]);

  return { diagnostics: sample?.scope === scope ? sample.result : null, loading, refresh };
}

const instructions: Record<AxContinuity["reason"], string> = {
  minimized: "还原企微窗口后再补读正文。",
  unavailable: "请打开企微，让消息列表保持可见。",
  user_draft: "请先在企微中处理未发送的草稿。",
  context_changed: "当前会话已变化，请在企微中核对。",
  observation_incomplete: "列表未读全，请检查目标会话。",
  window_gap: "请在企微中核对这段时间的聊天记录。",
  offscreen: "请将待补读会话滚回企微列表。",
  unverified_anchor: "请在企微中打开一个可核对的会话，保持输入框为空。",
  not_at_bottom: `${WECOM_SCROLL_HINT}。恢复可读后，系统会尝试补读。`,
  none: "",
};

export function WeComContinuity({
  bridgeOnline,
  axHealth,
  surface = "contacts",
  refreshing = false,
}: {
  bridgeOnline: boolean;
  axHealth: AxHealth | null;
  surface?: "contacts" | "inbox" | "settings";
  refreshing?: boolean;
}) {
  const state = bridgeOnline && axHealth?.ownerMode !== "conflict" ? axHealth?.continuity : null;
  const passive = state?.phase === "paused" && state.reason === "minimized" ? state.passiveVerifiedAt : null;
  const review = surface === "settings" && state && !refreshing ? alertReviewTarget(state) : null;
  const needsAttention =
    state && (state.phase !== "watching" || state.pendingHints || state.unresolved || state.offscreen);
  if (surface === "inbox" && !needsAttention) return null;
  const details = state && [
    passive ? `核验时间 ${formatDateTime(passive)}` : `可见会话 ${state.visible}`,
    `待核对提示 ${state.pendingHints}`,
    `列表外待补读 ${state.offscreen}`,
    `需人工核对 ${state.unresolved}`,
  ];
  const hint = state?.pendingHints ? "提示仅反映未读变化，无法据此确定消息条数。" : "";
  const guidance = passive
    ? "当前会话仅记录来信，留待审批，不会自动回复。其余会话等窗口恢复后补读。"
    : state && (instructions[state.reason] || (state.unresolved ? "请在企微中核对原文。" : ""));
  return (
    <div
      role="status"
      className={`flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[12px] leading-5 ${
        surface === "inbox" ? "shrink-0 border-b px-5 py-2" : "rounded-lg border px-3 py-2"
      } ${needsAttention ? "border-amber-200 bg-amber-50 text-amber-900" : "border-black/[0.06] bg-[#fafaf9] text-neutral-600"}`}
    >
      <span className="font-medium">
        {bridgeOnline ? "企微桥在线 · " : "企微"}
        {axObservation(bridgeOnline, axHealth)}
      </span>
      {details && <span className="tabular-nums">{details.join(" · ")}</span>}
      {surface === "settings" && state && !passive && (
        <span>
          最近核验正文 {state.lastVerifiedAt ? formatDateTime(state.lastVerifiedAt) : "暂无记录"}
          {state.since && state.phase !== "watching" && ` · 本次状态始于 ${formatDateTime(state.since)}`}
        </span>
      )}
      {(guidance || hint) && (
        <span>
          {guidance}
          {hint}
        </span>
      )}
      {review && <WeComReviewAction target={review} />}
    </div>
  );
}
