"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatReplyWithDisclosure,
  type Channel,
  type Contact,
  type PendingAction,
  type PolishPreset,
  type SystemSettings,
  type WorkItem,
} from "@echo-relay/shared";
import {
  AlertOctagon,
  ArrowRight,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Inbox,
  KeyRound,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Undo2,
  Wand2,
} from "lucide-react";
import {
  approveAction,
  cancelBufferAction,
  getAction,
  polishAction,
  promoteWorkStatement,
  refreshWorkForAction,
  rejectAction,
} from "@/lib/api";
import {
  ACTION_STATUS_META,
  MSG_TYPE_LABELS,
  POLICY_HIT_LABELS,
  RELATION_LABELS,
  formatTime,
  isActiveAction,
} from "@/lib/labels";

interface WorkbenchViewProps {
  actions: PendingAction[];
  contacts: Contact[];
  channels: Channel[];
  settings: SystemSettings | null;
  workItems?: WorkItem[];
  onRefreshWorkDashboard?: () => Promise<void>;
  l1BufferSeconds: number;
  selectedActionId: string | null;
  fallbackActionId: string | null;
  nowMs: number;
  onActionUpdated: (action: PendingAction) => void;
  onApprovedSuccess: () => void;
  onGoToContacts?: () => void;
  onGoToSettingsModels?: () => void;
  onGoToSettingsChannels?: () => void;
  onGoToMemories?: () => void;
  onOpenSimulator: () => void;
  onNotify: (message: string, tone?: "success" | "error" | "info") => void;
}

interface DraftSnapshot {
  text: string;
  lastPolishTag?: string;
  lastInstruction?: string;
}

interface ActionEditorState {
  text: string;
  undoStack: DraftSnapshot[];
  activeCandidateIdx: number | null;
  lastPolishTag?: string;
  lastInstruction?: string;
  lastPolishNote?: string;
  userEdited: boolean;
}

const POLISH_BUTTONS: ReadonlyArray<{
  preset: Exclude<PolishPreset, "custom">;
  label: string;
}> = [
  { preset: "polite", label: "委婉" },
  { preset: "concise", label: "简短" },
  { preset: "formal", label: "正式" },
  { preset: "decline", label: "婉拒" },
];

