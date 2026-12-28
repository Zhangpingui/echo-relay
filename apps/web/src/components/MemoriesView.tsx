"use client";

import React, { useMemo, useState } from "react";
import type {
  Contact,
  CreateMemoryRequest,
  LearningSuggestion,
  Memory,
  MemoryType,
  StyleFeedback,
  WorkDashboardResponse,
} from "@echo-relay/shared";
import { WorkDashboardPanel } from "@/components/WorkDashboardPanel";
import {
  Check,
  Loader2,
  Pencil,
  Plus,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  acceptLearningSuggestion,
  analyzeLearningSuggestions,
  createMemory,
  deleteMemory,
  dismissLearningSuggestion,
  updateMemory,
} from "@/lib/api";
import {
  LEARNING_SUGGESTION_TYPE_META,
  MEMORY_TYPE_META,
  POLISH_TAG_LABELS,
  RELATION_LABELS,
  TONE_LABELS,
  computeTextDiff,
  formatDateTime,
  formatScopeLabel,
} from "@/lib/labels";

interface MemoriesViewProps {
  memories: Memory[];
  feedback: StyleFeedback[];
  suggestions: LearningSuggestion[];
  contacts: Contact[];
  workDashboard: WorkDashboardResponse | null;
  workDashboardLoading?: boolean;
  workDashboardError?: string | null;
  onWorkDashboardChanged: (next: WorkDashboardResponse) => void;
  onRefreshWorkDashboard: () => Promise<void>;
  onMemoryCreated: (memory: Memory) => void;
  onMemoryUpdated: (memory: Memory) => void;
  onMemoryDeleted: (memoryId: string) => void;
  onContactUpdated: (contact: Contact) => void;
  onSuggestionsUpdated: (suggestions: LearningSuggestion[]) => void;
  onNotify: (message: string, tone?: "success" | "error" | "info") => void;
}

type MemorySubTab = "work" | "memories" | "feedback" | "suggestions";

const MEMORY_TYPES: MemoryType[] = ["rule", "faq", "fact", "persona"];

