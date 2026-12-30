"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  formatReplyWithDisclosure,
  type Channel,
  type Contact,
  type PolishPreset,
  type PrivacyDomain,
  type QuickDraftResponse,
  type RelationTag,
  type SystemSettings,
  type TonePreset,
} from "@echo-relay/shared";
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  ShieldAlert,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import { quickDraft, quickPolish } from "@/lib/api";
import {
  formatQuickDraftShortcut,
  type ClientOs,
} from "@/lib/desktop-bridge";
import {
  EXECUTION_PATH_META,
  PLATFORM_LABELS,
  POLICY_HIT_LABELS,
  PRIVACY_DOMAIN_LABELS,
  RELATION_LABELS,
  RISK_META,
  TONE_LABELS,
} from "@/lib/labels";

export interface QuickDraftModalProps {
  open: boolean;
  onClose: () => void;
  contacts: Contact[];
  channels: Channel[];
  settings: SystemSettings | null;
  clientOs: ClientOs;
  onNotify?: (message: string, tone?: "success" | "error" | "info") => void;
}

const RELATION_OPTIONS: ReadonlyArray<RelationTag> = [
  "colleague",
  "boss",
  "client",
  "friend",
  "family",
  "unknown",
];

const TONE_OPTIONS: ReadonlyArray<TonePreset> = [
  "natural",
  "polite",
  "concise",
  "formal",
  "casual",
];

const POLISH_PRESET_BUTTONS: ReadonlyArray<{
  preset: Exclude<PolishPreset, "custom">;
  label: string;
}> = [
  { preset: "polite", label: "更委婉" },
  { preset: "concise", label: "更干练" },
  { preset: "formal", label: "更正式" },
  { preset: "decline", label: "礼貌婉拒" },
];

const CITATION_SOURCE_LABELS: Record<string, string> = {
  message: "历史对话",
  memory: "记忆库",
  style_feedback: "改稿样本",
  work_progress: "工作大盘",
};

