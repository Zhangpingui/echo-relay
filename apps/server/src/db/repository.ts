import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ReadonlyDataProvider } from "@echo-relay/agent-runtime";
import type {
  ActionStatus,
  AuditLog,
  Channel,
  ChannelStatus,
  ChatType,
  Citation,
  Contact,
  CreateMemoryRequest,
  CreateWorkItemRequest,
  DesktopPrivacyMode,
  EmbeddingProfile,
  ExecutionPath,
  GroupReplyPolicy,
  LearningSuggestion,
  LearningSuggestionStatus,
  LearningSuggestionType,
  LlmProfile,
  Memory,
  MemoryType,
  Message,
  MessageDirection,
  MsgType,
  PendingAction,
  PolicyHit,
  PresenceMode,
  PrivacyDomain,
  RelationTag,
  ReplyDisclosureMode,
  ReplyDisclosurePosition,
  ReplyMode,
  RiskLevel,
  StyleFeedback,
  SystemSettings,
  TonePreset,
  ToolTraceEntry,
  UpdateContactRequest,
  UpdateMemoryRequest,
  UpdateWorkItemRequest,
  WorkBoardTrustHeader,
  WorkDrift,
  WorkDriftSeverity,
  WorkDriftStatus,
  WorkEvidenceRef,
  WorkItem,
  WorkItemHealth,
  WorkItemKind,
  WorkProgressCardForPrompt,
  WorkProgressSnapshot,
  WorkReconcileRun,
  WorkSourceCheck,
  WorkSourceCoverage,
  WorkVisibility,
} from "@echo-relay/shared";
import { isWeComAxBinding, WORK_ITEM_STAGES_BY_KIND } from "@echo-relay/shared";
import {
  computeDeterministicEmbedding,
  cosineSimilarity,
  createEmbedder,
  deserializeEmbedding,
  serializeEmbedding,
  type Embedder,
} from "../pipeline/embeddings.js";
import {
  DEFAULT_EMBEDDING_PROFILE,
  DEFAULT_LLM_PROFILES,
  DEFAULT_SYSTEM_SETTINGS,
} from "./database.js";
import { maskChannelForResponse } from "../utils/masking.js";
import { isForbiddenWorkspaceRoot } from "../work/reconciler.js";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export class WorkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkValidationError";
  }
}

export class WorkItemConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkItemConflictError";
  }
}

const STOP_BIGRAMS = new Set([
  "一下",
  "可以",
  "请问",
  "这个",
  "那个",
  "怎么",
  "什么",
  "是否",
  "帮忙",
  "帮我",
  "发下",
  "发我",
  "给我",
  "我们",
  "你们",
  "他们",
  "有没有",
  "是不是",
  "如何",
  "你好",
  "在吗",
  "谢谢",
  "好的",
  "收到",
  "麻烦",
]);

const RRF_K = 60;
const VECTOR_SIMILARITY_THRESHOLD = 0.28;
const MESSAGE_DECAY_HALF_LIFE_DAYS = 14;
const EPISODE_CONTEXT_WINDOW_MS = 15 * 60 * 1000;

const LOW_SIGNAL_FILLER_EXACT = new Set([
  "好",
  "好的",
  "好哒",
  "好滴",
  "好嘞",
  "好呀",
  "好吧",
  "行",
  "行的",
  "可以",
  "没问题",
  "收到",
  "收到啦",
  "知道了",
  "知道啦",
  "明白",
  "明白了",
  "了解",
  "了解了",
  "嗯",
  "嗯嗯",
  "嗯嗯嗯",
  "嗯哼",
  "哦",
  "哦哦",
  "噢",
  "噢噢",
  "啊",
  "啊啊",
  "额",
  "呃",
  "ok",
  "okay",
  "okk",
  "okkk",
  "yes",
  "yep",
  "yup",
  "no",
  "nope",
  "roger",
  "copy",
  "thx",
  "thanks",
  "thank you",
  "ty",
  "1",
  "+1",
  "666",
  "谢谢",
  "谢谢啦",
  "谢谢你",
  "谢谢您",
  "多谢",
  "感谢",
  "辛苦",
  "辛苦了",
  "辛苦啦",
  "不客气",
  "没事",
  "没事儿",
  "哈哈",
  "哈哈哈",
  "哈哈哈哈",
  "呵呵",
  "嘿嘿",
  "嘻嘻",
  "早",
  "早安",
  "晚安",
  "拜拜",
  "再见",
  "88",
  "886",
]);

const BRACKET_EMOJI_ONLY_RE =
  /^(?:\[(?:表情|动画表情|贴纸|语音表情|微笑|点赞|强|握手|抱拳|愉快|偷笑|捂脸|呲牙|鼓掌|玫瑰|咖啡|爱心|ok|好的|收到)\]\s*)+$/i;

const REPEATED_FILLER_RE = /^(?:哈{2,}|嗯{1,}|哦{1,}|噢{1,}|呵{2,}|嘿{2,}|o+k+|6{3,})$/i;

const HAS_ALNUM_OR_CJK_RE = /[A-Za-z0-9\u4e00-\u9fff]/;

/**
 * FR-43.1: Identifies pure short filler acknowledgments / emojis / sticker placeholders
 * that add zero factual value to RAG history retrieval.
 */