export function WorkbenchView({
  actions,
  contacts,
  channels,
  settings,
  workItems = [],
  onRefreshWorkDashboard,
  l1BufferSeconds,
  selectedActionId,
  fallbackActionId,
  nowMs,
  onActionUpdated,
  onApprovedSuccess,
  onGoToContacts,
  onGoToSettingsModels,
  onGoToSettingsChannels,
  onGoToMemories,
  onOpenSimulator,
  onNotify,
}: WorkbenchViewProps) {
  const [editorMap, setEditorMap] = useState<Record<string, ActionEditorState>>(
    {},
  );
  const [refreshingWorkActionId, setRefreshingWorkActionId] = useState<string | null>(null);
  const [promotePrompt, setPromotePrompt] = useState<{
    actionId: string;
    candidates: Array<{ id: string; name: string }>;
    selectedWorkItemId: string;
    text: string;
  } | null>(null);
  const [promotingWork, setPromotingWork] = useState<boolean>(false);
  const [customInstructionByActionId, setCustomInstructionByActionId] =
    useState<Record<string, string>>({});

  // Single calm DeepSeek-style collapsible reasoning/evidence inspector
  const [reasoningOpen, setReasoningOpen] = useState<boolean>(false);
  const [l3ConfirmedMap, setL3ConfirmedMap] = useState<Record<string, boolean>>(
    {},
  );

  const [polishingByActionId, setPolishingByActionId] = useState<
    Record<string, PolishPreset | undefined>
  >({});
  const [submittingSendId, setSubmittingSendId] = useState<string | null>(null);
  const [submittingRejectId, setSubmittingRejectId] = useState<string | null>(
    null,
  );
  const [cancellingBufferId, setCancellingBufferId] = useState<string | null>(
    null,
  );

  const autoCancelPromisesRef = useRef<Map<string, Promise<boolean>>>(
    new Map(),
  );
  const fallbackPollTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  const fallbackPollAttemptsRef = useRef<Map<string, number>>(new Map());
  const threadBottomRef = useRef<HTMLDivElement | null>(null);

  const contactMap = useMemo(() => {
    const map = new Map<string, Contact>();
    for (const c of contacts) map.set(c.id, c);
    return map;
  }, [contacts]);

  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);

  useEffect(() => {
    const expiredBufferingIds = new Set<string>();
    for (const a of actions) {
      if (a.status === "buffering" && a.bufferSendAt) {
        const targetMs = Date.parse(a.bufferSendAt);
        if (!Number.isNaN(targetMs) && targetMs <= nowMs) {
          expiredBufferingIds.add(a.id);
        }
      }
    }

    for (const [id, timer] of fallbackPollTimersRef.current.entries()) {
      if (!expiredBufferingIds.has(id)) {
        clearTimeout(timer);
        fallbackPollTimersRef.current.delete(id);
        fallbackPollAttemptsRef.current.delete(id);
      }
    }

    for (const id of expiredBufferingIds) {
      if (fallbackPollTimersRef.current.has(id)) continue;
      const attempts = fallbackPollAttemptsRef.current.get(id) ?? 0;
      if (attempts >= 5) continue;

      const timer = setTimeout(() => {
        fallbackPollTimersRef.current.delete(id);
        fallbackPollAttemptsRef.current.set(id, attempts + 1);
        void getAction(id)
          .then(({ action: fresh }) => onActionUpdated(fresh))
          .catch(() => {});
      }, 1500);
      fallbackPollTimersRef.current.set(id, timer);
    }
  }, [actions, nowMs, onActionUpdated]);

  useEffect(() => {
    const timers = fallbackPollTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const selectedAction = useMemo(() => {
    if (selectedActionId) {
      const exact = actions.find((a) => a.id === selectedActionId);
      if (exact) return exact;
    }
    if (fallbackActionId) {
      const fallback = actions.find((a) => a.id === fallbackActionId);
      if (fallback) return fallback;
    }
    return null;
  }, [actions, fallbackActionId, selectedActionId]);

  // Expand reasoning automatically ONLY for L3 / failed & auto-scroll to newest message like native IM
  useEffect(() => {
    setPromotePrompt((curr) => (curr && curr.actionId === selectedAction?.id ? curr : null));
    if (selectedAction) {
      setReasoningOpen(
        selectedAction.riskLevel === "L3" || selectedAction.status === "failed",
      );
      requestAnimationFrame(() => {
        threadBottomRef.current?.scrollIntoView({ behavior: "instant", block: "end" });
      });
    }
  }, [selectedAction?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const getEditorState = (action: PendingAction): ActionEditorState => {
    const existing = editorMap[action.id];
    if (existing) return existing;
    const candidateIdx = action.draftCandidates.findIndex(
      (c) => c === action.selectedDraft,
    );
    return {
      text: action.selectedDraft || action.draftCandidates[0] || "",
      undoStack: [],
      activeCandidateIdx:
        candidateIdx >= 0
          ? candidateIdx
          : action.draftCandidates.length > 0
            ? 0
            : null,
      userEdited: false,
    };
  };

  const updateEditorState = (
    action: PendingAction,
    updater: (prev: ActionEditorState) => ActionEditorState,
  ) => {
    setEditorMap((prev) => {
      const current = prev[action.id] ?? getEditorState(action);
      return {
        ...prev,
        [action.id]: updater(current),
      };
    });
  };

  const computeBufferRemaining = (action: PendingAction) => {
    if (action.status !== "buffering" || !action.bufferSendAt) {
      return { remainingSec: 0, progressPct: 0 };
    }
    const targetMs = Date.parse(action.bufferSendAt);
    const remainingMs = Math.max(0, targetMs - nowMs);
    const remainingSec = remainingMs / 1000;
    const totalSec = Math.max(1, l1BufferSeconds || 8);
    const progressPct = Math.min(
      100,
      Math.max(0, (remainingSec / totalSec) * 100),
    );
    return { remainingSec, progressPct };
  };

  const ensureBufferCancelled = useCallback(
    async (action: PendingAction, notifyText: string): Promise<boolean> => {
      if (action.status !== "buffering") return true;
      const existingPromise = autoCancelPromisesRef.current.get(action.id);
      if (existingPromise) return existingPromise;

      const promise = (async () => {
        setCancellingBufferId(action.id);
        try {
          const { action: updated } = await cancelBufferAction(action.id);
          onActionUpdated(updated);
          onNotify(notifyText, "info");
          return true;
        } catch (err) {
          try {
            const { action: latest } = await getAction(action.id);
            onActionUpdated(latest);
            if (latest.status === "pending") return true;
          } catch {
            // ignore
          }
          onNotify(err instanceof Error ? err.message : "撤回缓冲失败", "error");
          return false;
        } finally {
          autoCancelPromisesRef.current.delete(action.id);
          setCancellingBufferId((curr) => (curr === action.id ? null : curr));
        }
      })();

      autoCancelPromisesRef.current.set(action.id, promise);
      return promise;
    },
    [onActionUpdated, onNotify],
  );

  const handleSelectCandidate = (
    action: PendingAction,
    candidate: string,
    idx: number,
  ) => {
    if (action.status === "buffering") {
      void ensureBufferCancelled(action, "已撤回自动发送，转为人工编辑");
    }
    updateEditorState(action, (prev) => {
      if (prev.text === candidate) {
        return {
          ...prev,
          activeCandidateIdx: idx,
          lastPolishTag: undefined,
          lastInstruction: undefined,
          lastPolishNote: undefined,
        };
      }
      return {
        ...prev,
        text: candidate,
        undoStack: [
          ...prev.undoStack,
          {
            text: prev.text,
            lastPolishTag: prev.lastPolishTag,
            lastInstruction: prev.lastInstruction,
          },
        ],
        activeCandidateIdx: idx,
        lastPolishTag: undefined,
        lastInstruction: undefined,
        lastPolishNote: undefined,
      };
    });
  };

  const handleTextChange = (action: PendingAction, nextText: string) => {
    if (action.status === "buffering") {
      void ensureBufferCancelled(action, "已撤回自动发送，转为人工编辑");
    }
    updateEditorState(action, (prev) => ({
      ...prev,
      text: nextText,
      activeCandidateIdx: null,
      userEdited: true,
    }));
  };

  const handleUndoDraft = (action: PendingAction) => {
    updateEditorState(action, (prev) => {
      if (prev.undoStack.length === 0) return prev;
      const nextStack = prev.undoStack.slice(0, -1);
      const restored = prev.undoStack[prev.undoStack.length - 1];
      return {
        ...prev,
        text: restored.text,
        lastPolishTag: restored.lastPolishTag,
        lastInstruction: restored.lastInstruction,
        undoStack: nextStack,
        activeCandidateIdx: null,
        lastPolishNote: "已撤销",
      };
    });
  };

  const handlePolish = async (
    action: PendingAction,
    preset: PolishPreset,
    instruction?: string,
  ) => {
    const editor = getEditorState(action);
    const currentText = editor.text.trim();
    if (!currentText) {
      onNotify("草稿为空，无法润色", "error");
      return;
    }
    if (preset === "custom" && !instruction?.trim()) {
      onNotify("请输入改写要求", "error");
      return;
    }
    if (action.status === "buffering") {
      const cancelled = await ensureBufferCancelled(
        action,
        "已撤回自动发送，转为人工编辑",
      );
      if (!cancelled) return;
    }

    setPolishingByActionId((prev) => ({ ...prev, [action.id]: preset }));
    try {
      const trimmedInstruction = instruction?.trim();
      const res = await polishAction(action.id, {
        preset,
        instruction: preset === "custom" ? trimmedInstruction : undefined,
        currentText,
      });

      updateEditorState(action, (prev) => ({
        ...prev,
        text: res.polishedText,
        undoStack: [
          ...prev.undoStack,
          {
            text: prev.text,
            lastPolishTag: prev.lastPolishTag,
            lastInstruction: prev.lastInstruction,
          },
        ],
        activeCandidateIdx: null,
        lastPolishTag: res.presetUsed || preset,
        lastInstruction: preset === "custom" ? trimmedInstruction : undefined,
        lastPolishNote: res.note ?? "已润色",
      }));

      if (res.action) onActionUpdated(res.action);
      if (preset === "custom") {
        setCustomInstructionByActionId((prev) => ({ ...prev, [action.id]: "" }));
      }
      onNotify("润色完成", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "润色失败", "error");
    } finally {
      setPolishingByActionId((prev) => {
        const next = { ...prev };
        delete next[action.id];
        return next;
      });
    }
  };

  const handleApprove = async (action: PendingAction) => {
    const editor = getEditorState(action);
    const finalText = editor.text.trim();
    if (!finalText) {
      onNotify("发送内容不能为空", "error");
      return;
    }
    if (action.riskLevel === "L3" && !l3ConfirmedMap[action.id]) {
      onNotify("请先勾选安全确认后再发送", "error");
      return;
    }

    const originalDraft = action.draftCandidates[0] ?? action.selectedDraft;
    const polishTag =
      editor.lastPolishTag ??
      (finalText !== originalDraft ? "manual_edit" : "");

    setSubmittingSendId(action.id);
    try {
      const res = await approveAction(action.id, {
        finalText,
        polishTag: polishTag || undefined,
        userInstruction: editor.lastInstruction || undefined,
        l3Confirmed:
          action.riskLevel === "L3" ? Boolean(l3ConfirmedMap[action.id]) : undefined,
      });
      onActionUpdated(res.action);

      if (!res.ok || res.action.status === "failed") {
        onNotify(res.errorMessage || res.errorCode || "发送失败", "error");
        return;
      }

      onApprovedSuccess();
      const diffPct = Math.round((res.feedback?.editDistanceRatio ?? 0) * 100);
      onNotify(
        diffPct > 0 ? `已发出，已记录风格偏好 (${diffPct}%)` : "已发出",
        "success",
      );

      // Phase 6 / P1-14: Bind statement promotion strictly to cited/same-domain projects of this action
      const contactForAction =
        contacts.find((c) => c.id === action.contactId) ?? action.contact;
      const channelForAction =
        channels.find((ch) => ch.id === action.channelId) ?? action.channel;
      const citedWorkIds = new Set(
        action.citations
          .filter((c) => c.sourceType === "work_progress")
          .map((c) => c.sourceId),
      );
      const citedCandidates = workItems.filter(
        (w) =>
          w.active &&
          citedWorkIds.has(w.id) &&
          (!channelForAction || w.privacyDomain === channelForAction.privacyDomain),
      );
      const fallbackAuthorized =
        citedCandidates.length === 0 &&
        contactForAction?.chatType === "direct" &&
        (contactForAction.relationTag === "colleague" || contactForAction.relationTag === "boss")
          ? workItems.filter(
              (w) =>
                w.active &&
                w.visibility !== "private_only" &&
                contactForAction.allowedProjectIds?.includes(w.id) &&
                (!channelForAction || w.privacyDomain === channelForAction.privacyDomain) &&
                (action.triggerSummary.toLowerCase().includes(w.name.toLowerCase()) ||
                  w.aliases.some(
                    (a) =>
                      a.trim().length >= 2 &&
                      action.triggerSummary.toLowerCase().includes(a.trim().toLowerCase()),
                  )),
            )
          : [];
      const candidates = (citedCandidates.length > 0 ? citedCandidates : fallbackAuthorized).map(
        (w) => ({ id: w.id, name: w.name }),
      );
      if (candidates.length > 0 && finalText.trim().length >= 4) {
        setPromotePrompt({
          actionId: action.id,
          candidates,
          selectedWorkItemId: candidates.length === 1 ? candidates[0].id : "",
          text: finalText.trim(),
        });
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "发送失败", "error");
    } finally {
      setSubmittingSendId((curr) => (curr === action.id ? null : curr));
    }
  };

  const handleReject = async (action: PendingAction) => {
    setSubmittingRejectId(action.id);
    try {
      const { action: updated } = await rejectAction(action.id, {
        reason: "用户在收件箱选择忽略",
      });
      onActionUpdated(updated);
      onNotify("已忽略", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "忽略失败", "error");
    } finally {
      setSubmittingRejectId((curr) => (curr === action.id ? null : curr));
    }
  };

  const selectedContact = selectedAction
    ? contactMap.get(selectedAction.contactId) ?? selectedAction.contact
    : undefined;
  const selectedChannel = selectedAction
    ? channelMap.get(selectedAction.channelId) ?? selectedAction.channel
    : undefined;
  const selectedEditor = selectedAction ? getEditorState(selectedAction) : null;
  const selectedIsEditable = selectedAction
    ? isActiveAction(selectedAction.status)
    : false;
  const selectedPolishingPreset = selectedAction
    ? polishingByActionId[selectedAction.id] ?? null
    : null;
  const selectedSubmittingSend = selectedAction
    ? submittingSendId === selectedAction.id
    : false;
  const selectedSubmittingReject = selectedAction
    ? submittingRejectId === selectedAction.id
    : false;
  const selectedCustomInstruction = selectedAction
    ? customInstructionByActionId[selectedAction.id] ?? ""
    : "";

  const disclosureIndicator = useMemo(() => {
    if (!selectedAction || !settings) return null;
    const tag = (settings.replyDisclosureTag ?? "").trim();
    const enabled = settings.replyDisclosureEnabled ?? true;
    const mode = settings.replyDisclosureMode ?? "all";
    const position = settings.replyDisclosurePosition ?? "prefix";
    const sendMode: "human_approved" | "auto_whitelist" =
      selectedAction.status === "buffering"
        ? "auto_whitelist"
        : "human_approved";

    const sample = (selectedEditor?.text ?? "").trim() || "回复正文";
    const formatted = formatReplyWithDisclosure(
      sample,
      {
        replyDisclosureEnabled: enabled,
        replyDisclosureTag: tag,
        replyDisclosureMode: mode,
        replyDisclosurePosition: position,
      },
      sendMode,
    );
    if (!formatted.disclosureApplied) return null;
    return {
      tag,
      tooltip: `发送时自动附带「${tag}」，草稿里不用手打`,
    };
  }, [selectedAction, selectedEditor?.text, settings]);

  if (!selectedAction || !selectedEditor) {
    const isFreshSetup = contacts.length === 0 && actions.length === 0;
    if (isFreshSetup) {
      const hasRealModel =
        Boolean(
          settings?.llmProfiles.some(
            (p) => p.provider !== "mock" && Boolean(p.apiKey?.trim()),
          ),
        ) ||
        channels.some(
          (ch) => ch.llmProfileId && ch.llmProfileId !== "default",
        );
      const hasRealChannelOnline = channels.some(
        (ch) => ch.platform !== "simulator" && ch.status === "online",
      );

      return (
        <div className="flex flex-1 flex-col items-center justify-center bg-white px-6 py-10">
          <div className="w-full max-w-[520px]">
            <div className="mb-6">
              <div className="inline-flex items-center gap-1.5 rounded-full border border-neutral-200 bg-neutral-50 px-2.5 py-0.5 text-[11.5px] font-medium text-neutral-600">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                本机自托管 · 干净空库已就绪
              </div>
              <h2 className="mt-3 text-[18px] font-semibold tracking-tight text-neutral-950">
                欢迎使用 EchoRelay
              </h2>
              <p className="mt-1 text-[13px] leading-relaxed text-neutral-500">
                完成下面两步配置即可开始接收并审核真实 IM 消息。API Key、聊天记录与风控规则全部仅保存在你的本机 SQLite。
              </p>
            </div>

            <div className="divide-y divide-neutral-100 rounded-xl border border-neutral-200/90 bg-white">
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-700">
                    <KeyRound className="h-4 w-4" strokeWidth={1.7} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-medium text-neutral-900">
                        1. 配置大模型 API Key
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          hasRealModel
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-neutral-100 text-neutral-500"
                        }`}
                      >
                        {hasRealModel ? "已配置" : "当前 Mock 模式"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[12px] text-neutral-500">
                      支持 DeepSeek、阿里云百炼、硅基流动、OpenAI 或本机 Ollama。
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onGoToSettingsModels}
                  className="btn-secondary shrink-0 text-[12px]"
                >
                  去配置
                  <ArrowRight className="ml-1 h-3.5 w-3.5" />
                </button>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-700">
                    <MessageSquare className="h-4 w-4" strokeWidth={1.7} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-medium text-neutral-900">
                        2. 连接飞书或企业微信
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          hasRealChannelOnline
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-neutral-100 text-neutral-500"
                        }`}
                      >
                        {hasRealChannelOnline ? "已在线" : "待接入"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[12px] text-neutral-500">
                      飞书官方长连接全平台免公网即连；macOS 可额外直连企业微信本机桥。
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onGoToSettingsChannels}
                  className="btn-secondary shrink-0 text-[12px]"
                >
                  去连接
                  <ArrowRight className="ml-1 h-3.5 w-3.5" />
                </button>
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-700">
                    <BookOpen className="h-4 w-4" strokeWidth={1.7} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13.5px] font-medium text-neutral-900">
                        3. 录入个人常识与回复红线（可选）
                      </span>
                    </div>
                    <p className="mt-0.5 text-[12px] text-neutral-500">
                      先写好请假、排期、常用文档链接等规则，拟稿会自动检索引用。
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onGoToMemories}
                  className="btn-secondary shrink-0 text-[12px]"
                >
                  记忆库
                  <ArrowRight className="ml-1 h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            <div className="mt-4 flex items-center justify-between text-[12px] text-neutral-400">
              <span>暂不接真实 IM 也可以先用本地仿真测试体验审批和风控流程。</span>
              <button
                type="button"
                onClick={onOpenSimulator}
                className="shrink-0 font-medium text-neutral-600 underline decoration-neutral-300 underline-offset-4 hover:text-neutral-900"
              >
                打开仿真测试
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-white px-6 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-neutral-100 text-neutral-400">
          <Inbox className="h-5 w-5" strokeWidth={1.5} />
        </div>
        <h2 className="text-[15px] font-medium text-neutral-900">
          收件箱已清空
        </h2>
        <p className="mt-1 max-w-xs text-[13px] text-neutral-500">
          已接入的真实通道有新消息时会自动出现在左侧列表，你也可以前往联系人主动起草回复。
        </p>
        <button
          type="button"
          onClick={onGoToContacts ?? onOpenSimulator}
          className="btn-secondary mt-4"
        >
          查看联系人
        </button>
      </div>
    );
  }

  const subtitleParts: string[] = [];
  if (selectedContact?.disambiguationHint) {
    subtitleParts.push(selectedContact.disambiguationHint);
  } else if (selectedContact && selectedContact.relationTag !== "unknown") {
    subtitleParts.push(RELATION_LABELS[selectedContact.relationTag]);
  }
  if (selectedChannel) {
    const shortChannel = selectedChannel.displayName.replace(/\s*\([^)]*\)\s*/g, "").trim();
    subtitleParts.push(shortChannel || selectedChannel.displayName);
  }

  const headerStatus = (() => {
    if (!selectedIsEditable) {
      const meta = ACTION_STATUS_META[selectedAction.status];
      const dotClass =
        selectedAction.status === "approved" ||
        selectedAction.status === "auto_sent" ||
        selectedAction.status === "resolved_by_owner"
          ? "bg-emerald-500"
          : selectedAction.status === "failed"
            ? "bg-rose-500"
            : "bg-neutral-400";
      return { label: meta.label, dotClass, textClass: "text-neutral-500" };
    }
    if (selectedAction.riskLevel === "L3") {
      return {
        label: "高危拦截",
        dotClass: "bg-rose-500",
        textClass: "text-rose-600 font-medium",
      };
    }
    if (selectedAction.status === "buffering") {
      return {
        label: "即将自动发",
        dotClass: "bg-emerald-500",
        textClass: "text-emerald-700 font-medium",
      };
    }
    return {
      label: "待确认",
      dotClass: "bg-amber-400",
      textClass: "text-neutral-600",
    };
  })();

  const isL3OrFailed =
    selectedAction.riskLevel === "L3" || selectedAction.status === "failed";

  // Build one plain-language DeepSeek-style reasoning summary line
  const evidenceCount =
    selectedAction.toolTrace.length > 0
      ? selectedAction.toolTrace.length
      : selectedAction.citations.length;

  const reasoningHeadline = (() => {
    if (selectedAction.status === "failed") {
      return "发送未能送达，点击查看原因";
    }
    if (selectedAction.riskLevel === "L3") {
      const firstHit = selectedAction.policyHits[0];
      const label = firstHit ? POLICY_HIT_LABELS[firstHit.code] ?? firstHit.reason : "触发高危安全规则";
      return `已拦截自动外发 · ${label}`;
    }
    if (evidenceCount > 0) {
      return `已查证 ${evidenceCount} 项记录与规则 · 置信度 ${Math.round(selectedAction.confidence * 100)}%`;
    }
    if (selectedAction.uncertaintyReason.trim()) {
      return `AI 建议人工确认 · 置信度 ${Math.round(selectedAction.confidence * 100)}%`;
    }
    return `起草完成 · 置信度 ${Math.round(selectedAction.confidence * 100)}%`;
  })();

  const hasInspectorDetails =
    selectedAction.uncertaintyReason.trim() !== "" ||
    selectedAction.policyHits.length > 0 ||
    selectedAction.citations.length > 0 ||
    selectedAction.toolTrace.length > 0;

  const canSend =
    !selectedSubmittingSend &&
    !selectedSubmittingReject &&
    selectedEditor.text.trim().length > 0 &&
    (selectedAction.riskLevel !== "L3" ||
      Boolean(l3ConfirmedMap[selectedAction.id]));

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white">
      {/* 1. Calm 52px Native Header (Zero Raw Engineering Telemetry) */}
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b border-black/[0.06] bg-white px-7">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="truncate text-[15px] font-semibold tracking-tight text-neutral-950">
            {selectedContact?.displayName ?? "未知联系人"}
          </h1>
          {subtitleParts.length > 0 && (
            <span className="hidden truncate text-[12.5px] text-neutral-400 sm:inline">
              {subtitleParts.join(" · ")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-[12.5px]">
          <span className={`h-1.5 w-1.5 rounded-full ${headerStatus.dotClass}`} />
          <span className={headerStatus.textClass}>{headerStatus.label}</span>
        </div>
      </header>

      {/* 2. Spacious Centered Reading Canvas */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[740px] space-y-6">
          {/* L1 Auto-Buffer Countdown Strip */}
          {selectedAction.status === "buffering" &&
            (() => {
              const { remainingSec, progressPct } =
                computeBufferRemaining(selectedAction);
              const countdownExpired = remainingSec <= 0;
              return (
                <div className="space-y-2 rounded-xl border border-emerald-200/80 bg-emerald-50/50 px-4 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-[13px] text-emerald-900">
                      {countdownExpired ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />
                      ) : (
                        <Clock className="h-3.5 w-3.5 text-emerald-600" />
                      )}
                      <span>
                        {countdownExpired
                          ? "正在发送..."
                          : `${remainingSec.toFixed(0)} 秒后将自动发送，开始修改即自动撤回`}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={
                        cancellingBufferId === selectedAction.id ||
                        countdownExpired
                      }
                      onClick={() =>
                        void ensureBufferCancelled(
                          selectedAction,
                          "已撤回自动发送",
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-black/[0.08] bg-white px-2.5 py-1 text-[12px] font-medium text-neutral-700 transition-colors hover:text-neutral-950 disabled:opacity-40"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      <span>撤回</span>
                    </button>
                  </div>
                  <div className="h-[2px] w-full overflow-hidden rounded-full bg-emerald-200/70">
                    <div
                      className="h-full bg-emerald-500 transition-[width] duration-100 ease-linear"
                      style={{
                        width: countdownExpired ? "100%" : `${progressPct}%`,
                      }}
                    />
                  </div>
                </div>
              );
            })()}

          {/* Conversation Messages First — Clean, Warm, Human */}
          <div className="space-y-4">
            {selectedAction.recentMessages &&
            selectedAction.recentMessages.length > 0 ? (
              selectedAction.recentMessages.map((msg) => {
                const isInbound = msg.direction === "inbound";
                const isTriggerBatch =
                  msg.batchId !== null &&
                  msg.batchId === selectedAction.triggerBatchId;
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${
                      isInbound ? "items-start" : "items-end"
                    }`}
                  >
                    <div className="mb-1 flex items-center gap-2 px-1 text-[11.5px] text-neutral-400">
                      <span>{isInbound ? msg.senderName : "我"}</span>
                      <span className="font-mono text-[11px] tabular-nums">
                        {formatTime(msg.createdAt)}
                      </span>
                      {msg.msgType !== "text" && (
                        <span className="text-amber-600">
                          [{MSG_TYPE_LABELS[msg.msgType]}]
                        </span>
                      )}
                    </div>
                    <div
                      className={`max-w-[78%] whitespace-pre-wrap px-4 py-2.5 text-[14px] leading-[1.6] ${
                        isInbound
                          ? `rounded-2xl rounded-tl-md bg-[#f4f4f4] text-neutral-900 ${
                              isTriggerBatch ? "ring-1 ring-black/[0.08]" : ""
                            }`
                          : "rounded-2xl rounded-tr-md bg-[#eef3fc] text-neutral-900"
                      }`}
                    >
                      {msg.content ||
                        `[${MSG_TYPE_LABELS[msg.msgType]}，暂不支持直接解析]`}
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="flex flex-col items-start">
                <div className="mb-1 px-1 text-[11.5px] text-neutral-400">
                  {selectedContact?.displayName ?? "对方"}
                </div>
                <div className="max-w-[78%] whitespace-pre-wrap rounded-2xl rounded-tl-md bg-[#f4f4f4] px-4 py-2.5 text-[14px] leading-[1.6] text-neutral-900">
                  {selectedAction.triggerSummary}
                </div>
              </div>
            )}
          </div>

          {/* DeepSeek-Style Whisper-Quiet Collapsible Thought / Policy / Citation Rail */}
          {hasInspectorDetails && (
            <div className="pt-1">
              <button
                type="button"
                onClick={() => setReasoningOpen((v) => !v)}
                className={`group inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors ${
                  isL3OrFailed
                    ? "bg-rose-50/80 text-rose-700 hover:bg-rose-100/70"
                    : "bg-[#f7f7f6] text-neutral-600 hover:bg-neutral-200/60 hover:text-neutral-900"
                }`}
              >
                {isL3OrFailed ? (
                  <AlertOctagon
                    className="h-3.5 w-3.5 shrink-0 text-rose-600"
                    strokeWidth={1.75}
                  />
                ) : (
                  <Sparkles
                    className="h-3.5 w-3.5 shrink-0 text-neutral-400 group-hover:text-neutral-700"
                    strokeWidth={1.75}
                  />
                )}
                <span className="font-medium">{reasoningHeadline}</span>
                {reasoningOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 opacity-60" strokeWidth={1.75} />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 opacity-60" strokeWidth={1.75} />
                )}
              </button>

              {selectedIsEditable &&
                selectedContact &&
                (selectedContact.allowedProjectIds?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    disabled={refreshingWorkActionId === selectedAction.id}
                    onClick={async () => {
                      setRefreshingWorkActionId(selectedAction.id);
                      try {
                        const res = await refreshWorkForAction(selectedAction.id);
                        onActionUpdated(res.action);
                        setEditorMap((prev) => {
                          const existing = prev[selectedAction.id];
                          const prevText = existing?.text ?? selectedAction.selectedDraft;
                          const nextText =
                            res.action.selectedDraft ||
                            res.action.draftCandidates[0] ||
                            prevText;
                          return {
                            ...prev,
                            [selectedAction.id]: {
                              text: nextText,
                              undoStack:
                                prevText && prevText !== nextText
                                  ? [
                                      ...(existing?.undoStack ?? []),
                                      {
                                        text: prevText,
                                        lastPolishTag: existing?.lastPolishTag,
                                        lastInstruction: existing?.lastInstruction,
                                      },
                                    ].slice(-10)
                                  : existing?.undoStack ?? [],
                              activeCandidateIdx: 0,
                              userEdited: false,
                            },
                          };
                        });
                        await onRefreshWorkDashboard?.();
                        onNotify(
                          res.reconciled
                            ? "已刷新授权项目最新进度并重拟草稿"
                            : "已重拟草稿（当前联系人暂无可刷新的白名单项目）",
                          "success",
                        );
                      } catch (err) {
                        onNotify(
                          err instanceof Error ? err.message : "刷新项目进度失败",
                          "error",
                        );
                      } finally {
                        setRefreshingWorkActionId(null);
                      }
                    }}
                    className="ml-2 inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] text-neutral-600 transition hover:bg-neutral-50 hover:text-neutral-900 disabled:opacity-50"
                    title="立即对已授权的白名单项目做一次增量对账并重拟本条回复"
                  >
                    {refreshingWorkActionId === selectedAction.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3 w-3" />
                    )}
                    <span>刷新项目进度</span>
                  </button>
                )}

              {promotePrompt && promotePrompt.actionId === selectedAction.id && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-[12px] text-emerald-900">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="min-w-0 truncate">
                      {promotePrompt.candidates.length === 1
                        ? `同步刚才发出的内容为「${promotePrompt.candidates[0].name}」对外口径？`
                        : "选择要同步刚才内容为对外口径的项目："}
                    </span>
                    {promotePrompt.candidates.length > 1 && (
                      <select
                        value={promotePrompt.selectedWorkItemId}
                        onChange={(e) =>
                          setPromotePrompt((curr) =>
                            curr ? { ...curr, selectedWorkItemId: e.target.value } : null,
                          )
                        }
                        className="rounded border border-emerald-300 bg-white px-2 py-0.5 text-[11.5px] text-emerald-950"
                      >
                        <option value="">请选择项目...</option>
                        {promotePrompt.candidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={promotingWork || !promotePrompt.selectedWorkItemId}
                      onClick={async () => {
                        const target = promotePrompt.candidates.find(
                          (c) => c.id === promotePrompt.selectedWorkItemId,
                        );
                        if (!target) return;
                        setPromotingWork(true);
                        try {
                          await promoteWorkStatement(target.id, {
                            statement: promotePrompt.text,
                            actionId: promotePrompt.actionId,
                          });
                          await onRefreshWorkDashboard?.();
                          onNotify(`已更新「${target.name}」对外口径`, "success");
                          setPromotePrompt(null);
                        } catch (err) {
                          onNotify(
                            err instanceof Error ? err.message : "同步口径失败",
                            "error",
                          );
                        } finally {
                          setPromotingWork(false);
                        }
                      }}
                      className="rounded-md bg-emerald-700 px-2.5 py-0.5 text-[11.5px] font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                    >
                      {promotingWork ? "同步中..." : "一键同步"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPromotePrompt(null)}
                      className="rounded-md px-2 py-0.5 text-[11.5px] text-emerald-700 hover:bg-emerald-100"
                    >
                      不用
                    </button>
                  </div>
                </div>
              )}

              {reasoningOpen && (
                <div
                  className={`ml-3 mt-2.5 space-y-3 border-l-2 pl-4 text-[13px] leading-relaxed ${
                    isL3OrFailed
                      ? "border-rose-300 text-neutral-700"
                      : "border-neutral-200 text-neutral-600"
                  }`}
                >
                  {selectedAction.uncertaintyReason.trim() !== "" && (
                    <p className="text-neutral-700">
                      {selectedAction.uncertaintyReason}
                    </p>
                  )}

                  {selectedAction.policyHits.length > 0 && (
                    <div className="space-y-1">
                      {selectedAction.policyHits.map((hit, idx) => (
                        <div
                          key={`${hit.code}-${idx}`}
                          className="flex flex-wrap items-baseline gap-x-2 text-[12.5px]"
                        >
                          <span
                            className={`font-medium ${
                              hit.severity === "L3"
                                ? "text-rose-700"
                                : "text-neutral-800"
                            }`}
                          >
                            {POLICY_HIT_LABELS[hit.code] ?? hit.code}
                          </span>
                          <span className="text-neutral-500">{hit.reason}</span>
                          {hit.matchedText && (
                            <span className="rounded bg-black/[0.04] px-1.5 py-0.5 text-[11.5px] text-neutral-700">
                              “{hit.matchedText}”
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {selectedAction.citations.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="text-[11.5px] font-medium text-neutral-400">
                        参考依据
                      </div>
                      {selectedAction.citations.map((cit, idx) => (
                        <div
                          key={`${cit.sourceId}-${idx}`}
                          className="text-[12.5px] text-neutral-600"
                        >
                          <span className="font-medium text-neutral-800">
                            {cit.title}
                          </span>
                          <span className="mx-1.5 text-neutral-300">·</span>
                          <span>{cit.excerpt}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {selectedAction.toolTrace.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="text-[11.5px] font-medium text-neutral-400">
                        查证步骤 ({selectedAction.toolTrace.length})
                      </div>
                      {selectedAction.toolTrace.map((trace, idx) => (
                        <div
                          key={`${trace.turn}-${trace.toolName}-${idx}`}
                          className="text-[12px] text-neutral-500"
                        >
                          <span className="mr-1.5 font-mono text-[11px] text-neutral-400">
                            {idx + 1}.
                          </span>
                          <span>{trace.summary || trace.toolName}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Read-only Processed Outcome */}
          {!selectedIsEditable && (
            <div className="rounded-xl bg-[#fafaf9] px-4 py-3 text-[13px] text-neutral-600 ring-1 ring-black/[0.05]">
              <div className="flex items-center justify-between gap-2 text-[12px] text-neutral-400">
                <span
                  className={`inline-flex items-center gap-1.5 font-medium ${
                    selectedAction.status === "failed"
                      ? "text-rose-600"
                      : "text-neutral-600"
                  }`}
                >
                  {selectedAction.status === "failed" ? (
                    <AlertOctagon className="h-3.5 w-3.5 text-rose-600" strokeWidth={1.75} />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" strokeWidth={1.75} />
                  )}
                  {ACTION_STATUS_META[selectedAction.status].label}
                </span>
                <span className="font-mono tabular-nums">
                  {formatTime(selectedAction.updatedAt)}
                </span>
              </div>
              {selectedAction.finalSentText && (
                <p className="mt-2 whitespace-pre-wrap text-[13.5px] leading-relaxed text-neutral-800">
                  {selectedAction.finalSentText}
                </p>
              )}
            </div>
          )}

          <div ref={threadBottomRef} />
        </div>
      </div>

      {/* 3. Floating DeepSeek / Codex Style Bottom Composer */}
      {selectedIsEditable && (
        <div className="shrink-0 bg-white px-6 pb-5 pt-2">
          <div className="mx-auto max-w-[740px] space-y-2.5">
            {selectedAction.riskLevel === "L3" && (
              <label className="flex cursor-pointer items-center gap-2 rounded-xl bg-rose-50/80 px-3.5 py-2 text-[12.5px] text-rose-800 ring-1 ring-rose-200/80">
                <input
                  type="checkbox"
                  checked={Boolean(l3ConfirmedMap[selectedAction.id])}
                  onChange={(e) =>
                    setL3ConfirmedMap((prev) => ({
                      ...prev,
                      [selectedAction.id]: e.target.checked,
                    }))
                  }
                  className="h-3.5 w-3.5 rounded border-rose-300 accent-rose-600"
                />
                <span>我已核实此条高危消息，确认由本人放行发送</span>
              </label>
            )}

            <div className="rounded-[20px] border border-black/[0.11] bg-white shadow-[0_2px_14px_rgba(0,0,0,0.035)] transition-all focus-within:border-black/[0.24] focus-within:shadow-[0_4px_20px_rgba(0,0,0,0.06)]">
              {/* Quiet Top Micro-Strip (Only rendered when candidates/disclosure/undo exist) */}
              {(selectedAction.draftCandidates.length > 1 ||
                disclosureIndicator ||
                selectedEditor.undoStack.length > 0) && (
                <div className="flex items-center justify-between gap-2 px-4 pb-0 pt-2.5 text-[11.5px]">
                  <div className="flex items-center gap-1">
                    {selectedAction.draftCandidates.length > 1 &&
                      selectedAction.draftCandidates.map((cand, idx) => {
                        const isActive =
                          selectedEditor.activeCandidateIdx === idx;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() =>
                              handleSelectCandidate(selectedAction, cand, idx)
                            }
                            className={`rounded-full px-2.5 py-0.5 transition-colors ${
                              isActive
                                ? "bg-neutral-900 font-medium text-white"
                                : "text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"
                            }`}
                          >
                            版本 {idx + 1}
                          </button>
                        );
                      })}
                  </div>

                  <div className="flex items-center gap-3 text-neutral-400">
                    {disclosureIndicator && (
                      <span
                        title={disclosureIndicator.tooltip}
                        className="truncate text-[11.5px]"
                      >
                        将附带 {disclosureIndicator.tag}
                      </span>
                    )}
                    {selectedEditor.undoStack.length > 0 && (
                      <button
                        type="button"
                        onClick={() => handleUndoDraft(selectedAction)}
                        className="inline-flex items-center gap-1 text-neutral-500 transition-colors hover:text-neutral-900"
                      >
                        <Undo2 className="h-3 w-3" strokeWidth={1.75} />
                        <span>撤销</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Borderless Spacious Textarea */}
              <textarea
                rows={3}
                value={selectedEditor.text}
                onChange={(e) =>
                  handleTextChange(selectedAction, e.target.value)
                }
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSend) {
                    e.preventDefault();
                    void handleApprove(selectedAction);
                  }
                }}
                placeholder="修改回复内容，或直接按 ⌘↵ 发送..."
                className="block w-full resize-none bg-transparent px-4 py-3 text-[14px] leading-[1.6] text-neutral-900 placeholder:text-neutral-400 focus:outline-none"
              />

              {/* Seamless Bottom Pill Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                  {POLISH_BUTTONS.map((btn) => {
                    const busy = selectedPolishingPreset === btn.preset;
                    return (
                      <button
                        key={btn.preset}
                        type="button"
                        disabled={selectedPolishingPreset !== null}
                        onClick={() =>
                          void handlePolish(selectedAction, btn.preset)
                        }
                        className="inline-flex items-center gap-1 rounded-full bg-[#f5f5f4] px-2.5 py-1 text-[12px] text-neutral-600 transition-colors hover:bg-neutral-200/80 hover:text-neutral-950 disabled:opacity-40"
                      >
                        {busy && (
                          <Loader2 className="h-3 w-3 animate-spin" strokeWidth={1.75} />
                        )}
                        <span>{btn.label}</span>
                      </button>
                    );
                  })}

                  <div className="ml-1 flex min-w-[140px] flex-1 items-center gap-1 rounded-full px-2 py-0.5 focus-within:bg-[#f7f7f6]">
                    <input
                      type="text"
                      value={selectedCustomInstruction}
                      onChange={(e) =>
                        setCustomInstructionByActionId((prev) => ({
                          ...prev,
                          [selectedAction.id]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handlePolish(
                            selectedAction,
                            "custom",
                            selectedCustomInstruction,
                          );
                        }
                      }}
                      placeholder="告诉 AI 怎么改，回车生效..."
                      className="min-w-0 flex-1 bg-transparent py-0.5 text-[12.5px] text-neutral-800 placeholder:text-neutral-400 focus:outline-none"
                    />
                    {selectedCustomInstruction.trim() && (
                      <button
                        type="button"
                        disabled={selectedPolishingPreset !== null}
                        onClick={() =>
                          void handlePolish(
                            selectedAction,
                            "custom",
                            selectedCustomInstruction,
                          )
                        }
                        className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-neutral-700 hover:bg-neutral-200/70"
                      >
                        {selectedPolishingPreset === "custom" ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Wand2 className="h-3 w-3" />
                        )}
                        <span>改写</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={
                      selectedSubmittingReject || selectedSubmittingSend
                    }
                    onClick={() => void handleReject(selectedAction)}
                    className="rounded-full px-3 py-1.5 text-[12.5px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 disabled:opacity-40"
                  >
                    忽略
                  </button>

                  <button
                    type="button"
                    disabled={!canSend}
                    onClick={() => void handleApprove(selectedAction)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] font-medium text-white transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                      selectedAction.riskLevel === "L3"
                        ? "bg-rose-600 hover:bg-rose-700"
                        : "bg-neutral-900 hover:bg-neutral-800"
                    }`}
                  >
                    {selectedSubmittingSend ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : selectedAction.riskLevel === "L3" ? (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    ) : (
                      <ArrowUp className="h-3.5 w-3.5" strokeWidth={2.2} />
                    )}
                    <span>
                      {selectedAction.riskLevel === "L3" ? "核验发送" : "发送"}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
