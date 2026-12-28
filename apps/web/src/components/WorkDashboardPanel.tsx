"use client";

import React, { useState } from "react";
import {
  WORK_ITEM_STAGES_BY_KIND,
  type WorkDashboardResponse,
  type WorkItem,
  type WorkItemKind,
  type WorkVisibility,
} from "@echo-relay/shared";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FolderGit2,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  ackWorkDrift,
  createWorkItem,
  deleteWorkItem,
  pickWorkFoldersViaApi,
  reconcileWorkDashboardApi,
  resolveWorkDrift,
  updateWorkItem,
} from "@/lib/api";
import { isTauriDesktop, pickWorkspaceFoldersDesktop } from "@/lib/desktop-bridge";
import {
  WORK_HEALTH_META,
  WORK_KIND_LABELS,
  WORK_VISIBILITY_LABELS,
  formatDateTime,
} from "@/lib/labels";

interface WorkDashboardPanelProps {
  dashboard: WorkDashboardResponse | null;
  loading?: boolean;
  loadError?: string | null;
  onDashboardChanged: (next: WorkDashboardResponse) => void;
  onRefreshDashboard: () => Promise<void>;
  onNotify: (message: string, tone?: "success" | "error" | "info") => void;
}

const ETA_QUICK_PICKS = ["今日内", "本周内", "评估中", "暂不定"] as const;
const WORK_KINDS: WorkItemKind[] = ["product", "business", "infra", "personal"];
const WORK_VISIBILITIES: WorkVisibility[] = [
  "team_internal",
  "cross_dept_summary",
  "external_safe",
  "private_only",
];

interface ItemDraft {
  stage: string;
  visibility: WorkVisibility;
  ownerStatement: string;
  ownerEta: string;
  nextStep: string;
  workspaceRootsText: string;
  aliasesText: string;
}

function toItemDraft(item: WorkItem): ItemDraft {
  return {
    stage: item.stage,
    visibility: item.visibility,
    ownerStatement: item.ownerStatement,
    ownerEta: item.ownerEta,
    nextStep: item.nextStep,
    workspaceRootsText: item.workspaceRoots.join("\n"),
    aliasesText: item.aliases.join(", "),
  };
}

