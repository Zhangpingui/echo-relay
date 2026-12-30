"use client";

import React from "react";
import type {
  Channel,
  Contact,
  PendingAction,
  Platform,
  PresenceMode,
} from "@echo-relay/shared";
import {
  BookMarked,
  Compass,
  Inbox,
  Loader2,
  MessageSquare,
  RefreshCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Users,
} from "lucide-react";
import { getApiBaseUrl, type SseConnectionStatus } from "@/lib/api";
import {
  PRESENCE_MODE_LABELS,
  bufferCountdown,
  formatRelativeTime,
  isQueueOpenAction,
  needsSendVerification,
} from "@/lib/labels";

export type AppTab = "workbench" | "contacts" | "memories" | "settings";

export type QueueFilter =
  | "all_active"
  | "l3"
  | "l1_buffering"
  | "l2"
  | "processed";

export interface QueueCounts {
  allActive: number;
  l3: number;
  l1Buffering: number;
  l2: number;
  processed: number;
  unverified: number;
}

export interface SidebarProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  channels: Channel[];
  sseStatus: SseConnectionStatus;
  refreshing?: boolean;
  onRefresh: () => void;
  pendingBadgeCount: number;
  hasL3Pending: boolean;
  contactsCount: number;
  memoriesTotalCount: number;
  pendingSuggestionsCount: number;
  onlineChannelCount: number;
  queueFilter: QueueFilter;
  onQueueFilterChange: (filter: QueueFilter) => void;
  queueCounts: QueueCounts;
  filteredActions: PendingAction[];
  contactMap: Map<string, Contact>;
  selectedActionId: string | null;
  onSelectThread: (actionId: string) => void;
  nowMs: number;
  l1BufferSeconds: number;
  presenceMode: PresenceMode;
  presenceBusy: boolean;
  onChangePresenceMode: (mode: PresenceMode) => void;
  killSwitchEnabled: boolean;
  killSwitchBusy: boolean;
  onToggleKillSwitch: (nextEnabled: boolean) => void;
  hasDemoPendingActions?: boolean;
  onClearDemoActions?: () => void;
  onOpenQuickDraft?: () => void;
  quickDraftShortcut?: string;
  onOpenSimulator: () => void;
  onOpenWizard: () => void;
}

const PRESENCE_OPTIONS: ReadonlyArray<PresenceMode> = [
  "active",
  "away",
  "focus",
];

function resolveThreadDotClass(action: PendingAction): string {
  if (action.status === "sending") return "bg-sky-500 animate-pulse";
  if (!isQueueOpenAction(action.status)) {
    return action.status === "failed" ? "bg-rose-400" : "bg-neutral-300";
  }
  if (action.riskLevel === "L3") return "bg-rose-500";
  if (action.status === "buffering") return "bg-emerald-500";
  return "bg-amber-400";
}

const THREAD_PLATFORM_SHORT: Record<Platform, string> = {
  wecom: "企微",
  feishu: "飞书",
  qq: "QQ",
  wechat: "微信",
  simulator: "仿真",
};

