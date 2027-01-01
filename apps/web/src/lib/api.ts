import type {
  ApproveActionRequest,
  AxHealth,
  AuditLog,
  BindWeComContactRequest,
  Channel,
  ChatType,
  Contact,
  CreateMemoryRequest,
  CreateWorkItemRequest,
  FeishuConnectRequest,
  KillSwitchRequest,
  LearningSuggestion,
  Memory,
  Message,
  OneBotConnectRequest,
  OutboundSyncRequest,
  PendingAction,
  PolishRequest,
  PromoteWorkStatementRequest,
  QuickDraftPolishRequest,
  QuickDraftPolishResponse,
  QuickDraftRequest,
  QuickDraftResponse,
  ReconcileWorkRequest,
  RejectActionRequest,
  ReplayEvaluationReport,
  ReplyMode,
  ServerSseEvent,
  SimulatorInjectRequest,
  StyleFeedback,
  SystemSettings,
  TestLlmProfileRequest,
  TraySummary,
  UpdateChannelRequest,
  UpdateContactRequest,
  UpdateMemoryRequest,
  UpdateSettingsRequest,
  UpdateWorkItemRequest,
  WeComAppConnectRequest,
  WeComReviewRequest,
  WorkBoardTrustHeader,
  WorkDashboardResponse,
  WorkDrift,
  WorkItem,
  WorkReconcileRun,
} from "@echo-relay/shared";
import { fetchDesktopRuntimeConfig } from "@/lib/desktop-bridge";

const DEFAULT_API_BASE = (
  process.env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:4100"
).replace(/\/+$/, "");

let runtimeApiBaseUrl = DEFAULT_API_BASE;
let runtimeApiToken: string | null = null;
let runtimeInitPromise: Promise<void> | null = null;

/**
 * SEC-503 & P0-4: Strict loopback-only validation for dynamic API base overrides.
 * Rejects credentials, paths, queries, fragments, and non-loopback hosts.
 */
