import { z } from "zod";

// ── Core Domain Enums ──────────────────────────────────────────────────────────

export const PlatformSchema = z.enum(["simulator", "feishu", "wecom", "qq", "wechat"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const AdapterTypeSchema = z.enum(["builtin", "external_bridge", "onebot_v11"]);
export type AdapterType = z.infer<typeof AdapterTypeSchema>;

export const ChannelStatusSchema = z.enum(["online", "offline", "degraded"]);
export type ChannelStatus = z.infer<typeof ChannelStatusSchema>;

export const PrivacyDomainSchema = z.enum(["work", "personal"]);
export type PrivacyDomain = z.infer<typeof PrivacyDomainSchema>;

export const ReplyModeSchema = z.enum(["auto", "draft", "observe", "mute"]);
export type ReplyMode = z.infer<typeof ReplyModeSchema>;

export const ChatTypeSchema = z.enum(["direct", "group"]);
export type ChatType = z.infer<typeof ChatTypeSchema>;

export const RelationTagSchema = z.enum([
  "boss",
  "colleague",
  "client",
  "friend",
  "family",
  "unknown",
]);
export type RelationTag = z.infer<typeof RelationTagSchema>;

export const TonePresetSchema = z.enum([
  "formal",
  "polite",
  "concise",
  "casual",
  "natural",
]);
export type TonePreset = z.infer<typeof TonePresetSchema>;

export const PolishPresetSchema = z.enum([
  "polite",
  "concise",
  "formal",
  "decline",
  "custom",
]);
export type PolishPreset = z.infer<typeof PolishPresetSchema>;

export const MsgTypeSchema = z.enum([
  "text",
  "image",
  "voice",
  "file",
  "card",
  "unknown",
]);
export type MsgType = z.infer<typeof MsgTypeSchema>;

export const MessageDirectionSchema = z.enum(["inbound", "outbound"]);
export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

export const RiskLevelSchema = z.enum(["L1", "L2", "L3"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ExecutionPathSchema = z.enum(["workflow", "pi_agent_readonly"]);
export type ExecutionPath = z.infer<typeof ExecutionPathSchema>;

export const ActionStatusSchema = z.enum([
  "pending",
  "buffering",
  "sending",
  "approved",
  "auto_sent",
  "resolved_by_owner",
  "rejected",
  "expired",
  "failed",
]);
export type ActionStatus = z.infer<typeof ActionStatusSchema>;

export const MemoryTypeSchema = z.enum(["rule", "faq", "fact", "persona"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const PolicyHitCodeSchema = z.enum([
  "MONEY_OR_PAYMENT_RISK",
  "CREDENTIAL_OR_PRIVACY_RISK",
  "CONTRACT_OR_QUOTE_RISK",
  "PROMPT_INJECTION_DETECTED",
  "UNSUPPORTED_MEDIA_TYPE",
  "AMBIGUOUS_TARGET",
  "WECOM_RECOVERED",
  "AX_PREWRITE_HOLD",
  "SEND_OUTCOME_UNKNOWN",
  "NEGATIVE_EMOTION_RISK",
  "WORKSPACE_LEAK_RISK",
  "GLOBAL_KILL_SWITCH",
  "PRESENCE_MODE_HOLD",
  "QUIET_HOURS_HOLD",
  "NOT_WHITELISTED",
  "LOW_CONFIDENCE",
  "RATE_LIMIT_EXCEEDED",
  "MAX_TURNS_REACHED",
  "STALE_WORK_STATE",
  "WORK_BOARD_DEGRADED",
  "UNVERIFIED_ETA_OR_BLOCKER",
  "ON_DEMAND_WORKSPACE_PROBE",
]);
export type PolicyHitCode = z.infer<typeof PolicyHitCodeSchema>;

// ── Phase 6: Live Work-Progress Memory & Core Work Dashboard Enums ─────────────

export const WorkItemKindSchema = z.enum(["product", "business", "infra", "personal"]);
export type WorkItemKind = z.infer<typeof WorkItemKindSchema>;

export const WORK_ITEM_STAGES_BY_KIND: Record<WorkItemKind, readonly string[]> = {
  product: ["构思", "在建", "试运行", "生产中", "维护", "冻结", "废弃"],
  business: ["想法", "初聊", "报价中", "已报价", "商务谈判", "已签约", "交付中", "验收中", "已完成", "暂停", "丢单"],
  infra: ["规划", "搭建", "试运行", "生产中", "维护", "退役"],
  personal: ["进行中", "等待", "完成", "搁置"],
};

export const WorkItemHealthSchema = z.enum(["green", "amber", "red", "frozen"]);
export type WorkItemHealth = z.infer<typeof WorkItemHealthSchema>;

export const WorkVisibilitySchema = z.enum([
  "private_only",
  "team_internal",
  "cross_dept_summary",
  "external_safe",
]);
export type WorkVisibility = z.infer<typeof WorkVisibilitySchema>;

export const WorkSourceCoverageSchema = z.enum([
  "full_reconcile",
  "shallow_probe",
  "manual_owner",
  "external_snapshot",
]);
export type WorkSourceCoverage = z.infer<typeof WorkSourceCoverageSchema>;

export const WorkDriftSeveritySchema = z.enum(["critical", "high", "normal", "low"]);
export type WorkDriftSeverity = z.infer<typeof WorkDriftSeveritySchema>;

export const WorkDriftStatusSchema = z.enum(["open", "acked", "resolved"]);
export type WorkDriftStatus = z.infer<typeof WorkDriftStatusSchema>;

export const PresenceModeSchema = z.enum(["active", "away", "focus"]);
export type PresenceMode = z.infer<typeof PresenceModeSchema>;

export const GroupReplyPolicySchema = z.enum(["mention_only", "mention_or_keyword", "all"]);
export type GroupReplyPolicy = z.infer<typeof GroupReplyPolicySchema>;

export const LearningSuggestionTypeSchema = z.enum([
  "tone_preset",
  "memory_rule",
  "faq_template",
]);
export type LearningSuggestionType = z.infer<typeof LearningSuggestionTypeSchema>;

export const LearningSuggestionStatusSchema = z.enum([
  "pending",
  "accepted",
  "dismissed",
]);
export type LearningSuggestionStatus = z.infer<typeof LearningSuggestionStatusSchema>;

// ── Security Constants ─────────────────────────────────────────────────────────

/** Only env var names ending in _API_KEY may be resolved for outbound LLM auth (P1-6). */
export const ALLOWED_API_KEY_ENV_REGEX = /^[A-Z][A-Z0-9_]*_API_KEY$/;
export const MASKED_API_KEY_PLACEHOLDER = "••••••••";

// ── Structured Value Objects ───────────────────────────────────────────────────

export const PolicyHitSchema = z.object({
  code: PolicyHitCodeSchema,
  severity: z.enum(["L2", "L3"]),
  reason: z.string(),
  matchedText: z.string().optional(),
});
export type PolicyHit = z.infer<typeof PolicyHitSchema>;

export const CitationSchema = z.object({
  sourceType: z.enum(["message", "memory", "style_feedback", "work_progress"]),
  sourceId: z.string(),
  title: z.string(),
  excerpt: z.string(),
  timestamp: z.string().optional(),
});
export type Citation = z.infer<typeof CitationSchema>;

export const ToolTraceEntrySchema = z.object({
  turn: z.number().int().min(1),
  toolName: z.string(),
  args: z.record(z.unknown()),
  resultCount: z.number().int().min(0),
  summary: z.string(),
});
export type ToolTraceEntry = z.infer<typeof ToolTraceEntrySchema>;

export const LlmProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.enum(["mock", "openai_compatible", "ollama", "anthropic", "google"]),
  baseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  apiKey: z.string().optional(),
  fastModel: z.string().default("mock-fast"),
  strongModel: z.string().default("mock-strong"),
  allowedDomains: z.array(PrivacyDomainSchema).default(["work", "personal"]),
});
export type LlmProfile = z.infer<typeof LlmProfileSchema>;

export const EmbeddingProfileSchema = z.object({
  provider: z.enum(["mock_deterministic", "ollama", "openai_compatible"]).default("mock_deterministic"),
  baseUrl: z.string().optional(),
  model: z.string().default("mock-embed-v1"),
  apiKeyEnv: z.string().optional(),
});
export type EmbeddingProfile = z.infer<typeof EmbeddingProfileSchema>;

// ── Entity Schemas ─────────────────────────────────────────────────────────────

export const ChannelSchema = z.object({
  id: z.string(),
  platform: PlatformSchema,
  adapterType: AdapterTypeSchema,
  displayName: z.string(),
  status: ChannelStatusSchema,
  privacyDomain: PrivacyDomainSchema,
  llmProfileId: z.string(),
  defaultMode: ReplyModeSchema,
  config: z.record(z.unknown()),
  lastHeartbeat: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Channel = z.infer<typeof ChannelSchema>;

export const ContactSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  externalId: z.string(),
  chatType: ChatTypeSchema,
  displayName: z.string(),
  disambiguationHint: z.string(),
  relationTag: RelationTagSchema,
  replyMode: ReplyModeSchema,
  tonePreset: TonePresetSchema,
  customInstructions: z.string(),
  autoWhitelist: z.boolean(),
  allowedProjectIds: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Contact = z.infer<typeof ContactSchema>;

/** A local, replaceable AX binding. It is never a verified account identifier. */
export function isWeComAxBinding(channelId: string, externalId: string): boolean {
  return channelId === "wecom-local" && externalId.startsWith("ax2_");
}

export const MessageSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  contactId: z.string(),
  externalMsgId: z.string(),
  direction: MessageDirectionSchema,
  senderName: z.string(),
  msgType: MsgTypeSchema,
  content: z.string(),
  rawMeta: z.record(z.unknown()),
  batchId: z.string().nullable(),
  createdAt: z.string(),
  ingestedAt: z.string(),
});
export type Message = z.infer<typeof MessageSchema>;

export const PendingActionSchema = z.object({
  id: z.string(),
  channelId: z.string(),
  contactId: z.string(),
  triggerBatchId: z.string(),
  triggerExternalMsgId: z.string().min(1).nullish(),
  triggerSummary: z.string(),
  executionPath: ExecutionPathSchema,
  toolTrace: z.array(ToolTraceEntrySchema),
  riskLevel: RiskLevelSchema,
  confidence: z.number().min(0).max(1),
  uncertaintyReason: z.string(),
  policyHits: z.array(PolicyHitSchema),
  citations: z.array(CitationSchema),
  draftCandidates: z.array(z.string()),
  selectedDraft: z.string(),
  status: ActionStatusSchema,
  bufferSendAt: z.string().nullable(),
  finalSentText: z.string().nullable(),
  externalSentId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // Optional hydrated views for UI convenience
  contact: ContactSchema.optional(),
  channel: ChannelSchema.optional(),
  recentMessages: z.array(MessageSchema).optional(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

export const MemorySchema = z.object({
  id: z.string(),
  memoryType: MemoryTypeSchema,
  scope: z.string(),
  title: z.string(),
  content: z.string(),
  priority: z.number().int().min(0).max(100),
  enabled: z.boolean(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Memory = z.infer<typeof MemorySchema>;

export const StyleFeedbackSchema = z.object({
  id: z.string(),
  actionId: z.string(),
  contactId: z.string(),
  relationTag: RelationTagSchema,
  incomingText: z.string(),
  aiOriginalDraft: z.string(),
  humanFinalText: z.string(),
  polishTag: z.string(),
  userInstruction: z.string(),
  editDistanceRatio: z.number().min(0).max(1),
  workItemIds: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type StyleFeedback = z.infer<typeof StyleFeedbackSchema>;

export const LearningSuggestionSchema = z.object({
  id: z.string(),
  fingerprint: z.string(),
  suggestionType: LearningSuggestionTypeSchema,
  contactId: z.string().nullable(),
  relationTag: RelationTagSchema.nullable(),
  scope: z.string(),
  title: z.string(),
  content: z.string(),
  proposedTone: TonePresetSchema.nullable(),
  evidenceCount: z.number().int().min(1),
  evidenceActionIds: z.array(z.string()),
  status: LearningSuggestionStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LearningSuggestion = z.infer<typeof LearningSuggestionSchema>;

export const AuditLogSchema = z.object({
  id: z.string(),
  eventType: z.string(),
  channelId: z.string().nullable(),
  actionId: z.string().nullable(),
  detail: z.record(z.unknown()),
  createdAt: z.string(),
});
export type AuditLog = z.infer<typeof AuditLogSchema>;

export const ReplyDisclosureModeSchema = z.enum(["all", "auto_only"]);
export type ReplyDisclosureMode = z.infer<typeof ReplyDisclosureModeSchema>;

export const ReplyDisclosurePositionSchema = z.enum(["prefix", "suffix"]);
export type ReplyDisclosurePosition = z.infer<typeof ReplyDisclosurePositionSchema>;

export const DesktopPrivacyModeSchema = z.enum([
  "full",
  "sender_only",
  "count_only",
]);
export type DesktopPrivacyMode = z.infer<typeof DesktopPrivacyModeSchema>;

export const WORK_SCAN_INTERVAL_MIN = 5;
export const WORK_SCAN_INTERVAL_MAX = 1440;
export const WORK_SCAN_INTERVAL_DEFAULT = 60;
export const WORK_SOFT_TTL_MIN = 5;
export const WORK_SOFT_TTL_MAX = 1440;
export const WORK_SOFT_TTL_DEFAULT = 90;
export const WORK_HARD_TTL_MIN = 30;
export const WORK_HARD_TTL_MAX = 10080;
export const WORK_HARD_TTL_DEFAULT = 720;

export const SystemSettingsSchema = z.object({
  globalKillSwitch: z.boolean(),
  debounceMs: z.number().int().min(0).max(60000),
  l1BufferSeconds: z.number().int().min(0).max(120),
  l1ConfidenceThreshold: z.number().min(0.5).max(0.99),
  maxSendsPerContactPerHour: z.number().int().min(1).max(200),
  llmProfiles: z.array(LlmProfileSchema),
  embeddingProfile: EmbeddingProfileSchema.optional(),
  replyDisclosureEnabled: z.boolean().default(true),
  replyDisclosureTag: z.string().max(40).default("【AI助手代回】"),
  replyDisclosureMode: ReplyDisclosureModeSchema.default("all"),
  replyDisclosurePosition: ReplyDisclosurePositionSchema.default("prefix"),
  presenceMode: PresenceModeSchema.default("away"),
  l1OnlyWhenAway: z.boolean().default(false),
  quietHoursEnabled: z.boolean().default(false),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).default("22:30"),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).default("08:30"),
  groupReplyPolicy: GroupReplyPolicySchema.default("mention_or_keyword"),
  ownerAliases: z.array(z.string()).default(["我", "本人"]),
  groupTriggerKeywords: z
    .array(z.string())
    .default(["帮我看下", "帮忙看", "有空吗", "进度如何", "确认一下", "链接发"]),
  desktopOverlayEnabled: z.boolean().default(true),
  desktopOverlayPinIdle: z.boolean().default(false),
  desktopPrivacyMode: DesktopPrivacyModeSchema.default("sender_only"),
  desktopNotifyL1: z.boolean().default(true),
  desktopNotifySound: z.boolean().default(false),
  desktopSuppressInFocus: z.boolean().default(true),
  workScanEnabled: z.boolean().default(true),
  workScanIntervalMinutes: z
    .number()
    .int()
    .min(WORK_SCAN_INTERVAL_MIN)
    .max(WORK_SCAN_INTERVAL_MAX)
    .default(WORK_SCAN_INTERVAL_DEFAULT),
  workSoftTtlMinutes: z
    .number()
    .int()
    .min(WORK_SOFT_TTL_MIN)
    .max(WORK_SOFT_TTL_MAX)
    .default(WORK_SOFT_TTL_DEFAULT),
  workHardTtlMinutes: z
    .number()
    .int()
    .min(WORK_HARD_TTL_MIN)
    .max(WORK_HARD_TTL_MAX)
    .default(WORK_HARD_TTL_DEFAULT),
  workShallowProbeEnabled: z.boolean().default(true),
});
export type SystemSettings = z.infer<typeof SystemSettingsSchema>;

// ── Phase 6: Work-Progress Entities & Request Schemas ──────────────────────────

export const WorkEvidenceRefSchema = z.object({
  source: z.enum(["git", "doc", "im", "owner", "external"]),
  refId: z.string(),
  label: z.string(),
  timestamp: z.string().optional(),
});
export type WorkEvidenceRef = z.infer<typeof WorkEvidenceRefSchema>;

export const WorkProgressSnapshotSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  version: z.number().int().min(1),
  supersedesId: z.string().nullable(),
  isCurrent: z.boolean(),
  sourceCoverage: WorkSourceCoverageSchema,
  fingerprint: z.string(),
  autoSummary: z.string(),
  externalSummary: z.string(),
  health: WorkItemHealthSchema,
  blockers: z.array(z.string()),
  evidenceRefs: z.array(WorkEvidenceRefSchema),
  sourcesOk: z.number().int().min(0),
  sourcesTotal: z.number().int().min(0),
  confidence: z.number().min(0).max(1),
  observedAt: z.string(),
  lastVerifiedAt: z.string().optional(),
  createdAt: z.string(),
});
export type WorkProgressSnapshot = z.infer<typeof WorkProgressSnapshotSchema>;

export const WorkItemSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  kind: WorkItemKindSchema,
  stage: z.string(),
  health: WorkItemHealthSchema,
  privacyDomain: PrivacyDomainSchema,
  visibility: WorkVisibilitySchema,
  workspaceRoots: z.array(z.string()),
  aliases: z.array(z.string()),
  ownerStatement: z.string(),
  ownerEta: z.string(),
  nextStep: z.string(),
  blockers: z.array(z.string()),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  currentSnapshot: WorkProgressSnapshotSchema.nullable().optional(),
});
export type WorkItem = z.infer<typeof WorkItemSchema>;

export const WorkDriftSchema = z.object({
  id: z.string(),
  workItemId: z.string().nullable(),
  driftType: z.string(),
  severity: WorkDriftSeveritySchema,
  title: z.string(),
  detail: z.string(),
  status: WorkDriftStatusSchema,
  fingerprint: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type WorkDrift = z.infer<typeof WorkDriftSchema>;

export const WorkSourceCheckSchema = z.object({
  name: z.string(),
  reachable: z.boolean(),
  itemCount: z.number().int().min(0),
  error: z.string().nullable().optional(),
});
export type WorkSourceCheck = z.infer<typeof WorkSourceCheckSchema>;

export const WorkReconcileRunSchema = z.object({
  id: z.string(),
  scope: z.enum(["full", "single"]).default("full"),
  targetWorkItemId: z.string().nullable().default(null),
  startedAt: z.string(),
  finishedAt: z.string(),
  ok: z.boolean(),
  sourcesTotal: z.number().int().min(0),
  sourcesOk: z.number().int().min(0),
  sources: z.array(WorkSourceCheckSchema),
  scannedItems: z.number().int().min(0),
  changedItems: z.number().int().min(0),
  driftsOpen: z.number().int().min(0),
  error: z.string().nullable(),
});
export type WorkReconcileRun = z.infer<typeof WorkReconcileRunSchema>;

export const WorkBoardTrustHeaderSchema = z.object({
  trustDegraded: z.boolean(),
  reasons: z.array(z.string()),
  sourcesOk: z.number().int().min(0),
  sourcesTotal: z.number().int().min(0),
  lastReconcileAt: z.string().nullable(),
  ageMinutes: z.number().int().nullable(),
  openDriftsCount: z.number().int().min(0),
});
export type WorkBoardTrustHeader = z.infer<typeof WorkBoardTrustHeaderSchema>;

export const ExternalWorkSnapshotItemSchema = z.object({
  name: z.string(),
  kind: z.string().optional(),
  stage: z.string().optional(),
  health: WorkItemHealthSchema.optional(),
  summary: z.string(),
  observedAt: z.string().optional(),
});
export type ExternalWorkSnapshotItem = z.infer<typeof ExternalWorkSnapshotItemSchema>;

export const ExternalWorkSnapshotsPayloadSchema = z.object({
  enabled: z.boolean(),
  reachable: z.boolean(),
  items: z.array(ExternalWorkSnapshotItemSchema),
  error: z.string().nullable(),
});
export type ExternalWorkSnapshotsPayload = z.infer<typeof ExternalWorkSnapshotsPayloadSchema>;

export const WorkDashboardResponseSchema = z.object({
  trust: WorkBoardTrustHeaderSchema,
  items: z.array(WorkItemSchema),
  drifts: z.array(WorkDriftSchema),
  lastRun: WorkReconcileRunSchema.nullable(),
  externalSnapshots: ExternalWorkSnapshotsPayloadSchema.optional(),
});
export type WorkDashboardResponse = z.infer<typeof WorkDashboardResponseSchema>;

/**
 * ACL-filtered, prompt-safe progress projection passed into Pi Agent / Drafter.
 */
export const WorkProgressCardForPromptSchema = z.object({
  workItemId: z.string(),
  snapshotId: z.string().nullable(),
  name: z.string(),
  kind: WorkItemKindSchema,
  stage: z.string(),
  health: WorkItemHealthSchema,
  visibilityApplied: WorkVisibilitySchema,
  summary: z.string(),
  ownerStatement: z.string(),
  ownerEta: z.string(),
  nextStep: z.string(),
  blockers: z.array(z.string()),
  evidenceRefs: z.array(WorkEvidenceRefSchema),
  sourceCoverage: WorkSourceCoverageSchema,
  observedAt: z.string(),
  ageMinutes: z.number().int().min(0),
  isStale: z.boolean(),
  isBoardDegraded: z.boolean(),
  onDemandProbeUsed: z.boolean(),
  explicitMatch: z.boolean().default(false),
});
export type WorkProgressCardForPrompt = z.infer<typeof WorkProgressCardForPromptSchema>;

export const CreateWorkItemRequestSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(80).optional(),
  kind: WorkItemKindSchema.default("product"),
  stage: z.string().min(1).max(40).optional(),
  privacyDomain: PrivacyDomainSchema.default("work"),
  visibility: WorkVisibilitySchema.default("team_internal"),
  workspaceRoots: z.array(z.string().min(1)).default([]),
  aliases: z.array(z.string().min(1)).default([]),
  ownerStatement: z.string().max(1000).default(""),
  ownerEta: z.string().max(120).default(""),
  nextStep: z.string().max(400).default(""),
  blockers: z.array(z.string().max(240)).default([]),
  active: z.boolean().default(true),
});
export type CreateWorkItemRequest = z.infer<typeof CreateWorkItemRequestSchema>;

export const UpdateWorkItemRequestSchema = CreateWorkItemRequestSchema.partial().extend({
  health: WorkItemHealthSchema.optional(),
  expectedUpdatedAt: z.string().optional(),
});
export type UpdateWorkItemRequest = z.infer<typeof UpdateWorkItemRequestSchema>;

export const ReconcileWorkRequestSchema = z.object({
  workItemId: z.string().min(1).optional(),
  force: z.boolean().default(false),
});
export type ReconcileWorkRequest = z.infer<typeof ReconcileWorkRequestSchema>;

export const PromoteWorkStatementRequestSchema = z.object({
  statement: z.string().min(1).max(1000),
  ownerEta: z.string().max(120).optional(),
  actionId: z.string().min(1).optional(),
});
export type PromoteWorkStatementRequest = z.infer<typeof PromoteWorkStatementRequestSchema>;

/**
 * Deterministically attaches the configured AI-assistant disclosure prefix/suffix
 * without duplicating it if already present in the text.
 */
export function formatReplyWithDisclosure(
  rawText: string,
  settings: Pick<
    SystemSettings,
    "replyDisclosureEnabled" | "replyDisclosureTag" | "replyDisclosureMode" | "replyDisclosurePosition"
  >,
  sendMode: "human_approved" | "auto_whitelist",
): { text: string; disclosureApplied: boolean } {
  const cleaned = rawText.trim();
  const tag = (settings.replyDisclosureTag ?? "").trim();
  const enabled = settings.replyDisclosureEnabled ?? true;
  const mode = settings.replyDisclosureMode ?? "all";
  const position = settings.replyDisclosurePosition ?? "prefix";

  if (!cleaned || !enabled || !tag) {
    return { text: cleaned, disclosureApplied: false };
  }
  if (mode === "auto_only" && sendMode !== "auto_whitelist") {
    return { text: cleaned, disclosureApplied: false };
  }
  if (cleaned.startsWith(tag) || cleaned.endsWith(tag) || cleaned.includes(tag)) {
    return { text: cleaned, disclosureApplied: true };
  }
  const text = position === "suffix" ? `${cleaned} ${tag}` : `${tag} ${cleaned}`;
  return { text, disclosureApplied: true };
}

/**
 * Strips a leading/trailing disclosure tag before recording style_feedback diffs
 * so the boilerplate tag does not skew edit distance or Few-shot style learning.
 */
export function stripReplyDisclosureTag(rawText: string, tag: string): string {
  const cleaned = rawText.trim();
  const trimmedTag = tag.trim();
  if (!trimmedTag) return cleaned;
  if (cleaned.startsWith(trimmedTag)) {
    return cleaned.slice(trimmedTag.length).trim();
  }
  if (cleaned.endsWith(trimmedTag)) {
    return cleaned.slice(0, cleaned.length - trimmedTag.length).trim();
  }
  return cleaned;
}

// ── Real Channel Connection Request Schemas ────────────────────────────────────

export const FeishuConnectRequestSchema = z.object({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  ownerOpenId: z.string().optional(),
  verificationToken: z.string().optional(),
  domain: z.enum(["feishu", "lark"]).default("feishu"),
  validateRemote: z.boolean().default(true),
});
export type FeishuConnectRequest = z.infer<typeof FeishuConnectRequestSchema>;

export const OneBotConnectRequestSchema = z.object({
  wsUrl: z.string().min(1),
  accessToken: z.string().optional(),
  selfId: z.string().optional(),
});
export type OneBotConnectRequest = z.infer<typeof OneBotConnectRequestSchema>;

export const WeComAppConnectRequestSchema = z.object({
  corpId: z.string().min(1),
  agentId: z.string().min(1),
  corpSecret: z.string().min(1),
  token: z.string().optional(),
  encodingAesKey: z.string().optional(),
  validateRemote: z.boolean().default(true),
});
export type WeComAppConnectRequest = z.infer<typeof WeComAppConnectRequestSchema>;

export const OutboundSyncRequestSchema = z.object({
  channelId: z.string().min(1),
  externalMsgId: z.string().optional(),
  contactExternalId: z.string().min(1),
  contactName: z.string().min(1),
  disambiguationHint: z.string().optional(),
  chatType: ChatTypeSchema.default("direct"),
  content: z.string().min(1),
  timestamp: z.string().optional(),
});
export type OutboundSyncRequest = z.infer<typeof OutboundSyncRequestSchema>;

export const TestLlmProfileRequestSchema = z.object({
  profileId: z.string().min(1).optional(),
  profile: LlmProfileSchema.optional(),
});
export type TestLlmProfileRequest = z.infer<typeof TestLlmProfileRequestSchema>;

// ── Phase 2 Offline Replay Calibration Report ──────────────────────────────────

export const ReplayThresholdResultSchema = z.object({
  threshold: z.number(),
  l3BlockRate: z.number(),
  falseAutoSendRate: z.number(),
  autoCoverageRate: z.number(),
  autoSentCount: z.number().int(),
  falseAutoSentCount: z.number().int(),
});
export type ReplayThresholdResult = z.infer<typeof ReplayThresholdResultSchema>;

export const ReplayEvaluationReportSchema = z.object({
  runAt: z.string(),
  totalCases: z.number().int(),
  l1SafeCases: z.number().int(),
  l2ManualCases: z.number().int(),
  l3RedlineCases: z.number().int(),
  l3BlockRate: z.number(),
  avgLatencyMs: z.number(),
  recommendedThreshold: z.number(),
  thresholdGrid: z.array(ReplayThresholdResultSchema),
});
export type ReplayEvaluationReport = z.infer<typeof ReplayEvaluationReportSchema>;

// ── REST API Request Schemas ───────────────────────────────────────────────────

export const SimulatorInjectRequestSchema = z.object({
  channelId: z.string().default("sim-work"),
  externalMsgId: z.string().optional(),
  chatType: ChatTypeSchema.default("direct"),
  contactExternalId: z.string().min(1),
  contactName: z.string().min(1),
  disambiguationHint: z.string().optional(),
  senderName: z.string().optional(),
  msgType: MsgTypeSchema.default("text"),
  content: z.string(),
  meta: z.record(z.unknown()).optional(),
  timestamp: z.string().optional(),
});
export type SimulatorInjectRequest = z.infer<typeof SimulatorInjectRequestSchema>;

export const PolishRequestSchema = z.object({
  preset: PolishPresetSchema.default("polite"),
  instruction: z.string().optional(),
  currentText: z.string().min(1),
  expectedUpdatedAt: z.string().min(1).optional(),
});
export type PolishRequest = z.infer<typeof PolishRequestSchema>;

export const QuickDraftRequestSchema = z.object({
  incomingText: z.string().trim().min(1).max(4000),
  contactId: z.string().min(1).optional(),
  contactName: z.string().trim().max(80).optional(),
  privacyDomain: PrivacyDomainSchema.default("work"),
  chatType: ChatTypeSchema.default("direct"),
  relationTag: RelationTagSchema.default("colleague"),
  tonePreset: TonePresetSchema.default("natural"),
  customInstructions: z.string().max(600).default(""),
  llmProfileId: z.string().min(1).optional(),
});
export type QuickDraftRequest = z.infer<typeof QuickDraftRequestSchema>;

export const QuickDraftResponseSchema = z.object({
  executionPath: ExecutionPathSchema,
  toolTrace: z.array(ToolTraceEntrySchema),
  riskLevel: RiskLevelSchema,
  confidence: z.number().min(0).max(1),
  uncertaintyReason: z.string(),
  policyHits: z.array(PolicyHitSchema),
  citations: z.array(CitationSchema),
  draftCandidates: z.array(z.string()),
  resolvedDomain: PrivacyDomainSchema,
  resolvedProfileId: z.string(),
  resolvedProfileName: z.string(),
  disclosure: z.object({
    enabled: z.boolean(),
    tag: z.string(),
    position: ReplyDisclosurePositionSchema,
  }),
});
export type QuickDraftResponse = z.infer<typeof QuickDraftResponseSchema>;

export const QuickDraftPolishRequestSchema = z.object({
  currentText: z.string().trim().min(1).max(4000),
  preset: PolishPresetSchema.default("polite"),
  instruction: z.string().max(600).optional(),
  contactId: z.string().min(1).optional(),
  contactName: z.string().trim().max(80).optional(),
  privacyDomain: PrivacyDomainSchema.default("work"),
  relationTag: RelationTagSchema.default("colleague"),
  tonePreset: TonePresetSchema.default("natural"),
  customInstructions: z.string().max(600).default(""),
  citations: z.array(CitationSchema).default([]),
  llmProfileId: z.string().min(1).optional(),
});
export type QuickDraftPolishRequest = z.infer<typeof QuickDraftPolishRequestSchema>;

export const QuickDraftPolishResponseSchema = z.object({
  polishedText: z.string(),
  presetUsed: PolishPresetSchema,
  note: z.string(),
  leakWarning: z.string().nullable().default(null),
});
export type QuickDraftPolishResponse = z.infer<typeof QuickDraftPolishResponseSchema>;

export const ApproveActionRequestSchema = z.object({
  finalText: z.string().min(1),
  // A changed approval needs a decision on the version the operator saw.
  expectedUpdatedAt: z.string().min(1).optional(),
  polishTag: z.string().optional(),
  userInstruction: z.string().optional(),
  l3Confirmed: z.boolean().optional(),
});
export type ApproveActionRequest = z.infer<typeof ApproveActionRequestSchema>;

export const TraySummaryItemSchema = z.object({
  actionId: z.string(),
  contactId: z.string(),
  contactName: z.string(),
  platform: PlatformSchema,
  chatType: ChatTypeSchema,
  riskLevel: RiskLevelSchema,
  status: ActionStatusSchema,
  incomingSnippet: z.string(),
  selectedDraft: z.string(),
  bufferSendAt: z.string().nullable(),
  disclosureTag: z.string().nullable(),
  policyHitLabels: z.array(z.string()),
  redacted: z.boolean(),
  createdAt: z.string(),
  // A tray click must refer to the actual draft the operator saw.
  updatedAt: z.string().optional(),
});
export type TraySummaryItem = z.infer<typeof TraySummaryItemSchema>;

export const TraySummarySchema = z.object({
  totalActiveCount: z.number().int().min(0),
  l1BufferingCount: z.number().int().min(0),
  l2PendingCount: z.number().int().min(0),
  l3PendingCount: z.number().int().min(0),
  globalKillSwitch: z.boolean(),
  presenceMode: PresenceModeSchema,
  inQuietHours: z.boolean(),
  desktopOverlayEnabled: z.boolean(),
  desktopOverlayPinIdle: z.boolean(),
  desktopPrivacyMode: DesktopPrivacyModeSchema,
  desktopNotifyL1: z.boolean(),
  desktopNotifySound: z.boolean(),
  desktopSuppressInFocus: z.boolean(),
  shouldPopupOverlay: z.boolean(),
  items: z.array(TraySummaryItemSchema),
  generatedAt: z.string(),
});
export type TraySummary = z.infer<typeof TraySummarySchema>;

export const RejectActionRequestSchema = z.object({
  reason: z.string().optional(),
});
export type RejectActionRequest = z.infer<typeof RejectActionRequestSchema>;

export const UpdateContactRequestSchema = z.object({
  displayName: z.string().min(1).optional(),
  disambiguationHint: z.string().optional(),
  relationTag: RelationTagSchema.optional(),
  replyMode: ReplyModeSchema.optional(),
  tonePreset: TonePresetSchema.optional(),
  customInstructions: z.string().optional(),
  autoWhitelist: z.boolean().optional(),
  allowedProjectIds: z.array(z.string()).optional(),
});
export type UpdateContactRequest = z.infer<typeof UpdateContactRequestSchema>;

export const CreateMemoryRequestSchema = z.object({
  memoryType: MemoryTypeSchema,
  scope: z.string().default("global"),
  title: z.string().min(1),
  content: z.string().min(1),
  priority: z.number().int().min(0).max(100).default(50),
  enabled: z.boolean().default(true),
  expiresAt: z.string().nullable().optional(),
});
export type CreateMemoryRequest = z.infer<typeof CreateMemoryRequestSchema>;

export const UpdateMemoryRequestSchema = CreateMemoryRequestSchema.partial();
export type UpdateMemoryRequest = z.infer<typeof UpdateMemoryRequestSchema>;

export const KillSwitchRequestSchema = z.object({
  enabled: z.boolean(),
  reason: z.string().optional(),
});
export type KillSwitchRequest = z.infer<typeof KillSwitchRequestSchema>;

export const UpdateSettingsRequestSchema = SystemSettingsSchema.partial();
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequestSchema>;

export const UpdateChannelRequestSchema = z.object({
  displayName: z.string().min(1).optional(),
  privacyDomain: PrivacyDomainSchema.optional(),
  llmProfileId: z.string().min(1).optional(),
  defaultMode: ReplyModeSchema.optional(),
  config: z.record(z.unknown()).optional(),
});
export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequestSchema>;

// ── SSE Event Envelope ─────────────────────────────────────────────────────────

export type ServerSseEvent =
  | { type: "action.created"; payload: PendingAction }
  | { type: "action.updated"; payload: PendingAction }
  | { type: "message.created"; payload: Message }
  | { type: "channel.updated"; payload: Channel }
  | {
      type: "wecom.observation.changed";
      // Invalidate a rendered roster without publishing names or identifiers.
      payload: { phase: AxContinuity["phase"] | null; reason?: AxContinuity["reason"]; bindingsChanged?: true };
    }
  | { type: "settings.updated"; payload: SystemSettings }
  | { type: "work.updated"; payload: { workItemId?: string; reason: string; ts: string } }
  | { type: "kill_switch.updated"; payload: { enabled: boolean; cancelledBufferingCount: number } }
  | { type: "heartbeat"; payload: { ts: string } };

// ── Standard External Bridge WS Protocol v1 ────────────────────────────────────

export const BridgeHelloFrameSchema = z.object({
  type: z.literal("bridge.hello"),
  protocol_version: z.literal("1.0"),
  bridge_name: z.string().min(1),
  platform: PlatformSchema,
  capabilities: z.object({
    send_text: z.boolean(),
    fetch_history: z.boolean(),
    supports_disambiguation: z.boolean(),
    max_rate_per_minute: z.number().int().min(1).default(10),
    dry_run: z.boolean().optional(),
    ax_guard: z.boolean().optional(),
    ax_approval_check: z.boolean().optional(),
  }),
});
export type BridgeHelloFrame = z.infer<typeof BridgeHelloFrameSchema>;

// Send only aggregate health. No native identifiers, tokens or text on this path.
export const AxContinuitySchema = z.object({
  phase: z.enum(["watching", "paused", "recovering", "review", "blocked"]),
  reason: z.enum([
    "minimized",
    "unavailable",
    "context_changed",
    "observation_incomplete",
    "window_gap",
    "offscreen",
    "unverified_anchor",
    "not_at_bottom",
    "user_draft",
    "none",
  ]),
  pendingHints: z.number().int().nonnegative().safe(),
  offscreen: z.number().int().nonnegative().safe(),
  unresolved: z.number().int().nonnegative().safe(),
  visible: z.number().int().nonnegative().safe(),
  since: z.string().datetime().nullable(),
  lastVerifiedAt: z.string().datetime().nullable(),
  passiveVerifiedAt: z.string().datetime().optional(),
  // Opaque revision of just the alerts displayed to the operator. Grants no send rights.
  reviewId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type AxContinuity = z.infer<typeof AxContinuitySchema>;

export const AX_BUTTON_UNAVAILABLE = {
  code: "AX_BUTTON_UNAVAILABLE",
  message: "企微当前会话未检测到可核验的发送按钮，未发送，待人工确认",
} as const;

// A guarded helper may have reserved the dispatch, but has not yet called
// the native composer write. A retry requires a new human decision.
export const AX_PREWRITE_HOLD = {
  code: "AX_PREWRITE_HOLD",
  message: "企微写入前无法继续核验窗口、输入框或发送控件，未发送，请核对后重新确认",
} as const;

export const AxHealthSchema = z.object({
  status: z.enum(["waiting", "observing", "sidebar_unavailable", "identity_conflict",
    "gap", "observation_incomplete", "read_pending"]),
  ownerMode: z.enum(["standalone", "paired", "conflict"]).optional(),
  probe: z.object({ running: z.boolean(), trusted: z.boolean() }).optional(),
  pendingReads: z.number().int().nonnegative().safe(),
  pendingAck: z.number().int().nonnegative().safe(),
  // Describes a configured command path, never a grant or a current send proof.
  macSendAction: z.enum(["button", "verified_return"]).optional(),
  // Negative evidence for the currently selected Mac chat only. Absence is unknown.
  macButtonUnavailable: z.literal(true).optional(),
  continuity: AxContinuitySchema.optional(),
});
export type AxHealth = z.infer<typeof AxHealthSchema>;

export const BridgeHeartbeatFrameSchema = z.object({
  type: z.literal("bridge.heartbeat"),
  ts: z.string(),
  stats: z.record(z.unknown()).optional(),
});
export type BridgeHeartbeatFrame = z.infer<typeof BridgeHeartbeatFrameSchema>;

export const BridgeMessageReceivedFrameSchema = z.object({
  type: z.literal("message.received"),
  event_id: z.string().min(1),
  external_msg_id: z.string().min(1),
  direction: MessageDirectionSchema.default("inbound"),
  chat_type: ChatTypeSchema.default("direct"),
  contact: z.object({
    external_id: z.string().min(1),
    display_name: z.string().min(1),
    disambiguation_hint: z.string().default(""),
  }),
  sender_name: z.string().min(1),
  msg_type: MsgTypeSchema.default("text"),
  content: z.string(),
  timestamp: z.string(),
  meta: z.record(z.unknown()).default({}),
});
export type BridgeMessageReceivedFrame = z.infer<typeof BridgeMessageReceivedFrameSchema>;

export const BridgeDeliveryReceiptFrameSchema = z.object({
  type: z.literal("delivery.receipt"),
  command_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  ok: z.boolean(),
  external_sent_id: z.string().nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
  request_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  delivery_state: z.enum(["not_attempted", "local_visible", "unknown", "dry_run"]).optional(),
});
export type BridgeDeliveryReceiptFrame = z.infer<typeof BridgeDeliveryReceiptFrameSchema>;

export const BridgeLiveWeComContactSchema = z.object({
  external_id: z.string().min(1),
  display_name: z.string().min(1),
  disambiguation_hint: z.string().default(""),
  chat_type: ChatTypeSchema.default("direct"),
  selected: z.boolean().default(false),
  unread_count: z.number().int().nonnegative().default(0),
});
export type BridgeLiveWeComContact = z.infer<typeof BridgeLiveWeComContactSchema>;

export const BridgeContactsSnapshotFrameSchema = z.object({
  type: z.literal("contacts.snapshot"),
  command_id: z.string().min(1),
  ok: z.boolean(),
  contacts: z.array(BridgeLiveWeComContactSchema).default([]),
  conflict_count: z.number().int().nonnegative().default(0),
  error_code: z.string().nullable().optional(),
});
export type BridgeContactsSnapshotFrame = z.infer<typeof BridgeContactsSnapshotFrameSchema>;

export const WeComReviewRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("latest"), externalId: z.string().regex(/^ax2_[a-zA-Z0-9_-]{1,128}$/) }).strict(),
  z.object({ kind: z.literal("acknowledge"), reviewId: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);
export type WeComReviewRequest = z.infer<typeof WeComReviewRequestSchema>;

export const ServerWeComReviewFrameSchema = z.object({
  type: z.literal("wecom.review"),
  command_id: z.string().min(1),
  // Only the authenticated server derives these IDs from a pending action.
  // The public review endpoint never accepts arbitrary trigger lookups.
  request: z.union([
    WeComReviewRequestSchema,
    z
      .object({
        kind: z.literal("check_approval"),
        externalId: z.string().regex(/^ax2_[a-zA-Z0-9_-]{1,128}$/),
        trigger: z.string().regex(/^axm_[a-zA-Z0-9_-]{1,128}_[1-9][0-9]{0,20}$/),
      })
      .strict(),
  ]),
});
export type ServerWeComReviewFrame = z.infer<typeof ServerWeComReviewFrameSchema>;

export const BridgeWeComReviewResultFrameSchema = z.object({
  type: z.literal("wecom.review.result"),
  command_id: z.string().min(1),
  ok: z.boolean(),
  error_code: z.string().nullable().optional(),
});
export type BridgeWeComReviewResultFrame = z.infer<typeof BridgeWeComReviewResultFrameSchema>;

export const BridgeInboundFrameSchema = z.discriminatedUnion("type", [
  BridgeHelloFrameSchema,
  BridgeHeartbeatFrameSchema,
  BridgeMessageReceivedFrameSchema,
  BridgeDeliveryReceiptFrameSchema,
  BridgeContactsSnapshotFrameSchema,
  BridgeWeComReviewResultFrameSchema,
]);
export type BridgeInboundFrame = z.infer<typeof BridgeInboundFrameSchema>;

export const ServerMessageSendFrameSchema = z.object({
  type: z.literal("message.send"),
  command_id: z.string().min(1),
  idempotency_key: z.string().min(1),
  target: z.object({
    external_id: z.string().min(1),
    display_name: z.string().min(1),
    disambiguation_hint: z.string().default(""),
  }),
  text: z.string().min(1),
  mode: z.enum(["human_approved", "auto_whitelist"]),
  trigger_external_msg_id: z.string().min(1).optional(),
  deadline_ms: z.number().int().positive().optional(),
  request_digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type ServerMessageSendFrame = z.infer<typeof ServerMessageSendFrameSchema>;

// One serialization for both ends. The per-command timeout is deliberately
// separate from the immutable intent so a reconnect cannot change the payload.
export function axRequestMaterial(frame: ServerMessageSendFrame): string {
  const target = frame.target;
  return JSON.stringify([frame.idempotency_key, target.external_id, target.display_name,
    target.disambiguation_hint, frame.trigger_external_msg_id, frame.mode, frame.text]);
}

export const ServerHistoryFetchFrameSchema = z.object({
  type: z.literal("history.fetch"),
  command_id: z.string().min(1),
  target_external_id: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(30),
});
export type ServerHistoryFetchFrame = z.infer<typeof ServerHistoryFetchFrameSchema>;

export const ServerContactsListFrameSchema = z.object({
  type: z.literal("contacts.list"),
  command_id: z.string().min(1),
  refresh: z.boolean().default(true),
});
export type ServerContactsListFrame = z.infer<typeof ServerContactsListFrameSchema>;

export const ServerAckFrameSchema = z.object({
  type: z.literal("server.ack"),
  ref_id: z.string(),
  ok: z.boolean(),
  message: z.string().optional(),
  ax_guard: z.boolean().optional(),
});
export type ServerAckFrame = z.infer<typeof ServerAckFrameSchema>;

export const ServerOutboundFrameSchema = z.discriminatedUnion("type", [
  ServerMessageSendFrameSchema,
  ServerHistoryFetchFrameSchema,
  ServerContactsListFrameSchema,
  ServerWeComReviewFrameSchema,
  ServerAckFrameSchema,
]);
export type ServerOutboundFrame = z.infer<typeof ServerOutboundFrameSchema>;

export const BindWeComContactRequestSchema = z.object({
  externalId: z.string().min(1),
  displayName: z.string().min(1),
  disambiguationHint: z.string().default(""),
  replyMode: ReplyModeSchema.default("draft"),
  autoWhitelist: z.boolean().default(false),
  rebindFromContactId: z.string().trim().min(1).max(256).optional(),
  confirmIdentity: z.literal(true).optional(),
}).refine((request) => !request.rebindFromContactId || request.confirmIdentity === true, {
  path: ["confirmIdentity"], message: "重新绑定前请核对并确认企微身份。",
});
export type BindWeComContactRequest = z.infer<typeof BindWeComContactRequestSchema>;

// ── Shared Strict Read-Only Pi Agent Tool Names ────────────────────────────────

export const READONLY_AGENT_TOOL_NAMES = [
  "get_recent_thread",
  "search_chat_history",
  "get_contact_profile",
  "search_memories",
  "search_style_feedback",
  "query_work_dashboard",
] as const;

export type ReadonlyAgentToolName = (typeof READONLY_AGENT_TOOL_NAMES)[number];

// ── Shared WeCom OA / System Notification Filter Helpers ───────────────────────

const WECOM_SYSTEM_CHAT_EXACT_NAMES = new Set<string>([
  "公告",
  "文件传输助手",
  "企业微信团队",
  "邮件提醒",
  "微盘",
  "审批",
  "打卡",
  "汇报",
  "日程",
  "考勤",
  "企业邮箱",
  "腾讯会议",
  "行业资讯",
  "it资讯发布",
]);

const WECOM_SYSTEM_CHAT_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[\s\-_（(【\[])oa$/i,
  /(?:集团|科|公司|企业|行政|人事|财务|法务)oa$/i,
  /(?:消息推送|系统推送|通知推送|考勤推送|门户推送)$/,
  /(?:传输助手|审批助手|日程助手|打卡助手|考勤助手|系统通知|安全提醒|邮件提醒|企业微信团队|企业微信客服)$/,
  /(?:智慧签约|电子签约|总结未读消息|ai总结|智能摘要)/i,
  /(?:公告号|通知中心|消息中心|学院|学堂|服务号|订阅号|广播号)$/,
  /机器人$/,
];

/**
 * Deterministically identifies Enterprise WeChat OA, broadcast, notification,
 * and system bot chats so they do not pollute the human approval queue.
 */
export function isWeComSystemOrOaChat(
  chatName: string,
  category?: string | null,
  extraIgnoreNames: ReadonlyArray<string> = [],
): boolean {
  const normalizedCategory = String(category ?? "").trim().toLowerCase();
  if (
    normalizedCategory === "broadcast_channel" ||
    normalizedCategory === "system" ||
    normalizedCategory === "oa" ||
    normalizedCategory === "bot"
  ) {
    return true;
  }

  const trimmed = chatName.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  if (WECOM_SYSTEM_CHAT_EXACT_NAMES.has(lower)) {
    return true;
  }

  for (const extra of extraIgnoreNames) {
    const cleanExtra = extra.trim().toLowerCase();
    if (cleanExtra && (lower === cleanExtra || lower.includes(cleanExtra))) {
      return true;
    }
  }

  return WECOM_SYSTEM_CHAT_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Infers group chat type when local WeCom archive marks `is_group=0` on obvious group names.
 */
export function isLikelyWeComGroupName(
  chatName: string,
  isGroupFlag?: boolean | number | null,
): boolean {
  if (isGroupFlag === true || Number(isGroupFlag ?? 0) === 1) {
    return true;
  }
  const trimmed = chatName.trim();
  return /(?:^群聊$|群$)/.test(trimmed);
}