export function WorkDashboardPanel({
  dashboard,
  loading = false,
  loadError = null,
  onDashboardChanged,
  onRefreshDashboard,
  onNotify,
}: WorkDashboardPanelProps) {
  const [reconcilingAll, setReconcilingAll] = useState(false);
  const [reconcilingItemId, setReconcilingItemId] = useState<string | null>(null);
  const [pickingFolderFor, setPickingFolderFor] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  // New project form
  const [name, setName] = useState("");
  const [kind, setKind] = useState<WorkItemKind>("product");
  const [stage, setStage] = useState<string>(WORK_ITEM_STAGES_BY_KIND.product[1]);
  const [visibility, setVisibility] = useState<WorkVisibility>("team_internal");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [aliasesText, setAliasesText] = useState("");
  const [ownerStatement, setOwnerStatement] = useState("");
  const [ownerEta, setOwnerEta] = useState("");
  const [creating, setCreating] = useState(false);

  // Per-item draft edits
  const [drafts, setDrafts] = useState<Record<string, ItemDraft>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busyDriftId, setBusyDriftId] = useState<string | null>(null);

  const items = dashboard?.items ?? [];
  const drifts = (dashboard?.drifts ?? []).filter((d) => d.status !== "resolved");
  const trust = dashboard?.trust;

  const getDraft = (item: WorkItem): ItemDraft => drafts[item.id] ?? toItemDraft(item);

  const patchDraft = (item: WorkItem, patch: Partial<ItemDraft>) => {
    setDrafts((prev) => ({
      ...prev,
      [item.id]: {
        ...(prev[item.id] ?? toItemDraft(item)),
        ...patch,
      },
    }));
  };

  const isDirty = (item: WorkItem): boolean => {
    const d = drafts[item.id];
    if (!d) return false;
    const orig = toItemDraft(item);
    return (
      d.stage !== orig.stage ||
      d.visibility !== orig.visibility ||
      d.ownerStatement !== orig.ownerStatement ||
      d.ownerEta !== orig.ownerEta ||
      d.nextStep !== orig.nextStep ||
      d.workspaceRootsText !== orig.workspaceRootsText ||
      d.aliasesText !== orig.aliasesText
    );
  };

  const parsePathLines = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );

  const pickFoldersNative = async (targetKey: string): Promise<string[]> => {
    setPickingFolderFor(targetKey);
    try {
      let picked: string[] = [];
      if (isTauriDesktop()) {
        const res = await pickWorkspaceFoldersDesktop();
        if (Array.isArray(res)) {
          picked = res;
        } else {
          const fallback = await pickWorkFoldersViaApi();
          picked = fallback.paths ?? [];
        }
      } else {
        const res = await pickWorkFoldersViaApi();
        picked = res.paths ?? [];
      }
      return picked.map((p) => p.trim()).filter(Boolean);
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "打开文件夹选择器失败，可直接粘贴绝对路径",
        "error",
      );
      return [];
    } finally {
      setPickingFolderFor(null);
    }
  };

  const handlePickFoldersForCreate = async () => {
    const picked = await pickFoldersNative("create");
    if (picked.length === 0) return;
    const merged = Array.from(new Set([...parsePathLines(workspaceRoot), ...picked]));
    setWorkspaceRoot(merged.join("\n"));
    if (!name.trim() && picked.length === 1) {
      const folderName = picked[0].split(/[\\/]/).filter(Boolean).pop() ?? "";
      if (folderName) setName(folderName);
    }
    onNotify(`已添加 ${picked.length} 个本地目录`, "success");
  };

  const handlePickFoldersForItem = async (item: WorkItem) => {
    const picked = await pickFoldersNative(item.id);
    if (picked.length === 0) return;
    const current = parsePathLines(getDraft(item).workspaceRootsText);
    const merged = Array.from(new Set([...current, ...picked]));
    patchDraft(item, { workspaceRootsText: merged.join("\n") });
    onNotify(`已添加 ${picked.length} 个本地目录，点击「保存」生效`, "info");
  };

  const handleReconcile = async (workItemId?: string, force: boolean = false) => {
    if (workItemId) setReconcilingItemId(workItemId);
    else setReconcilingAll(true);
    try {
      const res = await reconcileWorkDashboardApi({ workItemId, force });
      onDashboardChanged({
        trust: res.trust,
        items: res.items,
        drifts: res.drifts,
        lastRun: res.run,
        externalSnapshots: dashboard?.externalSnapshots,
      });
      onNotify(
        `增量对账完成：扫描 ${res.run.scannedItems} 个项目，更新 ${res.run.changedItems} 份快照`,
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "工作大盘对账失败", "error");
    } finally {
      setReconcilingAll(false);
      setReconcilingItemId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      onNotify("请填写项目名称", "error");
      return;
    }
    setCreating(true);
    try {
      const workspaceRoots = workspaceRoot
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const aliases = aliasesText
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const { item } = await createWorkItem({
        name: name.trim(),
        kind,
        stage,
        privacyDomain: kind === "personal" ? "personal" : "work",
        visibility,
        workspaceRoots,
        aliases,
        ownerStatement: ownerStatement.trim(),
        ownerEta: ownerEta.trim(),
        nextStep: "",
        blockers: [],
        active: true,
      });
      setName("");
      setWorkspaceRoot("");
      setAliasesText("");
      setOwnerStatement("");
      setOwnerEta("");
      setShowCreateForm(false);
      if (workspaceRoots.length > 0) {
        await handleReconcile(item.id, true);
      } else {
        await onRefreshDashboard();
        onNotify(`已登记项目「${item.name}」`, "success");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "登记项目失败", "error");
    } finally {
      setCreating(false);
    }
  };

  const handleSaveItem = async (item: WorkItem) => {
    const d = getDraft(item);
    const orig = toItemDraft(item);
    const patch: Record<string, unknown> = { expectedUpdatedAt: item.updatedAt };
    if (d.stage !== orig.stage) patch.stage = d.stage;
    if (d.visibility !== orig.visibility) patch.visibility = d.visibility;
    if (d.ownerStatement !== orig.ownerStatement) patch.ownerStatement = d.ownerStatement.trim();
    if (d.ownerEta !== orig.ownerEta) patch.ownerEta = d.ownerEta.trim();
    if (d.nextStep !== orig.nextStep) patch.nextStep = d.nextStep.trim();
    if (d.workspaceRootsText !== orig.workspaceRootsText) {
      patch.workspaceRoots = d.workspaceRootsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (d.aliasesText !== orig.aliasesText) {
      patch.aliases = d.aliasesText
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    setSavingId(item.id);
    try {
      await updateWorkItem(item.id, patch);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      await onRefreshDashboard();
      onNotify(`已保存「${item.name}」配置（机主口径与 ETA 永不被自动扫描覆盖）`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSavingId(null);
    }
  };

  const handleDeleteItem = async (item: WorkItem) => {
    setDeletingId(item.id);
    try {
      await deleteWorkItem(item.id);
      await onRefreshDashboard();
      onNotify(`已移除项目「${item.name}」`, "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "删除失败", "error");
    } finally {
      setDeletingId(null);
    }
  };

  const handleDriftAction = async (driftId: string, action: "ack" | "resolve") => {
    setBusyDriftId(driftId);
    try {
      if (action === "ack") await ackWorkDrift(driftId);
      else await resolveWorkDrift(driftId);
      await onRefreshDashboard();
      onNotify(action === "ack" ? "已标记知道了（条件不变不再提醒）" : "已标记处理完成", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "处理漂移失败", "error");
    } finally {
      setBusyDriftId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Trust & Completeness Header (P2-05: explicit loading/error states, never fake 0/0 green) */}
      {loadError && !dashboard ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-3">
          <div className="flex items-center gap-2 text-[13px] text-rose-800">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>工作大盘加载失败：{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void onRefreshDashboard()}
            className="btn-secondary py-1 text-[12px]"
          >
            重试加载
          </button>
        </div>
      ) : loading && !dashboard ? (
        <div className="flex items-center gap-2 rounded-xl border border-black/[0.08] bg-[#fafaf9] px-4 py-3 text-[13px] text-neutral-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在加载核心工作大盘与对账可信度...</span>
        </div>
      ) : (
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
            !trust || trust.trustDegraded || loadError
              ? "border-amber-200 bg-amber-50/60"
              : "border-emerald-200/80 bg-emerald-50/40"
          }`}
        >
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-2 text-[13px] font-medium text-neutral-900">
              {!trust || trust.trustDegraded || loadError ? (
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              ) : (
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
              )}
              <span>
                {loadError
                  ? `工作大盘刷新失败（当前显示上次缓存）：${loadError}`
                  : !trust
                    ? "工作大盘状态未知"
                    : trust.trustDegraded
                      ? "工作大盘可信度降级（涉及进度的回复将自动转人工确认）"
                      : `工作大盘新鲜可信 · ${trust.sourcesOk}/${trust.sourcesTotal} 数据源正常`}
              </span>
            </div>
            <p className="text-[12px] text-neutral-500">
              {trust?.reasons && trust.reasons.length > 0
                ? trust.reasons.join(" · ")
                : trust?.lastReconcileAt
                  ? `上次全量增量对账：${formatDateTime(trust.lastReconcileAt)}（${trust.ageMinutes ?? 0} 分钟前）· 仅扫已登记白名单目录`
                  : "点击右侧登记你的本地项目目录，AI 回复同事进度追问时会自动按授权级别读取最新进展"}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={reconcilingAll}
              onClick={() => void handleReconcile(undefined, false)}
              className="btn-secondary py-1.5 text-[12px]"
              title="按指纹变化增量刷新（无变化仅更新核验时间，0 Token）"
            >
              {reconcilingAll ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>立即增量对账</span>
            </button>
            <button
              type="button"
              onClick={() => setShowCreateForm((v) => !v)}
              className="btn-primary py-1.5 text-[12px]"
            >
              {showCreateForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
              <span>{showCreateForm ? "收起表单" : "登记项目"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Create New Work Item Form */}
      {showCreateForm && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-3 rounded-xl border border-black/[0.08] bg-[#fafaf9] p-4"
        >
          <div className="text-[13px] font-medium text-neutral-900">
            登记白名单工作项目（绝不自动扫描未登记目录或 .env 密钥）
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">项目名称 *</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：EchoRelay 桌面版"
                className="workbench-input py-1.5 text-[13px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">类型与阶段</label>
              <div className="flex gap-1.5">
                <select
                  value={kind}
                  onChange={(e) => {
                    const nextKind = e.target.value as WorkItemKind;
                    setKind(nextKind);
                    setStage(WORK_ITEM_STAGES_BY_KIND[nextKind][1] ?? WORK_ITEM_STAGES_BY_KIND[nextKind][0]);
                  }}
                  className="workbench-select py-1.5 text-[12.5px]"
                >
                  {WORK_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {WORK_KIND_LABELS[k]}
                    </option>
                  ))}
                </select>
                <select
                  value={stage}
                  onChange={(e) => setStage(e.target.value)}
                  className="workbench-select flex-1 py-1.5 text-[12.5px]"
                >
                  {WORK_ITEM_STAGES_BY_KIND[kind].map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">可见权限（ACL）</label>
              <select
                value={visibility}
                onChange={(e) => setVisibility(e.target.value as WorkVisibility)}
                className="workbench-select w-full py-1.5 text-[12.5px]"
              >
                {WORK_VISIBILITIES.map((v) => (
                  <option key={v} value={v}>
                    {WORK_VISIBILITY_LABELS[v]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11.5px] text-neutral-500">
                  本地白名单目录（支持 Git 仓库或普通项目文件夹）
                </label>
                <button
                  type="button"
                  disabled={pickingFolderFor === "create"}
                  onClick={() => void handlePickFoldersForCreate()}
                  className="inline-flex items-center gap-1 rounded-md border border-black/[0.12] bg-white px-2.5 py-0.5 text-[11.5px] font-medium text-neutral-800 transition hover:bg-neutral-100 disabled:opacity-50"
                >
                  {pickingFolderFor === "create" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <FolderOpen className="h-3 w-3" />
                  )}
                  <span>选择文件夹</span>
                </button>
              </div>
              {parsePathLines(workspaceRoot).length > 0 && (
                <div className="mb-1.5 flex flex-wrap gap-1.5">
                  {parsePathLines(workspaceRoot).map((dir) => {
                    const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
                    return (
                      <span
                        key={dir}
                        title={dir}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2 py-0.5 font-mono text-[11px] text-neutral-700"
                      >
                        <FolderOpen className="h-3 w-3 shrink-0 text-neutral-400" />
                        <span className="truncate">{base}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next = parsePathLines(workspaceRoot).filter((p) => p !== dir);
                            setWorkspaceRoot(next.join("\n"));
                          }}
                          className="ml-0.5 text-neutral-400 hover:text-rose-600"
                          title="移除目录"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              <textarea
                rows={2}
                value={workspaceRoot}
                onChange={(e) => setWorkspaceRoot(e.target.value)}
                placeholder={"点击右上角「选择文件夹」，或手动粘贴绝对路径（一行一个）"}
                className="workbench-input py-1.5 font-mono text-[12px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">
                聊天检索别名（逗号分隔，方便识别同事口语简称）
              </label>
              <input
                type="text"
                value={aliasesText}
                onChange={(e) => setAliasesText(e.target.value)}
                placeholder="例如：桌面版, 企微助手, 自动回复"
                className="workbench-input py-1.5 text-[12.5px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">
                机主锁定对外口径（留空则使用自动脱敏进展）
              </label>
              <input
                type="text"
                value={ownerStatement}
                onChange={(e) => setOwnerStatement(e.target.value)}
                placeholder="例如：核心功能已完成，正在收尾回归测试"
                className="workbench-input py-1.5 text-[12.5px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11.5px] text-neutral-500">
                机主锁定预计交付 ETA（留空则禁止 AI 自动承诺时间）
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={ownerEta}
                  onChange={(e) => setOwnerEta(e.target.value)}
                  placeholder="例如：本周五"
                  className="workbench-input min-w-[120px] flex-1 py-1.5 text-[12.5px]"
                />
                {ETA_QUICK_PICKS.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setOwnerEta(p)}
                    className="rounded-md border border-black/[0.08] bg-white px-2 py-1 text-[11px] text-neutral-600 hover:bg-neutral-100"
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="btn-secondary py-1.5 text-[12px]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={creating}
              className="btn-primary py-1.5 text-[12px]"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              <span>登记并扫描</span>
            </button>
          </div>
        </form>
      )}

      {/* Registered Work Items */}
      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-black/[0.1] bg-[#fafaf9] px-6 py-10 text-center">
          <FolderGit2 className="mx-auto h-6 w-6 text-neutral-400" />
          <p className="mt-2 text-[13.5px] font-medium text-neutral-800">
            还没有登记工作大盘项目
          </p>
          <p className="mt-1 text-[12px] text-neutral-500">
            点击上方「登记项目」绑定本地 Git 仓库后，再在「联系人」里勾选授权谁能查看，同事问进展时 AI 就能给出带时间戳的准确回复。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const healthMeta = WORK_HEALTH_META[item.health] ?? WORK_HEALTH_META.green;
            const d = getDraft(item);
            const dirty = isDirty(item);
            const snap = item.currentSnapshot;

            return (
              <div
                key={item.id}
                className="rounded-xl border border-black/[0.08] bg-white p-4 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${healthMeta.dotClass}`} />
                      <span className="text-[14px] font-semibold text-neutral-950">
                        {item.name}
                      </span>
                      <span className="rounded-full border border-black/[0.08] bg-neutral-50 px-2 py-0.5 text-[11px] text-neutral-600">
                        {WORK_KIND_LABELS[item.kind]}
                      </span>
                      <span className={`rounded-full border px-2 py-0.5 text-[11px] ${healthMeta.badgeClass}`}>
                        {healthMeta.label}
                      </span>
                      {snap && (
                        <span className="font-mono text-[11px] text-neutral-400">
                          v{snap.version} · {formatDateTime(snap.observedAt)}
                        </span>
                      )}
                    </div>

                    {snap?.autoSummary ? (
                      <p className="text-[12.5px] leading-relaxed text-neutral-600">
                        <span className="mr-1.5 rounded bg-neutral-100 px-1.5 py-0.5 text-[10.5px] font-medium text-neutral-500">
                          {snap.sourceCoverage === "shallow_probe" ? "受控浅探" : "自动感知"}
                        </span>
                        {snap.autoSummary}
                      </p>
                    ) : (
                      <p className="text-[12px] text-neutral-400">
                        尚未生成自动感知快照，点击右侧刷新或等待定时增量对账。
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={reconcilingItemId === item.id}
                      onClick={() => void handleReconcile(item.id)}
                      className="btn-secondary py-1 text-[11.5px]"
                      title="仅刷新此项目的 Git 元数据与状态文档"
                    >
                      {reconcilingItemId === item.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3 w-3" />
                      )}
                      <span>刷新</span>
                    </button>
                    {dirty && (
                      <button
                        type="button"
                        disabled={savingId === item.id}
                        onClick={() => void handleSaveItem(item)}
                        className="btn-primary py-1 text-[11.5px]"
                      >
                        {savingId === item.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Save className="h-3 w-3" />
                        )}
                        <span>保存</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={deletingId === item.id}
                      onClick={() => void handleDeleteItem(item)}
                      className="rounded-lg p-1.5 text-neutral-400 hover:bg-rose-50 hover:text-rose-600"
                      title="移除此项目"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Inline quick controls: Stage, Visibility ACL, Owner Statement, ETA */}
                <div className="grid grid-cols-1 gap-2.5 border-t border-black/[0.06] pt-3 sm:grid-cols-2">
                  <div className="flex gap-2">
                    <div className="w-28 shrink-0">
                      <label className="mb-1 block text-[11px] text-neutral-400">阶段</label>
                      <select
                        value={d.stage}
                        onChange={(e) => patchDraft(item, { stage: e.target.value })}
                        className="workbench-select w-full py-1 text-[12px]"
                      >
                        {WORK_ITEM_STAGES_BY_KIND[item.kind].map((st) => (
                          <option key={st} value={st}>
                            {st}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="min-w-0 flex-1">
                      <label className="mb-1 block text-[11px] text-neutral-400">可见权限（ACL）</label>
                      <select
                        value={d.visibility}
                        onChange={(e) =>
                          patchDraft(item, { visibility: e.target.value as WorkVisibility })
                        }
                        className="workbench-select w-full py-1 text-[12px]"
                      >
                        {WORK_VISIBILITIES.map((v) => (
                          <option key={v} value={v}>
                            {WORK_VISIBILITY_LABELS[v]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] text-neutral-400">
                      预计交付 ETA（留空则遇排期追问强制转人工确认）
                    </label>
                    <div className="flex flex-wrap items-center gap-1">
                      <input
                        type="text"
                        value={d.ownerEta}
                        onChange={(e) => patchDraft(item, { ownerEta: e.target.value })}
                        placeholder="未锁定"
                        className="workbench-input min-w-[100px] flex-1 py-1 text-[12px]"
                      />
                      {ETA_QUICK_PICKS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => patchDraft(item, { ownerEta: p })}
                          className={`rounded border px-1.5 py-0.5 text-[10.5px] ${
                            d.ownerEta === p
                              ? "border-neutral-900 bg-neutral-900 text-white"
                              : "border-black/[0.08] bg-neutral-50 text-neutral-600 hover:bg-neutral-100"
                          }`}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[11px] text-neutral-400">
                      对外口径（优先于自动摘要；自动扫描永不覆盖）
                    </label>
                    <input
                      type="text"
                      value={d.ownerStatement}
                      onChange={(e) => patchDraft(item, { ownerStatement: e.target.value })}
                      placeholder="留空则对授权同事使用自动脱敏进展；对客户/群聊仅在填写对外口径并设为「对外安全口径」时可见"
                      className="workbench-input py-1.5 text-[12.5px]"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] text-neutral-400">下一步计划</label>
                    <input
                      type="text"
                      value={d.nextStep}
                      onChange={(e) => patchDraft(item, { nextStep: e.target.value })}
                      placeholder="例如：完成回归测试并发布 0.4.1"
                      className="workbench-input py-1 text-[12px]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-neutral-400">别名（逗号分隔）</label>
                    <input
                      type="text"
                      value={d.aliasesText}
                      onChange={(e) => patchDraft(item, { aliasesText: e.target.value })}
                      placeholder="例如：桌面版, 企微助手"
                      className="workbench-input py-1 text-[12px]"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-[11px] text-neutral-400">
                        已登记白名单目录（支持 Git 仓库或普通项目文件夹，一行一个绝对路径）
                      </label>
                      <button
                        type="button"
                        disabled={pickingFolderFor === item.id}
                        onClick={() => void handlePickFoldersForItem(item)}
                        className="inline-flex items-center gap-1 rounded-md border border-black/[0.1] bg-white px-2 py-0.5 text-[11px] font-medium text-neutral-700 transition hover:bg-neutral-100 disabled:opacity-50"
                      >
                        {pickingFolderFor === item.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <FolderOpen className="h-3 w-3" />
                        )}
                        <span>添加本地目录</span>
                      </button>
                    </div>
                    {parsePathLines(d.workspaceRootsText).length > 0 && (
                      <div className="mb-1.5 flex flex-wrap gap-1.5">
                        {parsePathLines(d.workspaceRootsText).map((dir) => {
                          const base = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
                          return (
                            <span
                              key={dir}
                              title={dir}
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-black/[0.08] bg-neutral-50 px-2 py-0.5 font-mono text-[11px] text-neutral-700"
                            >
                              <FolderOpen className="h-3 w-3 shrink-0 text-neutral-400" />
                              <span className="truncate">{base}</span>
                              <button
                                type="button"
                                onClick={() => {
                                  const next = parsePathLines(d.workspaceRootsText).filter(
                                    (p) => p !== dir,
                                  );
                                  patchDraft(item, { workspaceRootsText: next.join("\n") });
                                }}
                                className="ml-0.5 text-neutral-400 hover:text-rose-600"
                                title="移除目录"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    )}
                    <textarea
                      rows={2}
                      value={d.workspaceRootsText}
                      onChange={(e) => patchDraft(item, { workspaceRootsText: e.target.value })}
                      placeholder="点击右上角「添加本地目录」，或手动粘贴绝对路径"
                      className="workbench-input py-1 font-mono text-[11.5px]"
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Optional External Read-Only Snapshot Section (FR-609 / P2-06) */}
      {dashboard?.externalSnapshots?.enabled && (
        <div className="space-y-2 rounded-xl border border-black/[0.08] bg-[#fafaf9] p-4">
          <div className="flex items-center justify-between">
            <span className="text-[12.5px] font-semibold text-neutral-900">
              外部只读大盘快照 ({dashboard.externalSnapshots.items.length})
            </span>
            <span
              className={`text-[11px] ${
                dashboard.externalSnapshots.reachable ? "text-emerald-700" : "text-amber-700"
              }`}
            >
              {dashboard.externalSnapshots.reachable
                ? "只读已同步"
                : dashboard.externalSnapshots.error ?? "不可读"}
            </span>
          </div>
          {dashboard.externalSnapshots.items.length > 0 && (
            <div className="space-y-1.5">
              {dashboard.externalSnapshots.items.map((ext, i) => (
                <div
                  key={`${ext.name}-${i}`}
                  className="rounded-lg border border-black/[0.06] bg-white px-3 py-2 text-[12px]"
                >
                  <div className="flex items-center gap-2 font-medium text-neutral-800">
                    <span>{ext.name}</span>
                    {ext.stage && (
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[10.5px] text-neutral-600">
                        {ext.stage}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-neutral-600">{ext.summary}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Drifts Queue */}
      {drifts.length > 0 && (
        <div className="rounded-xl border border-amber-200/90 bg-amber-50/40 p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-[12.5px] font-semibold text-amber-900">
              待处理漂移 ({drifts.length})
            </span>
            <span className="text-[11px] text-amber-700">
              条件消失后下轮对账会自动收敛关闭
            </span>
          </div>
          <div className="space-y-2">
            {drifts.map((drift) => (
              <div
                key={drift.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200/80 bg-white px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-neutral-900">
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10.5px] text-amber-800">
                      {drift.severity}
                    </span>
                    <span>{drift.title}</span>
                    {drift.status === "acked" && (
                      <span className="text-[11px] text-neutral-400">（已忽略提醒）</span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-neutral-500">{drift.detail}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {drift.status === "open" && (
                    <button
                      type="button"
                      disabled={busyDriftId === drift.id}
                      onClick={() => void handleDriftAction(drift.id, "ack")}
                      className="btn-secondary py-1 text-[11px]"
                    >
                      知道了
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyDriftId === drift.id}
                    onClick={() => void handleDriftAction(drift.id, "resolve")}
                    className="btn-secondary py-1 text-[11px]"
                  >
                    <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                    <span>已处理</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
