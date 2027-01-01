import { randomUUID } from "node:crypto";
import {
  MAX_AGENT_TURNS,
  draftReply,
  polishDraft,
  type DraftReplyInput,
  type DraftReplyOutput,
  type PolishDraftInput,
  type PolishDraftOutput,
} from "@echo-relay/agent-runtime";
import {
  AX_PREWRITE_HOLD,
  formatReplyWithDisclosure,
  isWeComAxBinding,
  stripReplyDisclosureTag,
  type ActionStatus,
  type ApproveActionRequest,
  type Channel,
  type ChatType,
  type Contact,
  type Message,
  type MsgType,
  type OutboundSyncRequest,
  type PendingAction,
  type PolicyHitCode,
  type PolishRequest,
  type PrivacyDomain,
  type QuickDraftPolishRequest,
  type QuickDraftPolishResponse,
  type QuickDraftRequest,
  type QuickDraftResponse,
  type RiskLevel,
  type StyleFeedback,
  type SystemSettings,
} from "@echo-relay/shared";
import { axApprovalHolds } from "../adapters/ax-approval.js";
import {
  unknownSendOutcome,
  type ChannelAdapter,
  type ChannelAdapterRegistry,
  type SendMessageParams,
  type SendMessageResult,
} from "../adapters/base.js";
import type { EchoRelayRepository } from "../db/repository.js";
import { DebounceAggregator, type DebouncedBatch } from "./debounce.js";
import { computeEditDistanceRatio } from "./diff.js";
import type { EventBus } from "./event-bus.js";
import {
  autoSendHolds,
  evaluatePolicyGate,
  scanDraftRisks,
  isWithinQuietHours,
  scanQuickPolishRedlines,
  WECOM_RECOVERED_HIT,
  WORK_PROGRESS_QUERY_REGEX,
} from "./policy-gate.js";
import {
  probeAuthorizedStaleProjectsShallow,
  reconcileWorkDashboard,
} from "../work/reconciler.js";

const TERMINAL_ACTION_STATUSES = new Set<ActionStatus>([
  "approved",
  "auto_sent",
  "resolved_by_owner",
  "rejected",
  "expired",
  "failed",
]);

const GROUP_FOLLOW_UP_QUESTION_REGEX =
  /[?？]|(?:吗|呢|么|什么时候|几点|怎么|咋|哪天|可以吗|行吗)/;

const GROUP_FOLLOW_UP_WINDOW_MS = 5 * 60 * 1000;

const QUICK_DRAFT_AUTO_SEND_ONLY_CODES = new Set<PolicyHitCode>([
  "NOT_WHITELISTED",
  "GLOBAL_KILL_SWITCH",
  "PRESENCE_MODE_HOLD",
  "QUIET_HOURS_HOLD",
  "RATE_LIMIT_EXCEEDED",
]);

/**
 * FR-40: Group chat anti-interruption triage.
 * Determines whether an inbound group message warrants generating a draft reply
 * or should be silently archived for future RAG retrieval only.
 */