export function validateLoopbackApiBase(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (parsed.search || parsed.hash) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function getApiBaseUrl(): string {
  return runtimeApiBaseUrl;
}

export function getDesktopAuthToken(): string | null {
  return runtimeApiToken;
}

/**
 * Resolves dynamic loopback API base & optional Tauri per-launch Bearer token.
 * Safe to call multiple times (idempotent).
 */
export async function initializeRuntimeApiConfig(): Promise<{
  apiBaseUrl: string;
  hasToken: boolean;
}> {
  if (typeof window === "undefined") {
    return { apiBaseUrl: runtimeApiBaseUrl, hasToken: Boolean(runtimeApiToken) };
  }
  if (!runtimeInitPromise) {
    runtimeInitPromise = (async () => {
      // 1. Tauri IPC runtime config (highest authority; token stays strictly out of URL)
      const desktopCfg = await fetchDesktopRuntimeConfig();
      if (desktopCfg) {
        const valid = validateLoopbackApiBase(desktopCfg.apiBaseUrl);
        if (valid) runtimeApiBaseUrl = valid;
        if (desktopCfg.apiToken && desktopCfg.apiToken.trim()) {
          runtimeApiToken = desktopCfg.apiToken.trim();
        }
        return;
      }

      // npm start supplies this public origin at request time. Static Tauri
      // builds receive their URL and session token exclusively through IPC.
      const publicOrigin = document.querySelector<HTMLMetaElement>('meta[name="echorelay-api"]')?.content;
      if (publicOrigin) runtimeApiBaseUrl = publicOrigin;
      // 2. Window-injected runtime variables
      if (window.__ECHORELAY_API_BASE__) {
        const valid = validateLoopbackApiBase(window.__ECHORELAY_API_BASE__);
        if (valid) runtimeApiBaseUrl = valid;
      }
      if (window.__ECHORELAY_API_TOKEN__) {
        runtimeApiToken = window.__ECHORELAY_API_TOKEN__.trim() || null;
      }

      // 3. Validated loopback ?api= query override (strictly no token in URL!)
      const params = new URLSearchParams(window.location.search);
      const queryApi = params.get("api");
      if (queryApi && !runtimeApiToken) {
        const valid = validateLoopbackApiBase(queryApi);
        if (valid) runtimeApiBaseUrl = valid;
      }
    })();
  }
  await runtimeInitPromise;
  return { apiBaseUrl: runtimeApiBaseUrl, hasToken: Boolean(runtimeApiToken) };
}

export const API_BASE_URL = DEFAULT_API_BASE;

export function getBridgeWsExampleUrl(channelId: string): string {
  const wsBase = getApiBaseUrl()
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://");
  return `${wsBase}/ws/bridge/${channelId}`;
}

export function getOneBotWsExampleUrl(channelId: string): string {
  const wsBase = getApiBaseUrl()
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://");
  return `${wsBase}/ws/onebot/${channelId}`;
}

export class ApiError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  await initializeRuntimeApiConfig();
  const baseUrl = getApiBaseUrl();
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (runtimeApiToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${runtimeApiToken}`);
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      cache: "no-store",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "网络连接失败";
    throw new ApiError(0, `无法连接到后端服务 (${baseUrl})：${msg}`);
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = rawText;
    }
  }

  if (!response.ok) {
    let errorMessage = `请求失败 (HTTP ${response.status})`;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.error === "string" && record.error.trim()) {
        errorMessage = record.error;
      } else if (typeof record.message === "string" && record.message.trim()) {
        errorMessage = record.message;
      }
    } else if (typeof parsed === "string" && parsed.trim()) {
      errorMessage = parsed;
    }
    if (response.status === 401 && typeof window !== "undefined" &&
        (parsed as { errorCode?: string } | null)?.errorCode === "UNAUTHORIZED") {
      window.dispatchEvent(new Event("echorelay:unauthorized"));
    }
    throw new ApiError(response.status, errorMessage, parsed);
  }

  return parsed as T;
}

// ── Health & System ────────────────────────────────────────────────────────────

export interface HealthResponse {
  ok?: boolean;
  authRequired?: boolean;
  status?: string;
  uptimeMs?: number;
  version?: string;
  [key: string]: unknown;
}

// Keep this in page memory only. The ordinary fetch and streaming SSE paths
// share the same authorization header without storing it in URLs or storage.
export async function unlockWorkbench(token: string): Promise<void> {
  await initializeRuntimeApiConfig();
  const base = getApiBaseUrl();
  const origin = new URL(base);
  if (origin.protocol !== "https:" && !validateLoopbackApiBase(base)) {
    throw new Error("远程访问管理接口需要 HTTPS。");
  }
  await apiFetch("/api/v1/channels", {
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
  });
  runtimeApiToken = token;
}

export function getHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>("/api/v1/health", { signal: AbortSignal.timeout(8000) });
}

export function getTraySummary(options?: {
  limit?: number;
  includeDrafts?: boolean;
}): Promise<TraySummary> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set("limit", String(options.limit));
  if (options?.includeDrafts) params.set("includeDrafts", "true");
  const qs = params.toString();
  return apiFetch<TraySummary>(`/api/v1/tray/summary${qs ? `?${qs}` : ""}`);
}

export function getSettings(): Promise<{ settings: SystemSettings }> {
  return apiFetch<{ settings: SystemSettings }>("/api/v1/settings");
}

export function updateSettings(
  body: UpdateSettingsRequest,
): Promise<{ settings: SystemSettings }> {
  return apiFetch<{ settings: SystemSettings }>("/api/v1/settings", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export interface TestLlmProfileResponse {
  ok: boolean;
  provider: string;
  model: string;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}

export function testLlmProfile(
  body: TestLlmProfileRequest,
): Promise<TestLlmProfileResponse> {
  return apiFetch<TestLlmProfileResponse>("/api/v1/settings/test-llm", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function setKillSwitch(
  body: KillSwitchRequest,
): Promise<{ enabled: boolean; cancelledBufferingCount: number }> {
  return apiFetch<{ enabled: boolean; cancelledBufferingCount: number }>(
    "/api/v1/system/kill-switch",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

// ── Actions & Approval Queue ───────────────────────────────────────────────────

export function getActions(status?: string): Promise<{ actions: PendingAction[] }> {
  const normalized = status?.trim();
  const qs =
    normalized && normalized !== "all"
      ? `?status=${encodeURIComponent(normalized)}`
      : "";
  return apiFetch<{ actions: PendingAction[] }>(`/api/v1/actions${qs}`);
}

export function getAction(id: string): Promise<{ action: PendingAction }> {
  return apiFetch<{ action: PendingAction }>(`/api/v1/actions/${encodeURIComponent(id)}`);
}

export interface PolishActionResponse {
  polishedText: string;
  presetUsed: string;
  note?: string;
  action?: PendingAction;
}

export function polishAction(
  id: string,
  body: PolishRequest,
): Promise<PolishActionResponse> {
  return apiFetch<PolishActionResponse>(
    `/api/v1/actions/${encodeURIComponent(id)}/polish`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export interface ApproveActionResponse {
  ok: boolean;
  action: PendingAction;
  outboundMessage?: Message;
  feedback?: StyleFeedback;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export function approveAction(
  id: string,
  body: ApproveActionRequest,
): Promise<ApproveActionResponse> {
  return apiFetch<ApproveActionResponse>(
    `/api/v1/actions/${encodeURIComponent(id)}/approve`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function cancelBufferAction(id: string): Promise<{ action: PendingAction }> {
  return apiFetch<{ action: PendingAction }>(
    `/api/v1/actions/${encodeURIComponent(id)}/cancel-buffer`,
    {
      method: "POST",
    },
  );
}

export function rejectAction(
  id: string,
  body: RejectActionRequest = {},
): Promise<{ action: PendingAction }> {
  return apiFetch<{ action: PendingAction }>(
    `/api/v1/actions/${encodeURIComponent(id)}/reject`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

// ── Stateless Quick-Draft (Clipboard Workflow) ─────────────────────────────────

export function quickDraft(
  body: QuickDraftRequest,
): Promise<QuickDraftResponse> {
  return apiFetch<QuickDraftResponse>("/api/v1/quick-draft", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function quickPolish(
  body: QuickDraftPolishRequest,
): Promise<QuickDraftPolishResponse> {
  return apiFetch<QuickDraftPolishResponse>("/api/v1/quick-draft/polish", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ── Contacts ───────────────────────────────────────────────────────────────────

export function getContacts(): Promise<{ contacts: Contact[] }> {
  return apiFetch<{ contacts: Contact[] }>("/api/v1/contacts");
}

export function updateContact(
  id: string,
  body: UpdateContactRequest,
): Promise<{ contact: Contact }> {
  return apiFetch<{ contact: Contact }>(`/api/v1/contacts/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function draftLatestForContact(
  id: string,
): Promise<{ ok: boolean; action: PendingAction }> {
  return apiFetch<{ ok: boolean; action: PendingAction }>(
    `/api/v1/contacts/${encodeURIComponent(id)}/draft-latest`,
    { method: "POST" },
  );
}

export function clearSimulatorDemoActions(): Promise<{
  ok: boolean;
  clearedCount: number;
  clearedIds: string[];
}> {
  return apiFetch<{ ok: boolean; clearedCount: number; clearedIds: string[] }>(
    "/api/v1/simulator/clear-demo",
    { method: "POST" },
  );
}

// ── Memories & Style Feedback ──────────────────────────────────────────────────

export function getMemories(): Promise<{ memories: Memory[] }> {
  return apiFetch<{ memories: Memory[] }>("/api/v1/memories");
}

export function createMemory(body: CreateMemoryRequest): Promise<{ memory: Memory }> {
  return apiFetch<{ memory: Memory }>("/api/v1/memories", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateMemory(
  id: string,
  body: UpdateMemoryRequest,
): Promise<{ memory: Memory }> {
  return apiFetch<{ memory: Memory }>(`/api/v1/memories/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteMemory(id: string): Promise<{ ok?: boolean; deleted?: boolean }> {
  return apiFetch<{ ok?: boolean; deleted?: boolean }>(
    `/api/v1/memories/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
    },
  );
}

export function getFeedback(): Promise<{ feedback: StyleFeedback[] }> {
  return apiFetch<{ feedback: StyleFeedback[] }>("/api/v1/feedback");
}

// ── Phase 2: Learning Suggestions & Offline Replay Calibration ─────────────────

export function getLearningSuggestions(): Promise<{
  suggestions: LearningSuggestion[];
}> {
  return apiFetch<{ suggestions: LearningSuggestion[] }>(
    "/api/v1/learning/suggestions",
  );
}

export async function analyzeLearningSuggestions(): Promise<{
  createdCount: number;
  suggestions: LearningSuggestion[];
}> {
  const raw = await apiFetch<{
    createdCount?: number;
    created?: LearningSuggestion[];
    suggestions: LearningSuggestion[];
  }>("/api/v1/learning/suggestions/analyze", {
    method: "POST",
  });
  return {
    createdCount:
      typeof raw.createdCount === "number"
        ? raw.createdCount
        : Array.isArray(raw.created)
          ? raw.created.length
          : 0,
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions : [],
  };
}

export async function acceptLearningSuggestion(id: string): Promise<{
  suggestion: LearningSuggestion;
  memory?: Memory;
  contact?: Contact;
}> {
  const raw = await apiFetch<{
    suggestion: LearningSuggestion;
    memory?: Memory;
    appliedMemory?: Memory;
    contact?: Contact;
    updatedContact?: Contact;
  }>(`/api/v1/learning/suggestions/${encodeURIComponent(id)}/accept`, {
    method: "POST",
  });
  return {
    suggestion: raw.suggestion,
    memory: raw.memory ?? raw.appliedMemory,
    contact: raw.contact ?? raw.updatedContact,
  };
}

export function dismissLearningSuggestion(id: string): Promise<{
  suggestion: LearningSuggestion;
}> {
  return apiFetch<{ suggestion: LearningSuggestion }>(
    `/api/v1/learning/suggestions/${encodeURIComponent(id)}/dismiss`,
    {
      method: "POST",
    },
  );
}

export async function runReplayEvaluation(): Promise<{
  report: ReplayEvaluationReport;
}> {
  const raw = await apiFetch<
    ReplayEvaluationReport | { report: ReplayEvaluationReport }
  >("/api/v1/eval/replay", {
    method: "POST",
  });
  return {
    report: "report" in raw ? raw.report : raw,
  };
}

// ── Channels, Audit Logs & Simulator ───────────────────────────────────────────

export function getChannels(): Promise<{ channels: Channel[] }> {
  return apiFetch<{ channels: Channel[] }>("/api/v1/channels");
}

export function updateChannel(
  id: string,
  body: UpdateChannelRequest,
): Promise<{ channel: Channel }> {
  return apiFetch<{ channel: Channel }>(
    `/api/v1/channels/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

export interface ChannelConnectionResponse {
  ok: boolean;
  channel: Channel;
}

export function connectFeishu(
  body: FeishuConnectRequest | { fromEnv: true },
): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/feishu/connect",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function disconnectFeishu(): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/feishu/disconnect",
    {
      method: "POST",
    },
  );
}

export function connectOneBot(
  body: OneBotConnectRequest,
): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/onebot/connect",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function disconnectOneBot(): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/onebot/disconnect",
    {
      method: "POST",
    },
  );
}

export function connectWeComApp(
  body: WeComAppConnectRequest | { fromEnv: true },
): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/wecom-app/connect",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function disconnectWeComApp(): Promise<ChannelConnectionResponse> {
  return apiFetch<ChannelConnectionResponse>(
    "/api/v1/channels/wecom-app/disconnect",
    {
      method: "POST",
    },
  );
}

export interface WeComLocalDiagnosticsResponse {
  archiveExists: boolean;
  archivePath: string;
  totalChats: number;
  humanChats: number;
  filteredSystemChats: number;
  totalMessages: number;
  cliExists: boolean;
  wecomRunning: boolean;
  axAuthorized: boolean;
  axProbed: boolean;
  axGuardNegotiated: boolean;
  axHealth: AxHealth | null;
  approvalCheck?: { actionId: string; updatedAt: string; ready: boolean };
  autoPrefix: string | null;
  statusSummary: string;
  bridgeOnline: boolean;
  bridgeDryRun: boolean;
  hostPlatform?: string;
  liveSendCommand: string;
  axSettingsCommand: string;
}

export function getWeComLocalDiagnostics(approvalActionId?: string): Promise<WeComLocalDiagnosticsResponse> {
  const query = approvalActionId ? `?approvalActionId=${encodeURIComponent(approvalActionId)}` : "";
  return apiFetch<WeComLocalDiagnosticsResponse>(
    `/api/v1/channels/wecom-local/diagnostics${query}`,
  );
}

export interface WeComLiveChatItem {
  externalId: string;
  displayName: string;
  disambiguationHint: string;
  chatType: ChatType;
  selected: boolean;
  unreadCount: number;
  boundContactId: string | null;
  replyMode: ReplyMode | null;
  autoWhitelist: boolean;
  hasLegacyHistory: boolean;
  hasMessages?: boolean;
}

export interface WeComLiveChatsResponse {
  ok: boolean;
  bridgeOnline: boolean;
  bridgeDryRun: boolean;
  conflictCount: number;
  errorCode: string | null;
  chats: WeComLiveChatItem[];
  activeExternalIds: string[] | null;
  staleBoundContactIds: string[];
  profileIdByContactId: Record<string, string>;
  currentContactIdByProfileId: Record<string, string>;
  suggestedRulesByProfileId?: Record<string, Pick<Contact, "replyMode" | "autoWhitelist">>;
  axHealth: AxHealth | null;
}

export function getWeComLiveChats(refresh = true): Promise<WeComLiveChatsResponse> {
  const qs = refresh ? "?refresh=true" : "?refresh=false";
  return apiFetch<WeComLiveChatsResponse>(`/api/v1/channels/wecom-local/live-chats${qs}`);
}

export function reviewWeCom(request: WeComReviewRequest) {
  return apiFetch<{ ok: boolean }>("/api/v1/channels/wecom-local/review", {
    method: "POST", body: JSON.stringify(request),
  });
}

export function bindWeComContact(
  body: BindWeComContactRequest,
): Promise<{ ok: boolean; contact: Contact; profileId: string }> {
  return apiFetch<{ ok: boolean; contact: Contact; profileId: string }>(
    "/api/v1/channels/wecom-local/bind",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export interface WeComArchiveImportResponse {
  ok: boolean;
  importedContacts: number;
  importedMessages: number;
  skippedDuplicates: number;
  skippedSystemChats?: number;
  skippedIdentityConflicts?: number;
  archivePath: string;
}

export function importWeComArchiveHistory(
  body: { limit?: number } = {},
): Promise<WeComArchiveImportResponse> {
  return apiFetch<WeComArchiveImportResponse>(
    "/api/v1/channels/wecom-local/import-history",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function getAuditLogs(): Promise<{ logs: AuditLog[] }> {
  return apiFetch<{ logs: AuditLog[] }>("/api/v1/audit-logs");
}

export interface SimulatorInjectResponse {
  message: Message;
  contact: Contact;
  deduplicated: boolean;
  action?: PendingAction | null;
  queued?: boolean;
  skippedReason?: string;
}

export function injectSimulatorMessage(
  body: SimulatorInjectRequest,
): Promise<SimulatorInjectResponse> {
  return apiFetch<SimulatorInjectResponse>("/api/v1/simulator/inject", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface OutboundSyncResponse {
  message: Message;
  contact: Contact;
  resolvedActionIds: string[];
  resolvedCount: number;
}

export function syncNativeOutbound(
  body: OutboundSyncRequest,
): Promise<OutboundSyncResponse> {
  return apiFetch<OutboundSyncResponse>("/api/v1/messages/outbound-sync", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ── Phase 6: Core Work Dashboard & Live Work-Progress Memory ──────────────────

export function getWorkDashboard(): Promise<WorkDashboardResponse> {
  return apiFetch<WorkDashboardResponse>("/api/v1/work/dashboard");
}

export function createWorkItem(
  body: CreateWorkItemRequest,
): Promise<{ item: WorkItem }> {
  return apiFetch<{ item: WorkItem }>("/api/v1/work/items", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateWorkItem(
  id: string,
  body: UpdateWorkItemRequest,
): Promise<{ item: WorkItem }> {
  return apiFetch<{ item: WorkItem }>(
    `/api/v1/work/items/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

export function deleteWorkItem(id: string): Promise<{ deleted: boolean }> {
  return apiFetch<{ deleted: boolean }>(
    `/api/v1/work/items/${encodeURIComponent(id)}`,
    {
      method: "DELETE",
    },
  );
}

export function pickWorkFoldersViaApi(): Promise<{ paths: string[]; cancelled: boolean }> {
  return apiFetch<{ paths: string[]; cancelled: boolean }>(
    "/api/v1/work/pick-folder",
    { method: "POST" },
  );
}

export function reconcileWorkDashboardApi(
  body: Partial<ReconcileWorkRequest> = {},
): Promise<{
  run: WorkReconcileRun;
  trust: WorkBoardTrustHeader;
  items: WorkItem[];
  drifts: WorkDrift[];
}> {
  return apiFetch("/api/v1/work/reconcile", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function ackWorkDrift(id: string): Promise<{ drift: WorkDrift }> {
  return apiFetch<{ drift: WorkDrift }>(
    `/api/v1/work/drifts/${encodeURIComponent(id)}/ack`,
    { method: "POST" },
  );
}

export function resolveWorkDrift(id: string): Promise<{ drift: WorkDrift }> {
  return apiFetch<{ drift: WorkDrift }>(
    `/api/v1/work/drifts/${encodeURIComponent(id)}/resolve`,
    { method: "POST" },
  );
}

export function promoteWorkStatement(
  workItemId: string,
  body: PromoteWorkStatementRequest,
): Promise<{ item: WorkItem }> {
  return apiFetch<{ item: WorkItem }>(
    `/api/v1/work/items/${encodeURIComponent(workItemId)}/promote-statement`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export function refreshWorkForAction(
  actionId: string,
): Promise<{ action: PendingAction; reconciled: boolean }> {
  return apiFetch<{ action: PendingAction; reconciled: boolean }>(
    `/api/v1/actions/${encodeURIComponent(actionId)}/refresh-work`,
    { method: "POST" },
  );
}

// ── Live SSE Subscription with Auto-Reconnect ──────────────────────────────────

export type SseConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

const KNOWN_SSE_EVENT_TYPES: ReadonlyArray<ServerSseEvent["type"]> = [
  "action.created",
  "action.updated",
  "message.created",
  "channel.updated",
  "wecom.observation.changed",
  "settings.updated",
  "work.updated",
  "kill_switch.updated",
  "heartbeat",
];

function isKnownEventType(value: unknown): value is ServerSseEvent["type"] {
  return (
    typeof value === "string" &&
    (KNOWN_SSE_EVENT_TYPES as ReadonlyArray<string>).includes(value)
  );
}

function parseSseData(
  rawData: string,
  fallbackType?: ServerSseEvent["type"],
): ServerSseEvent | null {
  try {
    const parsed: unknown = JSON.parse(rawData);
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      if (isKnownEventType(rec.type) && "payload" in rec) {
        return {
          type: rec.type,
          payload: rec.payload,
        } as ServerSseEvent;
      }
    }
    if (fallbackType) {
      return {
        type: fallbackType,
        payload: parsed,
      } as ServerSseEvent;
    }
    return null;
  } catch {
    return null;
  }
}

export interface SubscribeEventsOptions {
  onEvent: (event: ServerSseEvent) => void;
  onStatusChange?: (status: SseConnectionStatus) => void;
}

export function subscribeEvents({
  onEvent,
  onStatusChange,
}: SubscribeEventsOptions): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  let closed = false;
  let source: EventSource | null = null;
  let activeAbort: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const setStatus = (next: SseConnectionStatus) => {
    if (!closed) {
      onStatusChange?.(next);
    }
  };

  const cleanupTransport = () => {
    if (source) {
      source.close();
      source = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const scheduleReconnect = () => {
    if (closed) return;
    attempt += 1;
    setStatus("reconnecting");
    const delayMs = Math.min(1000 * Math.pow(1.8, Math.min(attempt - 1, 5)), 10000);
    reconnectTimer = setTimeout(() => {
      void connect();
    }, delayMs);
  };

  // Authenticated streaming fetch SSE reader (required when desktop session token is active)
  const connectFetchSse = async (url: string, token: string) => {
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        cache: "no-store",
        signal: controller.signal,
      });
      if (res.status === 401) window.dispatchEvent(new Event("echorelay:unauthorized"));
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }
      attempt = 0;
      setStatus("connected");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitIdx = buffer.indexOf("\n\n");
        while (splitIdx !== -1) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          let eventType: ServerSseEvent["type"] | undefined;
          const dataLines: string[] = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith("event:")) {
              const candidate = line.slice(6).trim();
              if (isKnownEventType(candidate)) eventType = candidate;
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            const parsed = parseSseData(dataLines.join("\n"), eventType);
            if (parsed) onEvent(parsed);
          }
          splitIdx = buffer.indexOf("\n\n");
        }
      }
      if (!closed) {
        cleanupTransport();
        scheduleReconnect();
      }
    } catch {
      if (!closed) {
        cleanupTransport();
        scheduleReconnect();
      }
    }
  };

  const connect = async () => {
    if (closed) return;
    await initializeRuntimeApiConfig();
    if (closed) return;
    cleanupTransport();
    setStatus(attempt === 0 ? "connecting" : "reconnecting");

    const sseUrl = `${getApiBaseUrl()}/api/v1/events/stream`;
    if (runtimeApiToken) {
      void connectFetchSse(sseUrl, runtimeApiToken);
      return;
    }

    if (typeof EventSource === "undefined") {
      return;
    }

    const es = new EventSource(sseUrl);
    source = es;

    es.onopen = () => {
      attempt = 0;
      setStatus("connected");
    };

    es.onmessage = (ev: MessageEvent<string>) => {
      const parsed = parseSseData(ev.data);
      if (parsed) {
        onEvent(parsed);
      }
    };

    for (const eventType of KNOWN_SSE_EVENT_TYPES) {
      es.addEventListener(eventType, (ev: Event) => {
        const messageEvent = ev as MessageEvent<string>;
        if (typeof messageEvent.data !== "string") return;
        const parsed = parseSseData(messageEvent.data, eventType);
        if (parsed) {
          onEvent(parsed);
        }
      });
    }

    es.onerror = () => {
      if (closed) return;
      cleanupTransport();
      scheduleReconnect();
    };
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupTransport();
    onStatusChange?.("disconnected");
  };
}