export function QuickDraftModal({
  open,
  onClose,
  contacts,
  channels,
  settings,
  clientOs,
  onNotify,
}: QuickDraftModalProps) {
  const [incomingText, setIncomingText] = useState<string>("");
  const [selectedContactId, setSelectedContactId] = useState<string>("");
  const [contactName, setContactName] = useState<string>("");
  const [privacyDomain, setPrivacyDomain] = useState<PrivacyDomain>("work");
  const [relationTag, setRelationTag] = useState<RelationTag>("colleague");
  const [tonePreset, setTonePreset] = useState<TonePreset>("natural");
  const [customInstructions, setCustomInstructions] = useState<string>("");

  const [generating, setGenerating] = useState<boolean>(false);
  const [polishingPreset, setPolishingPreset] = useState<PolishPreset | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [result, setResult] = useState<QuickDraftResponse | null>(null);
  const [activeCandidateIdx, setActiveCandidateIdx] = useState<number>(0);
  const [draftText, setDraftText] = useState<string>("");
  const [customPolishInstruction, setCustomPolishInstruction] =
    useState<string>("");
  const [polishNote, setPolishNote] = useState<string | null>(null);
  const [leakWarning, setLeakWarning] = useState<string | null>(null);
  const [citationsExpanded, setCitationsExpanded] = useState<boolean>(false);
  const [includeDisclosure, setIncludeDisclosure] = useState<boolean>(
    (settings?.replyDisclosureEnabled ?? true) &&
      settings?.replyDisclosureMode !== "auto_only",
  );
  const [copied, setCopied] = useState<boolean>(false);

  const incomingRef = useRef<HTMLTextAreaElement | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqSeqRef = useRef<number>(0);

  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    for (const ch of channels) map.set(ch.id, ch);
    return map;
  }, [channels]);

  const selectedContact = useMemo(
    () => contacts.find((c) => c.id === selectedContactId) ?? null,
    [contacts, selectedContactId],
  );

  const selectedContactChannel = useMemo(
    () =>
      selectedContact
        ? (channelMap.get(selectedContact.channelId) ?? null)
        : null,
    [selectedContact, channelMap],
  );

  useEffect(() => {
    if (!open) return;
    setErrorMessage(null);
    setCopied(false);
    setIncludeDisclosure(
      (settings?.replyDisclosureEnabled ?? true) &&
        settings?.replyDisclosureMode !== "auto_only",
    );
    const focusTimer = setTimeout(() => {
      incomingRef.current?.focus();
    }, 40);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    open,
    onClose,
    settings?.replyDisclosureEnabled,
    settings?.replyDisclosureMode,
  ]);

  const resetDraftContext = () => {
    reqSeqRef.current += 1;
    // The stale request's finally handler is intentionally ignored. Release
    // its controls here so switching recipients never leaves a stuck spinner.
    setGenerating(false);
    setPolishingPreset(null);
    setResult(null);
    setDraftText("");
    setCustomPolishInstruction("");
    setActiveCandidateIdx(0);
    setPolishNote(null);
    setLeakWarning(null);
    setErrorMessage(null);
    setCopied(false);
    setCitationsExpanded(false);
  };

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  if (!open) return null;

  const submitShortcutHint = clientOs === "macos" ? "⌘+Enter" : "Ctrl+Enter";
  const openShortcutHint = formatQuickDraftShortcut(clientOs);

  const handleGenerate = async () => {
    const trimmed = incomingText.trim();
    if (!trimmed || generating || polishingPreset !== null) return;

    const seq = ++reqSeqRef.current;
    setGenerating(true);
    setErrorMessage(null);
    setPolishNote(null);
    setLeakWarning(null);
    setCopied(false);

    try {
      const response = await quickDraft({
        incomingText: trimmed,
        contactId: selectedContact ? selectedContact.id : undefined,
        contactName: selectedContact
          ? undefined
          : contactName.trim() || undefined,
        privacyDomain: selectedContactChannel?.privacyDomain ?? privacyDomain,
        chatType: selectedContact?.chatType ?? "direct",
        relationTag: selectedContact?.relationTag ?? relationTag,
        tonePreset: selectedContact?.tonePreset ?? tonePreset,
        customInstructions: customInstructions.trim(),
      });

      if (seq !== reqSeqRef.current) return;
      setResult(response);
      setActiveCandidateIdx(0);
      setDraftText(response.draftCandidates[0] ?? "");
      setIncludeDisclosure(response.disclosure.enabled);
      setCitationsExpanded(false);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "生成快捷草稿失败";
      setErrorMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      if (seq === reqSeqRef.current) {
        setGenerating(false);
      }
    }
  };

  const handleSelectCandidate = (idx: number) => {
    if (!result) return;
    setActiveCandidateIdx(idx);
    setDraftText(result.draftCandidates[idx] ?? "");
    setPolishNote(null);
    setLeakWarning(null);
    setCopied(false);
  };

  const handlePolish = async (
    preset: PolishPreset,
    instructionOverride?: string,
  ) => {
    const current = draftText.trim();
    if (!current || generating || polishingPreset !== null) return;
    if (preset === "custom" && !(instructionOverride ?? "").trim()) {
      return;
    }

    const seq = ++reqSeqRef.current;
    setPolishingPreset(preset);
    setErrorMessage(null);
    setCopied(false);

    try {
      const res = await quickPolish({
        currentText: current,
        preset,
        instruction:
          preset === "custom" ? (instructionOverride ?? "").trim() : undefined,
        contactId: selectedContact ? selectedContact.id : undefined,
        contactName: selectedContact
          ? undefined
          : contactName.trim() || undefined,
        privacyDomain: selectedContactChannel?.privacyDomain ?? privacyDomain,
        relationTag: selectedContact?.relationTag ?? relationTag,
        tonePreset: selectedContact?.tonePreset ?? tonePreset,
        customInstructions: customInstructions.trim(),
        citations: [],
      });

      if (seq !== reqSeqRef.current) return;
      setDraftText(res.polishedText);
      setPolishNote(res.note || null);
      setLeakWarning(res.leakWarning ?? null);
      if (preset === "custom") {
        setCustomPolishInstruction("");
      }
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "润色改写失败";
      setErrorMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      if (seq === reqSeqRef.current) {
        setPolishingPreset(null);
      }
    }
  };

  const disclosureTag =
    result?.disclosure.tag ?? settings?.replyDisclosureTag ?? "【AI助手代回】";
  const disclosurePosition =
    result?.disclosure.position ??
    settings?.replyDisclosurePosition ??
    "prefix";

  const finalCopyPreview = formatReplyWithDisclosure(
    draftText,
    {
      replyDisclosureEnabled: includeDisclosure,
      replyDisclosureTag: disclosureTag,
      replyDisclosureMode: "all",
      replyDisclosurePosition: disclosurePosition,
    },
    "human_approved",
  );

  const handleCopy = async () => {
    const textToCopy = finalCopyPreview.text;
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      onNotify?.("已复制回复草稿到剪贴板", "success");
      if (copyResetTimerRef.current) {
        clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      onNotify?.("写入剪贴板失败，请手动全选复制", "error");
    }
  };

  const riskMeta = result ? RISK_META[result.riskLevel] : null;
  const execMeta = result ? EXECUTION_PATH_META[result.executionPath] : null;
  const hasL3OrLeak = Boolean(result?.riskLevel === "L3" || leakWarning);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/35 p-4">
      <div className="fixed inset-0" aria-hidden="true" onClick={onClose} />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-draft-modal-title"
        className="relative z-10 flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-zinc-200 bg-[#fafafa] text-zinc-900">
              <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h2
                  id="quick-draft-modal-title"
                  className="text-sm font-semibold text-zinc-950"
                >
                  快捷拟稿 · 零侵入剪贴板工作流
                </h2>
                <kbd className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-500">
                  {openShortcutHint}
                </kbd>
              </div>
              <p className="mt-0.5 text-xs text-zinc-500">
                粘贴任意聊天来信，只读检索记忆库与风控红线后生成可复制草稿，不写入数据库也不自动发送
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            aria-label="关闭快捷拟稿"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* 2-Column Body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-zinc-200 overflow-y-auto lg:grid-cols-12 lg:divide-x lg:divide-y-0">
          {/* Left Column: Input & Context */}
          <div className="flex flex-col gap-4 bg-[#fafafa] p-5 lg:col-span-5">
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="quick-draft-incoming"
                  className="text-xs font-medium text-zinc-700"
                >
                  对方来信内容
                </label>
                <span className="font-mono text-[11px] text-zinc-400">
                  {submitShortcutHint} 生成
                </span>
              </div>
              <textarea
                id="quick-draft-incoming"
                ref={incomingRef}
                rows={5}
                value={incomingText}
                onChange={(e) => {
                  setIncomingText(e.target.value);
                  resetDraftContext();
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing && !e.repeat) {
                    e.preventDefault();
                    void handleGenerate();
                  }
                }}
                placeholder="粘贴对方在微信 / 企微 / 飞书 / 钉钉发来的消息..."
                className="workbench-input resize-none bg-white text-[13px] leading-relaxed"
              />
            </div>

            {/* Contact Selector */}
            <div>
              <label
                htmlFor="quick-draft-contact"
                className="mb-1.5 block text-xs font-medium text-zinc-700"
              >
                上下文来源（可选已有联系人）
              </label>
              <select
                id="quick-draft-contact"
                value={selectedContactId}
                onChange={(e) => {
                  setSelectedContactId(e.target.value);
                  resetDraftContext();
                }}
                className="workbench-input bg-white text-[13px]"
              >
                <option value="">临时联系人（仅用域记忆，不入库）</option>
                {contacts.map((c) => {
                  const ch = channelMap.get(c.channelId);
                  const platformLabel = ch
                    ? PLATFORM_LABELS[ch.platform]
                    : c.channelId;
                  const domLabel = ch
                    ? PRIVACY_DOMAIN_LABELS[ch.privacyDomain]
                    : "";
                  return (
                    <option key={c.id} value={c.id}>
                      {c.displayName}
                      {c.disambiguationHint ? ` (${c.disambiguationHint})` : ""}{" "}
                      · {platformLabel}
                      {domLabel ? ` / ${domLabel}` : ""}
                    </option>
                  );
                })}
              </select>
            </div>

            {selectedContact ? (
              <div className="rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-xs text-zinc-600">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-zinc-900">
                    {selectedContact.displayName}
                  </span>
                  {selectedContactChannel && (
                    <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[11px] text-zinc-700">
                      已锁定{" "}
                      {
                        PRIVACY_DOMAIN_LABELS[
                          selectedContactChannel.privacyDomain
                        ]
                      }
                    </span>
                  )}
                  <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[11px] text-zinc-600">
                    {RELATION_LABELS[selectedContact.relationTag]}
                  </span>
                  <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[11px] text-zinc-600">
                    {TONE_LABELS[selectedContact.tonePreset]}
                  </span>
                </div>
                <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-500">
                  只读复用该联系人的聊天记录、记忆与偏好，本次生成不会修改联系人配置或写入新消息。
                </p>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-zinc-200 bg-white p-3.5">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11.5px] text-zinc-500">
                      对方称呼（选填）
                    </label>
                    <input
                      type="text"
                      value={contactName}
                      onChange={(e) => {
                        setContactName(e.target.value);
                        resetDraftContext();
                      }}
                      placeholder="如：王总 / 客户张工"
                      className="workbench-input py-1.5 text-[12.5px]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11.5px] text-zinc-500">
                      隐私域隔离
                    </label>
                    <div className="grid grid-cols-2 gap-1 rounded-lg bg-black/[0.045] p-0.5 text-[12px]">
                      {(["work", "personal"] as PrivacyDomain[]).map((dom) => (
                        <button
                          key={dom}
                          type="button"
                          onClick={() => {
                            if (dom !== privacyDomain) {
                              setPrivacyDomain(dom);
                              resetDraftContext();
                            }
                          }}
                          className={`rounded-md py-1 transition-colors ${
                            privacyDomain === dom
                              ? "bg-white font-medium text-zinc-950 shadow-sm"
                              : "text-zinc-500 hover:text-zinc-900"
                          }`}
                        >
                          {PRIVACY_DOMAIN_LABELS[dom]}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="mb-1 block text-[11.5px] text-zinc-500">
                      对方关系
                    </label>
                    <select
                      value={relationTag}
                      onChange={(e) => {
                        setRelationTag(e.target.value as RelationTag);
                        resetDraftContext();
                      }}
                      className="workbench-input py-1.5 text-[12.5px]"
                    >
                      {RELATION_OPTIONS.map((tag) => (
                        <option key={tag} value={tag}>
                          {RELATION_LABELS[tag]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11.5px] text-zinc-500">
                      默认语气
                    </label>
                    <select
                      value={tonePreset}
                      onChange={(e) => {
                        setTonePreset(e.target.value as TonePreset);
                        resetDraftContext();
                      }}
                      className="workbench-input py-1.5 text-[12.5px]"
                    >
                      {TONE_OPTIONS.map((tone) => (
                        <option key={tone} value={tone}>
                          {TONE_LABELS[tone]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            )}

            <div>
              <label
                htmlFor="quick-draft-instructions"
                className="mb-1 block text-xs font-medium text-zinc-700"
              >
                补充意图 / 特殊要求（选填）
              </label>
              <input
                id="quick-draft-instructions"
                type="text"
                value={customInstructions}
                onChange={(e) => {
                  setCustomInstructions(e.target.value);
                  resetDraftContext();
                }}
                placeholder="例如：今天下午在开会，约明天上午 10 点再细聊"
                className="workbench-input bg-white py-1.5 text-[12.5px]"
              />
            </div>

            {errorMessage && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {errorMessage}
              </div>
            )}

            <div className="mt-auto pt-1">
              <button
                type="button"
                disabled={generating || polishingPreset !== null || !incomingText.trim()}
                onClick={() => void handleGenerate()}
                className="btn-primary w-full py-2.5"
              >
                {generating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                <span>{generating ? "查证并起草中..." : "生成回复草稿"}</span>
              </button>
            </div>
          </div>

          {/* Right Column: Draft Output, Risk, Polish, Disclosure & Copy */}
          <div className="flex flex-col gap-3.5 bg-white p-5 lg:col-span-7">
            {!result ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-zinc-200 bg-[#fafafa] px-6 py-12 text-center">
                <Sparkles
                  className="h-5 w-5 text-zinc-400"
                  strokeWidth={1.75}
                />
                <p className="mt-2.5 text-[13px] font-medium text-zinc-800">
                  在左侧粘贴来信并点击「生成回复草稿」
                </p>
                <p className="mt-1 max-w-sm text-xs leading-relaxed text-zinc-500">
                  适用于 macOS、Windows 与浏览器端。无需开启任何 IM 客户端自动化，即可复用你的知识库、语气偏好与代码级安全红线扫描，一键复制回贴发送。
                </p>
              </div>
            ) : (
              <>
                {/* Risk / Path / Confidence / Model Meta */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {riskMeta && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${riskMeta.badgeClass}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${riskMeta.dotClass}`}
                        />
                        {result.riskLevel === "L1"
                          ? "L1 低风险"
                          : result.riskLevel === "L2"
                            ? "L2 需复核"
                            : "L3 红线提醒"}
                      </span>
                    )}
                    {execMeta && (
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${execMeta.badgeClass}`}
                      >
                        {execMeta.shortLabel}
                      </span>
                    )}
                    <span className="rounded-full border border-zinc-200 bg-[#fafafa] px-2 py-0.5 font-mono text-[11px] text-zinc-600 tabular-nums">
                      置信度 {Math.round(result.confidence * 100)}%
                    </span>
                  </div>

                  <span className="text-[11px] text-zinc-400">
                    {PRIVACY_DOMAIN_LABELS[result.resolvedDomain]} ·{" "}
                    {result.resolvedProfileName}
                  </span>
                </div>

                {/* Policy Hits */}
                {result.policyHits.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {result.policyHits.map((hit, idx) => (
                      <span
                        key={`${hit.code}_${idx}`}
                        title={hit.reason}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
                          hit.severity === "L3"
                            ? "border-red-200 bg-red-50 text-red-700"
                            : "border-amber-200 bg-amber-50 text-amber-800"
                        }`}
                      >
                        {hit.severity === "L3" ? (
                          <ShieldAlert className="h-3 w-3 shrink-0" />
                        ) : (
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                        )}
                        <span>{POLICY_HIT_LABELS[hit.code] ?? hit.code}</span>
                      </span>
                    ))}
                  </div>
                )}

                {/* Red L3 / Leak Warning Banner */}
                {hasL3OrLeak && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800"
                  >
                    <ShieldAlert
                      className="mt-0.5 h-4 w-4 shrink-0 text-red-600"
                      strokeWidth={1.75}
                    />
                    <div className="space-y-1 leading-relaxed">
                      {result.riskLevel === "L3" && (
                        <div>
                          <span className="font-semibold">
                            命中 L3 高危红线：
                          </span>
                          {result.uncertaintyReason ||
                            "涉及资金、凭据、合同承诺、敏感信息或注入特征，请务必人工核实后再发送。"}
                        </div>
                      )}
                      {leakWarning && (
                        <div className="font-medium">{leakWarning}</div>
                      )}
                    </div>
                  </div>
                )}

                {!hasL3OrLeak && result.uncertaintyReason && (
                  <div className="rounded-lg border border-amber-200/80 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
                    {result.uncertaintyReason}
                  </div>
                )}

                {/* Candidate Switcher */}
                {result.draftCandidates.length > 1 && (
                  <div className="flex items-center gap-1.5">
                    {result.draftCandidates.map((_, idx) => (
                      <button
                        key={idx}
                        type="button"
                        disabled={generating || polishingPreset !== null}
                        onClick={() => handleSelectCandidate(idx)}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          activeCandidateIdx === idx
                            ? "bg-zinc-900 text-white"
                            : "border border-zinc-200 bg-[#fafafa] text-zinc-600 hover:text-zinc-950"
                        }`}
                      >
                        方案 {idx + 1}
                      </button>
                    ))}
                  </div>
                )}

                {/* Editable Draft Textarea */}
                <div>
                  <textarea
                    rows={5}
                    readOnly={generating || polishingPreset !== null}
                    value={draftText}
                    onChange={(e) => {
                      setDraftText(e.target.value);
                      setCopied(false);
                    }}
                    placeholder="回复草稿..."
                    className="workbench-input resize-y text-[13.5px] leading-relaxed"
                  />
                  {polishNote && (
                    <div className="mt-1 text-[11px] text-zinc-500">
                      润色说明：{polishNote}
                    </div>
                  )}
                </div>

                {/* 1-Click Polish Presets & Inline Custom Polish */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11.5px] text-zinc-400">
                      一键润色：
                    </span>
                    {POLISH_PRESET_BUTTONS.map(({ preset, label }) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={generating || polishingPreset !== null || !draftText.trim()}
                        onClick={() => void handlePolish(preset)}
                        className="btn-secondary py-1 text-[11.5px]"
                      >
                        {polishingPreset === preset && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      disabled={generating || polishingPreset !== null}
                      value={customPolishInstruction}
                      onChange={(e) =>
                        setCustomPolishInstruction(e.target.value)
                      }
                      onKeyDown={(e) => {
                        if (
                          e.key === "Enter" &&
                          !e.nativeEvent.isComposing &&
                          e.keyCode !== 229
                        ) {
                          e.preventDefault();
                          void handlePolish("custom", customPolishInstruction);
                        }
                      }}
                      placeholder="输入口语改写要求，如：加上周四下午有空..."
                      className="workbench-input py-1.5 text-[12px]"
                    />
                    <button
                      type="button"
                      disabled={
                        generating || polishingPreset !== null ||
                        !draftText.trim() ||
                        !customPolishInstruction.trim()
                      }
                      onClick={() =>
                        void handlePolish("custom", customPolishInstruction)
                      }
                      className="btn-secondary shrink-0 py-1.5 text-[12px]"
                    >
                      {polishingPreset === "custom" ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                      <span>改写</span>
                    </button>
                  </div>
                </div>

                {/* Expandable Citations */}
                {result.citations.length > 0 && (
                  <div className="rounded-lg border border-zinc-200 bg-[#fafafa]">
                    <button
                      type="button"
                      onClick={() => setCitationsExpanded((v) => !v)}
                      className="flex w-full items-center justify-between px-3 py-2 text-xs font-medium text-zinc-700 hover:text-zinc-950"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <BookOpen
                          className="h-3.5 w-3.5 text-zinc-400"
                          strokeWidth={1.75}
                        />
                        <span>参考依据 ({result.citations.length})</span>
                      </span>
                      {citationsExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 text-zinc-400" />
                      )}
                    </button>
                    {citationsExpanded && (
                      <div className="divide-y divide-zinc-200/80 border-t border-zinc-200/80 px-3 py-1">
                        {result.citations.map((cit, idx) => (
                          <div
                            key={`${cit.sourceId}_${idx}`}
                            className="py-2 text-[11.5px]"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 ring-1 ring-zinc-200">
                                {CITATION_SOURCE_LABELS[cit.sourceType] ??
                                  cit.sourceType}
                              </span>
                              <span className="font-medium text-zinc-800">
                                {cit.title}
                              </span>
                            </div>
                            <p className="mt-1 line-clamp-2 leading-relaxed text-zinc-500">
                              {cit.excerpt}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* AI Disclosure Toggle + Live Preview + 1-Click Copy */}
                <div className="mt-auto space-y-2.5 border-t border-zinc-200 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-zinc-700">
                      <input
                        type="checkbox"
                        checked={includeDisclosure}
                        onChange={(e) => {
                          setIncludeDisclosure(e.target.checked);
                          setCopied(false);
                        }}
                        className="h-3.5 w-3.5 rounded accent-zinc-900"
                      />
                      <span>
                        附带 AI 代回标识{" "}
                        <code className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[11px] text-zinc-700">
                          {disclosureTag || "未配置"}
                        </code>
                      </span>
                    </label>

                    <button
                      type="button"
                      disabled={generating || polishingPreset !== null || !finalCopyPreview.text}
                      onClick={() => void handleCopy()}
                      className="btn-primary py-1.5 text-xs"
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5" strokeWidth={2} />
                      ) : (
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                      )}
                      <span>{copied ? "已复制" : "一键复制回复"}</span>
                    </button>
                  </div>

                  {finalCopyPreview.text && (
                    <div className="rounded-lg border border-zinc-200/80 bg-[#fafafa] px-3 py-2 text-xs leading-relaxed text-zinc-600">
                      <span className="mr-1.5 font-medium text-zinc-400">
                        复制预览：
                      </span>
                      <span className="whitespace-pre-wrap text-zinc-800">
                        {finalCopyPreview.text}
                      </span>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