export function isLowSignalNoiseMessage(text: string): boolean {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return true;
  if (BRACKET_EMOJI_ONLY_RE.test(trimmed)) return true;

  // Strip punctuation, whitespace, and non-alnum/CJK symbols (e.g. emojis like 👍 👌) at edges
  const stripped = trimmed
    .replace(/^[^\p{L}\p{N}+]+|[^\p{L}\p{N}]+$/gu, "")
    .trim()
    .toLowerCase();

  if (!stripped) return true;
  if (!HAS_ALNUM_OR_CJK_RE.test(stripped)) return true;

  if (LOW_SIGNAL_FILLER_EXACT.has(stripped) || REPEATED_FILLER_RE.test(stripped)) {
    return true;
  }

  // Short combinations of pure fillers such as "好的，谢谢！" or "收到，辛苦啦"
  if (stripped.length <= 12) {
    const parts = stripped
      .split(/[\s,，、。!！?？~～·…]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (
      parts.length >= 2 &&
      parts.every((p) => LOW_SIGNAL_FILLER_EXACT.has(p) || REPEATED_FILLER_RE.test(p))
    ) {
      return true;
    }
  }

  return false;
}

interface SearchTokens {
  ftsTokens: string[];
  likeTokens: string[];
}

/**
 * Escapes SQL LIKE wildcards (`\`, `%`, `_`) for use with `ESCAPE '\'` (P2-3).
 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function extractSearchTokens(rawQuery: string): SearchTokens {
  const query = rawQuery.trim();
  if (!query) {
    return { ftsTokens: [], likeTokens: [] };
  }

  const ftsSet = new Set<string>();
  const likeSet = new Set<string>();

  // 1. ASCII / alphanumeric tokens (preserving % and _ so literal wildcard queries work safely)
  const asciiMatches = query.match(/[A-Za-z0-9_.%-]{2,}/g) ?? [];
  for (const token of asciiMatches) {
    likeSet.add(token);
    if (token.length >= 3) {
      ftsSet.add(token);
    }
  }

  // 2. CJK contiguous runs -> extract full short runs, 3-grams for FTS5 trigram, 2-grams for LIKE
  const cjkRuns = query.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (query.length === 1) {
        likeSet.add(run);
      }
      continue;
    }

    if (run.length <= 6 && !STOP_BIGRAMS.has(run)) {
      likeSet.add(run);
    }

    if (run.length >= 3) {
      for (let i = 0; i <= run.length - 3 && ftsSet.size < 16; i += 1) {
        const tri = run.slice(i, i + 3);
        ftsSet.add(tri);
      }
    }

    for (let i = 0; i <= run.length - 2 && likeSet.size < 24; i += 1) {
      const bi = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(bi)) {
        likeSet.add(bi);
      }
    }
  }

  // Fallback if everything was filtered as stop bigrams
  if (likeSet.size === 0 && query.length >= 2) {
    likeSet.add(query.slice(0, 12));
  }

  return {
    ftsTokens: Array.from(ftsSet).slice(0, 16),
    likeTokens: Array.from(likeSet).slice(0, 20),
  };
}

function buildFtsOrQuery(tokens: string[]): string | null {
  const sanitized = tokens
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 3);
  if (sanitized.length === 0) return null;
  return sanitized.map((t) => `"${t}"`).join(" OR ");
}

function scoreTextMatch(haystack: string, tokens: string[]): number {
  const lower = haystack.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    const t = token.toLowerCase();
    if (lower.includes(t)) {
      score += t.length >= 3 ? 2 : 1;
    }
  }
  return score;
}

function computeTimeDecay(createdAtIso: string, nowMs: number = Date.now()): number {
  const ts = Date.parse(createdAtIso);
  if (!Number.isFinite(ts)) return 1;
  const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
  return Math.exp(-ageDays / MESSAGE_DECAY_HALF_LIFE_DAYS);
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapChannelRow(row: Record<string, unknown>): Channel {
  return {
    id: String(row.id),
    platform: String(row.platform) as Channel["platform"],
    adapterType: String(row.adapter_type) as Channel["adapterType"],
    displayName: String(row.display_name),
    status: String(row.status) as ChannelStatus,
    privacyDomain: String(row.privacy_domain) as PrivacyDomain,
    llmProfileId: String(row.llm_profile_id),
    defaultMode: String(row.default_mode) as ReplyMode,
    config: safeJsonParse<Record<string, unknown>>(String(row.config_json ?? "{}"), {}),
    lastHeartbeat: row.last_heartbeat ? String(row.last_heartbeat) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapContactRow(row: Record<string, unknown>): Contact {
  const allowedRaw = safeJsonParse<unknown[]>(
    String(row.allowed_project_ids_json ?? "[]"),
    [],
  );
  return {
    id: String(row.id),
    channelId: String(row.channel_id),
    externalId: String(row.external_id),
    chatType: String(row.chat_type) as ChatType,
    displayName: String(row.display_name),
    disambiguationHint: String(row.disambiguation_hint ?? ""),
    relationTag: String(row.relation_tag ?? "unknown") as RelationTag,
    replyMode: String(row.reply_mode) as ReplyMode,
    tonePreset: String(row.tone_preset ?? "natural") as TonePreset,
    customInstructions: String(row.custom_instructions ?? ""),
    autoWhitelist: Number(row.auto_whitelist ?? 0) === 1,
    allowedProjectIds: Array.isArray(allowedRaw)
      ? allowedRaw.map((v) => String(v)).filter(Boolean)
      : [],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): Message {
  return {
    id: String(row.id),
    channelId: String(row.channel_id),
    contactId: String(row.contact_id),
    externalMsgId: String(row.external_msg_id),
    direction: String(row.direction) as MessageDirection,
    senderName: String(row.sender_name),
    msgType: String(row.msg_type) as MsgType,
    content: String(row.content),
    rawMeta: safeJsonParse<Record<string, unknown>>(String(row.raw_meta_json ?? "{}"), {}),
    batchId: row.batch_id ? String(row.batch_id) : null,
    createdAt: String(row.created_at),
    ingestedAt: String(row.ingested_at),
  };
}

function mapPendingActionRow(row: Record<string, unknown>): PendingAction {
  return {
    id: String(row.id),
    channelId: String(row.channel_id),
    contactId: String(row.contact_id),
    triggerBatchId: String(row.trigger_batch_id),
    triggerExternalMsgId: row.trigger_external_msg_id ? String(row.trigger_external_msg_id) : null,
    triggerSummary: String(row.trigger_summary),
    executionPath: String(row.execution_path) as ExecutionPath,
    toolTrace: safeJsonParse<ToolTraceEntry[]>(String(row.tool_trace_json ?? "[]"), []),
    riskLevel: String(row.risk_level) as RiskLevel,
    confidence: Number(row.confidence),
    uncertaintyReason: String(row.uncertainty_reason ?? ""),
    policyHits: safeJsonParse<PolicyHit[]>(String(row.policy_hits_json ?? "[]"), []),
    citations: safeJsonParse<Citation[]>(String(row.citations_json ?? "[]"), []),
    draftCandidates: safeJsonParse<string[]>(String(row.draft_candidates ?? "[]"), []),
    selectedDraft: String(row.selected_draft),
    status: String(row.status) as ActionStatus,
    bufferSendAt: row.buffer_send_at ? String(row.buffer_send_at) : null,
    finalSentText: row.final_sent_text ? String(row.final_sent_text) : null,
    externalSentId: row.external_sent_id ? String(row.external_sent_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMemoryRow(row: Record<string, unknown>): Memory {
  return {
    id: String(row.id),
    memoryType: String(row.memory_type) as MemoryType,
    scope: String(row.scope),
    title: String(row.title),
    content: String(row.content),
    priority: Number(row.priority ?? 50),
    enabled: Number(row.enabled ?? 1) === 1,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapStyleFeedbackRow(row: Record<string, unknown>): StyleFeedback {
  return {
    id: String(row.id),
    actionId: String(row.action_id),
    contactId: String(row.contact_id),
    relationTag: String(row.relation_tag) as RelationTag,
    incomingText: String(row.incoming_text),
    aiOriginalDraft: String(row.ai_original_draft),
    humanFinalText: String(row.human_final_text),
    polishTag: String(row.polish_tag ?? ""),
    userInstruction: String(row.user_instruction ?? ""),
    editDistanceRatio: Number(row.edit_distance_ratio ?? 0),
    workItemIds: safeJsonParse<string[]>(String(row.work_item_ids_json ?? "[]"), []),
    createdAt: String(row.created_at),
  };
}

function mapLearningSuggestionRow(row: Record<string, unknown>): LearningSuggestion {
  return {
    id: String(row.id),
    fingerprint: String(row.fingerprint),
    suggestionType: String(row.suggestion_type) as LearningSuggestionType,
    contactId: row.contact_id ? String(row.contact_id) : null,
    relationTag: row.relation_tag ? (String(row.relation_tag) as RelationTag) : null,
    scope: String(row.scope ?? "global"),
    title: String(row.title),
    content: String(row.content),
    proposedTone: row.proposed_tone ? (String(row.proposed_tone) as TonePreset) : null,
    evidenceCount: Number(row.evidence_count ?? 1),
    evidenceActionIds: safeJsonParse<string[]>(String(row.evidence_action_ids ?? "[]"), []),
    status: String(row.status) as LearningSuggestionStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapAuditLogRow(row: Record<string, unknown>): AuditLog {
  return {
    id: String(row.id),
    eventType: String(row.event_type),
    channelId: row.channel_id ? String(row.channel_id) : null,
    actionId: row.action_id ? String(row.action_id) : null,
    detail: safeJsonParse<Record<string, unknown>>(String(row.detail_json ?? "{}"), {}),
    createdAt: String(row.created_at),
  };
}

export interface CreateMessageInput {
  id?: string;
  channelId: string;
  contactId: string;
  externalMsgId: string;
  direction: MessageDirection;
  senderName: string;
  msgType: MsgType;
  content: string;
  rawMeta?: Record<string, unknown>;
  batchId?: string | null;
  createdAt?: string;
}

export interface UpsertContactInput {
  channelId: string;
  externalId: string;
  chatType?: ChatType;
  displayName: string;
  disambiguationHint?: string;
  relationTag?: RelationTag;
  replyMode?: ReplyMode;
  tonePreset?: TonePreset;
  customInstructions?: string;
  autoWhitelist?: boolean;
}

export interface CreatePendingActionInput {
  id?: string;
  channelId: string;
  contactId: string;
  triggerBatchId: string;
  triggerExternalMsgId?: string | null;
  triggerSummary: string;
  executionPath: ExecutionPath;
  toolTrace: ToolTraceEntry[];
  riskLevel: RiskLevel;
  confidence: number;
  uncertaintyReason: string;
  policyHits: PolicyHit[];
  citations: Citation[];
  draftCandidates: string[];
  selectedDraft: string;
  status: ActionStatus;
  bufferSendAt: string | null;
}

export interface UpdatePendingActionPatch {
  executionPath?: ExecutionPath;
  toolTrace?: ToolTraceEntry[];
  riskLevel?: RiskLevel;
  confidence?: number;
  uncertaintyReason?: string;
  policyHits?: PolicyHit[];
  citations?: Citation[];
  draftCandidates?: string[];
  selectedDraft?: string;
  status?: ActionStatus;
  bufferSendAt?: string | null;
  finalSentText?: string | null;
  externalSentId?: string | null;
}

export interface UpsertLearningSuggestionInput {
  fingerprint: string;
  suggestionType: LearningSuggestionType;
  contactId: string | null;
  relationTag: RelationTag | null;
  scope: string;
  title: string;
  content: string;
  proposedTone: TonePreset | null;
  evidenceCount: number;
  evidenceActionIds: string[];
}

// Contact grants and action approvals both use updated_at as their version.
// Two writes can complete within one clock tick.
function nextRowVersion(previous: string): string {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString();
}

// Apply the same trigger test at dispatch and when a guarded refusal arrives.
// Insertion order is authoritative even for delayed or replayed messages.
const ACTIVE_BINDING = `NOT EXISTS (
  SELECT 1 FROM wecom_local_profile_bindings b
  WHERE b.contact_id=pending_actions.contact_id AND b.retired_at IS NOT NULL
)`;
const LATEST_INBOUND_TRIGGER = `pending_actions.trigger_external_msg_id=(
  SELECT CASE WHEN direction='inbound' THEN external_msg_id ELSE NULL END
  FROM messages WHERE contact_id=pending_actions.contact_id ORDER BY rowid DESC LIMIT 1
)`;

export class EchoRelayRepository implements ReadonlyDataProvider {
  private cachedEmbedderKey = "";
  private cachedEmbedder: Embedder = createEmbedder(DEFAULT_EMBEDDING_PROFILE);

  constructor(private readonly db: DatabaseSync) {}

  private getEmbedder(): Embedder {
    const profile = this.getSettings().embeddingProfile ?? DEFAULT_EMBEDDING_PROFILE;
    const key = JSON.stringify(profile);
    if (key !== this.cachedEmbedderKey) {
      this.cachedEmbedderKey = key;
      this.cachedEmbedder = createEmbedder(profile);
    }
    return this.cachedEmbedder;
  }

  private scheduleRemoteMemoryEmbedding(id: string, text: string, embedder: Embedder): void {
    if (embedder.isSyncDeterministic) return;
    void embedder
      .embed(text)
      .then((vec) => {
        try {
          this.db
            .prepare("UPDATE memories SET embedding_blob = ? WHERE id = ?")
            .run(serializeEmbedding(vec), id);
        } catch {
          // DB may already be closed in short-lived tests
        }
      })
      .catch(() => {
        // Fallback deterministic embedding is already stored
      });
  }

  private scheduleRemoteMessageEmbedding(id: string, text: string, embedder: Embedder): void {
    if (embedder.isSyncDeterministic) return;
    void embedder
      .embed(text)
      .then((vec) => {
        try {
          this.db
            .prepare(
              `
              INSERT INTO message_embeddings (message_id, embedding_blob, model, created_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(message_id) DO UPDATE SET embedding_blob = excluded.embedding_blob, model = excluded.model
            `,
            )
            .run(id, serializeEmbedding(vec), embedder.model, new Date().toISOString());
        } catch {
          // ignore if DB closed
        }
      })
      .catch(() => {
        // Fallback deterministic embedding is already stored
      });
  }

  // ── ReadonlyDataProvider (strict SEC-03 privacy domain isolation) ───────────

  // Workbench history search stays available to the owner. Bind agent reads
  // to the actual conversation even if a tool omits or changes its arguments.
  forDraft(contact: Contact, channel: Channel): ReadonlyDataProvider {
    if (channel.id !== "wecom-local") return this;
    const { id } = contact;
    const domain = channel.privacyDomain;
    return {
      getRecentThread: (_id, _domain, limit) => this.getRecentThread(id, domain, limit),
      getContactProfile: () => this.getContactProfile(id, domain),
      searchChatHistory: (q, _domain, _id, limit) => this.searchChatHistory(q, domain, id, limit),
      searchStyleFeedback: (_tag, _domain, _id, limit) =>
        this.searchStyleFeedback(contact.relationTag, domain, id, limit),
      searchMemories: (q, _domain, _id, types, limit) =>
        this.searchMemories(q, domain, id, types, limit),
      queryWorkDashboard: (q, _domain, _id, limit, probed) =>
        this.queryWorkDashboard(q, domain, id, limit, probed),
    };
  }

  /**
   * Read-only provider for stateless ad-hoc Quick-Draft sessions.
   * Enforces strict privacyDomain isolation, zero cross-contact private memories,
   * and 4-tier work dashboard ACL (ephemeral contact has allowedProjectIds = []).
   */
  forEphemeralQuickDraft(contact: Contact, channel: Channel): ReadonlyDataProvider {
    const domain = channel.privacyDomain;
    return {
      getRecentThread: async () => [],
      searchChatHistory: async () => [],
      getContactProfile: async () => contact,
      searchMemories: (q, _domain, _id, types, limit) =>
        this.searchMemories(q, domain, undefined, types, limit),
      // Never leak other contacts' verbatim replies into an unlinked ad-hoc Quick-Draft.
      searchStyleFeedback: async () => [],
      queryWorkDashboard: (q, _domain, _id, limit) =>
        this.queryWorkDashboardForContact(contact, channel, q, limit, undefined, new Date()),
    };
  }

  async getRecentThread(
    contactId: string,
    privacyDomain: PrivacyDomain,
    limit: number = 12,
  ): Promise<Message[]> {
    const safeLimit = Math.max(1, Math.min(limit, 50));
    const rows = this.db
      .prepare(
        `
        SELECT m.*
        FROM messages m
        INNER JOIN channels ch ON ch.id = m.channel_id
        WHERE m.contact_id = ? AND ch.privacy_domain = ?
        ORDER BY m.created_at DESC, m.rowid DESC
        LIMIT ?
      `,
      )
      .all(contactId, privacyDomain, safeLimit) as Record<string, unknown>[];

    return rows.map(mapMessageRow).reverse();
  }

  /**
   * Phase 2 Hybrid FTS5 + Vector RRF + Time Decay chat history retrieval (TC-202, TC-203).
   * Strictly scoped by `ch.privacy_domain = ?` across ALL branches.
   */
  async searchChatHistory(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    limit: number = 10,
  ): Promise<Message[]> {
    const safeLimit = Math.max(1, Math.min(limit, 30));
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const { ftsTokens, likeTokens } = extractSearchTokens(trimmedQuery);
    const lexicalScores = new Map<string, { msg: Message; score: number }>();

    // Branch 1a: FTS5 trigram search (tokens >= 3 chars)
    const ftsQuery = buildFtsOrQuery(ftsTokens);
    if (ftsQuery) {
      try {
        const sql = contactId
          ? `
            SELECT m.*
            FROM messages_fts f
            INNER JOIN messages m ON m.id = f.message_id
            INNER JOIN channels ch ON ch.id = m.channel_id
            WHERE messages_fts MATCH ? AND ch.privacy_domain = ? AND m.contact_id = ?
            ORDER BY m.created_at DESC
            LIMIT ?
          `
          : `
            SELECT m.*
            FROM messages_fts f
            INNER JOIN messages m ON m.id = f.message_id
            INNER JOIN channels ch ON ch.id = m.channel_id
            WHERE messages_fts MATCH ? AND ch.privacy_domain = ?
            ORDER BY m.created_at DESC
            LIMIT ?
          `;

        const rows = (
          contactId
            ? this.db.prepare(sql).all(ftsQuery, privacyDomain, contactId, safeLimit * 4)
            : this.db.prepare(sql).all(ftsQuery, privacyDomain, safeLimit * 4)
        ) as Record<string, unknown>[];

        for (const row of rows) {
          const msg = mapMessageRow(row);
          if (isLowSignalNoiseMessage(msg.content)) continue;
          const score =
            scoreTextMatch(`${msg.senderName} ${msg.content}`, [...ftsTokens, ...likeTokens]) + 3;
          lexicalScores.set(msg.id, { msg, score });
        }
      } catch {
        // Fallback smoothly to LIKE + vector search if FTS syntax cannot parse unusual characters
      }
    }

    // Branch 1b: LIKE escaped fallback for short CJK tokens & literal wildcard tokens (P2-3)
    if (likeTokens.length > 0) {
      const likeClauses = likeTokens
        .map(() => "LOWER(m.content) LIKE LOWER(?) ESCAPE '\\'")
        .join(" OR ");
      const likeParams = likeTokens.map((t) => `%${escapeLikePattern(t)}%`);

      const sql = contactId
        ? `
          SELECT m.*
          FROM messages m
          INNER JOIN channels ch ON ch.id = m.channel_id
          WHERE ch.privacy_domain = ? AND m.contact_id = ? AND (${likeClauses})
          ORDER BY m.created_at DESC
          LIMIT ?
        `
        : `
          SELECT m.*
          FROM messages m
          INNER JOIN channels ch ON ch.id = m.channel_id
          WHERE ch.privacy_domain = ? AND (${likeClauses})
          ORDER BY m.created_at DESC
          LIMIT ?
        `;

      const rows = (
        contactId
          ? this.db.prepare(sql).all(privacyDomain, contactId, ...likeParams, safeLimit * 4)
          : this.db.prepare(sql).all(privacyDomain, ...likeParams, safeLimit * 4)
      ) as Record<string, unknown>[];

      for (const row of rows) {
        const msg = mapMessageRow(row);
        if (isLowSignalNoiseMessage(msg.content)) continue;
        const score = scoreTextMatch(`${msg.senderName} ${msg.content}`, likeTokens);
        const existing = lexicalScores.get(msg.id);
        if (!existing || score > existing.score) {
          lexicalScores.set(msg.id, { msg, score: Math.max(score, existing?.score ?? 0) });
        }
      }
    }

    // Rank lexical candidates
    const lexicalRanked = Array.from(lexicalScores.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.msg.createdAt.localeCompare(a.msg.createdAt);
    });
    const lexicalRankById = new Map<string, number>();
    const messagesById = new Map<string, Message>();
    lexicalRanked.forEach((entry, idx) => {
      lexicalRankById.set(entry.msg.id, idx + 1);
      messagesById.set(entry.msg.id, entry.msg);
    });

    // Branch 2: Vector cosine similarity search strictly scoped by privacyDomain (and optional contactId)
    const embedder = this.getEmbedder();
    const queryVec = embedder.embedSync
      ? embedder.embedSync(trimmedQuery)
      : await embedder.embed(trimmedQuery);

    const vecSql = contactId
      ? `
        SELECT m.*, me.embedding_blob
        FROM messages m
        INNER JOIN channels ch ON ch.id = m.channel_id
        INNER JOIN message_embeddings me ON me.message_id = m.id
        WHERE ch.privacy_domain = ? AND m.contact_id = ?
        ORDER BY m.created_at DESC
        LIMIT 500
      `
      : `
        SELECT m.*, me.embedding_blob
        FROM messages m
        INNER JOIN channels ch ON ch.id = m.channel_id
        INNER JOIN message_embeddings me ON me.message_id = m.id
        WHERE ch.privacy_domain = ?
        ORDER BY m.created_at DESC
        LIMIT 500
      `;

    const vecRows = (
      contactId
        ? this.db.prepare(vecSql).all(privacyDomain, contactId)
        : this.db.prepare(vecSql).all(privacyDomain)
    ) as Array<Record<string, unknown>>;

    const vectorScored: Array<{ msg: Message; sim: number }> = [];
    for (const row of vecRows) {
      const blob = row.embedding_blob;
      if (!blob || !(blob instanceof Uint8Array || ArrayBuffer.isView(blob))) continue;
      const msg = mapMessageRow(row);
      if (isLowSignalNoiseMessage(msg.content)) continue;
      const vec = deserializeEmbedding(blob);
      const sim = cosineSimilarity(queryVec, vec);
      if (sim >= VECTOR_SIMILARITY_THRESHOLD) {
        vectorScored.push({ msg, sim });
      }
    }
    vectorScored.sort((a, b) => b.sim - a.sim);

    const vectorRankById = new Map<string, number>();
    vectorScored.slice(0, safeLimit * 4).forEach((entry, idx) => {
      vectorRankById.set(entry.msg.id, idx + 1);
      if (!messagesById.has(entry.msg.id)) {
        messagesById.set(entry.msg.id, entry.msg);
      }
    });

    // Fuse via RRF * exponential time decay `exp(-ageDays / 14)`
    const nowMs = Date.now();
    const fused = Array.from(messagesById.values())
      .filter((msg) => !isLowSignalNoiseMessage(msg.content))
      .map((msg) => {
        const lRank = lexicalRankById.get(msg.id);
        const vRank = vectorRankById.get(msg.id);
        const rrf = (lRank ? 1 / (RRF_K + lRank) : 0) + (vRank ? 1 / (RRF_K + vRank) : 0);
        const decay = computeTimeDecay(msg.createdAt, nowMs);
        return {
          msg,
          score: rrf * decay,
        };
      });

    const topMatches = fused
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.msg.createdAt.localeCompare(a.msg.createdAt);
      })
      .slice(0, safeLimit)
      .map((entry) => entry.msg);

    return topMatches.map((msg) => this.enrichMessageWithEpisodeContext(msg, privacyDomain));
  }

  /**
   * FR-43.2: Expands a matched message with immediate non-noise neighboring messages
   * in the same contact thread within ±15 minutes so citations preserve Q&A context.
   */
  private enrichMessageWithEpisodeContext(msg: Message, privacyDomain: PrivacyDomain): Message {
    const centerTs = Date.parse(msg.createdAt);
    if (!Number.isFinite(centerTs)) {
      return msg;
    }

    // Slight SQL bound cushion (±16 min) + exact JS check (±15 min) avoids ISO millis lexical edge cases
    const cushionMs = EPISODE_CONTEXT_WINDOW_MS + 60_000;
    const minIso = new Date(centerTs - cushionMs).toISOString();
    const maxIso = new Date(centerTs + cushionMs).toISOString();

    const rows = this.db
      .prepare(
        `
        SELECT m.*
        FROM messages m
        INNER JOIN channels ch ON ch.id = m.channel_id
        WHERE m.contact_id = ?
          AND ch.privacy_domain = ?
          AND m.created_at >= ?
          AND m.created_at <= ?
        ORDER BY m.created_at ASC, m.rowid ASC
        LIMIT 30
      `,
      )
      .all(msg.contactId, privacyDomain, minIso, maxIso) as Record<string, unknown>[];

    if (rows.length <= 1) {
      return msg;
    }

    const thread = rows.map(mapMessageRow);
    const centerIdx = thread.findIndex((m) => m.id === msg.id);
    if (centerIdx < 0) {
      return msg;
    }

    let prevNeighbor: Message | null = null;
    for (let i = centerIdx - 1; i >= 0; i -= 1) {
      const candidate = thread[i];
      const ts = Date.parse(candidate.createdAt);
      if (!Number.isFinite(ts) || Math.abs(centerTs - ts) > EPISODE_CONTEXT_WINDOW_MS) {
        break;
      }
      if (!isLowSignalNoiseMessage(candidate.content)) {
        prevNeighbor = candidate;
        break;
      }
    }

    let nextNeighbor: Message | null = null;
    for (let i = centerIdx + 1; i < thread.length; i += 1) {
      const candidate = thread[i];
      const ts = Date.parse(candidate.createdAt);
      if (!Number.isFinite(ts) || Math.abs(ts - centerTs) > EPISODE_CONTEXT_WINDOW_MS) {
        break;
      }
      if (!isLowSignalNoiseMessage(candidate.content)) {
        nextNeighbor = candidate;
        break;
      }
    }

    const neighbors = [prevNeighbor, nextNeighbor].filter((n): n is Message => n !== null);
    if (neighbors.length === 0) {
      return msg;
    }

    const contextSummary = neighbors
      .map((n) => {
        const speaker = n.direction === "outbound" ? "我" : n.senderName;
        const snippet = n.content.replace(/\s+/g, " ").trim().slice(0, 80);
        return `${speaker}: ${snippet}`;
      })
      .join(" | ");

    return {
      ...msg,
      content: `${msg.content} [相邻上下文] ${contextSummary}`,
    };
  }

  /**
   * P0-4: Strictly enforce privacy domain isolation on contact profile lookups.
   */
  async getContactProfile(contactId: string, privacyDomain: PrivacyDomain): Promise<Contact | null> {
    const row = this.db
      .prepare(
        `
        SELECT c.*
        FROM contacts c
        INNER JOIN channels ch ON ch.id = c.channel_id
        WHERE c.id = ? AND ch.privacy_domain = ?
      `,
      )
      .get(contactId, privacyDomain) as Record<string, unknown> | undefined;
    return row ? mapContactRow(row) : null;
  }

  /**
   * Phase 2 Hybrid FTS5 + Vector RRF memory retrieval (TC-201, TC-203).
   * Strictly enforces `allowedScopes` for `privacyDomain` on BOTH lexical and vector branches.
   */
  async searchMemories(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    memoryTypes?: MemoryType[],
    limit: number = 8,
  ): Promise<Memory[]> {
    const safeLimit = Math.max(1, Math.min(limit, 30));
    const nowIso = new Date().toISOString();

    // SEC-03: strictly compute allowed scopes for this privacy domain
    const allowedScopes: string[] = ["global", `domain:${privacyDomain}`];
    if (contactId) {
      const contactDomainRow = this.db
        .prepare(
          `
          SELECT ch.privacy_domain
          FROM contacts c
          INNER JOIN channels ch ON ch.id = c.channel_id
          WHERE c.id = ?
        `,
        )
        .get(contactId) as { privacy_domain: string } | undefined;

      if (contactDomainRow && contactDomainRow.privacy_domain === privacyDomain) {
        allowedScopes.push(`contact:${contactId}`);
      }
    }

    const scopePlaceholders = allowedScopes.map(() => "?").join(", ");
    const requester = contactId ? this.getContactById(contactId) : null;
    // A previous version distilled private exemplars into shared FAQ/rule
    // memories. Keep those in the owner's library, but out of new AX prompts.
    // Owner-authored global/domain rules and this binding's own scope remain.
    const boundFilter =
      requester && isWeComAxBinding(requester.channelId, requester.externalId)
        ? ` AND (m.scope LIKE 'contact:%' OR (
          NOT EXISTS (SELECT 1 FROM learning_suggestions s WHERE s.status='accepted'
            AND s.title=m.title AND s.content=m.content)
          AND m.id NOT IN (SELECT COALESCE(json_extract(detail_json,'$.appliedMemoryId'),'')
            FROM audit_logs WHERE event_type='learning_suggestion_accepted' AND json_valid(detail_json))
        ))`
        : "";
    const typeFilter =
      boundFilter +
      (memoryTypes && memoryTypes.length > 0
        ? ` AND m.memory_type IN (${memoryTypes.map(() => "?").join(", ")})`
        : "");
    const typeParams = memoryTypes && memoryTypes.length > 0 ? memoryTypes : [];

    const trimmedQuery = query.trim();

    // If query is empty, return highest priority memories in allowed scopes
    if (!trimmedQuery) {
      const rows = this.db
        .prepare(
          `
          SELECT m.*
          FROM memories m
          WHERE m.enabled = 1
            AND (m.expires_at IS NULL OR m.expires_at > ?)
            AND m.scope IN (${scopePlaceholders})
            ${typeFilter}
          ORDER BY m.priority DESC, m.updated_at DESC
          LIMIT ?
        `,
        )
        .all(nowIso, ...allowedScopes, ...typeParams, safeLimit) as Record<string, unknown>[];
      return rows.map(mapMemoryRow);
    }

    const { ftsTokens, likeTokens } = extractSearchTokens(trimmedQuery);
    const lexicalScores = new Map<string, { memory: Memory; score: number }>();

    // Branch 1a: FTS5 trigram match
    const ftsQuery = buildFtsOrQuery(ftsTokens);
    if (ftsQuery) {
      try {
        const rows = this.db
          .prepare(
            `
            SELECT m.*
            FROM memories_fts f
            INNER JOIN memories m ON m.id = f.memory_id
            WHERE memories_fts MATCH ?
              AND m.enabled = 1
              AND (m.expires_at IS NULL OR m.expires_at > ?)
              AND m.scope IN (${scopePlaceholders})
              ${typeFilter}
            ORDER BY m.priority DESC
            LIMIT ?
          `,
          )
          .all(ftsQuery, nowIso, ...allowedScopes, ...typeParams, safeLimit * 4) as Record<
          string,
          unknown
        >[];

        for (const row of rows) {
          const memory = mapMemoryRow(row);
          const textScore = scoreTextMatch(`${memory.title} ${memory.content}`, [
            ...ftsTokens,
            ...likeTokens,
          ]);
          lexicalScores.set(memory.id, { memory, score: textScore + 4 });
        }
      } catch {
        // Fallback smoothly to LIKE + vector search
      }
    }

    // Branch 1b: LIKE escaped match for short CJK / keyword tokens (P2-3)
    if (likeTokens.length > 0) {
      const likeClauses = likeTokens
        .map(
          () =>
            "(LOWER(m.title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(m.content) LIKE LOWER(?) ESCAPE '\\')",
        )
        .join(" OR ");
      const likeParams = likeTokens.flatMap((t) => {
        const escaped = `%${escapeLikePattern(t)}%`;
        return [escaped, escaped];
      });

      const rows = this.db
        .prepare(
          `
          SELECT m.*
          FROM memories m
          WHERE m.enabled = 1
            AND (m.expires_at IS NULL OR m.expires_at > ?)
            AND m.scope IN (${scopePlaceholders})
            ${typeFilter}
            AND (${likeClauses})
          ORDER BY m.priority DESC
          LIMIT ?
        `,
        )
        .all(nowIso, ...allowedScopes, ...typeParams, ...likeParams, safeLimit * 4) as Record<
        string,
        unknown
      >[];

      for (const row of rows) {
        const memory = mapMemoryRow(row);
        const textScore = scoreTextMatch(`${memory.title} ${memory.content}`, likeTokens);
        const existing = lexicalScores.get(memory.id);
        if (!existing || textScore > existing.score) {
          lexicalScores.set(memory.id, {
            memory,
            score: Math.max(textScore, existing?.score ?? 0),
          });
        }
      }
    }

    const lexicalRanked = Array.from(lexicalScores.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.memory.priority - a.memory.priority;
    });
    const lexicalRankById = new Map<string, number>();
    const memoriesById = new Map<string, Memory>();
    lexicalRanked.forEach((entry, idx) => {
      lexicalRankById.set(entry.memory.id, idx + 1);
      memoriesById.set(entry.memory.id, entry.memory);
    });

    // Branch 2: Vector cosine similarity strictly inside `allowedScopes`
    const embedder = this.getEmbedder();
    const queryVec = embedder.embedSync
      ? embedder.embedSync(trimmedQuery)
      : await embedder.embed(trimmedQuery);

    const vecRows = this.db
      .prepare(
        `
        SELECT m.*
        FROM memories m
        WHERE m.enabled = 1
          AND (m.expires_at IS NULL OR m.expires_at > ?)
          AND m.scope IN (${scopePlaceholders})
          ${typeFilter}
          AND m.embedding_blob IS NOT NULL
        ORDER BY m.priority DESC
        LIMIT 500
      `,
      )
      .all(nowIso, ...allowedScopes, ...typeParams) as Array<Record<string, unknown>>;

    const vectorScored: Array<{ memory: Memory; sim: number }> = [];
    for (const row of vecRows) {
      const blob = row.embedding_blob;
      if (!blob || !(blob instanceof Uint8Array || ArrayBuffer.isView(blob))) continue;
      const vec = deserializeEmbedding(blob);
      const sim = cosineSimilarity(queryVec, vec);
      if (sim >= VECTOR_SIMILARITY_THRESHOLD) {
        vectorScored.push({ memory: mapMemoryRow(row), sim });
      }
    }
    vectorScored.sort((a, b) => {
      if (b.sim !== a.sim) return b.sim - a.sim;
      return b.memory.priority - a.memory.priority;
    });

    const vectorRankById = new Map<string, number>();
    vectorScored.slice(0, safeLimit * 4).forEach((entry, idx) => {
      vectorRankById.set(entry.memory.id, idx + 1);
      if (!memoriesById.has(entry.memory.id)) {
        memoriesById.set(entry.memory.id, entry.memory);
      }
    });

    // Reciprocal Rank Fusion (RRF: 1 / (60 + rank))
    const fused = Array.from(memoriesById.values()).map((memory) => {
      const lRank = lexicalRankById.get(memory.id);
      const vRank = vectorRankById.get(memory.id);
      const rrf =
        (lRank ? 1 / (RRF_K + lRank) : 0) +
        (vRank ? 1 / (RRF_K + vRank) : 0) +
        memory.priority * 1e-6;
      return { memory, rrf };
    });

    return fused
      .sort((a, b) => {
        if (b.rrf !== a.rrf) return b.rrf - a.rrf;
        return b.memory.priority - a.memory.priority;
      })
      .slice(0, safeLimit)
      .map((entry) => entry.memory);
  }

  async searchStyleFeedback(
    _relationTag: RelationTag,
    privacyDomain: PrivacyDomain,
    contactId?: string,
    limit: number = 5,
  ): Promise<StyleFeedback[]> {
    const safeLimit = Math.max(1, Math.min(limit, 20));
    const fetchLimit = safeLimit * 4;
    const requestingContact = contactId ? this.getContactById(contactId) : null;
    // Raw edits contain names, promises and private details. Only the same
    // conversation may reuse them, even for identical role and domain tags.
    if (!requestingContact || !contactId) return [];
    const rows = this.db.prepare(`
      SELECT sf.*
      FROM style_feedback sf
      INNER JOIN contacts c ON c.id = sf.contact_id
      INNER JOIN channels ch ON ch.id = c.channel_id
      WHERE ch.privacy_domain = ? AND sf.contact_id = ?
      ORDER BY sf.created_at DESC
      LIMIT ?
    `).all(privacyDomain, contactId, fetchLimit) as Record<string, unknown>[];

    const requestingChannel = requestingContact
      ? this.getChannelById(requestingContact.channelId)
      : null;

    // P1-07: Never leak work-derived style feedback across contacts or after project ACL revocation
    const filtered: StyleFeedback[] = [];
    for (const row of rows) {
      const fb = mapStyleFeedbackRow(row);
      if (fb.workItemIds.length > 0) {
        if (!contactId || fb.contactId !== contactId) {
          continue;
        }
        if (!requestingContact || !requestingChannel) {
          continue;
        }
        const allStillAllowed = fb.workItemIds.every((wid) => {
          const item = this.getWorkItemById(wid);
          if (!item || !item.active) return false;
          return this.evaluateContactProjectAccess(requestingContact, requestingChannel, item) !== null;
        });
        if (!allStillAllowed) {
          continue;
        }
      }
      filtered.push(fb);
      if (filtered.length >= safeLimit) break;
    }
    return filtered;
  }

  // ── Safety, Atomic Claim & Recovery Queries ─────────────────────────────────

  /**
   * The original AX partial unique index is also the durable dispatch claim
   * for other adapters. Keep its on-disk name for existing installations.
   * A legacy action with no trigger can only be claimed by action ID. Native
   * AX additionally requires the exact latest inbound, in local arrival order.
   */
  claimActionForDispatch(
    id: string,
    allowedStatuses: ActionStatus[],
    expectedUpdatedAt?: string,
    selectedDraft?: string,
  ): boolean {
    if (allowedStatuses.length === 0) return false;
    const action = this.getPendingActionById(id, false);
    if (!action) return false;
    const contact = this.getContactById(action.contactId);
    if (!contact || contact.channelId !== action.channelId) return false;
    const native = isWeComAxBinding(contact.channelId, contact.externalId);
    const placeholders = allowedStatuses.map(() => "?").join(", ");
    const result = this.db.prepare(`
      UPDATE OR IGNORE pending_actions
      SET status='sending', updated_at=?, ax_claimed=(trigger_external_msg_id IS NOT NULL),
          selected_draft=COALESCE(?, selected_draft)
      WHERE id=? AND status IN (${placeholders}) AND ax_claimed=0 AND updated_at=?
        AND ${ACTIVE_BINDING}
        AND (?=0 OR ${LATEST_INBOUND_TRIGGER})
    `).run(
      nextRowVersion(action.updatedAt),
      selectedDraft ?? null,
      id,
      ...allowedStatuses,
      expectedUpdatedAt ?? action.updatedAt,
      Number(native),
    );
    return result.changes === 1;
  }

  // Called inside the same BEGIN IMMEDIATE transaction that settles the refusal.
  isCurrentAxDispatch(action: PendingAction, externalId: string): boolean {
    if (!action.triggerExternalMsgId) return false;
    return !!this.db.prepare(`
      SELECT 1 FROM pending_actions
      JOIN contacts c ON c.id=pending_actions.contact_id AND c.channel_id=pending_actions.channel_id
      WHERE pending_actions.id=? AND pending_actions.status='sending' AND ax_claimed=1
        AND c.channel_id='wecom-local' AND c.id=? AND c.external_id=?
        AND pending_actions.trigger_external_msg_id=? AND ${ACTIVE_BINDING} AND ${LATEST_INBOUND_TRIGGER}
    `).get(action.id, action.contactId, externalId, action.triggerExternalMsgId);
  }

  isLegacyAxHistory(contactId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM messages WHERE contact_id=? AND json_valid(raw_meta_json)
         AND json_extract(raw_meta_json,'$.source') IN ('wecom_native_ax','wecom_archive_import') LIMIT 1`,
      )
      .get(contactId);
  }

  hasUnresolvedSend(contactId: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM pending_actions WHERE contact_id=? AND (
          (ax_claimed=1 AND status IN ('sending','failed')) OR
          (channel_id='wecom-local' AND (
            status='sending' OR (ax_claimed=1 AND status IN ('pending','buffering')) OR
            (status='failed' AND instr(policy_hits_json, '"SEND_OUTCOME_UNKNOWN"')>0)
          ))
        ) LIMIT 1`,
      )
      .get(contactId);
  }

  hasDispatchClaim(contactId: string, trigger: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM pending_actions WHERE contact_id=? AND trigger_external_msg_id=? AND ax_claimed=1",
      )
      .get(contactId, trigger);
  }

  releaseUnattemptedClaim(id: string) {
    this.db
      .prepare("UPDATE pending_actions SET ax_claimed=0 WHERE id=? AND status IN ('failed','pending','expired') AND ax_claimed=1")
      .run(id);
  }

  // Retry secondary cleanup after a crash between receipt commit and UI refresh.
  expireDraftsWithDispatchClaim(): void {
    this.db.prepare(`
      UPDATE pending_actions AS draft
      SET status='expired', buffer_send_at=NULL, updated_at=?, uncertainty_reason=?
      WHERE draft.status IN ('pending','buffering')
        AND draft.ax_claimed=0 AND draft.trigger_external_msg_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM pending_actions AS decision
          WHERE decision.contact_id=draft.contact_id AND decision.ax_claimed=1
            AND decision.trigger_external_msg_id=draft.trigger_external_msg_id
            AND decision.status IN ('approved','auto_sent','failed')
        )
    `).run(new Date().toISOString(), "这条来信已有发送记录，请查看原会话。");
  }

  listStaleInflightActions(): PendingAction[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM pending_actions WHERE status IN ('buffering', 'sending') ORDER BY created_at ASC",
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapPendingActionRow);
  }

  resetTransientChannelsOffline(): Channel[] {
    const now = new Date().toISOString();
    const activeRows = this.db
      .prepare(
        "SELECT id FROM channels WHERE adapter_type IN ('external_bridge', 'onebot_v11') AND status != 'offline'",
      )
      .all() as Array<{ id: string }>;

    if (activeRows.length === 0) return [];

    this.db
      .prepare(
        "UPDATE channels SET status = 'offline', updated_at = ? WHERE adapter_type IN ('external_bridge', 'onebot_v11') AND status != 'offline'",
      )
      .run(now);

    return activeRows
      .map((r) => this.getChannelById(r.id))
      .filter((c): c is Channel => c !== null);
  }

  channelHasContactsOrMessages(channelId: string): boolean {
    const contactRow = this.db
      .prepare("SELECT 1 as found FROM contacts WHERE channel_id = ? LIMIT 1")
      .get(channelId) as { found?: number } | undefined;
    if (contactRow?.found) return true;

    const msgRow = this.db
      .prepare("SELECT 1 as found FROM messages WHERE channel_id = ? LIMIT 1")
      .get(channelId) as { found?: number } | undefined;
    return Boolean(msgRow?.found);
  }

  hasAmbiguousTarget(
    channelId: string,
    displayName: string,
    disambiguationHint: string,
    externalId?: string,
  ): boolean {
    const normalizedName = displayName.trim().toLowerCase();
    const rows = this.db
      .prepare(
        `
        SELECT external_id, disambiguation_hint, EXISTS (
          SELECT 1 FROM wecom_local_profile_bindings b
          WHERE b.contact_id=contacts.id AND b.retired_at IS NOT NULL
        ) AS retired
        FROM contacts
        WHERE channel_id = ? AND LOWER(TRIM(display_name)) = ? ORDER BY rowid DESC
      `,
      )
      .all(channelId, normalizedName) as Record<string, unknown>[];

    if (externalId && isWeComAxBinding(channelId, externalId)) {
      // Only the latest binding is a candidate. Historical records are not
      // live matches. The bridge must independently verify the visible rows.
      const latest = rows.find((r) => !r.retired && isWeComAxBinding(channelId, String(r.external_id)));
      return (
        !latest || latest.external_id !== externalId || latest.disambiguation_hint !== disambiguationHint
      );
    }
    if (rows.length < 2) {
      return false;
    }

    const targetHint = disambiguationHint.trim().toLowerCase();
    if (!targetHint) {
      return true;
    }

    const hints = rows.map((r) => String(r.disambiguation_hint ?? "").trim().toLowerCase());
    if (hints.some((h) => h === "")) {
      return true;
    }

    const matchingCount = hints.filter((h) => h === targetHint).length;
    return matchingCount > 1;
  }

  countRecentOutbound(contactId: string, windowMs: number): number {
    const cutoffIso = new Date(Date.now() - windowMs).toISOString();
    const row = this.db
      .prepare(
        `
        SELECT COUNT(*) as cnt
        FROM messages
        WHERE contact_id = ? AND direction = 'outbound' AND created_at >= ?
      `,
      )
      .get(contactId, cutoffIso) as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  // ── Channels CRUD ───────────────────────────────────────────────────────────

  listChannels(): Channel[] {
    const rows = this.db
      .prepare("SELECT * FROM channels ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapChannelRow);
  }

  getChannelById(id: string): Channel | null {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapChannelRow(row) : null;
  }

  upsertChannel(channel: {
    id: string;
    platform: Channel["platform"];
    adapterType: Channel["adapterType"];
    displayName: string;
    status: ChannelStatus;
    privacyDomain: PrivacyDomain;
    llmProfileId?: string;
    defaultMode?: ReplyMode;
    config?: Record<string, unknown>;
    lastHeartbeat?: string | null;
  }): Channel {
    const existing = this.getChannelById(channel.id);
    const now = new Date().toISOString();

    if (!existing) {
      this.db
        .prepare(
          `
          INSERT INTO channels (
            id, platform, adapter_type, display_name, status, privacy_domain,
            llm_profile_id, default_mode, config_json, last_heartbeat, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          channel.id,
          channel.platform,
          channel.adapterType,
          channel.displayName,
          channel.status,
          channel.privacyDomain,
          channel.llmProfileId ?? "default",
          channel.defaultMode ?? "draft",
          JSON.stringify(channel.config ?? {}),
          channel.lastHeartbeat ?? null,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `
          UPDATE channels
          SET display_name = ?, status = ?, privacy_domain = ?,
              llm_profile_id = ?, default_mode = ?, config_json = ?,
              last_heartbeat = ?, updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          channel.displayName,
          channel.status,
          channel.privacyDomain,
          channel.llmProfileId ?? existing.llmProfileId,
          channel.defaultMode ?? existing.defaultMode,
          JSON.stringify({ ...existing.config, ...(channel.config ?? {}) }),
          channel.lastHeartbeat !== undefined ? channel.lastHeartbeat : existing.lastHeartbeat,
          now,
          channel.id,
        );
    }

    return this.getChannelById(channel.id)!;
  }

  updateChannelStatus(
    id: string,
    status: ChannelStatus,
    lastHeartbeat?: string | null,
    configPatch?: Record<string, unknown>,
  ): Channel | null {
    const existing = this.getChannelById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const mergedConfig = configPatch ? { ...existing.config, ...configPatch } : existing.config;
    const hb = lastHeartbeat !== undefined ? lastHeartbeat : existing.lastHeartbeat;

    this.db
      .prepare(
        `
        UPDATE channels
        SET status = ?, last_heartbeat = ?, config_json = ?, updated_at = ?
        WHERE id = ?
      `,
      )
      .run(status, hb, JSON.stringify(mergedConfig), now, id);

    return this.getChannelById(id);
  }

  updateChannelConfig(
    id: string,
    patch: {
      displayName?: string;
      privacyDomain?: PrivacyDomain;
      llmProfileId?: string;
      defaultMode?: ReplyMode;
      config?: Record<string, unknown>;
    },
  ): Channel | null {
    const existing = this.getChannelById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE channels
        SET display_name = ?, privacy_domain = ?, llm_profile_id = ?,
            default_mode = ?, config_json = ?, updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        patch.displayName ?? existing.displayName,
        patch.privacyDomain ?? existing.privacyDomain,
        patch.llmProfileId ?? existing.llmProfileId,
        patch.defaultMode ?? existing.defaultMode,
        JSON.stringify(patch.config ? { ...existing.config, ...patch.config } : existing.config),
        now,
        id,
      );

    return this.getChannelById(id);
  }

  // ── WeCom local profiles and binding history ────────────────────────────────

  listWeComLocalProfiles() {
    const rows = this.db.prepare(`
      SELECT b.contact_id, b.profile_id, b.retired_at, p.suggested_reply_mode, p.suggested_auto_whitelist
      FROM wecom_local_profile_bindings b JOIN wecom_local_profiles p ON p.id=b.profile_id
    `).all();
    const profileIdByContactId: Record<string, string> = Object.create(null);
    const currentContactIdByProfileId: Record<string, string> = Object.create(null);
    const suggestedRulesByProfileId: Record<string, Pick<Contact, "replyMode" | "autoWhitelist">> =
      Object.create(null);
    for (const row of rows) {
      const profileId = String(row.profile_id);
      profileIdByContactId[String(row.contact_id)] = profileId;
      if (row.retired_at !== null) continue;
      currentContactIdByProfileId[profileId] = String(row.contact_id);
      suggestedRulesByProfileId[profileId] = {
        replyMode: row.suggested_reply_mode as ReplyMode,
        autoWhitelist: row.suggested_auto_whitelist === 1,
      };
    }
    return { profileIdByContactId, currentContactIdByProfileId, suggestedRulesByProfileId };
  }

  isRetiredWeComBinding(contactId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM wecom_local_profile_bindings WHERE contact_id=? AND retired_at IS NOT NULL",
    ).get(contactId);
  }

  isCurrentWeComBinding(contactId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM wecom_local_profile_bindings WHERE contact_id=? AND retired_at IS NULL",
    ).get(contactId);
  }

  // Contact PATCH can be the first deliberate configuration of a captured
  // chat. Bindings created solely by inbound capture have no profile yet.
  private saveWeComLocalRules(contact: Contact, saveSuggestion: boolean): string {
    const binding = this.db.prepare(
      "SELECT profile_id FROM wecom_local_profile_bindings WHERE contact_id=?",
    ).get(contact.id);
    if (binding) {
      if (saveSuggestion) {
        this.db.prepare(`
          UPDATE wecom_local_profiles SET suggested_reply_mode=?, suggested_auto_whitelist=? WHERE id=?
        `).run(contact.replyMode, Number(contact.autoWhitelist), binding.profile_id);
      }
      return String(binding.profile_id);
    }
    const profileId = `wcp_${randomUUID()}`;
    this.db.prepare(`
      INSERT INTO wecom_local_profiles (id, suggested_reply_mode, suggested_auto_whitelist, created_at)
      VALUES (?, ?, ?, ?)
    `).run(profileId, contact.replyMode, Number(contact.autoWhitelist), contact.updatedAt);
    this.db.prepare(`
      INSERT INTO wecom_local_profile_bindings (contact_id, profile_id, bound_at) VALUES (?, ?, ?)
    `).run(contact.id, profileId, contact.updatedAt);
    return profileId;
  }

  bindWeComLocalContact(
    target: Pick<Contact,
      "externalId" | "displayName" | "disambiguationHint" | "chatType" | "replyMode" | "autoWhitelist"
    >,
    rebind?: { fromContactId: string; activeIds: Set<string> },
    expected?: { source: string | undefined; target: string | undefined },
  ) {
    const channelId = "wecom-local";
    const matches = (c: Contact) =>
      isWeComAxBinding(c.channelId, c.externalId) &&
      c.displayName === target.displayName &&
      c.disambiguationHint === target.disambiguationHint &&
      c.chatType === target.chatType;
    const conflict = (errorCode: string, error: string) => ({ ok: false as const, errorCode, error });
    return this.transaction(() => {
      const existing = this.getContactByExternalId(channelId, target.externalId);
      const source = rebind ? this.getContactById(rebind.fromContactId) : null;
      if (expected && (expected.target !== existing?.updatedAt || expected.source !== source?.updatedAt)) {
        return conflict("AX_BINDING_STALE", "核对期间联系人规则已更新，请刷新后确认当前设置。");
      }
      if (!isWeComAxBinding(channelId, target.externalId) || (existing && !matches(existing))) {
        return conflict("AX_IDENTITY_CHANGED", "会话身份已变化，请重新核对姓名、部门和会话类型。");
      }
      if (existing && this.isRetiredWeComBinding(existing.id)) {
        return conflict("AX_BINDING_RETIRED", "该编号已被替换，请使用档案当前绑定。");
      }
      let previousProfileId: string | undefined;
      if (rebind) {
        if (
          !source || !matches(source) || source.externalId === target.externalId ||
          rebind.activeIds.has(source.externalId) || !rebind.activeIds.has(target.externalId)
        ) {
          return conflict("AX_REBIND_MISMATCH", "旧会话仍可见或身份不匹配，请刷新并核对。");
        }
        const binding = this.db.prepare(`
          SELECT profile_id FROM wecom_local_profile_bindings WHERE contact_id=? AND retired_at IS NULL
        `).get(source.id);
        if (!binding) {
          return conflict("AX_REBIND_STALE", "原档案已变化，请刷新后从当前编号重新选择。");
        }
        previousProfileId = String(binding.profile_id);
        if (
          existing && (
            existing.replyMode !== "draft" || existing.autoWhitelist || existing.customInstructions ||
            existing.allowedProjectIds.length || existing.relationTag !== "unknown" ||
            existing.tonePreset !== "natural" ||
            this.db.prepare("SELECT 1 FROM wecom_local_profile_bindings WHERE contact_id=?").get(existing.id)
          )
        ) {
          return conflict("AX_PROFILE_CONFLICT", "目标已有独立档案或授权，不能合并。");
        }
        if (this.hasUnresolvedSend(source.id) || (existing && this.hasUnresolvedSend(existing.id))) {
          return conflict("AX_SEND_UNRESOLVED", "会话有正在发送或结果未知的回复，请先核对原会话。");
        }
      }

      // No asynchronous work occurs between the checks above and COMMIT.
      // BEGIN IMMEDIATE serializes concurrent rebinds, patches and send claims.
      const contact = existing ?? this.upsertContact({ channelId, ...target });
      const now = nextRowVersion(source && source.updatedAt > contact.updatedAt ? source.updatedAt : contact.updatedAt);
      let expired: PendingAction[] = [];
      if (rebind && previousProfileId) {
        this.db.prepare(`
          UPDATE wecom_local_profile_bindings SET retired_at=? WHERE contact_id=? AND retired_at IS NULL
        `).run(now, rebind.fromContactId);
        this.db.prepare(`
          INSERT INTO wecom_local_profile_bindings (contact_id, profile_id, bound_at) VALUES (?, ?, ?)
        `).run(contact.id, previousProfileId, now);
        this.db.prepare(`
          UPDATE contacts SET reply_mode='draft', auto_whitelist=0, updated_at=? WHERE id=?
        `).run(now, rebind.fromContactId);
        expired = this.db.prepare(`
          UPDATE pending_actions
          SET status='expired', buffer_send_at=NULL, updated_at=?, uncertainty_reason='企微会话已重新绑定，原审批已失效。'
          WHERE contact_id=? AND status IN ('pending','buffering') AND ax_claimed=0
          RETURNING *
        `).all(now, rebind.fromContactId).map(mapPendingActionRow);
      }
      const grant = target.replyMode === "auto" && target.autoWhitelist;
      const replyMode = rebind && !grant ? "draft" : target.replyMode;
      const autoWhitelist = rebind ? grant : target.autoWhitelist;
      this.db.prepare("UPDATE contacts SET reply_mode=?, auto_whitelist=?, updated_at=? WHERE id=?")
        .run(replyMode, Number(autoWhitelist), now, contact.id);
      const current = this.getContactById(contact.id)!;
      const profileId = this.saveWeComLocalRules(current, !rebind || grant);
      this.createAuditLog({
        eventType: rebind ? "wecom_contact_rebound" : "wecom_contact_bound",
        channelId,
        detail: {
          profileId, contactId: contact.id, chatType: current.chatType, replyMode, autoWhitelist,
          ...(rebind && { previousContactId: rebind.fromContactId, expiredCount: expired.length }),
        },
      });
      return { ok: true as const, contact: current, profileId, expired };
    });
  }

  // ── Contacts CRUD ───────────────────────────────────────────────────────────

  listContacts(channelId?: string): Contact[] {
    const rows = (
      channelId
        ? this.db
            .prepare("SELECT * FROM contacts WHERE channel_id = ? ORDER BY updated_at DESC")
            .all(channelId)
        : this.db.prepare("SELECT * FROM contacts ORDER BY updated_at DESC").all()
    ) as Record<string, unknown>[];
    return rows.map(mapContactRow);
  }

  getContactById(id: string): Contact | null {
    const row = this.db.prepare("SELECT * FROM contacts WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapContactRow(row) : null;
  }

  getContactByExternalId(channelId: string, externalId: string): Contact | null {
    const row = this.db
      .prepare("SELECT * FROM contacts WHERE channel_id = ? AND external_id = ?")
      .get(channelId, externalId) as Record<string, unknown> | undefined;
    return row ? mapContactRow(row) : null;
  }

  upsertContact(input: UpsertContactInput): Contact {
    const existing = this.getContactByExternalId(input.channelId, input.externalId);
    const bound = isWeComAxBinding(input.channelId, input.externalId);
    if (
      bound &&
      existing &&
      (input.displayName !== existing.displayName ||
        (input.disambiguationHint ?? "") !== existing.disambiguationHint ||
        (input.chatType ?? existing.chatType) !== existing.chatType)
    ) {
      throw new WorkValidationError("企微会话身份已变化，请等待新的会话绑定。");
    }
    const now = new Date().toISOString();

    if (existing) {
      const nextDisplayName = input.displayName || existing.displayName;
      const nextHint =
        input.disambiguationHint !== undefined && input.disambiguationHint !== ""
          ? input.disambiguationHint
          : existing.disambiguationHint;
      const nextChatType = input.chatType ?? existing.chatType;

      if (
        nextDisplayName !== existing.displayName ||
        nextHint !== existing.disambiguationHint ||
        nextChatType !== existing.chatType
      ) {
        if (
          existing.channelId === "wecom-local" &&
          (existing.externalId.trim() === existing.displayName.trim() ||
            this.isLegacyAxHistory(existing.id))
        ) {
          throw new WorkValidationError("不能用新身份覆盖企微历史联系人。请等待新的会话绑定。");
        }
        this.db
          .prepare(
            `
            UPDATE contacts
            SET display_name = ?, disambiguation_hint = ?, chat_type = ?, updated_at = ?
            WHERE id = ?
          `,
          )
          .run(nextDisplayName, nextHint, nextChatType, now, existing.id);
        return this.getContactById(existing.id)!;
      }
      return existing;
    }

    const channel = this.getChannelById(input.channelId);
    const id = `ct_${randomUUID().slice(0, 12)}`;
    const defaultMode = bound ? "draft" : (input.replyMode ?? channel?.defaultMode ?? "draft");

    this.db
      .prepare(
        `
        INSERT INTO contacts (
          id, channel_id, external_id, chat_type, display_name, disambiguation_hint,
          relation_tag, reply_mode, tone_preset, custom_instructions, auto_whitelist,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        input.channelId,
        input.externalId,
        input.chatType ?? "direct",
        input.displayName,
        input.disambiguationHint ?? "",
        input.relationTag ?? "unknown",
        defaultMode,
        input.tonePreset ?? "natural",
        input.customInstructions ?? "",
        !bound && input.autoWhitelist ? 1 : 0,
        now,
        now,
      );

    return this.getContactById(id)!;
  }

  updateContact(id: string, patch: UpdateContactRequest): Contact | null {
    const existing = this.getContactById(id);
    if (!existing) return null;
    const bound = isWeComAxBinding(existing.channelId, existing.externalId);
    if (bound && !this.db.isTransaction) {
      // Read again under the write lock so a concurrent retirement cannot
      // slip between the check and a rules update on another connection.
      return this.transaction(() => this.updateContact(id, patch));
    }
    if (bound && this.isRetiredWeComBinding(id)) {
      throw new WorkValidationError("该企微编号已被替换，请在当前绑定上设置规则。");
    }

    if (
      existing.channelId === "wecom-local" &&
      (isWeComAxBinding(existing.channelId, existing.externalId) ||
        existing.externalId.trim() === existing.displayName.trim() ||
        this.isLegacyAxHistory(existing.id)) &&
      ((patch.displayName !== undefined && patch.displayName !== existing.displayName) ||
        (patch.disambiguationHint !== undefined &&
          patch.disambiguationHint !== existing.disambiguationHint))
    ) {
      throw new WorkValidationError("企微会话名称与部门来自本机绑定，不能手动改写。");
    }
    let nextAllowedProjects = existing.allowedProjectIds;
    if (patch.allowedProjectIds !== undefined) {
      const channel = this.getChannelById(existing.channelId);
      const deduped = Array.from(
        new Set(patch.allowedProjectIds.map((s) => s.trim()).filter(Boolean)),
      );
      // P0-05: Reject non-existent or cross-domain project bindings
      for (const projectId of deduped) {
        const workItem = this.getWorkItemById(projectId);
        if (!workItem) {
          throw new WorkValidationError(`授权项目 '${projectId}' 不存在`);
        }
        if (channel && workItem.privacyDomain !== channel.privacyDomain) {
          throw new WorkValidationError(
            `禁止跨隐私域授权：项目「${workItem.name}」属于 ${workItem.privacyDomain} 域，而联系人通道属于 ${channel.privacyDomain} 域`,
          );
        }
      }
      nextAllowedProjects = deduped;
    }

    const now = bound ? nextRowVersion(existing.updatedAt) : new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE contacts
        SET display_name = ?,
            disambiguation_hint = ?,
            relation_tag = ?,
            reply_mode = ?,
            tone_preset = ?,
            custom_instructions = ?,
            auto_whitelist = ?,
            allowed_project_ids_json = ?,
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        patch.displayName ?? existing.displayName,
        patch.disambiguationHint !== undefined
          ? patch.disambiguationHint
          : existing.disambiguationHint,
        patch.relationTag ?? existing.relationTag,
        patch.replyMode ?? existing.replyMode,
        patch.tonePreset ?? existing.tonePreset,
        patch.customInstructions !== undefined
          ? patch.customInstructions
          : existing.customInstructions,
        patch.autoWhitelist !== undefined
          ? patch.autoWhitelist
            ? 1
            : 0
          : existing.autoWhitelist
            ? 1
            : 0,
        JSON.stringify(nextAllowedProjects),
        now,
        id,
      );

    const updated = this.getContactById(id)!;
    if (bound) {
      this.saveWeComLocalRules(updated, patch.replyMode !== undefined || patch.autoWhitelist !== undefined);
    }
    return updated;
  }

  // ── Messages CRUD (with FTS5 + vector embedding sync) ───────────────────────

  contactHasMessages(contactId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM messages WHERE contact_id=? LIMIT 1").get(contactId);
  }

  getMessageByExternalId(channelId: string, externalMsgId: string): Message | null {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE channel_id = ? AND external_msg_id = ?")
      .get(channelId, externalMsgId) as Record<string, unknown> | undefined;
    return row ? mapMessageRow(row) : null;
  }

  listRecentOutboundMessages(channelId: string, contactId: string, limit: number = 20): Message[] {
    const safeLimit = Math.max(1, Math.min(limit, 50));
    const rows = this.db
      .prepare(
        `
        SELECT * FROM messages
        WHERE channel_id = ? AND contact_id = ? AND direction = 'outbound'
        ORDER BY ingested_at DESC, rowid DESC
        LIMIT ?
      `,
      )
      .all(channelId, contactId, safeLimit) as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  mergeMessageRawMeta(messageId: string, patch: Record<string, unknown>): Message | null {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(messageId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = mapMessageRow(row);
    const merged = { ...existing.rawMeta, ...patch };
    this.db
      .prepare("UPDATE messages SET raw_meta_json = ? WHERE id = ?")
      .run(JSON.stringify(merged), messageId);
    return { ...existing, rawMeta: merged };
  }

  createMessage(input: CreateMessageInput): Message {
    const id = input.id ?? `msg_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const createdAt = input.createdAt ?? now;

    this.db
      .prepare(
        `
        INSERT INTO messages (
          id, channel_id, contact_id, external_msg_id, direction, sender_name,
          msg_type, content, raw_meta_json, batch_id, created_at, ingested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        input.channelId,
        input.contactId,
        input.externalMsgId,
        input.direction,
        input.senderName,
        input.msgType,
        input.content,
        JSON.stringify(input.rawMeta ?? {}),
        input.batchId ?? null,
        createdAt,
        now,
      );

    this.db
      .prepare(
        `
        INSERT INTO messages_fts (message_id, contact_id, sender_name, content)
        VALUES (?, ?, ?, ?)
      `,
      )
      .run(id, input.contactId, input.senderName, input.content);

    // Populate embedding immediately (sync fast path) + async remote refresh if configured
    const embedder = this.getEmbedder();
    const embBlob = serializeEmbedding(computeDeterministicEmbedding(input.content));
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO message_embeddings (message_id, embedding_blob, model, created_at)
        VALUES (?, ?, ?, ?)
      `,
      )
      .run(id, embBlob, embedder.isSyncDeterministic ? embedder.model : "mock-embed-v1", now);
    this.scheduleRemoteMessageEmbedding(id, input.content, embedder);

    const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<
      string,
      unknown
    >;
    return mapMessageRow(row);
  }

  queueDraftMessage(messageId: string): void {
    this.db.prepare("INSERT INTO draft_queue(message_id) VALUES (?)").run(messageId);
  }

  listQueuedDraftMessages(): Message[] {
    const rows = this.db.prepare(`
      SELECT m.* FROM draft_queue q JOIN messages m ON m.id=q.message_id
      ORDER BY m.rowid
    `).all() as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  // A bridge can lose its socket after committing an event but before the
  // bridge has recorded the ACK. Restrict only unfinished native triggers,
  // including messages still in debounce or inference. Never touch receipts.
  markInterruptedWeComInputs(): void {
    this.db.prepare(`
      UPDATE messages SET raw_meta_json=json_set(raw_meta_json,'$.wecom_recovered',json('true'))
      WHERE id IN (
        SELECT message_id FROM draft_queue
        UNION ALL
        SELECT m.id FROM pending_actions a JOIN messages m
          ON m.channel_id=a.channel_id AND m.contact_id=a.contact_id AND m.external_msg_id=a.trigger_external_msg_id
        WHERE a.channel_id='wecom-local' AND a.status IN ('buffering','sending')
      )
        AND channel_id='wecom-local' AND direction='inbound'
        AND EXISTS (SELECT 1 FROM contacts c WHERE c.id=messages.contact_id AND c.external_id GLOB 'ax2_?*')
        AND json_valid(raw_meta_json) AND json_extract(raw_meta_json,'$.source')='wecom_native_ax'
        AND json_type(raw_meta_json,'$.wecom_recovered') IS NOT 'true'
    `).run();
  }

  // A completed draft or a native reply covers the earlier unfinished
  // messages for this contact. Never clear a newer arrival during inference.
  finishDraftsThrough(contactId: string, messageId: string): void {
    this.db.prepare(`
      DELETE FROM draft_queue WHERE message_id IN (
        SELECT m.id FROM draft_queue q JOIN messages m ON m.id=q.message_id
        WHERE m.contact_id=? AND m.rowid <= (SELECT rowid FROM messages WHERE id=?)
      )
    `).run(contactId, messageId);
  }

  updateMessagesBatchId(messageIds: string[], batchId: string, preserveExisting = false): void {
    if (messageIds.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE messages SET batch_id = ? WHERE id = ?" + (preserveExisting ? " AND batch_id IS NULL" : ""),
    );
    for (const id of messageIds) {
      stmt.run(batchId, id);
    }
  }

  getMessagesByBatchId(batchId: string): Message[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE batch_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(batchId) as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  // A replay can downgrade any member of a debounced batch. The original
  // trigger is also checked in case a manual redraft reassigned its batch.
  hasRecoveredWeComInput(contactId: string, batchId: string, trigger?: string | null): boolean {
    return !!this.db.prepare(`
      SELECT 1 FROM messages
      WHERE channel_id='wecom-local' AND contact_id=? AND direction='inbound'
        AND (batch_id=? OR external_msg_id=?)
        AND json_valid(raw_meta_json) AND json_type(raw_meta_json, '$.wecom_recovered')='true'
      LIMIT 1
    `).get(contactId, batchId, trigger ?? null);
  }

  listMessages(filter: { channelId?: string; contactId?: string; limit?: number } = {}): Message[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter.contactId) {
      conditions.push("contact_id = ?");
      params.push(filter.contactId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));

    const rows = this.db
      .prepare(`SELECT * FROM messages ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];

    return rows.map(mapMessageRow).reverse();
  }

  // ── Pending Actions CRUD ────────────────────────────────────────────────────

  hydrateAction(action: PendingAction): PendingAction {
    const contact = this.getContactById(action.contactId) ?? undefined;
    const rawChannel = this.getChannelById(action.channelId);
    const channel = rawChannel ? maskChannelForResponse(rawChannel) : undefined;
    const recentMessages = this.listMessages({ contactId: action.contactId, limit: 12 });
    return {
      ...action,
      contact,
      channel,
      recentMessages,
    };
  }

  // Keep inbound acceptance and dispatch receipts atomic. Publish events
  // only after the corresponding synchronous operation returns.
  transaction<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  createPendingAction(input: CreatePendingActionInput): PendingAction {
    const id = input.id ?? `act_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    // A model invocation started before a rebind can finish afterwards.
    if (input.channelId === "wecom-local" && (input.status === "pending" || input.status === "buffering") &&
      this.isRetiredWeComBinding(input.contactId)) {
      input = { ...input, status: "expired", bufferSendAt: null, uncertaintyReason: "企微会话已重新绑定，原审批已失效。" };
    }

    this.db
      .prepare(
        `
        INSERT INTO pending_actions (
          id, channel_id, contact_id, trigger_batch_id, trigger_external_msg_id, trigger_summary,
          execution_path, tool_trace_json, risk_level, confidence, uncertainty_reason,
          policy_hits_json, citations_json, draft_candidates, selected_draft,
          status, buffer_send_at, final_sent_text, external_sent_id,
          created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
      `,
      )
      .run(
        id,
        input.channelId,
        input.contactId,
        input.triggerBatchId,
        input.triggerExternalMsgId ?? null,
        input.triggerSummary,
        input.executionPath,
        JSON.stringify(input.toolTrace),
        input.riskLevel,
        input.confidence,
        input.uncertaintyReason,
        JSON.stringify(input.policyHits),
        JSON.stringify(input.citations),
        JSON.stringify(input.draftCandidates),
        input.selectedDraft,
        input.status,
        input.bufferSendAt,
        now,
        now,
      );

    return this.getPendingActionById(id, true)!;
  }

  getPendingActionById(id: string, hydrate: boolean = true): PendingAction | null {
    const row = this.db.prepare("SELECT * FROM pending_actions WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const action = mapPendingActionRow(row);
    return hydrate ? this.hydrateAction(action) : action;
  }

  listPendingActions(
    filter: {
      statuses?: ActionStatus[];
      channelId?: string;
      riskLevel?: RiskLevel;
      contactId?: string;
      limit?: number;
    } = {},
    hydrate: boolean = true,
  ): PendingAction[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.statuses && filter.statuses.length > 0) {
      conditions.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter.riskLevel) {
      conditions.push("risk_level = ?");
      params.push(filter.riskLevel);
    }
    if (filter.contactId) {
      conditions.push("contact_id = ?");
      params.push(filter.contactId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 300));

    // Urgency order: L3 pending first -> buffering -> L2 pending -> rest by newest
    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM pending_actions
        ${where}
        ORDER BY
          CASE
            WHEN status = 'pending' AND risk_level = 'L3' THEN 0
            WHEN status = 'buffering' THEN 1
            WHEN status = 'pending' AND risk_level = 'L2' THEN 2
            WHEN status = 'pending' THEN 3
            ELSE 4
          END ASC,
          created_at DESC
        LIMIT ?
      `,
      )
      .all(...params, limit) as Record<string, unknown>[];

    const actions = rows.map(mapPendingActionRow);
    return hydrate ? actions.map((a) => this.hydrateAction(a)) : actions;
  }

  listBufferingActions(contactId?: string): PendingAction[] {
    const rows = (
      contactId
        ? this.db
            .prepare(
              "SELECT * FROM pending_actions WHERE status = 'buffering' AND contact_id = ? ORDER BY created_at ASC",
            )
            .all(contactId)
        : this.db
            .prepare(
              "SELECT * FROM pending_actions WHERE status = 'buffering' ORDER BY created_at ASC",
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapPendingActionRow);
  }

  listOpenActionsForContact(contactId: string): PendingAction[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM pending_actions WHERE contact_id = ? AND status IN ('pending', 'buffering') ORDER BY created_at ASC, rowid ASC",
      )
      .all(contactId) as Record<string, unknown>[];
    return rows.map(mapPendingActionRow);
  }

  updatePendingAction(id: string, patch: UpdatePendingActionPatch): PendingAction | null {
    const existing = this.getPendingActionById(id, false);
    if (!existing) return null;

    const now = nextRowVersion(existing.updatedAt);
    this.db
      .prepare(
        `
        UPDATE pending_actions
        SET execution_path = ?,
            tool_trace_json = ?,
            risk_level = ?,
            confidence = ?,
            uncertainty_reason = ?,
            policy_hits_json = ?,
            citations_json = ?,
            draft_candidates = ?,
            selected_draft = ?,
            status = ?,
            buffer_send_at = ?,
            final_sent_text = ?,
            external_sent_id = ?,
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        patch.executionPath ?? existing.executionPath,
        JSON.stringify(patch.toolTrace ?? existing.toolTrace),
        patch.riskLevel ?? existing.riskLevel,
        patch.confidence !== undefined ? patch.confidence : existing.confidence,
        patch.uncertaintyReason !== undefined
          ? patch.uncertaintyReason
          : existing.uncertaintyReason,
        JSON.stringify(patch.policyHits ?? existing.policyHits),
        JSON.stringify(patch.citations ?? existing.citations),
        JSON.stringify(patch.draftCandidates ?? existing.draftCandidates),
        patch.selectedDraft !== undefined ? patch.selectedDraft : existing.selectedDraft,
        patch.status ?? existing.status,
        patch.bufferSendAt !== undefined ? patch.bufferSendAt : existing.bufferSendAt,
        patch.finalSentText !== undefined ? patch.finalSentText : existing.finalSentText,
        patch.externalSentId !== undefined ? patch.externalSentId : existing.externalSentId,
        now,
        id,
      );

    return this.getPendingActionById(id, true);
  }

  updatePendingActionIfStatus(
    id: string,
    allowedStatuses: ActionStatus[],
    patch: UpdatePendingActionPatch,
    expectedUpdatedAt?: string,
  ): PendingAction | null {
    if (allowedStatuses.length === 0) return null;
    const existing = this.getPendingActionById(id, false);
    if (!existing || !allowedStatuses.includes(existing.status)) return null;
    if (expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) {
      return null;
    }

    const placeholders = allowedStatuses.map(() => "?").join(", ");
    const now = nextRowVersion(existing.updatedAt);
    const versionClause = expectedUpdatedAt !== undefined ? " AND updated_at = ?" : "";
    const params: Array<string | number | null> = [
      patch.executionPath ?? existing.executionPath,
      JSON.stringify(patch.toolTrace ?? existing.toolTrace),
      patch.riskLevel ?? existing.riskLevel,
      patch.confidence !== undefined ? patch.confidence : existing.confidence,
      patch.uncertaintyReason !== undefined
        ? patch.uncertaintyReason
        : existing.uncertaintyReason,
      JSON.stringify(patch.policyHits ?? existing.policyHits),
      JSON.stringify(patch.citations ?? existing.citations),
      JSON.stringify(patch.draftCandidates ?? existing.draftCandidates),
      patch.selectedDraft !== undefined ? patch.selectedDraft : existing.selectedDraft,
      patch.status ?? existing.status,
      patch.bufferSendAt !== undefined ? patch.bufferSendAt : existing.bufferSendAt,
      patch.finalSentText !== undefined ? patch.finalSentText : existing.finalSentText,
      patch.externalSentId !== undefined ? patch.externalSentId : existing.externalSentId,
      now,
      id,
      ...allowedStatuses,
    ];
    if (expectedUpdatedAt !== undefined) {
      params.push(expectedUpdatedAt);
    }

    const res = this.db
      .prepare(
        `
        UPDATE pending_actions
        SET execution_path = ?,
            tool_trace_json = ?,
            risk_level = ?,
            confidence = ?,
            uncertainty_reason = ?,
            policy_hits_json = ?,
            citations_json = ?,
            draft_candidates = ?,
            selected_draft = ?,
            status = ?,
            buffer_send_at = ?,
            final_sent_text = ?,
            external_sent_id = ?,
            updated_at = ?
        WHERE id = ? AND status IN (${placeholders})${versionClause}
      `,
      )
      .run(...params);

    if (Number(res.changes ?? 0) === 0) {
      return null;
    }
    return this.getPendingActionById(id, true);
  }

  getActivePendingActionCounts(): {
    totalActiveCount: number;
    l1BufferingCount: number;
    l2PendingCount: number;
    l3PendingCount: number;
  } {
    const rows = this.db
      .prepare(
        `
        SELECT risk_level, status, COUNT(*) AS cnt
        FROM pending_actions
        WHERE status IN ('pending', 'buffering')
        GROUP BY risk_level, status
      `,
      )
      .all() as Array<{ risk_level: string; status: string; cnt: number }>;

    let l1BufferingCount = 0;
    let l2PendingCount = 0;
    let l3PendingCount = 0;
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0);
      if (row.risk_level === "L3") l3PendingCount += cnt;
      else if (row.status === "buffering" || row.risk_level === "L1") l1BufferingCount += cnt;
      else l2PendingCount += cnt;
    }
    return {
      totalActiveCount: l1BufferingCount + l2PendingCount + l3PendingCount,
      l1BufferingCount,
      l2PendingCount,
      l3PendingCount,
    };
  }

  // ── Memories CRUD (with FTS5 + embedding_blob sync) ─────────────────────────

  listMemories(filter: { scope?: string; memoryType?: MemoryType; q?: string } = {}): Memory[] {
    const conditions: string[] = [];
    const params: string[] = [];

    if (filter.scope) {
      conditions.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter.memoryType) {
      conditions.push("memory_type = ?");
      params.push(filter.memoryType);
    }
    if (filter.q && filter.q.trim()) {
      // P2-3: Escape LIKE wildcards strictly
      conditions.push(
        "(LOWER(title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(content) LIKE LOWER(?) ESCAPE '\\')",
      );
      const pattern = `%${escapeLikePattern(filter.q.trim())}%`;
      params.push(pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY priority DESC, updated_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapMemoryRow);
  }

  getMemoryById(id: string): Memory | null {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  getMemoryEmbeddingBlob(id: string): Uint8Array | null {
    const row = this.db
      .prepare("SELECT embedding_blob FROM memories WHERE id = ?")
      .get(id) as { embedding_blob?: Uint8Array | null } | undefined;
    if (!row?.embedding_blob) return null;
    return row.embedding_blob instanceof Uint8Array
      ? row.embedding_blob
      : new Uint8Array(row.embedding_blob);
  }

  createMemory(input: CreateMemoryRequest): Memory {
    const id = `mem_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const combinedText = `${input.title} ${input.content}`;
    const embedder = this.getEmbedder();
    const embBlob = serializeEmbedding(computeDeterministicEmbedding(combinedText));

    this.db
      .prepare(
        `
        INSERT INTO memories (
          id, memory_type, scope, title, content, priority, embedding_blob, enabled, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        input.memoryType,
        input.scope ?? "global",
        input.title,
        input.content,
        input.priority ?? 50,
        embBlob,
        input.enabled === false ? 0 : 1,
        input.expiresAt ?? null,
        now,
        now,
      );

    this.db
      .prepare("INSERT INTO memories_fts (memory_id, title, content) VALUES (?, ?, ?)")
      .run(id, input.title, input.content);

    this.scheduleRemoteMemoryEmbedding(id, combinedText, embedder);

    return this.getMemoryById(id)!;
  }

  updateMemory(id: string, patch: UpdateMemoryRequest): Memory | null {
    const existing = this.getMemoryById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextTitle = patch.title ?? existing.title;
    const nextContent = patch.content ?? existing.content;
    const combinedText = `${nextTitle} ${nextContent}`;
    const embedder = this.getEmbedder();
    const embBlob = serializeEmbedding(computeDeterministicEmbedding(combinedText));

    this.db
      .prepare(
        `
        UPDATE memories
        SET memory_type = ?,
            scope = ?,
            title = ?,
            content = ?,
            priority = ?,
            embedding_blob = ?,
            enabled = ?,
            expires_at = ?,
            updated_at = ?
        WHERE id = ?
      `,
      )
      .run(
        patch.memoryType ?? existing.memoryType,
        patch.scope ?? existing.scope,
        nextTitle,
        nextContent,
        patch.priority ?? existing.priority,
        embBlob,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
        now,
        id,
      );

    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    this.db
      .prepare("INSERT INTO memories_fts (memory_id, title, content) VALUES (?, ?, ?)")
      .run(id, nextTitle, nextContent);

    this.scheduleRemoteMemoryEmbedding(id, combinedText, embedder);

    return this.getMemoryById(id);
  }

  deleteMemory(id: string): boolean {
    const existing = this.getMemoryById(id);
    if (!existing) return false;
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    return true;
  }

  // ── Style Feedback CRUD ─────────────────────────────────────────────────────

  createStyleFeedback(input: {
    actionId: string;
    contactId: string;
    relationTag: RelationTag;
    incomingText: string;
    aiOriginalDraft: string;
    humanFinalText: string;
    polishTag: string;
    userInstruction: string;
    editDistanceRatio: number;
    workItemIds?: string[];
  }): StyleFeedback {
    const id = `fb_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const workItemIds = Array.from(
      new Set((input.workItemIds ?? []).map((s) => s.trim()).filter(Boolean)),
    );

    this.db
      .prepare(
        `
        INSERT INTO style_feedback (
          id, action_id, contact_id, relation_tag, incoming_text,
          ai_original_draft, human_final_text, polish_tag, user_instruction,
          edit_distance_ratio, work_item_ids_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        input.actionId,
        input.contactId,
        input.relationTag,
        input.incomingText,
        input.aiOriginalDraft,
        input.humanFinalText,
        input.polishTag,
        input.userInstruction,
        input.editDistanceRatio,
        JSON.stringify(workItemIds),
        now,
      );

    const row = this.db.prepare("SELECT * FROM style_feedback WHERE id = ?").get(id) as Record<
      string,
      unknown
    >;
    return mapStyleFeedbackRow(row);
  }

  listStyleFeedback(
    filter: { contactId?: string; relationTag?: RelationTag; limit?: number } = {},
  ): StyleFeedback[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.contactId) {
      conditions.push("contact_id = ?");
      params.push(filter.contactId);
    }
    if (filter.relationTag) {
      conditions.push("relation_tag = ?");
      params.push(filter.relationTag);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 300));

    const rows = this.db
      .prepare(`SELECT * FROM style_feedback ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapStyleFeedbackRow);
  }

  // ── Phase 2 Learning Suggestions CRUD ───────────────────────────────────────

  listLearningSuggestions(status?: LearningSuggestionStatus): LearningSuggestion[] {
    const rows = (
      status
        ? this.db
            .prepare(
              "SELECT * FROM learning_suggestions WHERE status = ? ORDER BY created_at DESC",
            )
            .all(status)
        : this.db
            .prepare(
              `
              SELECT * FROM learning_suggestions
              ORDER BY
                CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC,
                created_at DESC
            `,
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapLearningSuggestionRow);
  }

  getLearningSuggestionById(id: string): LearningSuggestion | null {
    const row = this.db.prepare("SELECT * FROM learning_suggestions WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapLearningSuggestionRow(row) : null;
  }

  getLearningSuggestionByFingerprint(fingerprint: string): LearningSuggestion | null {
    const row = this.db
      .prepare("SELECT * FROM learning_suggestions WHERE fingerprint = ?")
      .get(fingerprint) as Record<string, unknown> | undefined;
    return row ? mapLearningSuggestionRow(row) : null;
  }

  upsertPendingLearningSuggestion(input: UpsertLearningSuggestionInput): {
    suggestion: LearningSuggestion;
    created: boolean;
  } {
    const existing = this.getLearningSuggestionByFingerprint(input.fingerprint);
    const now = new Date().toISOString();

    if (existing) {
      // Never recreate or reopen dismissed/accepted suggestions (TC-206)
      if (existing.status !== "pending") {
        return { suggestion: existing, created: false };
      }

      this.db
        .prepare(
          `
          UPDATE learning_suggestions
          SET title = ?, content = ?, proposed_tone = ?, evidence_count = ?,
              evidence_action_ids = ?, updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          input.title,
          input.content,
          input.proposedTone,
          input.evidenceCount,
          JSON.stringify(input.evidenceActionIds),
          now,
          existing.id,
        );
      return {
        suggestion: this.getLearningSuggestionById(existing.id)!,
        created: false,
      };
    }

    const id = `sug_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `
        INSERT INTO learning_suggestions (
          id, fingerprint, suggestion_type, contact_id, relation_tag, scope,
          title, content, proposed_tone, evidence_count, evidence_action_ids,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `,
      )
      .run(
        id,
        input.fingerprint,
        input.suggestionType,
        input.contactId,
        input.relationTag,
        input.scope,
        input.title,
        input.content,
        input.proposedTone,
        input.evidenceCount,
        JSON.stringify(input.evidenceActionIds),
        now,
        now,
      );

    return {
      suggestion: this.getLearningSuggestionById(id)!,
      created: true,
    };
  }

  transitionLearningSuggestionStatus(
    id: string,
    fromStatus: LearningSuggestionStatus,
    toStatus: LearningSuggestionStatus,
  ): LearningSuggestion | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `
        UPDATE learning_suggestions
        SET status = ?, updated_at = ?
        WHERE id = ? AND status = ?
      `,
      )
      .run(toStatus, now, id, fromStatus);
    if (Number(res.changes ?? 0) !== 1) {
      return null;
    }
    return this.getLearningSuggestionById(id);
  }

  // ── Audit Logs CRUD ─────────────────────────────────────────────────────────

  createAuditLog(input: {
    eventType: string;
    channelId?: string | null;
    actionId?: string | null;
    detail: Record<string, unknown>;
  }): AuditLog {
    const id = `aud_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `
        INSERT INTO audit_logs (id, event_type, channel_id, action_id, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        input.eventType,
        input.channelId ?? null,
        input.actionId ?? null,
        JSON.stringify(input.detail),
        now,
      );

    const row = this.db.prepare("SELECT * FROM audit_logs WHERE id = ?").get(id) as Record<
      string,
      unknown
    >;
    return mapAuditLogRow(row);
  }

  listAuditLogs(
    filter: { eventType?: string; channelId?: string; actionId?: string; limit?: number } = {},
  ): AuditLog[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.eventType) {
      conditions.push("event_type = ?");
      params.push(filter.eventType);
    }
    if (filter.channelId) {
      conditions.push("channel_id = ?");
      params.push(filter.channelId);
    }
    if (filter.actionId) {
      conditions.push("action_id = ?");
      params.push(filter.actionId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 500));

    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map(mapAuditLogRow);
  }

  // ── System Settings & Domain-Safe LLM Profile Resolution ────────────────────

  private getSettingValue<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare("SELECT value_json FROM system_settings WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row) return fallback;
    return safeJsonParse<T>(row.value_json, fallback);
  }

  private setSettingValue(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        INSERT INTO system_settings (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `,
      )
      .run(key, JSON.stringify(value), now);
  }

  getSettings(): SystemSettings {
    return {
      globalKillSwitch: this.getSettingValue<boolean>(
        "global_kill_switch",
        DEFAULT_SYSTEM_SETTINGS.globalKillSwitch,
      ),
      debounceMs: this.getSettingValue<number>(
        "debounce_ms",
        DEFAULT_SYSTEM_SETTINGS.debounceMs,
      ),
      l1BufferSeconds: this.getSettingValue<number>(
        "l1_buffer_seconds",
        DEFAULT_SYSTEM_SETTINGS.l1BufferSeconds,
      ),
      l1ConfidenceThreshold: this.getSettingValue<number>(
        "l1_confidence_threshold",
        DEFAULT_SYSTEM_SETTINGS.l1ConfidenceThreshold,
      ),
      maxSendsPerContactPerHour: this.getSettingValue<number>(
        "max_sends_per_contact_per_hour",
        DEFAULT_SYSTEM_SETTINGS.maxSendsPerContactPerHour,
      ),
      llmProfiles: this.getSettingValue<LlmProfile[]>(
        "llm_profiles",
        DEFAULT_SYSTEM_SETTINGS.llmProfiles,
      ),
      embeddingProfile: this.getSettingValue<EmbeddingProfile>(
        "embedding_profile",
        DEFAULT_EMBEDDING_PROFILE,
      ),
      replyDisclosureEnabled: this.getSettingValue<boolean>(
        "reply_disclosure_enabled",
        DEFAULT_SYSTEM_SETTINGS.replyDisclosureEnabled,
      ),
      replyDisclosureTag: this.getSettingValue<string>(
        "reply_disclosure_tag",
        DEFAULT_SYSTEM_SETTINGS.replyDisclosureTag,
      ),
      replyDisclosureMode: this.getSettingValue<ReplyDisclosureMode>(
        "reply_disclosure_mode",
        DEFAULT_SYSTEM_SETTINGS.replyDisclosureMode,
      ),
      replyDisclosurePosition: this.getSettingValue<ReplyDisclosurePosition>(
        "reply_disclosure_position",
        DEFAULT_SYSTEM_SETTINGS.replyDisclosurePosition,
      ),
      presenceMode: this.getSettingValue<PresenceMode>(
        "presence_mode",
        DEFAULT_SYSTEM_SETTINGS.presenceMode,
      ),
      l1OnlyWhenAway: this.getSettingValue<boolean>(
        "l1_only_when_away",
        DEFAULT_SYSTEM_SETTINGS.l1OnlyWhenAway,
      ),
      quietHoursEnabled: this.getSettingValue<boolean>(
        "quiet_hours_enabled",
        DEFAULT_SYSTEM_SETTINGS.quietHoursEnabled,
      ),
      quietHoursStart: this.getSettingValue<string>(
        "quiet_hours_start",
        DEFAULT_SYSTEM_SETTINGS.quietHoursStart,
      ),
      quietHoursEnd: this.getSettingValue<string>(
        "quiet_hours_end",
        DEFAULT_SYSTEM_SETTINGS.quietHoursEnd,
      ),
      groupReplyPolicy: this.getSettingValue<GroupReplyPolicy>(
        "group_reply_policy",
        DEFAULT_SYSTEM_SETTINGS.groupReplyPolicy,
      ),
      ownerAliases: this.getSettingValue<string[]>(
        "owner_aliases",
        DEFAULT_SYSTEM_SETTINGS.ownerAliases,
      ),
      groupTriggerKeywords: this.getSettingValue<string[]>(
        "group_trigger_keywords",
        DEFAULT_SYSTEM_SETTINGS.groupTriggerKeywords,
      ),
      desktopOverlayEnabled: this.getSettingValue<boolean>(
        "desktop_overlay_enabled",
        DEFAULT_SYSTEM_SETTINGS.desktopOverlayEnabled,
      ),
      desktopOverlayPinIdle: this.getSettingValue<boolean>(
        "desktop_overlay_pin_idle",
        DEFAULT_SYSTEM_SETTINGS.desktopOverlayPinIdle,
      ),
      desktopPrivacyMode: this.getSettingValue<DesktopPrivacyMode>(
        "desktop_privacy_mode",
        DEFAULT_SYSTEM_SETTINGS.desktopPrivacyMode,
      ),
      desktopNotifyL1: this.getSettingValue<boolean>(
        "desktop_notify_l1",
        DEFAULT_SYSTEM_SETTINGS.desktopNotifyL1,
      ),
      desktopNotifySound: this.getSettingValue<boolean>(
        "desktop_notify_sound",
        DEFAULT_SYSTEM_SETTINGS.desktopNotifySound,
      ),
      desktopSuppressInFocus: this.getSettingValue<boolean>(
        "desktop_suppress_in_focus",
        DEFAULT_SYSTEM_SETTINGS.desktopSuppressInFocus,
      ),
      workScanEnabled: this.getSettingValue<boolean>(
        "work_scan_enabled",
        DEFAULT_SYSTEM_SETTINGS.workScanEnabled,
      ),
      workScanIntervalMinutes: this.getSettingValue<number>(
        "work_scan_interval_minutes",
        DEFAULT_SYSTEM_SETTINGS.workScanIntervalMinutes,
      ),
      workSoftTtlMinutes: this.getSettingValue<number>(
        "work_soft_ttl_minutes",
        DEFAULT_SYSTEM_SETTINGS.workSoftTtlMinutes,
      ),
      workHardTtlMinutes: this.getSettingValue<number>(
        "work_hard_ttl_minutes",
        DEFAULT_SYSTEM_SETTINGS.workHardTtlMinutes,
      ),
      workShallowProbeEnabled: this.getSettingValue<boolean>(
        "work_shallow_probe_enabled",
        DEFAULT_SYSTEM_SETTINGS.workShallowProbeEnabled,
      ),
    };
  }

  updateSettings(patch: Partial<SystemSettings>): SystemSettings {
    if (patch.globalKillSwitch !== undefined) {
      this.setSettingValue("global_kill_switch", patch.globalKillSwitch);
    }
    if (patch.debounceMs !== undefined) {
      this.setSettingValue("debounce_ms", patch.debounceMs);
    }
    if (patch.l1BufferSeconds !== undefined) {
      this.setSettingValue("l1_buffer_seconds", patch.l1BufferSeconds);
    }
    if (patch.l1ConfidenceThreshold !== undefined) {
      this.setSettingValue("l1_confidence_threshold", patch.l1ConfidenceThreshold);
    }
    if (patch.maxSendsPerContactPerHour !== undefined) {
      this.setSettingValue("max_sends_per_contact_per_hour", patch.maxSendsPerContactPerHour);
    }
    if (patch.llmProfiles !== undefined) {
      this.setSettingValue("llm_profiles", patch.llmProfiles);
    }
    if (patch.embeddingProfile !== undefined) {
      this.setSettingValue("embedding_profile", patch.embeddingProfile);
    }
    if (patch.replyDisclosureEnabled !== undefined) {
      this.setSettingValue("reply_disclosure_enabled", patch.replyDisclosureEnabled);
    }
    if (patch.replyDisclosureTag !== undefined) {
      this.setSettingValue("reply_disclosure_tag", patch.replyDisclosureTag);
    }
    if (patch.replyDisclosureMode !== undefined) {
      this.setSettingValue("reply_disclosure_mode", patch.replyDisclosureMode);
    }
    if (patch.replyDisclosurePosition !== undefined) {
      this.setSettingValue("reply_disclosure_position", patch.replyDisclosurePosition);
    }
    if (patch.presenceMode !== undefined) {
      this.setSettingValue("presence_mode", patch.presenceMode);
    }
    if (patch.l1OnlyWhenAway !== undefined) {
      this.setSettingValue("l1_only_when_away", patch.l1OnlyWhenAway);
    }
    if (patch.quietHoursEnabled !== undefined) {
      this.setSettingValue("quiet_hours_enabled", patch.quietHoursEnabled);
    }
    if (patch.quietHoursStart !== undefined) {
      this.setSettingValue("quiet_hours_start", patch.quietHoursStart);
    }
    if (patch.quietHoursEnd !== undefined) {
      this.setSettingValue("quiet_hours_end", patch.quietHoursEnd);
    }
    if (patch.groupReplyPolicy !== undefined) {
      this.setSettingValue("group_reply_policy", patch.groupReplyPolicy);
    }
    if (patch.ownerAliases !== undefined) {
      this.setSettingValue("owner_aliases", patch.ownerAliases);
    }
    if (patch.groupTriggerKeywords !== undefined) {
      this.setSettingValue("group_trigger_keywords", patch.groupTriggerKeywords);
    }
    if (patch.desktopOverlayEnabled !== undefined) {
      this.setSettingValue("desktop_overlay_enabled", patch.desktopOverlayEnabled);
    }
    if (patch.desktopOverlayPinIdle !== undefined) {
      this.setSettingValue("desktop_overlay_pin_idle", patch.desktopOverlayPinIdle);
    }
    if (patch.desktopPrivacyMode !== undefined) {
      this.setSettingValue("desktop_privacy_mode", patch.desktopPrivacyMode);
    }
    if (patch.desktopNotifyL1 !== undefined) {
      this.setSettingValue("desktop_notify_l1", patch.desktopNotifyL1);
    }
    if (patch.desktopNotifySound !== undefined) {
      this.setSettingValue("desktop_notify_sound", patch.desktopNotifySound);
    }
    if (patch.desktopSuppressInFocus !== undefined) {
      this.setSettingValue("desktop_suppress_in_focus", patch.desktopSuppressInFocus);
    }
    if (patch.workScanEnabled !== undefined) {
      this.setSettingValue("work_scan_enabled", patch.workScanEnabled);
    }
    if (patch.workScanIntervalMinutes !== undefined) {
      this.setSettingValue("work_scan_interval_minutes", patch.workScanIntervalMinutes);
    }
    if (patch.workSoftTtlMinutes !== undefined) {
      this.setSettingValue("work_soft_ttl_minutes", patch.workSoftTtlMinutes);
    }
    if (patch.workHardTtlMinutes !== undefined) {
      this.setSettingValue("work_hard_ttl_minutes", patch.workHardTtlMinutes);
    }
    if (patch.workShallowProbeEnabled !== undefined) {
      this.setSettingValue("work_shallow_probe_enabled", patch.workShallowProbeEnabled);
    }
    return this.getSettings();
  }

  findLlmProfileById(profileId: string): LlmProfile | null {
    const settings = this.getSettings();
    return settings.llmProfiles.find((p) => p.id === profileId) ?? null;
  }

  getLlmProfile(profileId: string): LlmProfile {
    const settings = this.getSettings();
    const found = settings.llmProfiles.find((p) => p.id === profileId);
    return found ?? settings.llmProfiles[0] ?? DEFAULT_LLM_PROFILES[0];
  }

  /**
   * P0-4: Resolves an LLM profile strictly permitted for `privacyDomain`.
   * If requested profile is missing or excludes `privacyDomain`, searches for an allowed
   * `"default"` or `"mock"` profile, otherwise hard-falls back to immutable `DEFAULT_LLM_PROFILES[0]`.
   */
  resolveLlmProfileForDomain(
    profileId: string,
    privacyDomain: PrivacyDomain,
  ): { profile: LlmProfile; fellBack: boolean; requestedProfileId: string } {
    const settings = this.getSettings();
    const requested = settings.llmProfiles.find((p) => p.id === profileId);
    if (requested && requested.allowedDomains.includes(privacyDomain)) {
      return { profile: requested, fellBack: false, requestedProfileId: profileId };
    }

    const allowedDefault = settings.llmProfiles.find(
      (p) => p.id === "default" && p.allowedDomains.includes(privacyDomain),
    );
    if (allowedDefault) {
      return { profile: allowedDefault, fellBack: true, requestedProfileId: profileId };
    }

    const allowedMock = settings.llmProfiles.find(
      (p) => p.provider === "mock" && p.allowedDomains.includes(privacyDomain),
    );
    if (allowedMock) {
      return { profile: allowedMock, fellBack: true, requestedProfileId: profileId };
    }

    const immutableMockFallback: LlmProfile = {
      ...DEFAULT_LLM_PROFILES[0],
      allowedDomains: [...DEFAULT_LLM_PROFILES[0].allowedDomains],
    };
    return { profile: immutableMockFallback, fellBack: true, requestedProfileId: profileId };
  }

  // ── Phase 6: Live Work-Progress Memory & Core Work Dashboard ────────────────

  private mapWorkSnapshotRow(row: Record<string, unknown>): WorkProgressSnapshot {
    return {
      id: String(row.id),
      workItemId: String(row.work_item_id),
      version: Number(row.version ?? 1),
      supersedesId: row.supersedes_id ? String(row.supersedes_id) : null,
      isCurrent: Number(row.is_current ?? 0) === 1,
      sourceCoverage: String(row.source_coverage ?? "full_reconcile") as WorkSourceCoverage,
      fingerprint: String(row.fingerprint ?? ""),
      autoSummary: String(row.auto_summary ?? ""),
      externalSummary: String(row.external_summary ?? ""),
      health: String(row.health ?? "green") as WorkItemHealth,
      blockers: safeJsonParse<string[]>(String(row.blockers_json ?? "[]"), []),
      evidenceRefs: safeJsonParse<WorkEvidenceRef[]>(String(row.evidence_refs_json ?? "[]"), []),
      sourcesOk: Number(row.sources_ok ?? 0),
      sourcesTotal: Number(row.sources_total ?? 0),
      confidence: Number(row.confidence ?? 0.85),
      observedAt: String(row.observed_at),
      lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : undefined,
      createdAt: String(row.created_at),
    };
  }

  private mapWorkItemRow(
    row: Record<string, unknown>,
    currentSnapshot?: WorkProgressSnapshot | null,
  ): WorkItem {
    return {
      id: String(row.id),
      slug: String(row.slug),
      name: String(row.name),
      kind: String(row.kind ?? "product") as WorkItemKind,
      stage: String(row.stage ?? "在建"),
      health: String(row.health ?? "green") as WorkItemHealth,
      privacyDomain: String(row.privacy_domain ?? "work") as PrivacyDomain,
      visibility: String(row.visibility ?? "team_internal") as WorkVisibility,
      workspaceRoots: safeJsonParse<string[]>(String(row.workspace_roots_json ?? "[]"), []),
      aliases: safeJsonParse<string[]>(String(row.aliases_json ?? "[]"), []),
      ownerStatement: String(row.owner_statement ?? ""),
      ownerEta: String(row.owner_eta ?? ""),
      nextStep: String(row.next_step ?? ""),
      blockers: safeJsonParse<string[]>(String(row.blockers_json ?? "[]"), []),
      active: Number(row.active ?? 1) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      currentSnapshot: currentSnapshot ?? null,
    };
  }

  private mapWorkDriftRow(row: Record<string, unknown>): WorkDrift {
    return {
      id: String(row.id),
      workItemId: row.work_item_id ? String(row.work_item_id) : null,
      driftType: String(row.drift_type),
      severity: String(row.severity ?? "normal") as WorkDriftSeverity,
      title: String(row.title),
      detail: String(row.detail ?? ""),
      status: String(row.status ?? "open") as WorkDriftStatus,
      fingerprint: String(row.fingerprint),
      firstSeenAt: String(row.first_seen_at),
      lastSeenAt: String(row.last_seen_at),
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    };
  }

  private mapWorkReconcileRunRow(row: Record<string, unknown>): WorkReconcileRun {
    return {
      id: String(row.id),
      scope: String(row.scope ?? "full") === "single" ? "single" : "full",
      targetWorkItemId: row.target_work_item_id ? String(row.target_work_item_id) : null,
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
      ok: Number(row.ok ?? 0) === 1,
      sourcesTotal: Number(row.sources_total ?? 0),
      sourcesOk: Number(row.sources_ok ?? 0),
      sources: safeJsonParse<WorkSourceCheck[]>(String(row.sources_json ?? "[]"), []),
      scannedItems: Number(row.scanned_items ?? 0),
      changedItems: Number(row.changed_items ?? 0),
      driftsOpen: Number(row.drifts_open ?? 0),
      error: row.error ? String(row.error) : null,
    };
  }

  /**
   * P0-02: Validates and canonicalizes registered workspace roots.
   * Rejects relative paths, forbidden system/credential directories, and symlink roots.
   * Canonicalizes existing directories via `realpathSync` so approved canonical roots are persisted.
   */
  private sanitizeRegisteredWorkspaceRoots(roots: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of roots) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (!isAbsolute(trimmed)) {
        throw new WorkValidationError(`工作目录必须为绝对路径：${trimmed}`);
      }
      const abs = resolve(trimmed);
      if (isForbiddenWorkspaceRoot(abs)) {
        throw new WorkValidationError(`禁止登记系统敏感或凭证目录：${abs}`);
      }
      let canonical = abs;
      try {
        const lst = lstatSync(abs);
        if (lst.isSymbolicLink()) {
          throw new WorkValidationError(`禁止登记符号链接目录：${abs}`);
        }
        if (!lst.isDirectory()) {
          throw new WorkValidationError(`登记路径不是目录：${abs}`);
        }
        canonical = realpathSync(abs);
        if (isForbiddenWorkspaceRoot(canonical)) {
          throw new WorkValidationError(`禁止登记指向敏感目录的路径：${abs}`);
        }
      } catch (err) {
        if (err instanceof WorkValidationError) throw err;
        // Path may not currently exist on disk (e.g. unmounted volume / drift test); keep validated abs path
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  }

  listWorkItems(options?: {
    privacyDomain?: PrivacyDomain;
    activeOnly?: boolean;
  }): WorkItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.privacyDomain) {
      clauses.push("privacy_domain = ?");
      params.push(options.privacyDomain);
    }
    if (options?.activeOnly) {
      clauses.push("active = 1");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM work_items ${where} ORDER BY active DESC, updated_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const snap = this.getCurrentWorkSnapshot(String(row.id));
      return this.mapWorkItemRow(row, snap);
    });
  }

  getWorkItemById(id: string): WorkItem | null {
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWorkItemRow(row, this.getCurrentWorkSnapshot(id));
  }

  getCurrentWorkSnapshot(workItemId: string): WorkProgressSnapshot | null {
    const row = this.db
      .prepare(
        "SELECT * FROM work_progress_snapshots WHERE work_item_id = ? AND is_current = 1 LIMIT 1",
      )
      .get(workItemId) as Record<string, unknown> | undefined;
    return row ? this.mapWorkSnapshotRow(row) : null;
  }

  listWorkSnapshots(workItemId: string, limit: number = 10): WorkProgressSnapshot[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM work_progress_snapshots WHERE work_item_id = ? ORDER BY version DESC LIMIT ?",
      )
      .all(workItemId, Math.max(1, Math.min(50, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkSnapshotRow(r));
  }

  createWorkItem(input: CreateWorkItemRequest): WorkItem {
    const id = `wk_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const kind: WorkItemKind = input.kind ?? "product";
    const allowedStages = WORK_ITEM_STAGES_BY_KIND[kind];
    const stage =
      input.stage && allowedStages.includes(input.stage)
        ? input.stage
        : allowedStages[1] ?? allowedStages[0];
    const baseSlug = (input.slug ?? input.name)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 56);
    const slug = baseSlug ? `${baseSlug}-${id.slice(-4)}` : id;
    const sanitizedRoots = this.sanitizeRegisteredWorkspaceRoots(input.workspaceRoots ?? []);

    this.db
      .prepare(
        `
        INSERT INTO work_items (
          id, slug, name, kind, stage, health, privacy_domain, visibility,
          workspace_roots_json, aliases_json, owner_statement, owner_eta,
          next_step, blockers_json, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        slug,
        input.name.trim(),
        kind,
        stage,
        "green",
        input.privacyDomain ?? "work",
        input.visibility ?? "team_internal",
        JSON.stringify(sanitizedRoots),
        JSON.stringify((input.aliases ?? []).map((s) => s.trim()).filter(Boolean)),
        (input.ownerStatement ?? "").trim(),
        (input.ownerEta ?? "").trim(),
        (input.nextStep ?? "").trim(),
        JSON.stringify((input.blockers ?? []).map((s) => s.trim()).filter(Boolean)),
        input.active === false ? 0 : 1,
        now,
        now,
      );

    return this.getWorkItemById(id)!;
  }

  updateWorkItem(id: string, patch: UpdateWorkItemRequest): WorkItem | null {
    const existing = this.getWorkItemById(id);
    if (!existing) return null;

    if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== existing.updatedAt) {
      throw new WorkItemConflictError(
        `项目「${existing.name}」已被其他操作更新，请刷新后重试`,
      );
    }

    const kind = patch.kind ?? existing.kind;
    const allowedStages = WORK_ITEM_STAGES_BY_KIND[kind];
    const stage =
      patch.stage !== undefined
        ? allowedStages.includes(patch.stage)
          ? patch.stage
          : existing.stage
        : existing.stage;
    const nextPrivacyDomain = patch.privacyDomain ?? existing.privacyDomain;
    const domainChanged = nextPrivacyDomain !== existing.privacyDomain;
    const nextRoots =
      patch.workspaceRoots !== undefined
        ? this.sanitizeRegisteredWorkspaceRoots(patch.workspaceRoots)
        : existing.workspaceRoots;
    const now = new Date().toISOString();

    // P0-05: Domain changes atomically invalidate prior snapshots, drifts, and all contact ACL bindings
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (domainChanged) {
        this.db.prepare("DELETE FROM work_progress_snapshots WHERE work_item_id = ?").run(id);
        this.db.prepare("DELETE FROM work_drifts WHERE work_item_id = ?").run(id);

        const contactRows = this.db
          .prepare("SELECT id, allowed_project_ids_json FROM contacts")
          .all() as Array<{ id: string; allowed_project_ids_json: string }>;
        const updateContactAcl = this.db.prepare(
          "UPDATE contacts SET allowed_project_ids_json = ?, updated_at = ? WHERE id = ?",
        );
        for (const row of contactRows) {
          const ids = safeJsonParse<string[]>(String(row.allowed_project_ids_json ?? "[]"), []);
          if (ids.includes(id)) {
            const stripped = ids.filter((x) => x !== id);
            updateContactAcl.run(JSON.stringify(stripped), now, row.id);
          }
        }
      }

      const res = this.db
        .prepare(
          `
          UPDATE work_items
          SET name = ?,
              kind = ?,
              stage = ?,
              health = ?,
              privacy_domain = ?,
              visibility = ?,
              workspace_roots_json = ?,
              aliases_json = ?,
              owner_statement = ?,
              owner_eta = ?,
              next_step = ?,
              blockers_json = ?,
              active = ?,
              updated_at = ?
          WHERE id = ?${patch.expectedUpdatedAt !== undefined ? " AND updated_at = ?" : ""}
        `,
        )
        .run(
          ...(patch.expectedUpdatedAt !== undefined
            ? [
                patch.name !== undefined ? patch.name.trim() : existing.name,
                kind,
                stage,
                patch.health ?? existing.health,
                nextPrivacyDomain,
                patch.visibility ?? existing.visibility,
                JSON.stringify(nextRoots),
                JSON.stringify(
                  patch.aliases !== undefined
                    ? patch.aliases.map((s) => s.trim()).filter(Boolean)
                    : existing.aliases,
                ),
                patch.ownerStatement !== undefined ? patch.ownerStatement.trim() : existing.ownerStatement,
                patch.ownerEta !== undefined ? patch.ownerEta.trim() : existing.ownerEta,
                patch.nextStep !== undefined ? patch.nextStep.trim() : existing.nextStep,
                JSON.stringify(
                  patch.blockers !== undefined
                    ? patch.blockers.map((s) => s.trim()).filter(Boolean)
                    : existing.blockers,
                ),
                patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active ? 1 : 0,
                now,
                id,
                patch.expectedUpdatedAt,
              ]
            : [
                patch.name !== undefined ? patch.name.trim() : existing.name,
                kind,
                stage,
                patch.health ?? existing.health,
                nextPrivacyDomain,
                patch.visibility ?? existing.visibility,
                JSON.stringify(nextRoots),
                JSON.stringify(
                  patch.aliases !== undefined
                    ? patch.aliases.map((s) => s.trim()).filter(Boolean)
                    : existing.aliases,
                ),
                patch.ownerStatement !== undefined ? patch.ownerStatement.trim() : existing.ownerStatement,
                patch.ownerEta !== undefined ? patch.ownerEta.trim() : existing.ownerEta,
                patch.nextStep !== undefined ? patch.nextStep.trim() : existing.nextStep,
                JSON.stringify(
                  patch.blockers !== undefined
                    ? patch.blockers.map((s) => s.trim()).filter(Boolean)
                    : existing.blockers,
                ),
                patch.active !== undefined ? (patch.active ? 1 : 0) : existing.active ? 1 : 0,
                now,
                id,
              ]),
        );

      if (Number(res.changes ?? 0) === 0 && patch.expectedUpdatedAt !== undefined) {
        this.db.exec("ROLLBACK");
        throw new WorkItemConflictError(
          `项目「${existing.name}」已被并发更新，请刷新后重试`,
        );
      }

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }

    return this.getWorkItemById(id);
  }

  deleteWorkItem(id: string): boolean {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = this.db.prepare("DELETE FROM work_items WHERE id = ?").run(id);
      const deleted = Number(res.changes ?? 0) > 0;
      if (deleted) {
        // Clean dangling project references from contacts
        const contactRows = this.db
          .prepare("SELECT id, allowed_project_ids_json FROM contacts")
          .all() as Array<{ id: string; allowed_project_ids_json: string }>;
        const updateContactAcl = this.db.prepare(
          "UPDATE contacts SET allowed_project_ids_json = ?, updated_at = ? WHERE id = ?",
        );
        for (const row of contactRows) {
          const ids = safeJsonParse<string[]>(String(row.allowed_project_ids_json ?? "[]"), []);
          if (ids.includes(id)) {
            updateContactAcl.run(JSON.stringify(ids.filter((x) => x !== id)), now, row.id);
          }
        }
      }
      this.db.exec("COMMIT");
      return deleted;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * P2-03: Updates verification freshness timestamp on an unchanged current snapshot
   * without creating a redundant snapshot version.
   */
  touchWorkSnapshotVerifiedAt(snapshotId: string, verifiedAt: string): void {
    this.db
      .prepare(
        "UPDATE work_progress_snapshots SET last_verified_at = ? WHERE id = ? AND is_current = 1",
      )
      .run(verifiedAt, snapshotId);
  }

  /**
   * Atomically supersedes the current snapshot (`is_current=1` -> `0`) and inserts
   * the new `is_current=1` snapshot. Never touches owner-locked fields (`ownerStatement`,
   * `ownerEta`, `visibility`). Enforces config revision & monotonic `observedAt` inside
   * `BEGIN IMMEDIATE` (P1-11).
   */
  commitWorkProgressSnapshot(input: {
    workItemId: string;
    sourceCoverage: WorkSourceCoverage;
    fingerprint: string;
    autoSummary: string;
    externalSummary: string;
    health: WorkItemHealth;
    blockers: string[];
    evidenceRefs: WorkEvidenceRef[];
    sourcesOk: number;
    sourcesTotal: number;
    confidence: number;
    observedAt?: string;
    expectedItemUpdatedAt?: string;
  }): WorkProgressSnapshot | null {
    const now = new Date().toISOString();
    const observedAt = input.observedAt ?? now;
    const id = `wsnap_${randomUUID().slice(0, 12)}`;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const itemRow = this.db
        .prepare("SELECT id, updated_at FROM work_items WHERE id = ? LIMIT 1")
        .get(input.workItemId) as { id: string; updated_at: string } | undefined;
      if (!itemRow) {
        this.db.exec("ROLLBACK");
        return null;
      }
      if (
        input.expectedItemUpdatedAt !== undefined &&
        itemRow.updated_at !== input.expectedItemUpdatedAt
      ) {
        this.db.exec("ROLLBACK");
        return null;
      }

      const prev = this.db
        .prepare(
          "SELECT id, version, observed_at FROM work_progress_snapshots WHERE work_item_id = ? AND is_current = 1 LIMIT 1",
        )
        .get(input.workItemId) as { id: string; version: number; observed_at: string } | undefined;

      // P1-11: Reject out-of-order older observations from overlapping scans
      if (prev) {
        const prevMs = Date.parse(prev.observed_at);
        const nextMs = Date.parse(observedAt);
        if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs < prevMs) {
          this.db.exec("ROLLBACK");
          return null;
        }
      }

      const maxVerRow = this.db
        .prepare("SELECT MAX(version) as max_v FROM work_progress_snapshots WHERE work_item_id = ?")
        .get(input.workItemId) as { max_v: number | null } | undefined;
      const nextVersion = Number(maxVerRow?.max_v ?? 0) + 1;

      if (prev) {
        this.db
          .prepare("UPDATE work_progress_snapshots SET is_current = 0 WHERE id = ?")
          .run(prev.id);
      }

      this.db
        .prepare(
          `
          INSERT INTO work_progress_snapshots (
            id, work_item_id, version, supersedes_id, is_current,
            source_coverage, fingerprint, auto_summary, external_summary,
            health, blockers_json, evidence_refs_json,
            sources_ok, sources_total, confidence, observed_at, last_verified_at, created_at
          ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        )
        .run(
          id,
          input.workItemId,
          nextVersion,
          prev ? prev.id : null,
          input.sourceCoverage,
          input.fingerprint,
          input.autoSummary,
          input.externalSummary,
          input.health,
          JSON.stringify(input.blockers),
          JSON.stringify(input.evidenceRefs),
          input.sourcesOk,
          input.sourcesTotal,
          Math.max(0, Math.min(1, input.confidence)),
          observedAt,
          observedAt,
          now,
        );

      // Update script-computed health on work_items without overwriting ownerStatement / ownerEta / visibility
      this.db
        .prepare("UPDATE work_items SET health = ?, updated_at = ? WHERE id = ?")
        .run(input.health, now, input.workItemId);

      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw err;
    }

    return this.getCurrentWorkSnapshot(input.workItemId);
  }

  upsertWorkDrift(input: {
    workItemId: string | null;
    driftType: string;
    severity: WorkDriftSeverity;
    title: string;
    detail: string;
    fingerprint: string;
  }): WorkDrift {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM work_drifts WHERE fingerprint = ?")
      .get(input.fingerprint) as Record<string, unknown> | undefined;

    if (existing) {
      const existingStatus = String(existing.status);
      // Acked drifts stay acked while the exact condition remains unchanged;
      // previously resolved drifts reopen to 'open' if the condition recurs!
      const nextStatus: WorkDriftStatus = existingStatus === "acked" ? "acked" : "open";
      this.db
        .prepare(
          `
          UPDATE work_drifts
          SET severity = ?, title = ?, detail = ?, status = ?, last_seen_at = ?, resolved_at = NULL
          WHERE id = ?
        `,
        )
        .run(
          input.severity,
          input.title,
          input.detail,
          nextStatus,
          now,
          String(existing.id),
        );
      return this.getWorkDriftById(String(existing.id))!;
    }

    const id = `wdrf_${randomUUID().slice(0, 12)}`;
    this.db
      .prepare(
        `
        INSERT INTO work_drifts (
          id, work_item_id, drift_type, severity, title, detail, status,
          fingerprint, first_seen_at, last_seen_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL)
      `,
      )
      .run(
        id,
        input.workItemId,
        input.driftType,
        input.severity,
        input.title,
        input.detail,
        input.fingerprint,
        now,
        now,
      );
    return this.getWorkDriftById(id)!;
  }

  autoConvergeWorkDrifts(activeFingerprints: Set<string>, scopedWorkItemId?: string): number {
    const now = new Date().toISOString();
    const rows = (
      scopedWorkItemId
        ? this.db
            .prepare(
              "SELECT id, fingerprint FROM work_drifts WHERE status IN ('open', 'acked') AND work_item_id = ?",
            )
            .all(scopedWorkItemId)
        : this.db
            .prepare("SELECT id, fingerprint FROM work_drifts WHERE status IN ('open', 'acked')")
            .all()
    ) as Array<{ id: string; fingerprint: string }>;

    let resolvedCount = 0;
    const stmt = this.db.prepare(
      "UPDATE work_drifts SET status = 'resolved', resolved_at = ? WHERE id = ?",
    );
    for (const r of rows) {
      if (!activeFingerprints.has(r.fingerprint)) {
        stmt.run(now, r.id);
        resolvedCount += 1;
      }
    }
    return resolvedCount;
  }

  getWorkDriftById(id: string): WorkDrift | null {
    const row = this.db
      .prepare("SELECT * FROM work_drifts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkDriftRow(row) : null;
  }

  listWorkDrifts(status?: WorkDriftStatus): WorkDrift[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM work_drifts WHERE status = ? ORDER BY last_seen_at DESC")
            .all(status)
        : this.db
            .prepare(
              "SELECT * FROM work_drifts ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'acked' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 100",
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkDriftRow(r));
  }

  updateWorkDriftStatus(id: string, status: "acked" | "resolved"): WorkDrift | null {
    const existing = this.getWorkDriftById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE work_drifts SET status = ?, resolved_at = ? WHERE id = ?")
      .run(status, status === "resolved" ? now : null, id);
    return this.getWorkDriftById(id);
  }

  recordWorkReconcileRun(input: {
    scope?: "full" | "single";
    targetWorkItemId?: string | null;
    startedAt: string;
    finishedAt: string;
    ok: boolean;
    sourcesTotal: number;
    sourcesOk: number;
    sources: WorkSourceCheck[];
    scannedItems: number;
    changedItems: number;
    driftsOpen: number;
    error: string | null;
  }): WorkReconcileRun {
    const id = `wrun_${randomUUID().slice(0, 12)}`;
    const scope = input.scope ?? "full";
    this.db
      .prepare(
        `
        INSERT INTO work_reconcile_runs (
          id, scope, target_work_item_id, started_at, finished_at, ok, sources_total, sources_ok,
          sources_json, scanned_items, changed_items, drifts_open, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      )
      .run(
        id,
        scope,
        input.targetWorkItemId ?? null,
        input.startedAt,
        input.finishedAt,
        input.ok ? 1 : 0,
        input.sourcesTotal,
        input.sourcesOk,
        JSON.stringify(input.sources),
        input.scannedItems,
        input.changedItems,
        input.driftsOpen,
        input.error,
      );
    const row = this.db
      .prepare("SELECT * FROM work_reconcile_runs WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return this.mapWorkReconcileRunRow(row);
  }

  getLatestWorkReconcileRun(scope?: "full" | "single"): WorkReconcileRun | null {
    const row = (
      scope
        ? this.db
            .prepare(
              "SELECT * FROM work_reconcile_runs WHERE scope = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
            )
            .get(scope)
        : this.db
            .prepare("SELECT * FROM work_reconcile_runs ORDER BY started_at DESC, rowid DESC LIMIT 1")
            .get()
    ) as Record<string, unknown> | undefined;
    return row ? this.mapWorkReconcileRunRow(row) : null;
  }

  buildWorkBoardTrustHeader(now: Date = new Date()): WorkBoardTrustHeader {
    const settings = this.getSettings();
    // P1-10: Board-level trust strictly tracks full-board reconciliation runs
    const lastRun = this.getLatestWorkReconcileRun("full");
    const openDrifts = this.listWorkDrifts("open");
    const reasons: string[] = [];

    if (!lastRun) {
      return {
        trustDegraded: true,
        reasons: ["尚未执行过全量工作大盘增量对账"],
        sourcesOk: 0,
        sourcesTotal: 0,
        lastReconcileAt: null,
        ageMinutes: null,
        openDriftsCount: openDrifts.length,
      };
    }

    const finishedMs = Date.parse(lastRun.finishedAt);
    const ageMinutes = Number.isFinite(finishedMs)
      ? Math.max(0, Math.floor((now.getTime() - finishedMs) / 60_000))
      : null;

    if (!lastRun.ok || lastRun.sourcesOk < lastRun.sourcesTotal) {
      reasons.push(
        `上轮对账源不完整（${lastRun.sourcesOk}/${lastRun.sourcesTotal} 可达）`,
      );
    }
    if (ageMinutes !== null && ageMinutes > settings.workSoftTtlMinutes) {
      reasons.push(
        `大盘快照已陈旧 ${ageMinutes} 分钟（软阈值 ${settings.workSoftTtlMinutes} 分钟）`,
      );
    }
    if (openDrifts.some((d) => d.severity === "critical" || d.severity === "high")) {
      reasons.push(`存在未处理高优漂移（共 ${openDrifts.length} 条待处理）`);
    }

    return {
      trustDegraded: reasons.length > 0,
      reasons,
      sourcesOk: lastRun.sourcesOk,
      sourcesTotal: lastRun.sourcesTotal,
      lastReconcileAt: lastRun.finishedAt,
      ageMinutes,
      openDriftsCount: openDrifts.length,
    };
  }

  /**
   * Centralized, strict 4-tier Audience ACL evaluation (P0-04, P1-01).
   * Enforces `item.visibility` as a MAXIMUM ceiling:
   * - `private_only`: NEVER visible in IM.
   * - `external_safe`: visible ONLY when `ownerStatement` is non-empty, ALWAYS projected as `external_safe`.
   * - `cross_dept_summary`: visible ONLY to direct colleague/boss in the same domain, NEVER upgraded to `team_internal` even if bound.
   * - `team_internal`: visible ONLY to direct colleague/boss in the same domain AND explicitly bound in `allowedProjectIds`.
   */
  evaluateContactProjectAccess(
    contact: Contact,
    channel: Channel,
    item: WorkItem,
  ): WorkVisibility | null {
    if (!item.active) return null;
    if (contact.channelId !== channel.id) return null;
    if (channel.privacyDomain !== item.privacyDomain) return null;
    if (item.visibility === "private_only") return null;

    if (item.visibility === "external_safe") {
      return item.ownerStatement.trim().length > 0 ? "external_safe" : null;
    }

    const isDirectInternalColleague =
      contact.chatType === "direct" &&
      (contact.relationTag === "colleague" || contact.relationTag === "boss");
    if (!isDirectInternalColleague) {
      return null;
    }

    if (item.visibility === "cross_dept_summary") {
      return "cross_dept_summary";
    }

    // item.visibility === "team_internal"
    return contact.allowedProjectIds.includes(item.id) ? "team_internal" : null;
  }

  /**
   * 4-Tier Audience ACL Projection for Pi Agent & Drafter (FR-605, SEC-601/603, P0-04, P1-03, P1-10).
   * Closure-bound by caller to (privacyDomain, contact) so LLM arguments can never elevate access.
   */
  async queryWorkDashboard(
    query: string,
    privacyDomain: PrivacyDomain,
    contactId: string,
    limit: number = 5,
    probedWorkItemIds?: Set<string>,
    now: Date = new Date(),
  ): Promise<WorkProgressCardForPrompt[]> {
    const contact = this.getContactById(contactId);
    if (!contact) return [];
    const channel = this.getChannelById(contact.channelId);
    if (!channel || channel.privacyDomain !== privacyDomain) return [];

    return this.queryWorkDashboardForContact(
      contact,
      channel,
      query,
      limit,
      probedWorkItemIds,
      now,
    );
  }

  async queryWorkDashboardForContact(
    contact: Contact,
    channel: Channel,
    query: string,
    limit: number = 5,
    probedWorkItemIds?: Set<string>,
    now: Date = new Date(),
  ): Promise<WorkProgressCardForPrompt[]> {
    if (contact.channelId !== channel.id) return [];
    const privacyDomain = channel.privacyDomain;

    const settings = this.getSettings();
    const trust = this.buildWorkBoardTrustHeader(now);
    const openHighDriftsByItem = new Set(
      this.listWorkDrifts("open")
        .filter((d) => (d.severity === "high" || d.severity === "critical") && d.workItemId)
        .map((d) => d.workItemId!),
    );
    const items = this.listWorkItems({ privacyDomain, activeOnly: true });
    if (items.length === 0) return [];

    const normQuery = query.trim().toLowerCase();
    const queryTokens = normQuery
      .split(/[\s,，。？?!！、/：:;；\-_()（）【】\[\]]+/)
      .filter((t) => t.length >= 2);

    const scored: Array<{ card: WorkProgressCardForPrompt; score: number }> = [];

    for (const item of items) {
      const visibilityApplied = this.evaluateContactProjectAccess(contact, channel, item);
      if (!visibilityApplied) continue;

      const snap = item.currentSnapshot ?? null;
      const observedAt = snap?.observedAt ?? item.updatedAt;
      const effectiveVerifiedAt = snap?.lastVerifiedAt ?? observedAt;
      const verifiedMs = Date.parse(effectiveVerifiedAt);
      const ageMinutes = Number.isFinite(verifiedMs)
        ? Math.max(0, Math.floor((now.getTime() - verifiedMs) / 60_000))
        : 9999;
      const isStale =
        visibilityApplied === "external_safe"
          ? false
          : !snap || ageMinutes > settings.workSoftTtlMinutes;

      // P0-04: Distinct, field-allowlisted projections per audience tier
      let stage = "";
      let summary = "";
      let ownerStatement = "";
      let ownerEta = "";
      let nextStep = "";
      let blockers: string[] = [];
      let evidenceRefs: WorkEvidenceRef[] = [];

      if (visibilityApplied === "external_safe") {
        // Strictly ONLY ownerStatement; omit internal stage, unapproved ownerEta, blockers, nextStep, git refs
        stage = "";
        summary = item.ownerStatement.trim();
        ownerStatement = item.ownerStatement.trim();
        ownerEta = "";
        nextStep = "";
        blockers = [];
        evidenceRefs = [
          {
            source: "owner",
            refId: item.id,
            label: "机主签发对外口径",
            timestamp: item.updatedAt,
          },
        ];
      } else if (visibilityApplied === "cross_dept_summary") {
        stage = item.stage;
        summary =
          item.ownerStatement.trim() ||
          snap?.externalSummary.trim() ||
          `当前处于「${item.stage}」阶段`;
        ownerStatement = item.ownerStatement.trim();
        ownerEta = item.ownerEta.trim();
        nextStep = item.nextStep.trim();
        blockers = [];
        evidenceRefs = [];
      } else {
        // team_internal
        stage = item.stage;
        summary =
          item.ownerStatement.trim() ||
          snap?.autoSummary.trim() ||
          `当前处于「${item.stage}」阶段`;
        ownerStatement = item.ownerStatement.trim();
        ownerEta = item.ownerEta.trim();
        nextStep = item.nextStep.trim();
        blockers = item.blockers.length > 0 ? item.blockers : (snap?.blockers ?? []);
        evidenceRefs = snap?.evidenceRefs ?? [];
      }

      // P1-03: Strict relevance matching — zero-relevance projects are NEVER returned for non-empty queries
      const haystack = [
        item.name,
        item.slug,
        ...item.aliases,
        stage,
        summary,
        nextStep,
      ]
        .join(" ")
        .toLowerCase();

      let relevanceScore = 0;
      let explicitMatch = false;
      if (normQuery) {
        if (normQuery.includes(item.name.toLowerCase()) || item.name.toLowerCase().includes(normQuery)) {
          relevanceScore += 10;
          explicitMatch = true;
        }
        if (item.slug.length >= 3 && normQuery.includes(item.slug.toLowerCase())) {
          relevanceScore += 9;
          explicitMatch = true;
        }
        for (const alias of item.aliases) {
          const al = alias.trim().toLowerCase();
          if (al.length >= 2 && normQuery.includes(al)) {
            relevanceScore += 9;
            explicitMatch = true;
          }
        }
        for (const tok of queryTokens) {
          if (haystack.includes(tok)) {
            relevanceScore += 3;
          }
        }
        if (relevanceScore === 0) {
          continue;
        }
      } else {
        relevanceScore = 1;
      }

      const itemSnapDegraded =
        Boolean(snap && snap.sourcesTotal > 0 && snap.sourcesOk < snap.sourcesTotal) ||
        openHighDriftsByItem.has(item.id);
      const isBoardDegraded =
        visibilityApplied === "external_safe" ? false : trust.trustDegraded || itemSnapDegraded;
      const sourceCoverage: WorkSourceCoverage =
        visibilityApplied === "external_safe"
          ? "manual_owner"
          : (snap?.sourceCoverage ?? "manual_owner");

      const card: WorkProgressCardForPrompt = {
        workItemId: item.id,
        snapshotId: snap?.id ?? null,
        name: item.name,
        kind: item.kind,
        stage,
        health: item.health,
        visibilityApplied,
        summary,
        ownerStatement,
        ownerEta,
        nextStep,
        blockers,
        evidenceRefs,
        sourceCoverage,
        observedAt,
        ageMinutes,
        isStale,
        isBoardDegraded,
        onDemandProbeUsed:
          Boolean(probedWorkItemIds?.has(item.id)) || sourceCoverage === "shallow_probe",
        explicitMatch,
      };

      const sortScore = relevanceScore + (contact.allowedProjectIds.includes(item.id) ? 2 : 0);
      scored.push({ card, score: sortScore });
    }

    return scored
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.card.ageMinutes - b.card.ageMinutes;
      })
      .slice(0, Math.max(1, Math.min(10, limit)))
      .map((s) => s.card);
  }
}