export function MemoriesView({
  memories,
  feedback,
  suggestions,
  contacts,
  workDashboard,
  workDashboardLoading = false,
  workDashboardError = null,
  onWorkDashboardChanged,
  onRefreshWorkDashboard,
  onMemoryCreated,
  onMemoryUpdated,
  onMemoryDeleted,
  onContactUpdated,
  onSuggestionsUpdated,
  onNotify,
}: MemoriesViewProps) {
  const [subTab, setSubTab] = useState<MemorySubTab>("work");

  // Create form state
  const [memoryType, setMemoryType] = useState<MemoryType>("faq");
  const [scope, setScope] = useState<string>("domain:work");
  const [title, setTitle] = useState<string>("");
  const [content, setContent] = useState<string>("");
  const [priority, setPriority] = useState<number>(70);
  const [creating, setCreating] = useState<boolean>(false);

  // Edit existing memory state (P1-3)
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [editMemoryType, setEditMemoryType] = useState<MemoryType>("faq");
  const [editScope, setEditScope] = useState<string>("global");
  const [editTitle, setEditTitle] = useState<string>("");
  const [editContent, setEditContent] = useState<string>("");
  const [editPriority, setEditPriority] = useState<number>(50);
  const [savingEdit, setSavingEdit] = useState<boolean>(false);

  // Filter state
  const [searchText, setSearchText] = useState<string>("");
  const [typeFilter, setTypeFilter] = useState<MemoryType | "all">("all");
  const [busyMemoryId, setBusyMemoryId] = useState<string | null>(null);

  // Learning suggestions state (Phase 2)
  const [analyzingSuggestions, setAnalyzingSuggestions] = useState<boolean>(false);
  const [busySuggestionId, setBusySuggestionId] = useState<string | null>(null);
  const [showAllSuggestions, setShowAllSuggestions] = useState<boolean>(false);

  const contactMap = useMemo(() => {
    const map = new Map<string, Contact>();
    for (const c of contacts) map.set(c.id, c);
    return map;
  }, [contacts]);

  const filteredMemories = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return [...memories]
      .filter((m) => {
        if (typeFilter !== "all" && m.memoryType !== typeFilter) return false;
        if (!q) return true;
        const scopeLabel = formatScopeLabel(m.scope, contactMap).label.toLowerCase();
        return (
          m.title.toLowerCase().includes(q) ||
          m.content.toLowerCase().includes(q) ||
          m.scope.toLowerCase().includes(q) ||
          scopeLabel.includes(q)
        );
      })
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
  }, [memories, searchText, typeFilter, contactMap]);

  const sortedFeedback = useMemo(
    () =>
      [...feedback].sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
      ),
    [feedback],
  );

  const pendingSuggestionsCount = useMemo(
    () => suggestions.filter((s) => s.status === "pending").length,
    [suggestions],
  );

  const visibleSuggestions = useMemo(() => {
    const list = showAllSuggestions
      ? suggestions
      : suggestions.filter((s) => s.status === "pending");
    return [...list].sort((a, b) => {
      if (a.status === "pending" && b.status !== "pending") return -1;
      if (a.status !== "pending" && b.status === "pending") return 1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
  }, [suggestions, showAllSuggestions]);

  const avgEditPct = useMemo(() => {
    if (feedback.length === 0) return 0;
    const sum = feedback.reduce((acc, item) => acc + item.editDistanceRatio, 0);
    return Math.round((sum / feedback.length) * 100);
  }, [feedback]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !content.trim()) {
      onNotify("请填写经验标题与具体内容", "error");
      return;
    }

    const body: CreateMemoryRequest = {
      memoryType,
      scope,
      title: title.trim(),
      content: content.trim(),
      priority: Math.min(100, Math.max(0, Math.round(priority))),
      enabled: true,
    };

    setCreating(true);
    try {
      const { memory } = await createMemory(body);
      onMemoryCreated(memory);
      setTitle("");
      setContent("");
      onNotify(`已新增经验条目「${memory.title}」并同步检索索引`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "新增经验条目失败";
      onNotify(msg, "error");
    } finally {
      setCreating(false);
    }
  };

  const handleStartEdit = (memory: Memory) => {
    setEditingMemoryId(memory.id);
    setEditMemoryType(memory.memoryType);
    setEditScope(memory.scope);
    setEditTitle(memory.title);
    setEditContent(memory.content);
    setEditPriority(memory.priority);
  };

  const handleCancelEdit = () => {
    setEditingMemoryId(null);
  };

  const handleSaveEdit = async (memory: Memory) => {
    if (!editTitle.trim() || !editContent.trim()) {
      onNotify("经验标题与具体内容不能为空", "error");
      return;
    }

    setSavingEdit(true);
    try {
      const { memory: updated } = await updateMemory(memory.id, {
        memoryType: editMemoryType,
        scope: editScope,
        title: editTitle.trim(),
        content: editContent.trim(),
        priority: Math.min(100, Math.max(0, Math.round(editPriority))),
      });
      onMemoryUpdated(updated);
      setEditingMemoryId(null);
      onNotify(`已更新经验条目「${updated.title}」`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "保存经验修改失败";
      onNotify(msg, "error");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleToggleEnabled = async (memory: Memory) => {
    setBusyMemoryId(memory.id);
    try {
      const { memory: updated } = await updateMemory(memory.id, {
        enabled: !memory.enabled,
      });
      onMemoryUpdated(updated);
      onNotify(
        updated.enabled
          ? `已启用「${updated.title}」`
          : `已停用「${updated.title}」`,
        "info",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "更新状态失败";
      onNotify(msg, "error");
    } finally {
      setBusyMemoryId(null);
    }
  };

  const handleDelete = async (memory: Memory) => {
    setBusyMemoryId(memory.id);
    try {
      await deleteMemory(memory.id);
      if (editingMemoryId === memory.id) {
        setEditingMemoryId(null);
      }
      onMemoryDeleted(memory.id);
      onNotify(`已删除经验条目「${memory.title}」`, "info");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "删除失败";
      onNotify(msg, "error");
    } finally {
      setBusyMemoryId(null);
    }
  };

  const handleAnalyzeSuggestions = async () => {
    setAnalyzingSuggestions(true);
    try {
      const res = await analyzeLearningSuggestions();
      onSuggestionsUpdated(res.suggestions);
      if (res.createdCount > 0) {
        onNotify(
          `分析完成：新发现 ${res.createdCount} 条可沉淀经验建议，请核验后采纳`,
          "success",
        );
      } else {
        onNotify(
          "已完成全量改稿样本扫描，暂未发现新的重复偏好规律",
          "info",
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "分析改稿样本失败";
      onNotify(msg, "error");
    } finally {
      setAnalyzingSuggestions(false);
    }
  };

  const handleAcceptSuggestion = async (suggestion: LearningSuggestion) => {
    setBusySuggestionId(suggestion.id);
    try {
      const res = await acceptLearningSuggestion(suggestion.id);
      onSuggestionsUpdated(
        suggestions.map((s) => (s.id === res.suggestion.id ? res.suggestion : s)),
      );
      if (res.memory) {
        onMemoryCreated(res.memory);
      }
      if (res.contact) {
        onContactUpdated(res.contact);
      }
      const effectText = res.memory
        ? `已写入经验库「${res.memory.title}」`
        : res.contact
          ? `已更新「${res.contact.displayName}」默认语气为 ${TONE_LABELS[res.contact.tonePreset]}`
          : "已采纳该建议";
      onNotify(effectText, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "采纳建议失败";
      onNotify(msg, "error");
    } finally {
      setBusySuggestionId(null);
    }
  };

  const handleDismissSuggestion = async (suggestion: LearningSuggestion) => {
    setBusySuggestionId(suggestion.id);
    try {
      const res = await dismissLearningSuggestion(suggestion.id);
      onSuggestionsUpdated(
        suggestions.map((s) => (s.id === res.suggestion.id ? res.suggestion : s)),
      );
      onNotify(`已忽略建议「${suggestion.title}」`, "info");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "忽略建议失败";
      onNotify(msg, "error");
    } finally {
      setBusySuggestionId(null);
    }
  };

  const isCustomEditScope =
    editScope !== "global" &&
    editScope !== "domain:work" &&
    editScope !== "domain:personal" &&
    !contacts.some((c) => `contact:${c.id}` === editScope);

  return (
    <div className="space-y-5">
      {/* Clean Underline Sub-Tab Bar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-black/[0.06]">
        <div className="flex items-center gap-6" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "work"}
            onClick={() => setSubTab("work")}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 pb-3 text-[13.5px] transition-colors ${
              subTab === "work"
                ? "border-neutral-950 font-medium text-neutral-950"
                : "border-transparent text-neutral-500 hover:text-neutral-900"
            }`}
          >
            <span>工作大盘</span>
            <span className="font-mono tabular-nums text-[11.5px] text-neutral-400">
              {workDashboard?.items.length ?? 0}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={subTab === "memories"}
            onClick={() => setSubTab("memories")}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 pb-3 text-[13.5px] transition-colors ${
              subTab === "memories"
                ? "border-neutral-950 font-medium text-neutral-950"
                : "border-transparent text-neutral-500 hover:text-neutral-900"
            }`}
          >
            <span>规则与常识</span>
            <span className="font-mono tabular-nums text-[11.5px] text-neutral-400">
              {memories.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={subTab === "feedback"}
            onClick={() => setSubTab("feedback")}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 pb-3 text-[13.5px] transition-colors ${
              subTab === "feedback"
                ? "border-neutral-950 font-medium text-neutral-950"
                : "border-transparent text-neutral-500 hover:text-neutral-900"
            }`}
          >
            <span>改稿样本</span>
            <span className="font-mono tabular-nums text-[11.5px] text-neutral-400">
              {feedback.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={subTab === "suggestions"}
            onClick={() => setSubTab("suggestions")}
            className={`-mb-px inline-flex items-center gap-1.5 border-b-2 pb-3 text-[13.5px] transition-colors ${
              subTab === "suggestions"
                ? "border-neutral-950 font-medium text-neutral-950"
                : "border-transparent text-neutral-500 hover:text-neutral-900"
            }`}
          >
            {pendingSuggestionsCount > 0 && (
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
            )}
            <span>提炼建议</span>
            <span className="font-mono tabular-nums text-[11.5px] text-neutral-400">
              {pendingSuggestionsCount}
            </span>
          </button>
        </div>

        {subTab === "feedback" && (
          <p className="pb-3 text-[12px] text-neutral-400">
            平均改稿幅度{" "}
            <span className="font-mono tabular-nums text-neutral-600">
              {avgEditPct}%
            </span>
          </p>
        )}
      </div>

      {/* SUB-TAB 0: CORE WORK DASHBOARD (Phase 6) */}
      {subTab === "work" && (
        <WorkDashboardPanel
          dashboard={workDashboard}
          loading={workDashboardLoading}
          loadError={workDashboardError}
          onDashboardChanged={onWorkDashboardChanged}
          onRefreshDashboard={onRefreshWorkDashboard}
          onNotify={onNotify}
        />
      )}

      {/* SUB-TAB 1: MEMORIES */}
      {subTab === "memories" && (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[290px_minmax(0,1fr)]">
          {/* Left: Clean Create Form */}
          <div className="rounded-xl border border-black/[0.08] bg-[#fafaf9] p-4">
            <h3 className="mb-3 text-[13px] font-semibold text-neutral-950">
              新增规则或常识
            </h3>

            <form onSubmit={(e) => void handleCreate(e)} className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                    类型
                  </label>
                  <select
                    value={memoryType}
                    onChange={(e) => setMemoryType(e.target.value as MemoryType)}
                    className="workbench-input py-1.5 text-xs"
                  >
                    {MEMORY_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {MEMORY_TYPE_META[t].label} ({t})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                    隐私作用域
                  </label>
                  <select
                    value={scope}
                    onChange={(e) => setScope(e.target.value)}
                    className="workbench-input py-1.5 text-xs"
                  >
                    <option value="global">全局 (global)</option>
                    <option value="domain:work">工作域 (domain:work)</option>
                    <option value="domain:personal">个人域 (domain:personal)</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={`contact:${c.id}`}>
                        专属: {c.displayName}
                        {c.disambiguationHint ? ` (${c.disambiguationHint})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11px] font-medium text-zinc-600">
                    优先级 (0 - 100)
                  </label>
                  <span className="font-mono tabular-nums text-[11px] font-medium text-zinc-900">
                    P{priority}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={priority}
                  onChange={(e) => setPriority(Number(e.target.value))}
                  className="w-full accent-zinc-900"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                  标题
                </label>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="如：测试环境访问地址 / 周三排期规则"
                  className="workbench-input py-1.5 text-xs"
                />
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                  规则 / 事实内容
                </label>
                <textarea
                  rows={4}
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  placeholder="填写准确口径、链接、排期偏好或对外红线规则..."
                  className="workbench-input resize-y text-xs leading-relaxed"
                />
              </div>

              <button
                type="submit"
                disabled={creating}
                className="btn-primary w-full py-2"
              >
                {creating ? (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin"
                    strokeWidth={1.75}
                  />
                ) : (
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                <span>保存至经验库</span>
              </button>
            </form>
          </div>

          {/* Right: Filter Bar + Flat Bordered List */}
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[220px] flex-1">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="检索标题、正文或作用域..."
                  className="workbench-input py-1.5 pl-8 text-xs"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setTypeFilter("all")}
                  className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    typeFilter === "all"
                      ? "bg-zinc-900 text-white"
                      : "border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
                  }`}
                >
                  全部
                </button>
                {MEMORY_TYPES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTypeFilter(t)}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      typeFilter === t
                        ? "bg-zinc-900 text-white"
                        : "border border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
                    }`}
                  >
                    {MEMORY_TYPE_META[t].label}
                  </button>
                ))}
              </div>
            </div>

            {filteredMemories.length === 0 ? (
              <div className="rounded-lg border border-zinc-200 bg-white p-12 text-center text-xs text-zinc-400">
                暂无符合条件的经验与规则记录
              </div>
            ) : (
              <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 bg-white">
                {filteredMemories.map((mem) => {
                  const typeMeta = MEMORY_TYPE_META[mem.memoryType];
                  const scopeMeta = formatScopeLabel(mem.scope, contactMap);
                  const isBusy = busyMemoryId === mem.id;
                  const isEditing = editingMemoryId === mem.id;

                  return (
                    <div
                      key={mem.id}
                      className={`p-4 transition-colors ${
                        isEditing
                          ? "bg-[#fafafa]"
                          : mem.enabled
                            ? "hover:bg-[#fafafa]/60"
                            : "bg-[#fafafa]/40 opacity-65"
                      }`}
                    >
                      {isEditing ? (
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium text-zinc-950">
                              编辑经验条目
                            </span>
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={handleCancelEdit}
                              className="btn-secondary px-2 py-1"
                            >
                              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                              <span>取消编辑</span>
                            </button>
                          </div>

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                                类型
                              </label>
                              <select
                                value={editMemoryType}
                                onChange={(e) =>
                                  setEditMemoryType(e.target.value as MemoryType)
                                }
                                className="workbench-input py-1.5 text-xs"
                              >
                                {MEMORY_TYPES.map((t) => (
                                  <option key={t} value={t}>
                                    {MEMORY_TYPE_META[t].label} ({t})
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div>
                              <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                                隐私作用域
                              </label>
                              <select
                                value={editScope}
                                onChange={(e) => setEditScope(e.target.value)}
                                className="workbench-input py-1.5 text-xs"
                              >
                                <option value="global">全局 (global)</option>
                                <option value="domain:work">
                                  工作域 (domain:work)
                                </option>
                                <option value="domain:personal">
                                  个人域 (domain:personal)
                                </option>
                                {contacts.map((c) => (
                                  <option key={c.id} value={`contact:${c.id}`}>
                                    专属: {c.displayName}
                                    {c.disambiguationHint
                                      ? ` (${c.disambiguationHint})`
                                      : ""}
                                  </option>
                                ))}
                                {isCustomEditScope && (
                                  <option value={editScope}>{editScope}</option>
                                )}
                              </select>
                            </div>

                            <div>
                              <div className="mb-1 flex items-center justify-between">
                                <label className="text-[11px] font-medium text-zinc-600">
                                  优先级
                                </label>
                                <span className="font-mono tabular-nums text-[11px] font-medium text-zinc-900">
                                  P{editPriority}
                                </span>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={100}
                                value={editPriority}
                                onChange={(e) =>
                                  setEditPriority(Number(e.target.value))
                                }
                                className="mt-1.5 w-full accent-zinc-900"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                              标题
                            </label>
                            <input
                              type="text"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              className="workbench-input py-1.5 text-xs"
                            />
                          </div>

                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-zinc-600">
                              规则 / 事实内容
                            </label>
                            <textarea
                              rows={3}
                              value={editContent}
                              onChange={(e) => setEditContent(e.target.value)}
                              className="workbench-input resize-y text-xs leading-relaxed"
                            />
                          </div>

                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={handleCancelEdit}
                              className="btn-secondary"
                            >
                              取消编辑
                            </button>
                            <button
                              type="button"
                              disabled={savingEdit}
                              onClick={() => void handleSaveEdit(mem)}
                              className="btn-primary"
                            >
                              {savingEdit ? (
                                <Loader2
                                  className="h-3.5 w-3.5 animate-spin"
                                  strokeWidth={1.75}
                                />
                              ) : (
                                <Save className="h-3.5 w-3.5" strokeWidth={1.75} />
                              )}
                              <span>保存修改</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[10px] font-medium text-zinc-700">
                                {typeMeta.label}
                              </span>
                              <span className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] text-zinc-600">
                                {scopeMeta.label}
                              </span>
                              <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono tabular-nums text-[10px] font-medium text-zinc-600">
                                P{mem.priority}
                              </span>
                              <h4 className="text-[13px] font-medium text-zinc-950">
                                {mem.title}
                              </h4>
                              {!mem.enabled && (
                                <span className="rounded border border-zinc-200 bg-zinc-100 px-1.5 py-px text-[10px] text-zinc-500">
                                  已停用
                                </span>
                              )}
                            </div>

                            <p className="whitespace-pre-wrap text-xs leading-relaxed text-zinc-600">
                              {mem.content}
                            </p>

                            <div className="font-mono tabular-nums text-[11px] text-zinc-400">
                              更新于 {formatDateTime(mem.updatedAt)}
                              {mem.expiresAt &&
                                ` · 有效期至 ${formatDateTime(mem.expiresAt)}`}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleStartEdit(mem)}
                              className="btn-secondary px-2 py-1"
                            >
                              <Pencil className="h-3 w-3" strokeWidth={1.75} />
                              <span>编辑</span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleToggleEnabled(mem)}
                              className="btn-secondary px-2 py-1"
                              title={mem.enabled ? "点击停用" : "点击启用"}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  mem.enabled ? "bg-emerald-500" : "bg-zinc-300"
                                }`}
                              />
                              <span>{mem.enabled ? "停用" : "启用"}</span>
                            </button>

                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleDelete(mem)}
                              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-400 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                              title="删除"
                              aria-label={`删除 ${mem.title}`}
                            >
                              {isBusy ? (
                                <Loader2
                                  className="h-3.5 w-3.5 animate-spin"
                                  strokeWidth={1.75}
                                />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                              )}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: STYLE FEEDBACK DIFF CARDS */}
      {subTab === "feedback" && (
        <div className="space-y-3.5">
          {sortedFeedback.length === 0 ? (
            <div className="rounded-lg border border-zinc-200 bg-white p-12 text-center">
              <p className="text-xs font-medium text-zinc-800">
                尚无修改即学习样本
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs text-zinc-500">
                在审批工作台对任意草稿执行润色或手改并点击「确认发送」后，系统将自动对比 AI 原稿与机主终稿并沉淀到此视图。
              </p>
            </div>
          ) : (
            sortedFeedback.map((item) => {
              const contact = contactMap.get(item.contactId);
              const editPct = Math.round(item.editDistanceRatio * 100);
              const diff = computeTextDiff(
                item.aiOriginalDraft,
                item.humanFinalText,
              );
              const polishLabel =
                POLISH_TAG_LABELS[item.polishTag] ??
                (item.polishTag || "直接采纳");

              return (
                <article
                  key={item.id}
                  className="overflow-hidden rounded-lg border border-zinc-200 bg-white"
                >
                  {/* Diff Card Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-[#fafafa] px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-medium text-zinc-950">
                        {contact?.displayName ??
                          `联系人 ${item.contactId.slice(0, 8)}`}
                      </span>
                      <span className="rounded border border-zinc-200 bg-white px-1.5 py-px text-[10px] text-zinc-600">
                        {RELATION_LABELS[item.relationTag]}
                      </span>
                      <span className="rounded border border-zinc-200 bg-white px-1.5 py-px text-[10px] text-zinc-700">
                        {polishLabel}
                      </span>
                      <span className="font-mono tabular-nums text-[11px] text-zinc-500">
                        编辑距离 {editPct}%
                      </span>
                    </div>
                    <span className="font-mono tabular-nums text-[11px] text-zinc-400">
                      {formatDateTime(item.createdAt)}
                    </span>
                  </div>

                  {/* Incoming Context */}
                  <div className="space-y-1 border-b border-zinc-200/80 bg-white px-4 py-2.5 text-xs">
                    <div className="flex items-baseline gap-2">
                      <span className="shrink-0 text-[11px] font-medium text-zinc-400">
                        对方来信
                      </span>
                      <span className="text-zinc-700">{item.incomingText}</span>
                    </div>
                    {item.userInstruction.trim() !== "" && (
                      <div className="flex items-baseline gap-2">
                        <span className="shrink-0 text-[11px] font-medium text-zinc-400">
                          改写指令
                        </span>
                        <span className="text-zinc-900">
                          {item.userInstruction}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Side-by-Side Architectural Diff */}
                  <div className="grid grid-cols-1 divide-y divide-zinc-200 md:grid-cols-2 md:divide-x md:divide-y-0">
                    <div className="flex flex-col">
                      <div className="flex items-center justify-between border-b border-zinc-200/70 bg-[#fafafa] px-4 py-1.5 text-[11px]">
                        <span className="font-medium text-zinc-600">AI 原稿</span>
                        <span className="font-mono text-[10px] text-red-600">
                          - 删除 / 替换
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap px-4 py-3 text-xs leading-relaxed text-zinc-700">
                        {diff.left.map((tok, i) =>
                          tok.type === "removed" ? (
                            <mark
                              key={i}
                              className="rounded-sm bg-red-100/85 px-0.5 text-red-900 line-through decoration-red-400"
                            >
                              {tok.text}
                            </mark>
                          ) : (
                            <React.Fragment key={i}>{tok.text}</React.Fragment>
                          ),
                        )}
                      </p>
                    </div>

                    <div className="flex flex-col">
                      <div className="flex items-center justify-between border-b border-zinc-200/70 bg-[#fafafa] px-4 py-1.5 text-[11px]">
                        <span className="font-medium text-zinc-900">机主终稿</span>
                        <span className="font-mono text-[10px] text-emerald-700">
                          + 新增 / 改写
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap px-4 py-3 text-xs leading-relaxed text-zinc-900">
                        {diff.right.map((tok, i) =>
                          tok.type === "added" ? (
                            <mark
                              key={i}
                              className="rounded-sm bg-emerald-100/85 px-0.5 text-emerald-950"
                            >
                              {tok.text}
                            </mark>
                          ) : (
                            <React.Fragment key={i}>{tok.text}</React.Fragment>
                          ),
                        )}
                      </p>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>
      )}

      {/* SUB-TAB 3: SMART LEARNING SUGGESTIONS */}
      {subTab === "suggestions" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-xs font-semibold text-zinc-950">
                智能经验提炼建议
              </h3>
              <p className="mt-0.5 text-xs text-zinc-500">
                自动扫描历史改稿规律，生成可复用的语气偏好、硬规则或 FAQ 建议，经确认后写入生效。
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-md border border-zinc-200 bg-[#fafafa] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setShowAllSuggestions(false)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    !showAllSuggestions
                      ? "bg-white text-zinc-950 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-800"
                  }`}
                >
                  待确认 ({pendingSuggestionsCount})
                </button>
                <button
                  type="button"
                  onClick={() => setShowAllSuggestions(true)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    showAllSuggestions
                      ? "bg-white text-zinc-950 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-800"
                  }`}
                >
                  全部 ({suggestions.length})
                </button>
              </div>

              <button
                type="button"
                disabled={analyzingSuggestions}
                onClick={() => void handleAnalyzeSuggestions()}
                className="btn-primary"
              >
                {analyzingSuggestions ? (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin"
                    strokeWidth={1.75}
                  />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
                <span>立即分析改稿样本</span>
              </button>
            </div>
          </div>

          {visibleSuggestions.length === 0 ? (
            <div className="rounded-lg border border-zinc-200 bg-white p-12 text-center">
              <p className="text-xs font-medium text-zinc-800">
                {showAllSuggestions
                  ? "暂无智能提炼建议记录"
                  : "当前没有待确认的提炼建议"}
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs text-zinc-500">
                点击右上角「立即分析改稿样本」，系统将扫描历史修改样本并自动提炼可复用的语气偏好、硬规则或 FAQ 模板。
              </p>
            </div>
          ) : (
            <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 bg-white">
              {visibleSuggestions.map((s) => {
                const typeMeta = LEARNING_SUGGESTION_TYPE_META[s.suggestionType];
                const scopeMeta = formatScopeLabel(s.scope, contactMap);
                const targetContact = s.contactId
                  ? contactMap.get(s.contactId)
                  : undefined;
                const isBusy = busySuggestionId === s.id;

                return (
                  <article
                    key={s.id}
                    className={`flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between ${
                      s.status !== "pending" ? "bg-[#fafafa]/50 opacity-70" : ""
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[10px] font-medium text-zinc-700">
                          {typeMeta.label}
                        </span>
                        <span className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] text-zinc-600">
                          {scopeMeta.label}
                        </span>
                        <span className="font-mono tabular-nums text-[11px] text-zinc-500">
                          基于 {s.evidenceCount} 条改稿
                        </span>
                        <span className="inline-flex items-center gap-1 text-[11px] font-medium">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              s.status === "pending"
                                ? "bg-amber-500"
                                : s.status === "accepted"
                                  ? "bg-emerald-500"
                                  : "bg-zinc-300"
                            }`}
                          />
                          <span
                            className={
                              s.status === "pending"
                                ? "text-amber-800"
                                : s.status === "accepted"
                                  ? "text-emerald-700"
                                  : "text-zinc-500"
                            }
                          >
                            {s.status === "pending"
                              ? "待确认"
                              : s.status === "accepted"
                                ? "已采纳"
                                : "已忽略"}
                          </span>
                        </span>
                      </div>

                      <h4 className="text-[13px] font-medium text-zinc-950">
                        {s.title}
                      </h4>

                      <p className="whitespace-pre-wrap rounded-md border border-zinc-200/80 bg-[#fafafa] px-3 py-2 text-xs leading-relaxed text-zinc-700">
                        {s.content}
                      </p>

                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
                        {targetContact && (
                          <span>
                            目标联系人：
                            <span className="font-medium text-zinc-800">
                              {targetContact.displayName}
                            </span>
                          </span>
                        )}
                        {s.relationTag && (
                          <span>关系：{RELATION_LABELS[s.relationTag]}</span>
                        )}
                        {s.proposedTone && (
                          <span>
                            推荐语气：
                            <span className="font-medium text-zinc-900">
                              {TONE_LABELS[s.proposedTone]}
                            </span>
                          </span>
                        )}
                        <span className="font-mono tabular-nums text-zinc-400">
                          {formatDateTime(s.updatedAt)}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 sm:pt-1">
                      {s.status === "pending" ? (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDismissSuggestion(s)}
                            className="btn-secondary"
                          >
                            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                            <span>忽略</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleAcceptSuggestion(s)}
                            className="btn-primary"
                          >
                            {isBusy ? (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin"
                                strokeWidth={1.75}
                              />
                            ) : (
                              <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                            )}
                            <span>采纳写入</span>
                          </button>
                        </>
                      ) : (
                        <span className="text-[11px] text-zinc-400">
                          {s.status === "accepted" ? "已生效" : "已归档忽略"}
                        </span>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