export function shouldTriggerGroupReply(
  message: Message,
  contact: Contact,
  settings: SystemSettings,
  repo: EchoRelayRepository,
): boolean {
  if (settings.groupReplyPolicy === "all") {
    return true;
  }

  if (message.rawMeta?.mentionedMe === true || message.rawMeta?.mentioned_me === true) {
    return true;
  }

  const content = message.content ?? "";
  const lowerContent = content.toLowerCase();

  for (const rawAlias of settings.ownerAliases ?? []) {
    const alias = rawAlias.trim();
    if (!alias) continue;
    const lowerAlias = alias.toLowerCase();
    if (lowerContent.includes(`@${lowerAlias}`) || lowerContent.includes(`＠${lowerAlias}`)) {
      return true;
    }
    // Ignore trivial single-char "我" unless preceded by @ so casual "我去吃饭" does not false-trigger
    if (alias !== "我" && alias.length >= 2 && lowerContent.includes(lowerAlias)) {
      return true;
    }
  }

  // FR-40.2: Recent owner outbound within last 5 minutes + follow-up question
  if (GROUP_FOLLOW_UP_QUESTION_REGEX.test(content)) {
    const channel = repo.getChannelById(message.channelId);
    if (channel) {
      const recent = repo.listMessages({ channelId: channel.id, contactId: contact.id, limit: 6 });
      const msgTs = Date.parse(message.createdAt);
      const hasRecentOwnerOutbound = recent.some((m) => {
        if (m.id === message.id || m.direction !== "outbound") return false;
        // Recovered bubbles carry observation time, not the owner's actual reply time.
        if (channel.id === "wecom-local" && m.rawMeta.wecom_recovered === true) return false;
        const outTs = Date.parse(m.createdAt);
        if (!Number.isFinite(msgTs) || !Number.isFinite(outTs)) return false;
        const delta = msgTs - outTs;
        return delta >= -5_000 && delta <= GROUP_FOLLOW_UP_WINDOW_MS;
      });
      if (hasRecentOwnerOutbound) {
        return true;
      }
    }
  }

  if (settings.groupReplyPolicy === "mention_or_keyword") {
    for (const rawKw of settings.groupTriggerKeywords ?? []) {
      const kw = rawKw.trim();
      if (!kw) continue;
      if (lowerContent.includes(kw.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}

export interface IngestMessageInput {
  channelId: string;
  externalMsgId?: string;
  chatType?: ChatType;
  contactExternalId: string;
  contactName: string;
  disambiguationHint?: string;
  senderName?: string;
  msgType?: MsgType;
  content: string;
  meta?: Record<string, unknown>;
  timestamp?: string;
  testOptions?: DraftReplyInput["testOptions"];
}

export interface IngestMessageResult {
  deduplicated: boolean;
  message: Message;
  contact: Contact;
  action: PendingAction | null;
  queued: boolean;
  skippedReason?: string;
}

export interface ApproveActionResult {
  ok: boolean;
  action: PendingAction;
  outboundMessage?: Message;
  feedback?: StyleFeedback;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface HandleNativeOutboundResult {
  deduplicated: boolean;
  message: Message;
  contact: Contact;
  resolvedActionIds: string[];
  resolvedCount: number;
}

export interface OrchestratorOptions {
  l1BufferMsOverride?: number;
  allowMetaTestOptions?: boolean;
  nowProvider?: () => Date;
  drafter?: (input: DraftReplyInput) => Promise<DraftReplyOutput>;
  polisher?: (input: PolishDraftInput) => Promise<PolishDraftOutput>;
}

export class HttpStatusError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly errorCode?: string,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

function summarizeMessages(messages: Message[]): string {
  return messages.map((m) => m.content.trim() || `[${m.msgType} 附件未解析]`).join("\n");
}

const prewriteHit = {
  code: AX_PREWRITE_HOLD.code,
  severity: "L2",
  reason: AX_PREWRITE_HOLD.message,
} as const;

function hasPrewriteHold(action: PendingAction): boolean {
  return action.policyHits.some((hit) => hit.code === AX_PREWRITE_HOLD.code);
}

function recoveredReview(action: Pick<PendingAction, "policyHits" | "riskLevel" | "uncertaintyReason">) {
  const marked = action.policyHits.some((hit) => hit.code === WECOM_RECOVERED_HIT.code);
  return {
    status: "pending",
    bufferSendAt: null,
    riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
    policyHits: marked ? action.policyHits : [...action.policyHits, WECOM_RECOVERED_HIT],
    uncertaintyReason: marked ? action.uncertaintyReason :
      [action.uncertaintyReason, WECOM_RECOVERED_HIT.reason].filter(Boolean).join("；"),
  } as const;
}

function undrafted(reason: string): DraftReplyOutput {
  return {
    executionPath: "workflow",
    draftCandidates: [],
    confidence: 0,
    uncertaintyReason: reason,
    maxTurnsExceeded: false,
    toolTrace: [],
    citations: [],
  };
}

export class EchoRelayOrchestrator {
  private readonly debounceAggregator: DebounceAggregator;
  private readonly bufferTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly batchTestOptions = new Map<string, DraftReplyInput["testOptions"]>();
  private readonly awaitedBatchIds = new Set<string>();
  private readonly lastBatchAction = new Map<string, PendingAction>();
  private readonly activeDispatches = new Map<string, Promise<void>>();
  private readonly refreshingActionIds = new Set<string>();
  private readonly contactInboundEpoch = new Map<string, number>();
  private readonly weComRevocations = new Map<string, number>();
  private killGeneration = 0;
  private readonly batchCapture = new Map<string, {
    epoch: number;
    killGeneration: number;
    revocation?: number;
    paused: boolean;
    autoAllowed: boolean;
  }>();
  private readonly contactBatchChains = new Map<string, Promise<void>>();
  private workScanTimer: ReturnType<typeof setInterval> | null = null;
  private workScanInFlight = false;
  private activeWorkScanPromise: Promise<void> | null = null;
  private closing = false;
  private readonly drafter: (input: DraftReplyInput) => Promise<DraftReplyOutput>;
  private readonly polisher: (input: PolishDraftInput) => Promise<PolishDraftOutput>;
  private readonly nowProvider: () => Date;
  private readonly l1BufferMsOverride?: number;
  private readonly allowMetaTestOptions: boolean;

  constructor(
    private readonly repo: EchoRelayRepository,
    private readonly adapters: ChannelAdapterRegistry,
    private readonly eventBus: EventBus,
    options: OrchestratorOptions = {},
  ) {
    this.drafter = options.drafter ?? draftReply;
    this.polisher = options.polisher ?? polishDraft;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.l1BufferMsOverride = options.l1BufferMsOverride;
    this.allowMetaTestOptions = options.allowMetaTestOptions ?? false;

    this.debounceAggregator = new DebounceAggregator(
      () => this.repo.getSettings().debounceMs,
      async (batch) => {
        await this.enqueueContactBatchExecution(batch);
      },
    );
  }

  // A reconnect cannot reauthorize a previous socket's countdown. Model
  // work and pre-handoff claims recheck the same durable input marker.
  interruptWeComBridge(): void {
    const demoted: PendingAction[] = [];
    this.repo.transaction(() => {
      this.repo.markInterruptedWeComInputs();
      for (const action of this.repo.listBufferingActions()) {
        if (action.channelId !== "wecom-local" ||
            !this.repo.hasRecoveredWeComInput(action.contactId, action.triggerBatchId, action.triggerExternalMsgId)) continue;
        const updated = this.repo.updatePendingActionIfStatus(
          action.id, ["buffering"], recoveredReview(action), action.updatedAt,
        );
        if (updated) demoted.push(updated);
      }
    });
    this.publishDemotions(demoted);
  }

  private publishDemotions(actions: PendingAction[]): void {
    for (const action of actions) {
      this.clearBufferTimer(action.id);
      this.eventBus.emit({ type: "action.updated", payload: action });
    }
  }

  // A later grant covers new arrivals only. Batches and pre-handoff claims
  // retain the generation they saw before yielding. A transport already
  // handed a message still owns its receipt, even after a revocation.
  revokeWeComAuto(contactId: string): void {
    this.weComRevocations.set(contactId, (this.weComRevocations.get(contactId) ?? 0) + 1);
    const demoted: PendingAction[] = [];
    const reason = "该联系人已撤销自动回复权限，请人工确认。";
    this.repo.transaction(() => {
      for (const action of this.repo.listBufferingActions(contactId)) {
        const updated = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
          status: "pending",
          riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
          bufferSendAt: null,
          uncertaintyReason: reason,
          policyHits: [...action.policyHits, { code: "NOT_WHITELISTED", severity: "L2", reason }],
        }, action.updatedAt);
        if (updated) demoted.push(updated);
      }
    });
    this.publishDemotions(demoted);
  }

  /**
   * P1-3: Crash-recovery on server startup.
   * - Quarantines interrupted sends and returns unsent buffers to review.
   * - Resets transient external bridge / OneBot channels to `offline`.
   */
  recoverOnStartup(): { downgradedActionCount: number; resetChannelCount: number } {
    this.repo.expireDraftsWithDispatchClaim();
    this.repo.markInterruptedWeComInputs();
    const staleActions = this.repo.listStaleInflightActions();
    let downgradedActionCount = 0;

    for (const act of staleActions) {
      if (this.repo.getPendingActionById(act.id, false)?.status !== act.status) continue;
      if (
        act.status === "sending" &&
        (this.repo.getChannelById(act.channelId)?.platform !== "simulator" ||
          (act.triggerExternalMsgId && this.repo.hasDispatchClaim(act.contactId, act.triggerExternalMsgId)))
      ) {
        this.recordUnknownSend(act);
        continue;
      }
      const nextRisk = act.riskLevel === "L3" ? "L3" : "L2";
      const suffix = "服务重启恢复：原缓冲/发送中任务已安全降级为人工确认";
      const nextReason = act.uncertaintyReason
        ? `${act.uncertaintyReason}；${suffix}`
        : suffix;

      const interrupted = act.channelId === "wecom-local" &&
        this.repo.hasRecoveredWeComInput(act.contactId, act.triggerBatchId, act.triggerExternalMsgId);
      const recovered = this.repo.updatePendingActionIfStatus(
        act.id,
        [act.status],
        interrupted
          ? recoveredReview({ ...act, uncertaintyReason: nextReason })
          : { status: "pending", bufferSendAt: null, riskLevel: nextRisk, uncertaintyReason: nextReason },
        act.updatedAt,
      );
      if (!recovered) continue;

      this.repo.createAuditLog({
        eventType: "startup_buffer_downgraded",
        channelId: act.channelId,
        actionId: act.id,
        detail: {
          previousStatus: act.status,
          previousRiskLevel: act.riskLevel,
          nextRiskLevel: nextRisk,
          contactId: act.contactId,
        },
      });
      downgradedActionCount += 1;
    }

    // Recovery never replays a model or sends a message. Group only explicit
    // unfinished intents, leaving archived history and muted chats untouched.
    const queued = new Map<string, Message[]>();
    for (const message of this.repo.listQueuedDraftMessages()) {
      const messages = queued.get(message.contactId) ?? [];
      messages.push(message);
      queued.set(message.contactId, messages);
    }
    for (const [contactId, messages] of queued) {
      this.finishBatch({
        channelId: messages[0].channelId,
        contactId,
        batchId: `recovered_${randomUUID().slice(0, 12)}`,
        messages,
      }, undrafted("上次服务中断，来信尚未完成拟稿。"));
    }

    const resetChannels = this.repo.resetTransientChannelsOffline();
    return {
      downgradedActionCount,
      resetChannelCount: resetChannels.length,
    };
  }

  private expireParallelDrafts(action: PendingAction) {
    if (!action.triggerExternalMsgId) return;
    try {
      for (const candidate of this.repo.listOpenActionsForContact(action.contactId)) {
        if (candidate.id === action.id || candidate.triggerExternalMsgId !== action.triggerExternalMsgId)
          continue;
        this.clearBufferTimer(candidate.id);
        const stale = this.repo.updatePendingActionIfStatus(candidate.id, ["pending", "buffering"], {
          status: "expired",
          bufferSendAt: null,
          uncertaintyReason: "这条来信已有发送记录，请查看原会话。",
        });
        if (stale) this.eventBus.emit({ type: "action.updated", payload: stale });
      }
    } catch {
      // The durable claim still blocks dispatch. Startup can expire stale
      // siblings without changing the receipt or replaying this operation.
      try {
        this.repo.createAuditLog({
          eventType: "bridge_error",
          channelId: action.channelId,
          actionId: action.id,
          detail: { errorCode: "DRAFT_CLEANUP_DEFERRED" },
        });
      } catch {
        // A second write may fail for the same reason as the first.
      }
    }
  }

  private recordUnknownSend(action: PendingAction): ApproveActionResult {
    const errorCode = "SEND_OUTCOME_UNKNOWN";
    const reason = "发送结果待核对，请先查看原会话。助手不会再次发送这条回复。";
    const failed = this.repo.updatePendingActionIfStatus(action.id, ["sending"], {
      status: "failed",
      riskLevel: "L3",
      bufferSendAt: null,
      uncertaintyReason: reason,
      policyHits: [...action.policyHits, { code: errorCode, severity: "L3", reason }],
    });
    if (!failed) {
      return {
        ok: false,
        action: this.repo.getPendingActionById(action.id) ?? action,
        errorCode: "ACTION_STALE",
        errorMessage: "待办状态已变化，请先核对原会话。",
      };
    }
    this.repo.createAuditLog({
      eventType: "bridge_error",
      channelId: action.channelId,
      actionId: action.id,
      detail: { errorCode, previousStatus: action.status },
    });
    this.expireParallelDrafts(action);
    this.eventBus.emit({ type: "action.updated", payload: failed });
    return { ok: false, action: failed, errorCode, errorMessage: reason };
  }

  getAction(actionId: string): PendingAction | null {
    return this.repo.getPendingActionById(actionId, true);
  }

  async ingestMessage(
    input: IngestMessageInput,
    options: { waitForAction?: boolean } = {},
  ): Promise<IngestMessageResult> {
    if (this.closing) throw new HttpStatusError(503, "服务正在关闭，请稍后重试。");
    const channel = this.repo.getChannelById(input.channelId);
    if (!channel) {
      throw new HttpStatusError(404, `Channel '${input.channelId}' not found`);
    }

    const externalMsgId = input.externalMsgId?.trim() || `msg_${randomUUID().slice(0, 12)}`;

    // A callback is acknowledged only after contact, message, indexes and
    // draft intent commit together. A failed insert is safe to replay.
    const demoted: PendingAction[] = [];
    const { deduplicated, contact, message, skippedReason } = this.repo.transaction(() => {
      const existing = this.repo.getMessageByExternalId(channel.id, externalMsgId);
      if (existing) {
        const contact = this.repo.getContactById(existing.contactId)!;
        let message = existing;
        // The server may have committed before the bridge lost its ACK.
        // Recovery may only narrow permission on that same input and batch.
        if (
          input.meta?.source === "wecom_native_ax" && input.meta.wecom_recovered === true &&
          isWeComAxBinding(channel.id, contact.externalId) && contact.externalId === input.contactExternalId &&
          existing.direction === "inbound" && existing.rawMeta.wecom_recovered !== true
        ) {
          message = this.repo.mergeMessageRawMeta(existing.id, { wecom_recovered: true })!;
          for (const action of this.repo.listOpenActionsForContact(contact.id)) {
            if (action.triggerExternalMsgId !== externalMsgId &&
                (!existing.batchId || existing.batchId !== action.triggerBatchId)) continue;
            const updated = this.repo.updatePendingActionIfStatus(
              action.id, ["buffering", "pending"], recoveredReview(action), action.updatedAt,
            );
            if (updated) demoted.push(updated);
          }
        }
        return {
          deduplicated: true,
          message,
          contact,
          skippedReason: undefined,
        };
      }

      const contact = this.repo.upsertContact({
        channelId: channel.id,
        externalId: input.contactExternalId,
        chatType: input.chatType ?? "direct",
        displayName: input.contactName,
        disambiguationHint: input.disambiguationHint,
      });
      const message = this.repo.createMessage({
        channelId: channel.id,
        contactId: contact.id,
        externalMsgId,
        direction: "inbound",
        senderName: input.senderName?.trim() || input.contactName,
        msgType: input.msgType ?? "text",
        content: input.content,
        rawMeta: input.meta ?? {},
        createdAt: input.timestamp,
      });

      let skippedReason: string | undefined;
      if (contact.replyMode === "mute" || contact.replyMode === "observe") {
        this.repo.finishDraftsThrough(contact.id, message.id);
        skippedReason = contact.replyMode;
      } else if (
        contact.chatType === "group" &&
        !shouldTriggerGroupReply(message, contact, this.repo.getSettings(), this.repo)
      ) {
        skippedReason = "group_chatter_archived";
      }
      if (!skippedReason) this.repo.queueDraftMessage(message.id);
      return { deduplicated: false, contact, message, skippedReason };
    });

    this.publishDemotions(demoted);
    if (!deduplicated) this.eventBus.emit({ type: "message.created", payload: message });
    if (deduplicated || skippedReason === "group_chatter_archived") {
      return { deduplicated, contact, message, skippedReason, action: null, queued: false };
    }

    // P0-6: Advance per-contact monotonic inbound epoch so any in-flight stale batch will not arm L1
    const nextEpoch = (this.contactInboundEpoch.get(contact.id) ?? 0) + 1;
    this.contactInboundEpoch.set(contact.id, nextEpoch);

    // FR-01.3 / TC-004: New inbound message immediately cancels any active L1 buffering action
    const activeBuffering = this.repo.listBufferingActions(contact.id);
    for (const act of activeBuffering) {
      if (this.activeDispatches.has(act.id)) {
        continue;
      }
      this.clearBufferTimer(act.id);
      const expired = this.repo.updatePendingActionIfStatus(act.id, ["buffering"], {
        status: "expired",
        bufferSendAt: null,
        uncertaintyReason: act.uncertaintyReason
          ? `${act.uncertaintyReason}；对方追加了新消息，已取消旧缓冲草稿`
          : "对方追加了新消息，已取消旧缓冲草稿并重新聚合推理",
      });
      this.repo.createAuditLog({
        eventType: "buffer_expired_reentry",
        channelId: channel.id,
        actionId: act.id,
        detail: {
          contactId: contact.id,
          newMessageId: message.id,
        },
      });
      if (expired) {
        this.eventBus.emit({ type: "action.updated", payload: expired });
      }
    }

    if (skippedReason) {
      return { deduplicated, contact, message, skippedReason, action: null, queued: false };
    }

    // P0-5: Strictly gate testOptions!
    // - NEVER allow testOptions on non-simulator channels (external_bridge / feishu / onebot_v11).
    // - `meta.testOptions` is ONLY honored when `allowMetaTestOptions === true` AND channel is simulator.
    let testOpts: DraftReplyInput["testOptions"] | undefined;
    if (channel.platform === "simulator") {
      if (input.testOptions) {
        testOpts = input.testOptions;
      } else if (
        this.allowMetaTestOptions &&
        input.meta &&
        typeof input.meta === "object" &&
        "testOptions" in input.meta &&
        input.meta.testOptions &&
        typeof input.meta.testOptions === "object"
      ) {
        testOpts = input.meta.testOptions as DraftReplyInput["testOptions"];
      }
    }

    const { batchId, immediatePromise } = this.debounceAggregator.enqueue(
      channel.id,
      contact.id,
      message,
    );

    // Disabling the kill switch only resumes future batches. A bucket
    // crossing a stop, including during debounce or inference, stays manual.
    const capture = this.batchCapture.get(batchId);
    this.batchCapture.set(batchId, {
      epoch: nextEpoch,
      killGeneration: capture?.killGeneration ?? this.killGeneration,
      revocation: capture?.revocation ?? this.weComRevocations.get(contact.id) ?? 0,
      paused: Boolean(capture?.paused || this.repo.getSettings().globalKillSwitch),
      autoAllowed: capture?.autoAllowed !== false && contact.replyMode === "auto" && contact.autoWhitelist,
    });

    if (testOpts) {
      this.batchTestOptions.set(batchId, testOpts);
    }

    if (immediatePromise && options.waitForAction !== false) {
      // P2-1: Only store lastBatchAction when immediatePromise is awaited
      this.awaitedBatchIds.add(batchId);
      try {
        await immediatePromise;
        const createdAction = this.lastBatchAction.get(batchId) ?? null;
        return {
          deduplicated: false,
          message,
          contact,
          action: createdAction,
          queued: false,
        };
      } finally {
        this.awaitedBatchIds.delete(batchId);
        this.lastBatchAction.delete(batchId);
      }
    }

    return {
      deduplicated: false,
      message,
      contact,
      action: null,
      queued: true,
    };
  }

  /**
   * FR-41: Handles an owner's native outbound reply synced from WeCom/Feishu/API.
   * Persists the outbound message, cancels active L1 buffers, resolves open pending/buffering
   * actions as `resolved_by_owner`, and records passive `native_human_reply` style feedback.
   */
  async handleNativeOutbound(
    input: OutboundSyncRequest & { wecomRecovered?: boolean },
  ): Promise<HandleNativeOutboundResult> {
    const channel = this.repo.getChannelById(input.channelId);
    if (!channel) {
      throw new HttpStatusError(404, `Channel '${input.channelId}' not found`);
    }

    const recovered = input.wecomRecovered === true && isWeComAxBinding(channel.id, input.contactExternalId);
    const externalMsgId = input.externalMsgId?.trim() || `native_out_${randomUUID().slice(0, 12)}`;
    const existingMsg = this.repo.getMessageByExternalId(channel.id, externalMsgId);
    if (existingMsg) {
      const existingContact = this.repo.getContactById(existingMsg.contactId)!;
      return {
        deduplicated: true,
        message: existingMsg,
        contact: existingContact,
        resolvedActionIds: [],
        resolvedCount: 0,
      };
    }

    const existingContact = this.repo.getContactByExternalId(channel.id, input.contactExternalId);
    const contact = this.repo.upsertContact({
      channelId: channel.id,
      externalId: input.contactExternalId,
      chatType: existingContact ? existingContact.chatType : (input.chatType ?? "direct"),
      displayName: input.contactName,
      disambiguationHint: input.disambiguationHint,
    });

    // Deduplicate echoes of EchoRelay's own dispatched outbound messages when local bridges
    // (e.g. wecom-local-bridge archive.db) re-read the sent bubble under a different external_msg_id
    // or coarse HH:MM timestamp.
    const settings = this.repo.getSettings();
    const normalizeOutboundText = (s: string): string =>
      s.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
    const incomingRawNorm = normalizeOutboundText(input.content);
    const incomingStrippedNorm = normalizeOutboundText(
      stripReplyDisclosureTag(input.content, settings.replyDisclosureTag),
    );
    const nowMs = this.nowProvider().getTime();
    const ECHO_DEDUP_WINDOW_MS = 15 * 60_000;
    const recentOutbounds = this.repo.listRecentOutboundMessages(channel.id, contact.id, 20);
    const nativeBinding = isWeComAxBinding(channel.id, contact.externalId);

    for (const prev of recentOutbounds) {
      if (prev.rawMeta?.syncedNativeMsgId === externalMsgId) {
        return {
          deduplicated: true,
          message: prev,
          contact,
          resolvedActionIds: [],
          resolvedCount: 0,
        };
      }

      const hasActionId =
        typeof prev.rawMeta?.actionId === "string" && prev.rawMeta.actionId.length > 0;
      const alreadyMatched =
        typeof prev.rawMeta?.syncedNativeMsgId === "string" &&
        prev.rawMeta.syncedNativeMsgId.length > 0;
      if (!hasActionId || alreadyMatched) {
        continue;
      }

      const prevIngestedMs = Date.parse(prev.ingestedAt);
      if (
        Number.isFinite(prevIngestedMs) &&
        Math.abs(nowMs - prevIngestedMs) > ECHO_DEDUP_WINDOW_MS
      ) {
        continue;
      }

      const prevRawNorm = normalizeOutboundText(prev.content);
      const prevStrippedNorm = normalizeOutboundText(
        stripReplyDisclosureTag(prev.content, settings.replyDisclosureTag),
      );
      // AX exposes the full bubble, including the required assistant tag.
      // An untagged repeat by the owner must still disarm the next countdown.
      const textMatched =
        (incomingRawNorm.length > 0 && prevRawNorm === incomingRawNorm) ||
        (!nativeBinding && incomingStrippedNorm.length > 0 && prevStrippedNorm === incomingStrippedNorm);

      if (textMatched) {
        const linked =
          this.repo.mergeMessageRawMeta(prev.id, { syncedNativeMsgId: externalMsgId }) ?? prev;
        return {
          deduplicated: true,
          message: linked,
          contact,
          resolvedActionIds: [],
          resolvedCount: 0,
        };
      }
    }

    const message = this.repo.transaction(() => {
      const message = this.repo.createMessage({
        channelId: channel.id,
        contactId: contact.id,
        externalMsgId,
        direction: "outbound",
        senderName: "Me",
        msgType: "text",
        content: input.content,
        rawMeta: { source: "native_outbound_sync", ...(recovered && { wecom_recovered: true }) },
        createdAt: input.timestamp,
      });
      this.repo.finishDraftsThrough(contact.id, message.id);
      return message;
    });

    this.eventBus.emit({ type: "message.created", payload: message });

    // Advance per-contact epoch so any in-flight drafter batch for this contact will not arm a stale L1 buffer
    const nextEpoch = (this.contactInboundEpoch.get(contact.id) ?? 0) + 1;
    this.contactInboundEpoch.set(contact.id, nextEpoch);

    const cleanHumanFinalText = stripReplyDisclosureTag(input.content, settings.replyDisclosureTag);
    // A recovered outbound may predate the draft. Neither it nor a delayed
    // assistant bubble proves that the owner edited the draft.
    const uncertainAuthor =
      recovered || this.repo.hasUnresolvedSend(contact.id) ||
      (nativeBinding &&
        (cleanHumanFinalText !== input.content.trim() || input.content.includes("【AI助手代回】")));
    const openActions = this.repo.listOpenActionsForContact(contact.id);
    const resolvedActionIds: string[] = [];
    // One observed owner message can supply at most one training example.
    const mostRecentDraft = openActions.at(-1);

    for (const act of openActions) {
      if (this.activeDispatches.has(act.id)) {
        continue;
      }

      this.clearBufferTimer(act.id);
      if (uncertainAuthor || (nativeBinding && act.id !== mostRecentDraft?.id)) {
        const expired = this.repo.updatePendingActionIfStatus(act.id, ["pending", "buffering"], {
          status: "expired",
          bufferSendAt: null,
          uncertaintyReason: "出现新的发出消息，原待办失效，请核对原会话。",
        });
        if (expired) this.eventBus.emit({ type: "action.updated", payload: expired });
        continue;
      }

      const updated = this.repo.updatePendingActionIfStatus(act.id, ["pending", "buffering"], {
        status: "resolved_by_owner",
        bufferSendAt: null,
        finalSentText: input.content,
      });

      if (!updated) continue;

      resolvedActionIds.push(updated.id);
      this.eventBus.emit({ type: "action.updated", payload: updated });

      this.repo.createAuditLog({
        eventType: "resolved_by_owner_native_reply",
        channelId: channel.id,
        actionId: updated.id,
        detail: {
          contactId: contact.id,
          outboundMessageId: message.id,
          previousStatus: act.status,
          previousRiskLevel: act.riskLevel,
        },
      });

      const aiOriginalDraft = act.draftCandidates[0] ?? act.selectedDraft;
      const editDistanceRatio = computeEditDistanceRatio(aiOriginalDraft, cleanHumanFinalText);
      this.repo.createStyleFeedback({
        actionId: updated.id,
        contactId: contact.id,
        relationTag: contact.relationTag,
        incomingText: act.triggerSummary,
        aiOriginalDraft,
        humanFinalText: cleanHumanFinalText,
        polishTag: "native_human_reply",
        userInstruction: "",
        editDistanceRatio,
      });
    }

    return {
      deduplicated: false,
      message,
      contact,
      resolvedActionIds,
      resolvedCount: resolvedActionIds.length,
    };
  }

  private enqueueContactBatchExecution(batch: DebouncedBatch): Promise<PendingAction | null> {
    const prev = this.contactBatchChains.get(batch.contactId) ?? Promise.resolve();
    let result: PendingAction | null = null;

    const next = prev
      .catch(() => {})
      .then(async () => {
        result = await this.processBatch(batch);
      });

    const tracked = next.finally(() => {
      if (this.contactBatchChains.get(batch.contactId) === tracked) {
        this.contactBatchChains.delete(batch.contactId);
      }
    });

    this.contactBatchChains.set(batch.contactId, tracked);
    return tracked.then(() => result);
  }

  /**
   * Manually triggers AI drafting for an existing contact (e.g. imported real WeCom colleague)
   * based on their latest inbound message(s). Always lands in `pending` manual approval.
   */
  async draftLatestForContact(contactId: string): Promise<PendingAction> {
    const contact = this.repo.getContactById(contactId);
    if (!contact) {
      throw new HttpStatusError(404, `Contact '${contactId}' not found`);
    }

    const recent = this.repo.listMessages({ contactId: contact.id, limit: 20 });
    if (recent.length === 0) {
      throw new HttpStatusError(400, "该联系人暂无聊天记录，请先导入历史或等待新来信");
    }

    // Prefer the latest inbound message (or tail consecutive inbound burst); fall back to latest message
    let latestInboundIdx = -1;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (recent[i].direction === "inbound") {
        latestInboundIdx = i;
        break;
      }
    }

    const targetMessages =
      latestInboundIdx >= 0 ? [recent[latestInboundIdx]] : [recent[recent.length - 1]];

    if (this.repo.hasDispatchClaim(contact.id, targetMessages[0].externalMsgId)) {
      throw new HttpStatusError(
        409,
        "这条来信已尝试回复，请先查看原会话。",
        isWeComAxBinding(contact.channelId, contact.externalId) ? "AX_ALREADY_ATTEMPTED" : "ALREADY_ATTEMPTED",
      );
    }

    // Take control synchronously, before waiting on either the previous
    // inference or our own. A stale timer must never win against a redraft.
    const epoch = (this.contactInboundEpoch.get(contact.id) ?? 0) + 1;
    this.contactInboundEpoch.set(contact.id, epoch);
    for (const previous of this.repo.listBufferingActions(contact.id)) {
      this.clearBufferTimer(previous.id);
      const expired = this.repo.updatePendingActionIfStatus(previous.id, ["buffering"], {
        status: "expired",
        bufferSendAt: null,
        uncertaintyReason: "已手动重新拟稿，取消原自动回复。",
      });
      if (expired) this.eventBus.emit({ type: "action.updated", payload: expired });
    }
    const batchId = `manual_${randomUUID().slice(0, 12)}`;
    this.batchCapture.set(batchId, { epoch, killGeneration: this.killGeneration, paused: false, autoAllowed: false });

    const action = await this.enqueueContactBatchExecution({
      channelId: contact.channelId,
      contactId: contact.id,
      batchId,
      messages: targetMessages,
      manualReview: true,
    });

    if (!action) {
      throw new HttpStatusError(500, "未能生成回复草稿，请稍后重试");
    }

    return action;
  }

  /**
   * Clears open demo pending actions on built-in simulator channels (`sim-*`) so
   * the Inbox focuses purely on real IM conversations.
   */
  clearSimulatorDemoActions(): { clearedCount: number; clearedIds: string[] } {
    const openActions = this.repo.listPendingActions({
      statuses: ["pending", "buffering"],
    });
    const clearedIds: string[] = [];

    for (const act of openActions) {
      const ch = this.repo.getChannelById(act.channelId);
      if (!ch || ch.platform !== "simulator") continue;
      this.clearBufferTimer(act.id);
      const updated = this.repo.updatePendingAction(act.id, {
        status: "rejected",
        bufferSendAt: null,
      });
      if (updated) {
        clearedIds.push(updated.id);
        this.eventBus.emit({ type: "action.updated", payload: updated });
        this.repo.createAuditLog({
          eventType: "demo_action_cleared",
          channelId: act.channelId,
          actionId: act.id,
          detail: { reason: "user_cleared_simulator_demo" },
        });
      }
    }

    return { clearedCount: clearedIds.length, clearedIds };
  }

  async processBatch(batch: DebouncedBatch): Promise<PendingAction | null> {
    const { channelId, contactId, batchId, messages } = batch;
    const testOptions = this.batchTestOptions.get(batchId);
    this.batchTestOptions.delete(batchId);

    const capture = this.batchCapture.get(batchId);
    const capturedEpoch = capture?.epoch ?? this.contactInboundEpoch.get(contactId) ?? 0;
    const killGeneration = capture?.killGeneration ?? this.killGeneration;
    const revocation = capture?.revocation ?? this.weComRevocations.get(contactId) ?? 0;
    this.batchCapture.delete(batchId);

    const channel = this.repo.getChannelById(channelId);
    const contact = this.repo.getContactById(contactId);
    if (!channel || !contact) {
      return null;
    }

    const resolvedProfile = this.repo.resolveLlmProfileForDomain(
      channel.llmProfileId,
      channel.privacyDomain,
    );
    if (resolvedProfile.fellBack) {
      this.repo.createAuditLog({
        eventType: "llm_domain_fallback",
        channelId,
        detail: {
          stage: "processBatch",
          requestedProfileId: resolvedProfile.requestedProfileId,
          resolvedProfileId: resolvedProfile.profile.id,
          privacyDomain: channel.privacyDomain,
          reason: "Profile missing or disallows channel privacy domain; falling back to domain-safe mock",
        },
      });
    }
    const profile = resolvedProfile.profile;

    const combinedText = summarizeMessages(messages);

    // Phase 6 (Option 2): Controlled <=1.5s git-metadata-only shallow probe ONLY for
    // registered, contact-authorized stale/missing projects. Never touches file contents or .env!
    const nowBeforeDraft = this.nowProvider();
    let probedWorkItemIds = new Set<string>();
    if (!this.closing) {
      try {
        const probeRes = await probeAuthorizedStaleProjectsShallow(this.repo, {
          contact,
          channel,
          combinedText,
          now: nowBeforeDraft,
        });
        probedWorkItemIds = probeRes.probedWorkItemIds;
        if (probedWorkItemIds.size > 0) {
          this.repo.createAuditLog({
            eventType: "work_shallow_probe",
            channelId: channel.id,
            detail: {
              contactId: contact.id,
              probedWorkItemIds: Array.from(probedWorkItemIds),
            },
          });
          this.eventBus.emit({
            type: "work.updated",
            payload: { reason: "shallow_probe", ts: nowBeforeDraft.toISOString() },
          });
        }
      } catch {
        // Shallow probe failure must never block normal reply drafting
      }
    }

    // An accepted callback must leave a reviewable item even if inference
    // fails. During shutdown do not start any new external model calls.
    let draft: DraftReplyOutput | undefined;
    if (!this.closing) {
      try {
        draft = await this.drafter({
          channel,
          contact,
          incomingMessages: messages,
          combinedText,
          profile,
          dataProvider: this.repo.forDraft(contact, channel),
          maxTurns: MAX_AGENT_TURNS,
          probedWorkItemIds,
          testOptions,
        });
      } catch {
        // Provider errors may include request data. Keep only a safe reason.
      }
    }
    draft ??= undrafted(this.closing ? "服务关闭前尚未拟稿。" : "生成草稿失败。");
    return this.finishBatch(batch, draft, {
      capturedEpoch,
      paused: capture?.paused || killGeneration !== this.killGeneration,
      autoAllowed: revocation === (this.weComRevocations.get(contactId) ?? 0) ? capture?.autoAllowed : false,
      mockOnRealChannel: this.drafter === draftReply && channel.platform !== "simulator" && profile.provider === "mock",
      probedWorkItemIds,
    });
  }

  private finishBatch(
    batch: DebouncedBatch,
    draft: DraftReplyOutput,
    options: {
      capturedEpoch?: number;
      paused?: boolean;
      autoAllowed?: boolean;
      mockOnRealChannel?: boolean;
      probedWorkItemIds?: Set<string>;
    } = {},
  ): PendingAction | null {
    const { channelId, contactId, batchId, messages } = batch;
    const channel = this.repo.getChannelById(channelId);
    const contact = this.repo.getContactById(contactId);
    if (!channel || !contact) return null;
    const combinedText = summarizeMessages(messages);
    const { capturedEpoch = 0, probedWorkItemIds, mockOnRealChannel } = options;

    // P0-6: Check if a newer inbound message arrived while `drafter` was awaiting
    const latestEpoch = this.contactInboundEpoch.get(contactId) ?? 0;
    const trigger = messages.at(-1);
    const isStaleBatch =
      latestEpoch > capturedEpoch ||
      (!!trigger && this.repo.hasDispatchClaim(contact.id, trigger.externalMsgId));

    const settings = this.repo.getSettings();
    if (options.paused) settings.globalKillSwitch = true;
    const isAmbiguousTarget = this.repo.hasAmbiguousTarget(
      channel.id,
      contact.displayName,
      contact.disambiguationHint,
      contact.externalId,
    );
    const recentOutboundCount = this.repo.countRecentOutbound(contact.id, 60 * 60 * 1000);

    const now = this.nowProvider();
    const boardTrust = this.repo.buildWorkBoardTrustHeader(now);
    const decision = evaluatePolicyGate({
      messages,
      combinedText,
      contact,
      channel,
      draft,
      settings,
      isAmbiguousTarget,
      recentOutboundCount,
      probedWorkItemIds,
      boardTrust,
      now,
    });

    const candidates = draft.draftCandidates.filter((candidate) => candidate.trim());
    let manualReason = "";
    if (this.closing) manualReason = "服务关闭时已转人工确认。";
    else if (mockOnRealChannel) manualReason = "当前通道使用内置 Mock 模型，回复需要人工确认。";
    else if (batch.manualReview) manualReason = "手动拟稿需要人工确认。";
    else if (!candidates.length) manualReason = "请人工填写回复。";
    else if (options.autoAllowed === false && decision.status === "buffering") {
      manualReason = "本批来信未获连续的自动回复授权，请人工确认。";
    }
    if (manualReason) {
      decision.status = "pending";
      if (decision.riskLevel === "L1") decision.riskLevel = "L2";
      decision.uncertaintyReason = [decision.uncertaintyReason, manualReason].filter(Boolean).join("；");
    }
    const bufferDelayMs = this.l1BufferMsOverride ?? settings.l1BufferSeconds * 1000;
    const action = this.repo.transaction(() => {
      // A delayed, superseded bucket must not steal a manual redraft's evidence.
      this.repo.updateMessagesBatchId(messages.map((m) => m.id), batchId, isStaleBatch);
      // The in-memory message snapshot can predate a recovered retransmission
      // during debounce or inference. Recheck under the action's write lock.
      if (channel.id === "wecom-local" &&
          this.repo.hasRecoveredWeComInput(contact.id, batchId, trigger?.externalMsgId)) {
        Object.assign(decision, recoveredReview(decision));
      }
      const finalStatus = isStaleBatch ? "expired" : decision.status;
      if (trigger) this.repo.finishDraftsThrough(contact.id, trigger.id);
      return this.repo.createPendingAction({
        channelId: channel.id,
        contactId: contact.id,
        triggerBatchId: batchId,
        triggerExternalMsgId: trigger?.direction === "inbound" ? trigger.externalMsgId : null,
        triggerSummary: combinedText,
        executionPath: draft.executionPath,
        toolTrace: draft.toolTrace,
        riskLevel: decision.riskLevel,
        confidence: draft.confidence,
        uncertaintyReason: isStaleBatch
          ? [decision.uncertaintyReason, "会话或处理状态已变化，该批次草稿已失效。"].filter(Boolean).join("；")
          : decision.uncertaintyReason,
        policyHits: decision.policyHits,
        citations: draft.citations,
        draftCandidates: candidates,
        selectedDraft: candidates[0] ?? "",
        status: finalStatus,
        bufferSendAt: finalStatus === "buffering" ? new Date(now.getTime() + bufferDelayMs).toISOString() : null,
      });
    });

    if (this.awaitedBatchIds.has(batchId)) {
      this.lastBatchAction.set(batchId, action);
    }

    if (isStaleBatch) {
      this.repo.createAuditLog({
        eventType: "stale_batch_superseded",
        channelId: channel.id,
        actionId: action.id,
        detail: {
          contactId: contact.id,
          batchId,
          capturedEpoch,
          latestEpoch,
          originalDecisionStatus: decision.status,
        },
      });
    } else if (decision.riskLevel === "L3" || decision.policyHits.length > 0) {
      this.repo.createAuditLog({
        eventType: decision.riskLevel === "L3" ? "policy_block" : "policy_review",
        channelId: channel.id,
        actionId: action.id,
        detail: {
          riskLevel: decision.riskLevel,
          confidence: draft.confidence,
          policyHits: decision.policyHits,
          executionPath: draft.executionPath,
        },
      });
    }

    this.eventBus.emit({ type: "action.created", payload: action });

    if (action.status === "buffering") {
      this.scheduleBufferTimer(action.id, bufferDelayMs);
    }

    return action;
  }

  // Keep the database open until every claimed send has recorded a result.
  private trackDispatch(actionId: string): () => void {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.activeDispatches.set(actionId, promise);
    return () => {
      this.activeDispatches.delete(actionId);
      resolve();
    };
  }

  /** Token refresh and throttling can yield after the SQLite claim. Recheck
   * mutable permissions immediately before an adapter hands over the message.
   * Once handed over, only a transport receipt may determine the outcome. */
  private async sendClaimed(
    adapter: ChannelAdapter,
    action: PendingAction,
    settings: SystemSettings,
    params: SendMessageParams,
  ): Promise<SendMessageResult & { cancelled?: PendingAction }> {
    const epoch = this.contactInboundEpoch.get(action.contactId);
    const killGeneration = this.killGeneration;
    const revocation = this.weComRevocations.get(action.contactId);
    const { channel, contact } = params;
    let stale = false;
    let recovered = false;
    let cancelled = false;
    const cancel = (errorMessage: string): SendMessageResult => {
      cancelled = true;
      return { ok: false, externalSentId: null, errorCode: "DISPATCH_CANCELLED", errorMessage };
    };
    const result = await adapter.sendMessage({
      ...params,
      beforeDispatch: () => {
        stale = epoch !== this.contactInboundEpoch.get(action.contactId);
        if (stale) return cancel("会话已更新，取消旧回复。");
        if (this.closing) return cancel("服务正在关闭，未发送。");
        const current = this.repo.getContactById(contact.id);
        if (
          !current ||
          this.repo.getPendingActionById(action.id, false)?.status !== "sending" ||
          current.externalId !== contact.externalId ||
          current.chatType !== contact.chatType ||
          current.displayName !== contact.displayName ||
          current.disambiguationHint !== contact.disambiguationHint ||
          this.repo.hasAmbiguousTarget(channel.id, current.displayName, current.disambiguationHint, current.externalId)
        ) {
          return cancel("会话或待办已变化，请重新核对。");
        }
        const latest = this.repo.getSettings();
        if (
          settings.replyDisclosureEnabled !== latest.replyDisclosureEnabled ||
          settings.replyDisclosureMode !== latest.replyDisclosureMode ||
          settings.replyDisclosureTag !== latest.replyDisclosureTag ||
          settings.replyDisclosurePosition !== latest.replyDisclosurePosition
        ) {
          return cancel("代回标识设置已变化，请重新确认。");
        }
        // A recovery marker can arrive after the claim but before transport
        // handoff. Only a human who reviewed the marked action can proceed.
        if (
          channel.id === "wecom-local" &&
          (params.mode === "auto_whitelist" || !action.policyHits.some((hit) => hit.code === WECOM_RECOVERED_HIT.code)) &&
          this.repo.hasRecoveredWeComInput(contact.id, action.triggerBatchId, action.triggerExternalMsgId)
        ) {
          recovered = true;
          return cancel(WECOM_RECOVERED_HIT.reason);
        }
        if (params.mode === "auto_whitelist") {
          if (killGeneration !== this.killGeneration) return cancel("已触发全局熔断，改为人工确认。");
          if (revocation !== this.weComRevocations.get(action.contactId)) {
            return cancel("该联系人已撤销自动回复权限，请人工确认。");
          }
          const holds = autoSendHolds({
            settings: latest,
            contact: current,
            draft: { confidence: action.confidence, maxTurnsExceeded: false },
            recentOutboundCount: this.repo.countRecentOutbound(contact.id, 60 * 60 * 1000),
            now: this.nowProvider(),
          });
          if (holds.length) return cancel(holds[0].reason);
          for (const citation of action.citations) {
            if (citation.sourceType !== "work_progress") continue;
            const item = this.repo.getWorkItemById(citation.sourceId);
            if (!item || !this.repo.evaluateContactProjectAccess(current, channel, item)) {
              return cancel("项目可见权限已变化，请重新确认。");
            }
          }
        }
        return null;
      },
    });
    if (channel.platform !== "simulator" && result.ok && !result.externalSentId?.trim()) {
      return unknownSendOutcome();
    }
    const hold = result.errorCode && isWeComAxBinding(channel.id, contact.externalId)
      ? axApprovalHolds.get(result.errorCode)
      : undefined;
    if (hold && (
      result.verifiedAxNotAttempted !== true ||
      result.ok !== false ||
      result.externalSentId !== null ||
      (hold.manualOnly && params.mode !== "human_approved")
    )) {
      return unknownSendOutcome();
    }
    if (!hold && (!cancelled || result.errorCode !== "DISPATCH_CANCELLED")) return result;

    // Only a local cancellation or a verified pre-attempt refusal can release
    // the claim here. This never schedules a replacement countdown.
    const stopped = this.repo.transaction(() => {
      // A new inbound or owner reply may have arrived while the bridge was
      // verifying the composer. Never reopen the superseded draft.
      const superseded = hold && !this.repo.isCurrentAxDispatch(action, contact.externalId);
      const updated = this.repo.updatePendingActionIfStatus(action.id, ["sending"], {
        status: stale || superseded ? "expired" : "pending",
        riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
        bufferSendAt: null,
        uncertaintyReason: superseded
          ? "会话已更新，原回复未发送，审批已失效。"
          : hold?.message ?? result.errorMessage ?? "本次未发送，请重新核对。",
        ...(hold && !superseded && result.errorCode === AX_PREWRITE_HOLD.code && !hasPrewriteHold(action) && {
          policyHits: [...action.policyHits, prewriteHit],
        }),
        ...(recovered && recoveredReview(action)),
      });
      if (updated) this.repo.releaseUnattemptedClaim(action.id);
      if (updated && hold) {
        this.repo.createAuditLog({
          eventType: "bridge_error",
          channelId: channel.id,
          actionId: action.id,
          detail: {
            mode: params.mode,
            contactId: contact.id,
            errorCode: result.errorCode,
            errorMessage: hold.message,
          },
        });
      }
      return updated;
    });
    if (!stopped) throw new HttpStatusError(409, "待办已变化，请重新核对。");
    this.eventBus.emit({ type: "action.updated", payload: stopped });
    return { ...result, errorMessage: hold ? stopped.uncertaintyReason : result.errorMessage, cancelled: stopped };
  }

  private scheduleBufferTimer(actionId: string, delayMs: number): void {
    this.clearBufferTimer(actionId);
    if (this.closing) return;
    const timer = setTimeout(() => {
      void this.autoSendBufferedAction(actionId);
    }, Math.max(0, delayMs));
    this.bufferTimers.set(actionId, timer);
  }

  private clearBufferTimer(actionId: string): void {
    const existing = this.bufferTimers.get(actionId);
    if (existing) {
      clearTimeout(existing);
      this.bufferTimers.delete(actionId);
    }
  }

  async autoSendBufferedAction(actionId: string): Promise<void> {
    this.clearBufferTimer(actionId);

    if (this.closing || this.activeDispatches.has(actionId)) {
      return;
    }

    const action = this.repo.getPendingActionById(actionId, false);
    if (!action || action.status !== "buffering") {
      return;
    }

    const settings = this.repo.getSettings();
    const channel = this.repo.getChannelById(action.channelId);
    const contact = this.repo.getContactById(action.contactId);
    if (!channel || !contact) {
      return;
    }

    const holds = autoSendHolds({
      settings,
      contact,
      draft: { confidence: action.confidence, maxTurnsExceeded: false },
      recentOutboundCount: this.repo.countRecentOutbound(contact.id, 60 * 60 * 1000),
      now: this.nowProvider(),
    });
    const formatted = formatReplyWithDisclosure(action.selectedDraft, settings, "auto_whitelist");
    const nextHits = [...action.policyHits, ...holds, ...scanDraftRisks(formatted.text)];
    const empty = !stripReplyDisclosureTag(formatted.text, settings.replyDisclosureTag);
    if (action.riskLevel !== "L1" || nextHits.length || empty) {
      const riskLevel = action.riskLevel === "L3" || nextHits.some((h) => h.severity === "L3") ? "L3" : "L2";
      const paused = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "pending",
        bufferSendAt: null,
        riskLevel,
        policyHits: nextHits,
        uncertaintyReason: empty ? "缺少回复正文，请人工填写。" : nextHits.map((h) => h.reason).join("；"),
      });
      if (paused) {
        this.repo.createAuditLog({
          eventType: riskLevel === "L3" ? "policy_block" : "policy_review",
          channelId: channel.id,
          actionId: action.id,
          detail: { stage: "auto_send_precheck", codes: nextHits.map((h) => h.code) },
        });
        this.eventBus.emit({ type: "action.updated", payload: paused });
      }
      return;
    }

    if (
      this.repo.hasAmbiguousTarget(
        channel.id,
        contact.displayName,
        contact.disambiguationHint,
        contact.externalId,
      )
    ) {
      const blocked = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L3",
        policyHits: [
          ...action.policyHits,
          {
            code: "AMBIGUOUS_TARGET",
            severity: "L3",
            reason: `发送前校验发现重名联系人「${contact.displayName}」缺少唯一消歧标识，已拦截`,
            matchedText: contact.displayName,
          },
        ],
      });
      this.repo.createAuditLog({
        eventType: "policy_block",
        channelId: channel.id,
        actionId: action.id,
        detail: { code: "AMBIGUOUS_TARGET", stage: "auto_send_precheck" },
      });
      if (blocked) {
        this.eventBus.emit({ type: "action.updated", payload: blocked });
      }
      return;
    }

    const workCitations = action.citations.filter((c) => c.sourceType === "work_progress");
    if (workCitations.length > 0 || WORK_PROGRESS_QUERY_REGEX.test(action.triggerSummary)) {
      const nowPrecheck = this.nowProvider();
      const boardTrustPrecheck = this.repo.buildWorkBoardTrustHeader(nowPrecheck);
      let workBlockCode: "STALE_WORK_STATE" | "WORK_BOARD_DEGRADED" | "ON_DEMAND_WORKSPACE_PROBE" | null = null;
      let workBlockReason = "";

      if (workCitations.length === 0) {
        workBlockCode = "STALE_WORK_STATE";
        workBlockReason = "发送前复检缺少有效工作大盘依据，已取消自动发并转为人工确认";
      } else {
        let allExternalSafe = true;
        for (const cit of workCitations) {
          const item = this.repo.getWorkItemById(cit.sourceId);
          if (!item) {
            workBlockCode = "STALE_WORK_STATE";
            workBlockReason = "发送前复检发现引用的工作项目已删除或失效，已降级为人工确认";
            break;
          }
          const access = this.repo.evaluateContactProjectAccess(contact, channel, item);
          if (!access) {
            workBlockCode = "WORK_BOARD_DEGRADED";
            workBlockReason = `发送前复检发现项目「${item.name}」可见权限已收紧或取消授权，已阻断自动发`;
            break;
          }
          if (access !== "external_safe") {
            allExternalSafe = false;
            const snap = item.currentSnapshot ?? null;
            if (!snap) {
              workBlockCode = "STALE_WORK_STATE";
              workBlockReason = `发送前复检发现项目「${item.name}」快照已失效，已阻断自动发`;
              break;
            }
            if (snap.sourceCoverage === "shallow_probe") {
              workBlockCode = "ON_DEMAND_WORKSPACE_PROBE";
              workBlockReason = `项目「${item.name}」快照来源为按需浅探，禁止自动直发`;
              break;
            }
            const verifiedTs = snap.lastVerifiedAt ?? snap.observedAt;
            const ageMin = (nowPrecheck.getTime() - Date.parse(verifiedTs)) / 60_000;
            if (!Number.isFinite(ageMin) || ageMin > settings.workSoftTtlMinutes) {
              workBlockCode = "STALE_WORK_STATE";
              workBlockReason = `发送前复检发现项目「${item.name}」快照已过期，已阻断自动发`;
              break;
            }
          }
        }
        if (!workBlockCode && !allExternalSafe && boardTrustPrecheck.trustDegraded) {
          workBlockCode = "WORK_BOARD_DEGRADED";
          workBlockReason = "发送前复检发现工作大盘可信度降级，已阻断自动发";
        }
      }

      if (workBlockCode) {
        const downgraded = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
          status: "pending",
          bufferSendAt: null,
          riskLevel: "L2",
          policyHits: [
            ...action.policyHits,
            {
              code: workBlockCode,
              severity: "L2",
              reason: workBlockReason,
            },
          ],
          uncertaintyReason: workBlockReason,
        });
        this.repo.createAuditLog({
          eventType: "policy_review",
          channelId: channel.id,
          actionId: action.id,
          detail: { code: workBlockCode, stage: "auto_send_precheck", reason: workBlockReason },
        });
        if (downgraded) {
          this.eventBus.emit({ type: "action.updated", payload: downgraded });
        }
        return;
      }
    }

    const adapter = this.adapters.resolve(channel);
    if (!adapter) {
      const failed = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "failed",
        bufferSendAt: null,
        uncertaintyReason: `未找到通道 '${channel.id}' 的可用发送适配器`,
      });
      if (failed) {
        this.eventBus.emit({ type: "action.updated", payload: failed });
      }
      return;
    }

    if (isWeComAxBinding(channel.id, contact.externalId) && !formatted.disclosureApplied) {
      const review = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "pending",
        riskLevel: "L2",
        bufferSendAt: null,
        uncertaintyReason: "本机企微回复需要助手代回标识，请在设置中开启标识。",
      });
      if (review) this.eventBus.emit({ type: "action.updated", payload: review });
      return;
    }

    // P0-1: Atomic SQLite claim ('buffering' -> 'sending') + in-flight lock
    if (!this.repo.claimActionForDispatch(action.id, ["buffering"], action.updatedAt)) {
      if (
        isWeComAxBinding(channel.id, contact.externalId) ||
        (action.triggerExternalMsgId && this.repo.hasDispatchClaim(contact.id, action.triggerExternalMsgId))
      ) {
        const stale = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
          status: "expired",
          bufferSendAt: null,
          uncertaintyReason: "来信已变化或已有发送记录，已取消自动回复。",
        });
        if (stale) this.eventBus.emit({ type: "action.updated", payload: stale });
      }
      return;
    }
    const finishDispatch = this.trackDispatch(action.id);

    try {
      const sendRes = await this.sendClaimed(adapter, action, settings, {
        actionId: action.id,
        idempotencyKey: action.id,
        triggerExternalMsgId: action.triggerExternalMsgId,
        channel,
        contact,
        text: formatted.text,
        mode: "auto_whitelist",
      });

      if (!sendRes.ok) {
        if (sendRes.cancelled) return;
        if (sendRes.errorCode === "SEND_OUTCOME_UNKNOWN") {
          this.recordUnknownSend(action);
          return;
        }
        const failed = this.repo.updatePendingAction(action.id, {
          status: "failed",
          bufferSendAt: null,
          uncertaintyReason: sendRes.errorMessage || sendRes.errorCode || "自动发送失败",
        });
        if (sendRes.errorCode !== "AX_ALREADY_ATTEMPTED") {
          this.repo.releaseUnattemptedClaim(action.id);
        }
        this.repo.createAuditLog({
          eventType: sendRes.errorCode === "AMBIGUOUS_TARGET" ? "policy_block" : "bridge_error",
          channelId: channel.id,
          actionId: action.id,
          detail: {
            mode: "auto_whitelist",
            errorCode: sendRes.errorCode,
            errorMessage: sendRes.errorMessage,
          },
        });
        if (failed) {
          this.eventBus.emit({ type: "action.updated", payload: failed });
        }
        return;
      }

      const { outboundMsg, sentAction } = this.repo.transaction(() => {
        const outboundMsg = this.repo.createMessage({
          channelId: channel.id,
          contactId: contact.id,
          externalMsgId: sendRes.externalSentId ?? `auto_out_${randomUUID().slice(0, 12)}`,
          direction: "outbound",
          senderName: "Me (Auto)",
          msgType: "text",
          content: formatted.text,
          rawMeta: {
            actionId: action.id,
            mode: "auto_whitelist",
            disclosureApplied: formatted.disclosureApplied,
          },
          batchId: action.triggerBatchId,
        });

        const sentAction = this.repo.updatePendingAction(action.id, {
          status: "auto_sent",
          bufferSendAt: null,
          finalSentText: formatted.text,
          externalSentId: sendRes.externalSentId,
        });

        this.repo.createAuditLog({
          eventType: "auto_send",
          channelId: channel.id,
          actionId: action.id,
          detail: {
            contactId: contact.id,
            externalSentId: sendRes.externalSentId,
            confidence: action.confidence,
            disclosureApplied: formatted.disclosureApplied,
            disclosureTag: settings.replyDisclosureTag,
          },
        });

        return { outboundMsg, sentAction };
      });
      this.eventBus.emit({ type: "message.created", payload: outboundMsg });
      this.expireParallelDrafts(action);
      if (sentAction) {
        this.eventBus.emit({ type: "action.updated", payload: sentAction });
      }
    } catch (err) {
      if (channel.platform !== "simulator") {
        this.recordUnknownSend(action);
        return;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      const failed = this.repo.updatePendingAction(action.id, {
        status: "failed",
        bufferSendAt: null,
        uncertaintyReason: errorMessage,
      });
      this.repo.createAuditLog({
        eventType: "bridge_error",
        channelId: channel.id,
        actionId: action.id,
        detail: { mode: "auto_whitelist", errorCode: "DISPATCH_EXCEPTION", errorMessage },
      });
      if (failed) {
        this.eventBus.emit({ type: "action.updated", payload: failed });
      }
    } finally {
      finishDispatch();
    }
  }

  // Keep the initial one-shot API compatible. A changed native draft, held
  // command or stopped countdown requires a fresh, versioned decision.
  checkApprovalVersion(action: PendingAction, expectedUpdatedAt?: string): boolean {
    const versioned = (hasPrewriteHold(action) || action.updatedAt !== action.createdAt) &&
      isWeComAxBinding(action.channelId, this.repo.getContactById(action.contactId)?.externalId ?? "");
    if ((versioned || expectedUpdatedAt !== undefined) && expectedUpdatedAt !== action.updatedAt) {
      throw new HttpStatusError(409, "待办已变化，请刷新后重新核对。", "ACTION_STALE");
    }
    return versioned;
  }

  async approveAction(actionId: string, req: ApproveActionRequest): Promise<ApproveActionResult> {
    if (this.closing) throw new HttpStatusError(503, "服务正在关闭，请稍后核对待办。");
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    const versioned = this.checkApprovalVersion(action, req.expectedUpdatedAt);
    if (
      this.activeDispatches.has(actionId) ||
      action.status === "sending" ||
      (action.status !== "pending" && action.status !== "buffering")
    ) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' cannot be approved in status '${action.status}'`,
      );
    }

    // SEC-501: High-risk L3 actions require explicit human secondary confirmation
    if (action.riskLevel === "L3" && req.l3Confirmed !== true) {
      throw new HttpStatusError(
        400,
        "高危 L3 待办禁止直接发送，请前往完整工作台勾选二次确认 (l3Confirmed: true) 后再发",
        "L3_CONFIRMATION_REQUIRED",
      );
    }

    // The owner may have changed the draft since it was classified. Check
    // the exact final text (including the configured disclosure) before any
    // claim, and stop the original timer even when the edit is rejected.
    const settings = this.repo.getSettings();
    const formatted = formatReplyWithDisclosure(req.finalText, settings, "human_approved");
    if (!stripReplyDisclosureTag(formatted.text, settings.replyDisclosureTag)) {
      if (action.status === "buffering") await this.cancelBuffer(action.id);
      throw new HttpStatusError(400, "请填写回复正文。", "EMPTY_REPLY");
    }
    const risks = scanDraftRisks(formatted.text);
    if (risks.length && req.l3Confirmed !== true) {
      this.clearBufferTimer(action.id);
      const updated = this.repo.updatePendingActionIfStatus(action.id, ["pending", "buffering"], {
        riskLevel: "L3",
        status: "pending",
        bufferSendAt: null,
        selectedDraft: stripReplyDisclosureTag(formatted.text, settings.replyDisclosureTag),
        policyHits: [...action.policyHits, ...risks],
        uncertaintyReason: risks.map((h) => h.reason).join("；"),
      }, action.updatedAt);
      if (!updated) throw new HttpStatusError(409, "待办已变化，请刷新后重新核对。");
      this.repo.createAuditLog({
        eventType: "policy_block",
        channelId: action.channelId,
        actionId: action.id,
        detail: { stage: "approve_precheck", codes: risks.map((h) => h.code) },
      });
      this.eventBus.emit({ type: "action.updated", payload: updated });
      throw new HttpStatusError(
        400,
        "编辑后的回复涉及高风险内容，请核对后在工作台二次确认。",
        risks.some((h) => h.code === "WORKSPACE_LEAK_RISK") ? "WORKSPACE_LEAK_RISK" : "L3_CONFIRMATION_REQUIRED",
      );
    }

    const channel = this.repo.getChannelById(action.channelId);
    const contact = this.repo.getContactById(action.contactId);
    if (!channel || !contact) {
      throw new HttpStatusError(404, "Channel or contact associated with action not found");
    }

    // P0-3: Re-check ambiguous target BEFORE claiming or dispatching!
    if (
      this.repo.hasAmbiguousTarget(
        channel.id,
        contact.displayName,
        contact.disambiguationHint,
        contact.externalId,
      )
    ) {
      this.clearBufferTimer(action.id);
      const nextHits = action.policyHits.some((h) => h.code === "AMBIGUOUS_TARGET")
        ? action.policyHits
        : [
            ...action.policyHits,
            {
              code: "AMBIGUOUS_TARGET" as const,
              severity: "L3" as const,
              reason: `审批发送前校验发现同通道存在重名联系人「${contact.displayName}」且缺少唯一消歧标识，已拦截防错发`,
              matchedText: contact.displayName,
            },
          ];

      const errMsg = `同通道存在重名联系人「${contact.displayName}」且缺少唯一消歧标识，已拒绝发送`;
      const failed = this.repo.updatePendingAction(action.id, {
        riskLevel: "L3",
        status: "failed",
        bufferSendAt: null,
        policyHits: nextHits,
        uncertaintyReason: errMsg,
      })!;

      this.repo.createAuditLog({
        eventType: "policy_block",
        channelId: channel.id,
        actionId: action.id,
        detail: {
          code: "AMBIGUOUS_TARGET",
          stage: "approve_precheck",
          contactId: contact.id,
          displayName: contact.displayName,
        },
      });

      this.eventBus.emit({ type: "action.updated", payload: failed });
      return {
        ok: false,
        action: failed,
        errorCode: "AMBIGUOUS_TARGET",
        errorMessage: errMsg,
      };
    }

    const adapter = this.adapters.resolve(channel);
    if (!adapter) {
      if (action.status === "buffering") await this.cancelBuffer(action.id);
      throw new HttpStatusError(500, `No adapter registered for channel '${channel.id}'`);
    }

    if (isWeComAxBinding(channel.id, contact.externalId) && !formatted.disclosureApplied) {
      if (action.status === "buffering") await this.cancelBuffer(action.id);
      throw new HttpStatusError(
        409,
        "本机企微回复需要助手代回标识，请开启标识并应用到全部回复。",
        "AX_DISCLOSURE_REQUIRED",
      );
    }

    this.clearBufferTimer(action.id);

    // Commit the reviewed text with the claim. Even a crash before the receipt
    // must leave the actual edit for verification, without recording success.
    const cleanHumanFinalText = stripReplyDisclosureTag(formatted.text, settings.replyDisclosureTag);
    if (!this.repo.claimActionForDispatch(action.id, ["pending", "buffering"], action.updatedAt, cleanHumanFinalText)) {
      if (isWeComAxBinding(channel.id, contact.externalId)) {
        throw new HttpStatusError(
          409,
          "来信已变化或已有发送记录，请查看企微原会话。",
          "AX_TRIGGER_STALE",
        );
      }
      throw new HttpStatusError(
        409,
        "待办已变化，或这条来信已有发送记录。请先核对原会话。",
        "ACTION_STALE",
      );
    }
    const finishDispatch = this.trackDispatch(action.id);

    try {
      const sendRes = await this.sendClaimed(adapter, action, settings, {
        actionId: action.id,
        idempotencyKey: versioned ? action.id + ":" + action.updatedAt : action.id,
        triggerExternalMsgId: action.triggerExternalMsgId,
        channel,
        contact,
        text: formatted.text,
        mode: "human_approved",
      });

      if (!sendRes.ok) {
        if (sendRes.cancelled) {
          return { ok: false, action: sendRes.cancelled, errorCode: sendRes.errorCode, errorMessage: sendRes.errorMessage };
        }
        if (sendRes.errorCode === "SEND_OUTCOME_UNKNOWN") return this.recordUnknownSend(action);
        const nextHits = [...action.policyHits];
        if (
          sendRes.errorCode === "AMBIGUOUS_TARGET" &&
          !nextHits.some((h) => h.code === "AMBIGUOUS_TARGET")
        ) {
          nextHits.push({
            code: "AMBIGUOUS_TARGET",
            severity: "L3",
            reason: sendRes.errorMessage || "外部桥接端检测到重名冲突，拒绝盲发",
            matchedText: contact.displayName,
          });
        }

        const failed = this.repo.updatePendingAction(action.id, {
          status: "failed",
          bufferSendAt: null,
          riskLevel: sendRes.errorCode === "AMBIGUOUS_TARGET" ? "L3" : action.riskLevel,
          policyHits: nextHits,
          uncertaintyReason: sendRes.errorMessage || sendRes.errorCode || "发送失败",
        })!;

        if (sendRes.errorCode !== "AX_ALREADY_ATTEMPTED") {
          this.repo.releaseUnattemptedClaim(action.id);
        }
        this.repo.createAuditLog({
          eventType: sendRes.errorCode === "AMBIGUOUS_TARGET" ? "policy_block" : "bridge_error",
          channelId: channel.id,
          actionId: action.id,
          detail: {
            mode: "human_approved",
            contactId: contact.id,
            errorCode: sendRes.errorCode,
            errorMessage: sendRes.errorMessage,
          },
        });

        this.eventBus.emit({ type: "action.updated", payload: failed });
        return {
          ok: false,
          action: failed,
          errorCode: sendRes.errorCode,
          errorMessage: sendRes.errorMessage,
        };
      }

      // FR-07.1: Capture AI original draft vs human final text diff into style_feedback
      const aiOriginalDraft = action.draftCandidates[0] ?? action.selectedDraft;
      const editDistanceRatio = computeEditDistanceRatio(aiOriginalDraft, cleanHumanFinalText);
      const polishTag =
        req.polishTag?.trim() || (editDistanceRatio > 0 ? "manual_edit" : "accepted");

      // P1-07: Record work-item provenance on style_feedback so work-derived replies never leak across contacts
      const citedWorkItemIds = Array.from(
        new Set(
          action.citations
            .filter((c) => c.sourceType === "work_progress")
            .map((c) => c.sourceId)
            .filter(Boolean),
        ),
      );

      const { outboundMessage, approved } = this.repo.transaction(() => {
        // Write outbound message to history + FTS5 + embedding
        const outboundMessage = this.repo.createMessage({
          channelId: channel.id,
          contactId: contact.id,
          externalMsgId: sendRes.externalSentId ?? `out_${randomUUID().slice(0, 12)}`,
          direction: "outbound",
          senderName: "Me",
          msgType: "text",
          content: formatted.text,
          rawMeta: {
            actionId: action.id,
            mode: "human_approved",
            disclosureApplied: formatted.disclosureApplied,
          },
          batchId: action.triggerBatchId,
        });

        // Update pending action to approved
        const approved = this.repo.updatePendingAction(action.id, {
          status: "approved",
          bufferSendAt: null,
          ...(isWeComAxBinding(channel.id, contact.externalId) &&
            [...axApprovalHolds.values()].some((h) => h.message === action.uncertaintyReason) &&
            { uncertaintyReason: "" }),
          selectedDraft: cleanHumanFinalText,
          finalSentText: formatted.text,
          externalSentId: sendRes.externalSentId,
        })!;

        this.repo.createAuditLog({
          eventType: "human_approve",
          channelId: channel.id,
          actionId: action.id,
          detail: {
            contactId: contact.id,
            externalSentId: sendRes.externalSentId,
            editDistanceRatio,
            polishTag,
            disclosureApplied: formatted.disclosureApplied,
            disclosureTag: settings.replyDisclosureTag,
          },
        });

        return { outboundMessage, approved };
      });
      this.eventBus.emit({ type: "message.created", payload: outboundMessage });
      this.expireParallelDrafts(action);
      let feedback: StyleFeedback | undefined;
      try {
        feedback = this.repo.createStyleFeedback({
          actionId: action.id,
          contactId: contact.id,
          relationTag: contact.relationTag,
          incomingText: action.triggerSummary,
          aiOriginalDraft,
          humanFinalText: cleanHumanFinalText,
          polishTag,
          userInstruction: req.userInstruction?.trim() ?? "",
          editDistanceRatio,
          workItemIds: citedWorkItemIds,
        });
      } catch {
        // The verified receipt and outbound are already committed. A failure
        // saving an optional learning sample never invalidates that outcome.
        feedback = undefined;
      }
      this.eventBus.emit({ type: "action.updated", payload: approved });

      return {
        ok: true,
        action: approved,
        outboundMessage,
        feedback,
      };
    } catch (err) {
      if (channel.platform !== "simulator") return this.recordUnknownSend(action);
      const errorMessage = err instanceof Error ? err.message : String(err);
      const failed = this.repo.updatePendingAction(action.id, {
        status: "failed",
        bufferSendAt: null,
        uncertaintyReason: errorMessage,
      })!;
      this.repo.createAuditLog({
        eventType: "bridge_error",
        channelId: channel.id,
        actionId: action.id,
        detail: {
          mode: "human_approved",
          contactId: contact.id,
          errorCode: "DISPATCH_EXCEPTION",
          errorMessage,
        },
      });
      this.eventBus.emit({ type: "action.updated", payload: failed });
      return {
        ok: false,
        action: failed,
        errorCode: "DISPATCH_EXCEPTION",
        errorMessage,
      };
    } finally {
      finishDispatch();
    }
  }

  async cancelBuffer(actionId: string): Promise<PendingAction> {
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    if (this.activeDispatches.has(actionId) || action.status !== "buffering") {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' is not buffering (current status: '${action.status}')`,
      );
    }

    this.clearBufferTimer(action.id);
    // P1-5 & Codex P1-4: Atomic CAS ('buffering' -> 'pending') + L1 -> L2 downgrade
    const updated = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
      status: "pending",
      riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
      bufferSendAt: null,
      uncertaintyReason: action.uncertaintyReason
        ? `${action.uncertaintyReason}；机主已撤回缓冲改为人工确认`
        : "机主在缓冲倒计时内撤回，已转为人工确认",
    });
    if (!updated) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' is no longer buffering and cannot be cancelled`,
      );
    }

    this.repo.createAuditLog({
      eventType: "buffer_cancelled",
      channelId: action.channelId,
      actionId: action.id,
      detail: { contactId: action.contactId },
    });

    this.eventBus.emit({ type: "action.updated", payload: updated });
    return updated;
  }

  async rejectAction(actionId: string, reason?: string): Promise<PendingAction> {
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    // P0-1 & P1-4: Reject concurrent/terminal reject calls with 409
    if (
      this.activeDispatches.has(actionId) ||
      action.status === "sending" ||
      TERMINAL_ACTION_STATUSES.has(action.status)
    ) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' cannot be rejected in status '${action.status}'`,
      );
    }

    this.clearBufferTimer(action.id);
    // Codex P1-4: Atomic CAS so concurrent dispatch/reject cannot overwrite terminal states
    const updated = this.repo.updatePendingActionIfStatus(action.id, ["pending", "buffering"], {
      status: "rejected",
      bufferSendAt: null,
      uncertaintyReason: reason?.trim() || action.uncertaintyReason,
    });
    if (!updated) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' is already dispatching or in a terminal state`,
      );
    }

    this.repo.createAuditLog({
      eventType: "action_rejected",
      channelId: action.channelId,
      actionId: action.id,
      detail: { reason: reason ?? "" },
    });

    this.eventBus.emit({ type: "action.updated", payload: updated });
    return updated;
  }

  async polishAction(
    actionId: string,
    req: PolishRequest,
  ): Promise<PolishDraftOutput & { action: PendingAction }> {
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    // P0-1 & P1-4: Reject polish on sending or terminal statuses with 409
    this.checkApprovalVersion(action, req.expectedUpdatedAt);
    if (
      this.activeDispatches.has(actionId) ||
      action.status === "sending" ||
      TERMINAL_ACTION_STATUSES.has(action.status)
    ) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' cannot be polished in status '${action.status}'`,
      );
    }

    const contact = this.repo.getContactById(action.contactId);
    const channel = this.repo.getChannelById(action.channelId);
    if (!contact || !channel) {
      throw new HttpStatusError(404, "Contact or channel not found for action");
    }

    // P0-4: Enforce allowedDomains in polishAction as well
    const resolved = this.repo.resolveLlmProfileForDomain(
      channel.llmProfileId,
      channel.privacyDomain,
    );
    if (resolved.fellBack) {
      this.repo.createAuditLog({
        eventType: "llm_domain_fallback",
        channelId: channel.id,
        actionId: action.id,
        detail: {
          stage: "polishAction",
          requestedProfileId: resolved.requestedProfileId,
          resolvedProfileId: resolved.profile.id,
          privacyDomain: channel.privacyDomain,
          reason: "Profile missing or disallows channel privacy domain; falling back to domain-safe mock",
        },
      });
    }

    // P0-07: Cancel any active L1 buffer timer immediately BEFORE polishing so edited drafts never auto-send unchecked
    let version = action.updatedAt;
    if (action.status === "buffering") {
      this.clearBufferTimer(action.id);
      const cancelled = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "pending",
        bufferSendAt: null,
        riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
      }, action.updatedAt);
      if (!cancelled) {
        throw new HttpStatusError(
          409,
          `Action '${actionId}' changed state before polishing could begin`,
        );
      }
      version = cancelled.updatedAt;
      this.eventBus.emit({ type: "action.updated", payload: cancelled });
    }

    const result = await this.polisher({
      currentText: req.currentText,
      preset: req.preset,
      instruction: req.instruction,
      contact,
      citations: action.citations,
      profile: resolved.profile,
    });

    // Codex P1-4 & P0-07: Revalidate polished text against leak safeguards and enforce pending status
    if (this.activeDispatches.has(action.id)) {
      throw new HttpStatusError(409, `Action '${actionId}' is currently being dispatched`);
    }
    const risks = scanDraftRisks(result.polishedText);
    const updated = this.repo.updatePendingActionIfStatus(action.id, ["pending"], {
      selectedDraft: result.polishedText,
      status: "pending",
      bufferSendAt: null,
      riskLevel: risks.length > 0 || action.riskLevel === "L3" ? "L3" : "L2",
      policyHits: [
        ...action.policyHits,
        ...risks.filter((risk) => !action.policyHits.some((hit) => hit.code === risk.code)),
      ],
    }, version);
    if (!updated) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' changed state while polishing and cannot be updated`,
      );
    }

    this.repo.createAuditLog({
      eventType: "draft_polished",
      channelId: action.channelId,
      actionId: action.id,
      detail: {
        preset: result.presetUsed,
        instruction: req.instruction ?? "",
      },
    });

    this.eventBus.emit({ type: "action.updated", payload: updated });

    return {
      ...result,
      action: updated,
    };
  }

  private resolveQuickDraftContext(
    input: {
      contactId?: string;
      contactName?: string;
      privacyDomain: PrivacyDomain;
      chatType?: ChatType;
      relationTag: Contact["relationTag"];
      tonePreset: Contact["tonePreset"];
      customInstructions: string;
      llmProfileId?: string;
    },
    now: Date,
  ) {
    const settings = this.repo.getSettings();
    const nowIso = now.toISOString();

    if (input.contactId) {
      const realContact = this.repo.getContactById(input.contactId);
      if (!realContact) {
        throw new HttpStatusError(404, `Contact '${input.contactId}' not found`);
      }
      const realChannel = this.repo.getChannelById(realContact.channelId);
      if (!realChannel) {
        throw new HttpStatusError(404, `Channel '${realContact.channelId}' not found`);
      }
      const resolvedDomain = realChannel.privacyDomain;
      const requestedProfileId = input.llmProfileId ?? realChannel.llmProfileId;
      const resolvedProfile = this.repo.resolveLlmProfileForDomain(
        requestedProfileId,
        resolvedDomain,
      );
      const extraInstruction = input.customInstructions.trim();
      const contactForDraft: Contact = extraInstruction
        ? {
            ...realContact,
            customInstructions: [realContact.customInstructions.trim(), extraInstruction]
              .filter(Boolean)
              .join("\n"),
          }
        : realContact;

      return {
        settings,
        contact: contactForDraft,
        channel: realChannel,
        resolvedDomain,
        profile: resolvedProfile.profile,
        dataProvider: this.repo.forDraft(realContact, realChannel),
      };
    }

    const resolvedDomain = input.privacyDomain;
    let preferredProfileId = input.llmProfileId?.trim() || "";
    if (!preferredProfileId) {
      const channelsInDomain = this.repo
        .listChannels()
        .filter((ch) => ch.privacyDomain === resolvedDomain);
      for (const ch of channelsInDomain) {
        const bound = settings.llmProfiles.find(
          (p) =>
            p.id === ch.llmProfileId &&
            p.provider !== "mock" &&
            p.allowedDomains.includes(resolvedDomain),
        );
        if (bound) {
          preferredProfileId = bound.id;
          break;
        }
      }
    }
    // The built-in provider list includes unconfigured examples. A temporary
    // contact must not trigger a request to a model nobody has selected.
    if (!preferredProfileId) preferredProfileId = "default";

    const resolvedProfile = this.repo.resolveLlmProfileForDomain(
      preferredProfileId,
      resolvedDomain,
    );

    const syntheticChannel: Channel = {
      id: `quick-draft-${resolvedDomain}`,
      platform: "simulator",
      adapterType: "builtin",
      displayName: "快捷拟稿",
      status: "online",
      privacyDomain: resolvedDomain,
      llmProfileId: resolvedProfile.profile.id,
      defaultMode: "draft",
      config: {},
      lastHeartbeat: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const syntheticContact: Contact = {
      id: `quick_contact_${randomUUID().slice(0, 8)}`,
      channelId: syntheticChannel.id,
      externalId: `quick_ext_${randomUUID().slice(0, 8)}`,
      chatType: input.chatType ?? "direct",
      displayName: input.contactName?.trim() || "临时联系人",
      disambiguationHint: "",
      relationTag: input.relationTag,
      replyMode: "draft",
      tonePreset: input.tonePreset,
      customInstructions: input.customInstructions.trim(),
      autoWhitelist: false,
      allowedProjectIds: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return {
      settings,
      contact: syntheticContact,
      channel: syntheticChannel,
      resolvedDomain,
      profile: resolvedProfile.profile,
      dataProvider: this.repo.forEphemeralQuickDraft(syntheticContact, syntheticChannel),
    };
  }

  /**
   * Stateless Quick-Draft generation: runs full RAG/Agent drafter & PolicyGate
   * with strict privacy-domain isolation, without persisting contacts, messages,
   * pending actions, or triggering outbound sends / SSE events.
   */
  async quickDraft(req: QuickDraftRequest): Promise<QuickDraftResponse> {
    const now = this.nowProvider();
    const nowIso = now.toISOString();
    const ctx = this.resolveQuickDraftContext(req, now);

    const syntheticMsg: Message = {
      id: `quick_msg_${randomUUID().slice(0, 8)}`,
      channelId: ctx.channel.id,
      contactId: ctx.contact.id,
      externalMsgId: `quick_extmsg_${randomUUID().slice(0, 8)}`,
      direction: "inbound",
      senderName: ctx.contact.displayName,
      msgType: "text",
      content: req.incomingText,
      rawMeta: { source: "quick_draft" },
      batchId: null,
      createdAt: nowIso,
      ingestedAt: nowIso,
    };

    const draft = await this.drafter({
      channel: ctx.channel,
      contact: ctx.contact,
      incomingMessages: [syntheticMsg],
      combinedText: req.incomingText,
      profile: ctx.profile,
      dataProvider: ctx.dataProvider,
      maxTurns: MAX_AGENT_TURNS,
    });

    const boardTrust = this.repo.buildWorkBoardTrustHeader(now);
    const decision = evaluatePolicyGate({
      messages: [syntheticMsg],
      combinedText: req.incomingText,
      contact: ctx.contact,
      channel: ctx.channel,
      draft,
      settings: ctx.settings,
      isAmbiguousTarget: false,
      recentOutboundCount: 0,
      boardTrust,
      now,
    });

    const filteredHits = decision.policyHits.filter(
      (hit) => !QUICK_DRAFT_AUTO_SEND_ONLY_CODES.has(hit.code),
    );
    const hasL3 = filteredHits.some((h) => h.severity === "L3");
    const hasRemainingL2 = filteredHits.some((h) => h.severity === "L2");
    const riskLevel: RiskLevel = hasL3 ? "L3" : hasRemainingL2 ? "L2" : "L1";

    const uncertaintyParts: string[] = [];
    if (draft.uncertaintyReason.trim()) {
      uncertaintyParts.push(draft.uncertaintyReason.trim());
    }
    for (const hit of filteredHits) {
      if (hit.severity === "L3" || hit.code === "MAX_TURNS_REACHED" || uncertaintyParts.length === 0) {
        if (!uncertaintyParts.includes(hit.reason)) {
          uncertaintyParts.push(hit.reason);
        }
      }
    }

    const draftCandidates =
      draft.draftCandidates.length > 0
        ? draft.draftCandidates
        : ["收到，我确认一下具体情况后尽快回复你。"];

    return {
      executionPath: draft.executionPath,
      toolTrace: draft.toolTrace,
      riskLevel,
      confidence: draft.confidence,
      uncertaintyReason: uncertaintyParts.join("；"),
      policyHits: filteredHits,
      citations: draft.citations,
      draftCandidates,
      resolvedDomain: ctx.resolvedDomain,
      resolvedProfileId: ctx.profile.id,
      resolvedProfileName: ctx.profile.name,
      disclosure: {
        enabled:
          ctx.settings.replyDisclosureEnabled &&
          ctx.settings.replyDisclosureMode !== "auto_only",
        tag: ctx.settings.replyDisclosureTag,
        position: ctx.settings.replyDisclosurePosition,
      },
    };
  }

  /**
   * Stateless Quick-Draft polisher with post-polish redline & workspace leak scanning.
   * Client-supplied citations are intentionally NOT forwarded into unfenced prompt sections.
   */
  async quickPolish(req: QuickDraftPolishRequest): Promise<QuickDraftPolishResponse> {
    const now = this.nowProvider();
    const ctx = this.resolveQuickDraftContext(req, now);

    const result = await this.polisher({
      currentText: req.currentText,
      preset: req.preset,
      instruction: req.instruction,
      contact: ctx.contact,
      citations: [],
      profile: ctx.profile,
    });

    const leakWarning = scanQuickPolishRedlines(result.polishedText);

    return {
      polishedText: result.polishedText,
      presetUsed: result.presetUsed,
      note: result.note,
      leakWarning,
    };
  }

  setKillSwitch(
    enabled: boolean,
    reason?: string,
  ): { enabled: boolean; cancelledBufferingCount: number } {
    this.repo.updateSettings({ globalKillSwitch: enabled });
    let cancelledBufferingCount = 0;

    if (enabled) {
      this.killGeneration += 1;
      const bufferingActions = this.repo.listBufferingActions();
      for (const act of bufferingActions) {
        if (this.activeDispatches.has(act.id)) {
          continue;
        }
        this.clearBufferTimer(act.id);
        const nextHits = act.policyHits.some((h) => h.code === "GLOBAL_KILL_SWITCH")
          ? act.policyHits
          : [
              ...act.policyHits,
              {
                code: "GLOBAL_KILL_SWITCH" as const,
                severity: "L2" as const,
                reason: "全局一键熔断开关触发，已立即撤回缓冲任务",
              },
            ];
        const updated = this.repo.updatePendingActionIfStatus(act.id, ["buffering"], {
          status: "pending",
          riskLevel: act.riskLevel === "L3" ? "L3" : "L2",
          bufferSendAt: null,
          policyHits: nextHits,
          uncertaintyReason: "全局熔断开关已开启，缓冲自动发已撤回为人工确认",
        });
        if (updated) {
          cancelledBufferingCount += 1;
          this.eventBus.emit({ type: "action.updated", payload: updated });
        }
      }
    }

    this.repo.createAuditLog({
      eventType: "kill_switch",
      detail: {
        enabled,
        reason: reason ?? "",
        cancelledBufferingCount,
      },
    });

    this.eventBus.emit({
      type: "kill_switch.updated",
      payload: { enabled, cancelledBufferingCount },
    });

    return { enabled, cancelledBufferingCount };
  }

  async flushPendingBatches(): Promise<void> {
    await this.debounceAggregator.flushAll();
    await this.waitForIdle();
  }

  async waitForIdle(): Promise<void> {
    await this.debounceAggregator.waitForInflight();
    while (this.contactBatchChains.size > 0) {
      await Promise.all(Array.from(this.contactBatchChains.values()));
    }
  }

  startWorkReconcileScheduler(): void {
    this.stopWorkReconcileScheduler();
    const tick = async () => {
      if (this.closing || this.workScanInFlight) return;
      const settings = this.repo.getSettings();
      if (!settings.workScanEnabled) return;
      const now = this.nowProvider();
      if (
        settings.quietHoursEnabled &&
        isWithinQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd)
      ) {
        return;
      }
      // P1-10: Check full-board reconcile interval so single-item scans never postpone scheduled scans
      const lastFullRun = this.repo.getLatestWorkReconcileRun("full");
      if (lastFullRun) {
        const ageMin = (now.getTime() - Date.parse(lastFullRun.finishedAt)) / 60_000;
        if (Number.isFinite(ageMin) && ageMin < settings.workScanIntervalMinutes) {
          return;
        }
      }
      this.workScanInFlight = true;
      const scanPromise = (async () => {
        try {
          if (this.closing) return;
          const run = await reconcileWorkDashboard(this.repo, { now });
          if (!this.closing && (run.changedItems > 0 || run.driftsOpen > 0)) {
            this.eventBus.emit({
              type: "work.updated",
              payload: { reason: "scheduled_reconcile", ts: run.finishedAt },
            });
          }
        } catch {
          // Non-fatal background reconcile error
        } finally {
          this.workScanInFlight = false;
          this.activeWorkScanPromise = null;
        }
      })();
      this.activeWorkScanPromise = scanPromise;
      await scanPromise;
    };
    this.workScanTimer = setInterval(() => {
      void tick();
    }, 60_000);
    this.workScanTimer.unref?.();
  }

  stopWorkReconcileScheduler(): void {
    if (this.workScanTimer) {
      clearInterval(this.workScanTimer);
      this.workScanTimer = null;
    }
  }

  /**
   * P0-08 & P1-12: Atomically claims refresh, cancels any L1 buffer timer before awaiting,
   * reloads the original triggering batch, preserves unresolved L3 hard blocks, and commits via version-checked CAS.
   */
  async refreshWorkForAction(actionId: string): Promise<{
    action: PendingAction;
    reconciled: boolean;
  }> {
    if (this.activeDispatches.has(actionId) || this.refreshingActionIds.has(actionId)) {
      throw new HttpStatusError(
        409,
        `PendingAction '${actionId}' is currently being dispatched or refreshed`,
      );
    }

    const existing = this.repo.getPendingActionById(actionId, true);
    if (!existing) {
      throw new HttpStatusError(404, `PendingAction '${actionId}' not found`);
    }
    if (existing.status !== "pending" && existing.status !== "buffering") {
      throw new HttpStatusError(409, `PendingAction '${actionId}' is already '${existing.status}'`);
    }

    const channel = this.repo.getChannelById(existing.channelId);
    const contact = this.repo.getContactById(existing.contactId);
    if (!channel || !contact) {
      throw new HttpStatusError(404, "Associated channel or contact not found");
    }

    // Cancel buffer timer and atomically park in 'pending' BEFORE any async await
    this.clearBufferTimer(actionId);
    const claimed = this.repo.updatePendingActionIfStatus(actionId, ["pending", "buffering"], {
      status: "pending",
      bufferSendAt: null,
      riskLevel: existing.riskLevel === "L3" ? "L3" : "L2",
    });
    if (!claimed) {
      throw new HttpStatusError(
        409,
        `PendingAction '${actionId}' changed state before refresh could claim it`,
      );
    }
    const claimedUpdatedAt = claimed.updatedAt;
    this.refreshingActionIds.add(actionId);

    try {
      // Strictly filter authorized items via centralized ACL
      const authorizedItems = this.repo
        .listWorkItems({ privacyDomain: channel.privacyDomain, activeOnly: true })
        .filter((w) => {
          const access = this.repo.evaluateContactProjectAccess(contact, channel, w);
          return access === "team_internal" || access === "cross_dept_summary";
        });

      for (const item of authorizedItems.slice(0, 3)) {
        await reconcileWorkDashboard(this.repo, {
          workItemId: item.id,
          force: true,
          now: this.nowProvider(),
        });
      }

      const settings = this.repo.getSettings();
      const resolvedProfile = this.repo.resolveLlmProfileForDomain(
        channel.llmProfileId,
        channel.privacyDomain,
      );

      // P1-12: Reload the ORIGINAL triggering batch by ID so unsupported-media/injection blocks are never dropped!
      const batchMsgs = claimed.triggerBatchId
        ? this.repo.getMessagesByBatchId(claimed.triggerBatchId)
        : [];
      const incomingMsgs = batchMsgs.length > 0 ? batchMsgs : (claimed.recentMessages?.slice(-3) ?? []);

      const draft = await this.drafter({
        channel,
        contact,
        incomingMessages: incomingMsgs,
        combinedText: claimed.triggerSummary,
        profile: resolvedProfile.profile,
        dataProvider: this.repo.forDraft(contact, channel),
        maxTurns: MAX_AGENT_TURNS,
        probedWorkItemIds: new Set(authorizedItems.map((i) => i.id)),
      });

      const isAmbiguousTarget = this.repo.hasAmbiguousTarget(
        channel.id,
        contact.displayName,
        contact.disambiguationHint,
        contact.externalId,
      );
      const recentOutboundCount = this.repo.countRecentOutbound(contact.id, 60 * 60 * 1000);
      const now = this.nowProvider();
      const decision = evaluatePolicyGate({
        messages: incomingMsgs,
        combinedText: claimed.triggerSummary,
        contact,
        channel,
        draft,
        settings,
        isAmbiguousTarget,
        recentOutboundCount,
        probedWorkItemIds: new Set(authorizedItems.map((i) => i.id)),
        boardTrust: this.repo.buildWorkBoardTrustHeader(now),
        now,
      });

      // A work refresh cannot erase an unresolved L3 block or make an
      // already reserved AX key available again.
      const preservedHits = claimed.policyHits.filter(
        (h) => (h.severity === "L3" || h.code === AX_PREWRITE_HOLD.code) &&
          !decision.policyHits.some((nh) => nh.code === h.code),
      );
      const mergedPolicyHits = [...preservedHits, ...decision.policyHits];
      const mergedRiskLevel =
        decision.riskLevel === "L3" || preservedHits.some((hit) => hit.severity === "L3") ||
        (hasPrewriteHold(claimed) && claimed.riskLevel === "L3") ? "L3" : "L2";

      if (this.activeDispatches.has(actionId)) {
        throw new HttpStatusError(
          409,
          `PendingAction '${actionId}' entered dispatch while refreshing`,
        );
      }

      const candidates =
        draft.draftCandidates.length > 0 ? draft.draftCandidates : claimed.draftCandidates;
      const updated = this.repo.updatePendingActionIfStatus(
        actionId,
        ["pending"],
        {
          executionPath: draft.executionPath,
          toolTrace: draft.toolTrace,
          riskLevel: mergedRiskLevel,
          status: "pending",
          bufferSendAt: null,
          confidence: draft.confidence,
          uncertaintyReason: decision.uncertaintyReason || claimed.uncertaintyReason,
          policyHits: mergedPolicyHits,
          citations: draft.citations,
          draftCandidates: candidates,
          selectedDraft: candidates[0],
        },
        claimedUpdatedAt,
      );
      if (!updated) {
        throw new HttpStatusError(
          409,
          `PendingAction '${actionId}' was modified concurrently during refresh`,
        );
      }

      this.eventBus.emit({
        type: "work.updated",
        payload: { reason: "action_manual_refresh", ts: new Date().toISOString() },
      });
      this.eventBus.emit({ type: "action.updated", payload: updated });
      return { action: updated, reconciled: authorizedItems.length > 0 };
    } finally {
      this.refreshingActionIds.delete(actionId);
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    this.stopWorkReconcileScheduler();
    for (const timer of this.bufferTimers.values()) {
      clearTimeout(timer);
    }
    this.bufferTimers.clear();
    await this.debounceAggregator.flushAll();
    await this.debounceAggregator.clearAll();
    await Promise.all(this.activeDispatches.values());
    while (this.contactBatchChains.size > 0) {
      await Promise.all(Array.from(this.contactBatchChains.values()));
    }
    if (this.activeWorkScanPromise) {
      await this.activeWorkScanPromise;
    }
    for (const timer of this.bufferTimers.values()) {
      clearTimeout(timer);
    }
    this.bufferTimers.clear();
  }
}