export function Sidebar({
  activeTab,
  onSelectTab,
  channels,
  sseStatus,
  refreshing = false,
  onRefresh,
  pendingBadgeCount,
  hasL3Pending,
  contactsCount,
  memoriesTotalCount,
  pendingSuggestionsCount,
  onlineChannelCount,
  queueFilter,
  onQueueFilterChange,
  queueCounts,
  filteredActions,
  contactMap,
  selectedActionId,
  onSelectThread,
  nowMs,
  l1BufferSeconds,
  presenceMode,
  presenceBusy,
  onChangePresenceMode,
  killSwitchEnabled,
  killSwitchBusy,
  onToggleKillSwitch,
  hasDemoPendingActions = false,
  onClearDemoActions,
  onOpenQuickDraft,
  quickDraftShortcut = "⌘⇧K",
  onOpenSimulator,
  onOpenWizard,
}: SidebarProps) {
  const channelMap = React.useMemo(() => {
    const map = new Map<string, Channel>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);
  const sseMeta = (() => {
    switch (sseStatus) {
      case "connected":
        return { label: "已连接", dotClass: "bg-emerald-500" };
      case "connecting":
      case "reconnecting":
        return { label: "连接中", dotClass: "bg-amber-400 animate-pulse" };
      default:
        return { label: "已断开", dotClass: "bg-rose-500" };
    }
  })();

  const navItems: ReadonlyArray<{
    id: AppTab;
    label: string;
    Icon: typeof Inbox;
    count?: number;
    urgent?: boolean;
  }> = [
    {
      id: "workbench",
      label: "收件箱",
      Icon: Inbox,
      count: pendingBadgeCount > 0 ? pendingBadgeCount : undefined,
      urgent: hasL3Pending,
    },
    {
      id: "contacts",
      label: "联系人",
      Icon: Users,
      count: contactsCount > 0 ? contactsCount : undefined,
    },
    {
      id: "memories",
      label: "记忆库",
      Icon: BookMarked,
      count: pendingSuggestionsCount > 0 ? pendingSuggestionsCount : memoriesTotalCount > 0 ? memoriesTotalCount : undefined,
    },
    {
      id: "settings",
      label: "设置",
      Icon: Settings,
      count: onlineChannelCount > 0 ? onlineChannelCount : undefined,
    },
  ];

  const isProcessedView = queueFilter === "processed";

  return (
    <aside className="flex h-full w-[264px] shrink-0 select-none flex-col border-r border-black/[0.07] bg-[#f7f7f6]">
      {/* Calm macOS Window Header */}
      <div className="flex h-[52px] shrink-0 items-center justify-between px-4">
        <div className="flex items-center gap-2">
          <span className="text-[14.5px] font-semibold tracking-tight text-neutral-900">
            EchoRelay
          </span>
          <span
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] text-neutral-400"
            title={`实时事件流：${getApiBaseUrl()} (${sseMeta.label})`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${sseMeta.dotClass}`} />
          </span>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 transition-colors hover:bg-black/[0.05] hover:text-neutral-800"
          title="同步最新状态"
          aria-label="同步服务端状态"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-neutral-700" : ""}`}
            strokeWidth={1.75}
          />
        </button>
      </div>

      {/* Compact Quick-Draft Action */}
      {onOpenQuickDraft && (
        <div className="shrink-0 px-2.5 pb-2">
          <button
            type="button"
            onClick={onOpenQuickDraft}
            title={`快捷拟稿（${quickDraftShortcut}）：粘贴来信生成草稿并一键复制`}
            className="flex h-8 w-full items-center justify-between rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12.5px] font-medium text-neutral-800 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-black/[0.16] hover:text-neutral-950"
          >
            <span className="flex items-center gap-2">
              <Sparkles
                className="h-3.5 w-3.5 text-neutral-500"
                strokeWidth={1.75}
              />
              <span>快捷拟稿</span>
            </span>
            <kbd className="font-mono text-[10.5px] text-neutral-400">
              {quickDraftShortcut}
            </kbd>
          </button>
        </div>
      )}

      {/* Primary Nav (Airy, Low-Noise) */}
      <nav className="shrink-0 space-y-0.5 px-2.5 pb-3" aria-label="主导航">
        {navItems.map(({ id, label, Icon, count, urgent }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectTab(id)}
              className={`flex h-9 w-full items-center justify-between rounded-lg px-2.5 text-[13.5px] transition-colors ${
                active
                  ? "bg-black/[0.06] font-medium text-neutral-950"
                  : "text-neutral-600 hover:bg-black/[0.035] hover:text-neutral-900"
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon
                  className={`h-4 w-4 ${active ? "text-neutral-900" : "text-neutral-400"}`}
                  strokeWidth={1.75}
                />
                <span>{label}</span>
              </span>
              {count !== undefined && (
                <span
                  className={`font-mono text-[11.5px] tabular-nums ${
                    urgent
                      ? "font-medium text-rose-600"
                      : active
                        ? "text-neutral-700"
                        : "text-neutral-400"
                  }`}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Quiet Thread List */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-black/[0.06]">
        {/* Simple 2-way Segmented Filter + Urgent L3 Pill Only When Present */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-y-1 px-3 pb-2 pt-3">
          <div className="inline-flex items-center gap-1 rounded-lg bg-black/[0.045] p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => onQueueFilterChange("all_active")}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                !isProcessedView && queueFilter !== "l3"
                  ? "bg-white font-medium text-neutral-900 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                  : "text-neutral-500 hover:text-neutral-800"
              }`}
            >
              待处理{queueCounts.allActive > 0 ? ` ${queueCounts.allActive}` : ""}
            </button>
            <button
              type="button"
              onClick={() => onQueueFilterChange("processed")}
              className={`rounded-md px-2 py-0.5 transition-colors ${
                isProcessedView
                  ? "bg-white font-medium text-neutral-900 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                  : "text-neutral-500 hover:text-neutral-800"
              }`}
            >
              {queueCounts.unverified ? `历史 · 待核 ${queueCounts.unverified}` : "历史"}
            </button>
          </div>

          <div className="flex items-center gap-1">
            {hasDemoPendingActions && onClearDemoActions && (
              <button
                type="button"
                onClick={onClearDemoActions}
                title="清理内置模拟器的测试待办，只保留真实通道消息"
                className="rounded-md px-1.5 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-black/[0.05] hover:text-neutral-800"
              >
                清演示
              </button>
            )}
            {queueCounts.l3 > 0 && (
              <button
                type="button"
                onClick={() =>
                  onQueueFilterChange(queueFilter === "l3" ? "all_active" : "l3")
                }
                className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
                  queueFilter === "l3"
                    ? "bg-rose-600 text-white"
                    : "text-rose-600 hover:bg-rose-50"
                }`}
              >
                拦截 {queueCounts.l3}
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Threads */}
        <div className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
          {filteredActions.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
              <p className="text-[12.5px] text-neutral-400">
                {isProcessedView ? "暂无已处理记录" : "暂无待处理消息"}
              </p>
              {!isProcessedView && (
                <button
                  type="button"
                  onClick={() => onSelectTab("contacts")}
                  className="mt-2 text-[12px] font-medium text-neutral-600 underline underline-offset-4 transition-colors hover:text-neutral-950"
                >
                  前往联系人起草回复
                </button>
              )}
            </div>
          ) : (
            filteredActions.map((action) => {
              const contact = contactMap.get(action.contactId) ?? action.contact;
              const channel = channelMap.get(action.channelId) ?? action.channel;
              const platformShort = channel
                ? THREAD_PLATFORM_SHORT[channel.platform]
                : null;
              const isSelected =
                activeTab === "workbench" && selectedActionId === action.id;
              const { remainingSec, progressPct } = bufferCountdown(
                action,
                nowMs,
                l1BufferSeconds,
              );
              const dotClass = resolveThreadDotClass(action);

              return (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => onSelectThread(action.id)}
                  className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors ${
                    isSelected
                      ? "bg-white text-neutral-950 shadow-[0_1px_2px_rgba(0,0,0,0.05)] ring-1 ring-black/[0.06]"
                      : "text-neutral-700 hover:bg-black/[0.035]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`}
                      />
                      <span className="truncate text-[13px] font-medium text-neutral-900">
                        {contact?.displayName ?? "未知联系人"}
                      </span>
                      {platformShort && (
                        <span className="shrink-0 rounded bg-black/[0.045] px-1 py-px text-[10px] text-neutral-500">
                          {platformShort}
                        </span>
                      )}
                    </div>

                    <div className="shrink-0 font-mono text-[11px] tabular-nums">
                      {action.status === "buffering" ? (
                        remainingSec <= 0 ? (
                          <Loader2
                            className="h-3 w-3 animate-spin text-sky-600"
                            strokeWidth={2}
                          />
                        ) : (
                          <span className="font-medium text-emerald-600">
                            {Math.ceil(remainingSec)}s
                          </span>
                        )
                      ) : action.status === "sending" ? (
                        <Loader2
                          className="h-3 w-3 animate-spin text-sky-600"
                          strokeWidth={2}
                        />
                      ) : action.status === "failed" ? (
                        <span className="text-rose-600">{needsSendVerification(action) ? "待核对" : "失败"}</span>
                      ) : (
                        <span className="text-neutral-400">
                          {formatRelativeTime(action.updatedAt, nowMs)}
                        </span>
                      )}
                    </div>
                  </div>

                  <p className="mt-0.5 truncate pl-3.5 text-[12px] text-neutral-500">
                    {action.triggerSummary}
                  </p>

                  {action.status === "buffering" && (
                    <div className="ml-3.5 mt-1.5 h-[1.5px] w-[calc(100%-14px)] overflow-hidden rounded-full bg-emerald-200/70">
                      <div
                        className="h-full bg-emerald-500 transition-[width] duration-100 ease-linear"
                        style={{
                          width: remainingSec <= 0 ? "100%" : `${progressPct}%`,
                        }}
                      />
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Compact 2-Row Calm Footer */}
      <div className="shrink-0 space-y-2 border-t border-black/[0.06] p-3">
        {/* Presence Switcher */}
        <div
          role="radiogroup"
          aria-label="在位状态切换"
          className="grid grid-cols-3 gap-0.5 rounded-lg bg-black/[0.045] p-0.5"
        >
          {PRESENCE_OPTIONS.map((mode) => {
            const active = presenceMode === mode;
            const meta = PRESENCE_MODE_LABELS[mode];
            return (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={presenceBusy}
                onClick={() => onChangePresenceMode(mode)}
                title={`${meta.label}：${meta.desc}`}
                className={`flex h-7 items-center justify-center rounded-md text-[12px] transition-all disabled:opacity-50 ${
                  active
                    ? "bg-white font-medium text-neutral-950 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "text-neutral-500 hover:text-neutral-900"
                }`}
              >
                {meta.short}
              </button>
            );
          })}
        </div>

        {/* Utility row */}
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={onOpenWizard}
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-neutral-600 transition-colors hover:bg-black/[0.05] hover:text-neutral-950"
            title="打开快速向导"
          >
            <Compass className="h-3.5 w-3.5 text-neutral-400" strokeWidth={1.75} />
            <span>向导</span>
          </button>

          <button
            type="button"
            onClick={onOpenSimulator}
            title="用仿真通道练习审批，不向真实联系人发信"
            className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[12px] text-neutral-600 hover:bg-black/[0.05] hover:text-neutral-950"
          >
            <MessageSquare className="h-3.5 w-3.5 text-neutral-400" strokeWidth={1.75} />
            <span>模拟来信</span>
          </button>

          <button
            type="button"
            disabled={killSwitchBusy}
            onClick={() => onToggleKillSwitch(!killSwitchEnabled)}
            title={
              killSwitchEnabled
                ? "点击解除全局熔断（恢复白名单自动缓冲）"
                : "开启全局熔断（立即暂停全部自动外发）"
            }
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] font-medium transition-colors disabled:opacity-50 ${
              killSwitchEnabled
                ? "bg-rose-100 text-rose-700 hover:bg-rose-200/80"
                : "text-neutral-500 hover:bg-black/[0.05] hover:text-neutral-900"
            }`}
          >
            {killSwitchBusy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
            ) : killSwitchEnabled ? (
              <ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5 text-neutral-400" strokeWidth={1.75} />
            )}
            <span>{killSwitchEnabled ? "已熔断" : "熔断"}</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

export { Sidebar as TopBar };
