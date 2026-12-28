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
  formatReplyWithDisclosure,
  stripReplyDisclosureTag,
  type ActionStatus,
  type ApproveActionRequest,
  type ChatType,
  type Contact,
  type Message,
  type MsgType,
  type OutboundSyncRequest,
  type PendingAction,
  type PolishRequest,
  type StyleFeedback,
  type SystemSettings,
} from "@echo-relay/shared";
import type { ChannelAdapterRegistry } from "../adapters/base.js";
import type { EchoRelayRepository } from "../db/repository.js";
import { DebounceAggregator, type DebouncedBatch } from "./debounce.js";
import { computeEditDistanceRatio } from "./diff.js";
import type { EventBus } from "./event-bus.js";
import { evaluatePolicyGate, isWithinQuietHours, WORK_PROGRESS_QUERY_REGEX } from "./policy-gate.js";
import {
  detectSensitiveWorkspaceLeak,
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

/**
 * FR-40: Group chat anti-interruption triage.
 * Determines whether an inbound group message warrants generating a draft reply
 * or should be silently archived for future RAG retrieval only.
 */
export async function shouldTriggerGroupReply(
  message: Message,
  contact: Contact,
  settings: SystemSettings,
  repo: EchoRelayRepository,
): Promise<boolean> {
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
      const recent = await repo.getRecentThread(contact.id, channel.privacyDomain, 6);
      const msgTs = Date.parse(message.createdAt);
      const hasRecentOwnerOutbound = recent.some((m) => {
        if (m.id === message.id || m.direction !== "outbound") return false;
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

export class EchoRelayOrchestrator {
  private readonly debounceAggregator: DebounceAggregator;
  private readonly bufferTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly batchTestOptions = new Map<string, DraftReplyInput["testOptions"]>();
  private readonly awaitedBatchIds = new Set<string>();
  private readonly lastBatchAction = new Map<string, PendingAction>();
  private readonly dispatchingActionIds = new Set<string>();
  private readonly refreshingActionIds = new Set<string>();
  private readonly contactInboundEpoch = new Map<string, number>();
  private readonly batchCaptureEpoch = new Map<string, number>();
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

  /**
   * P1-3: Crash-recovery on server startup.
   * - Downgrades stale `buffering` / `sending` actions safely to `pending` (keeping L3 as L3, others L2).
   * - Resets transient external bridge / OneBot channels to `offline`.
   */
  recoverOnStartup(): { downgradedActionCount: number; resetChannelCount: number } {
    const staleActions = this.repo.listStaleInflightActions();
    let downgradedActionCount = 0;

    for (const act of staleActions) {
      const nextRisk = act.riskLevel === "L3" ? "L3" : "L2";
      const suffix = "服务重启恢复：原缓冲/发送中任务已安全降级为人工确认";
      const nextReason = act.uncertaintyReason
        ? `${act.uncertaintyReason}；${suffix}`
        : suffix;

      this.repo.updatePendingAction(act.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: nextRisk,
        uncertaintyReason: nextReason,
      });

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

    const resetChannels = this.repo.resetTransientChannelsOffline();
    return {
      downgradedActionCount,
      resetChannelCount: resetChannels.length,
    };
  }

  getAction(actionId: string): PendingAction | null {
    return this.repo.getPendingActionById(actionId, true);
  }

  async ingestMessage(input: IngestMessageInput): Promise<IngestMessageResult> {
    const channel = this.repo.getChannelById(input.channelId);
    if (!channel) {
      throw new HttpStatusError(404, `Channel '${input.channelId}' not found`);
    }

    const externalMsgId = input.externalMsgId?.trim() || `msg_${randomUUID().slice(0, 12)}`;

    // FR-01.1: Idempotency check by (channel_id, external_msg_id)
    const existingMsg = this.repo.getMessageByExternalId(channel.id, externalMsgId);
    if (existingMsg) {
      const existingContact = this.repo.getContactById(existingMsg.contactId)!;
      return {
        deduplicated: true,
        message: existingMsg,
        contact: existingContact,
        action: null,
        queued: false,
      };
    }

    // Upsert contact
    const contact = this.repo.upsertContact({
      channelId: channel.id,
      externalId: input.contactExternalId,
      chatType: input.chatType ?? "direct",
      displayName: input.contactName,
      disambiguationHint: input.disambiguationHint,
    });

    // Persist message + FTS5 + embedding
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

    this.eventBus.emit({ type: "message.created", payload: message });

    // FR-02.2 / TC-005: mute or observe mode does not generate actions
    if (contact.replyMode === "mute" || contact.replyMode === "observe") {
      return {
        deduplicated: false,
        message,
        contact,
        action: null,
        queued: false,
        skippedReason: contact.replyMode,
      };
    }

    // FR-40: Group chat anti-interruption triage (message already archived for future RAG)
    if (contact.chatType === "group") {
      const settings = this.repo.getSettings();
      const shouldTrigger = await shouldTriggerGroupReply(message, contact, settings, this.repo);
      if (!shouldTrigger) {
        return {
          deduplicated: false,
          message,
          contact,
          action: null,
          queued: false,
          skippedReason: "group_chatter_archived",
        };
      }
    }

    // P0-6: Advance per-contact monotonic inbound epoch so any in-flight stale batch will not arm L1
    const nextEpoch = (this.contactInboundEpoch.get(contact.id) ?? 0) + 1;
    this.contactInboundEpoch.set(contact.id, nextEpoch);

    // FR-01.3 / TC-004: New inbound message immediately cancels any active L1 buffering action
    const activeBuffering = this.repo.listBufferingActions(contact.id);
    for (const act of activeBuffering) {
      if (this.dispatchingActionIds.has(act.id)) {
        continue;
      }
      this.clearBufferTimer(act.id);
      const expired = this.repo.updatePendingAction(act.id, {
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

    // Track the latest inbound epoch observed in this debounce bucket
    this.batchCaptureEpoch.set(batchId, nextEpoch);

    if (testOpts) {
      this.batchTestOptions.set(batchId, testOpts);
    }

    if (immediatePromise) {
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
  async handleNativeOutbound(input: OutboundSyncRequest): Promise<HandleNativeOutboundResult> {
    const channel = this.repo.getChannelById(input.channelId);
    if (!channel) {
      throw new HttpStatusError(404, `Channel '${input.channelId}' not found`);
    }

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
      const textMatched =
        (incomingRawNorm.length > 0 && prevRawNorm === incomingRawNorm) ||
        (incomingStrippedNorm.length > 0 && prevStrippedNorm === incomingStrippedNorm);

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

    const message = this.repo.createMessage({
      channelId: channel.id,
      contactId: contact.id,
      externalMsgId,
      direction: "outbound",
      senderName: "Me",
      msgType: "text",
      content: input.content,
      rawMeta: { source: "native_outbound_sync" },
      createdAt: input.timestamp,
    });

    this.eventBus.emit({ type: "message.created", payload: message });

    // Advance per-contact epoch so any in-flight drafter batch for this contact will not arm a stale L1 buffer
    const nextEpoch = (this.contactInboundEpoch.get(contact.id) ?? 0) + 1;
    this.contactInboundEpoch.set(contact.id, nextEpoch);

    const cleanHumanFinalText = stripReplyDisclosureTag(input.content, settings.replyDisclosureTag);
    const openActions = this.repo.listOpenActionsForContact(contact.id);
    const resolvedActionIds: string[] = [];

    for (const act of openActions) {
      if (this.dispatchingActionIds.has(act.id)) {
        continue;
      }

      this.clearBufferTimer(act.id);

      const updated = this.repo.updatePendingAction(act.id, {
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
          nativeReplyText: input.content,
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

    const batchId = `manual_${randomUUID().slice(0, 12)}`;
    const epoch = this.contactInboundEpoch.get(contact.id) ?? 0;
    this.batchCaptureEpoch.set(batchId, epoch);

    const action = await this.enqueueContactBatchExecution({
      channelId: contact.channelId,
      contactId: contact.id,
      batchId,
      messages: targetMessages,
    });

    if (!action) {
      throw new HttpStatusError(500, "未能生成回复草稿，请稍后重试");
    }

    // Manual on-demand drafting never auto-buffers; ensure human review in Inbox
    if (action.status === "buffering") {
      this.clearBufferTimer(action.id);
      const downgraded =
        this.repo.updatePendingAction(action.id, {
          status: "pending",
          bufferSendAt: null,
          riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
        }) ?? action;
      this.eventBus.emit({ type: "action.updated", payload: downgraded });
      return downgraded;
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

    const capturedEpoch =
      this.batchCaptureEpoch.get(batchId) ?? this.contactInboundEpoch.get(contactId) ?? 0;
    this.batchCaptureEpoch.delete(batchId);

    // Stamp all messages in this debounce window with the same batch_id
    this.repo.updateMessagesBatchId(
      messages.map((m) => m.id),
      batchId,
    );

    const channel = this.repo.getChannelById(channelId);
    const contact = this.repo.getContactById(contactId);
    if (!channel || !contact) {
      return null;
    }

    const settings = this.repo.getSettings();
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

    const combinedText = messages
      .map((m) => {
        const trimmed = m.content.trim();
        if (trimmed) return trimmed;
        return `[${m.msgType} 附件未解析]`;
      })
      .join("\n");

    // Phase 6 (Option 2): Controlled <=1.5s git-metadata-only shallow probe ONLY for
    // registered, contact-authorized stale/missing projects. Never touches file contents or .env!
    const nowBeforeDraft = this.nowProvider();
    let probedWorkItemIds = new Set<string>();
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

    const draft = await this.drafter({
      channel,
      contact,
      incomingMessages: messages,
      combinedText,
      profile,
      dataProvider: this.repo,
      maxTurns: MAX_AGENT_TURNS,
      probedWorkItemIds,
      testOptions,
    });

    // P0-6: Check if a newer inbound message arrived while `drafter` was awaiting
    const latestEpoch = this.contactInboundEpoch.get(contactId) ?? 0;
    const isStaleBatch = latestEpoch > capturedEpoch;

    const isAmbiguousTarget = this.repo.hasAmbiguousTarget(
      channel.id,
      contact.displayName,
      contact.disambiguationHint,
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

    const candidates =
      draft.draftCandidates.length > 0
        ? draft.draftCandidates
        : ["收到，我确认一下具体情况后尽快回复你。"];

    const finalStatus: ActionStatus = isStaleBatch ? "expired" : decision.status;
    const bufferDelayMs =
      finalStatus === "buffering"
        ? (this.l1BufferMsOverride ?? settings.l1BufferSeconds * 1000)
        : null;
    const bufferSendAt =
      finalStatus === "buffering" && bufferDelayMs !== null
        ? new Date(now.getTime() + bufferDelayMs).toISOString()
        : null;
    const finalUncertaintyReason = isStaleBatch
      ? decision.uncertaintyReason
        ? `${decision.uncertaintyReason}；推理期间对方追加了新消息，该旧批次草稿已失效`
        : "推理期间对方追加了新消息，该旧批次草稿已失效并让位给新批次"
      : decision.uncertaintyReason;

    const action = this.repo.createPendingAction({
      channelId: channel.id,
      contactId: contact.id,
      triggerBatchId: batchId,
      triggerSummary: combinedText,
      executionPath: draft.executionPath,
      toolTrace: draft.toolTrace,
      riskLevel: decision.riskLevel,
      confidence: draft.confidence,
      uncertaintyReason: finalUncertaintyReason,
      policyHits: decision.policyHits,
      citations: draft.citations,
      draftCandidates: candidates,
      selectedDraft: candidates[0],
      status: finalStatus,
      bufferSendAt,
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

    if (action.status === "buffering" && bufferDelayMs !== null) {
      this.scheduleBufferTimer(action.id, bufferDelayMs);
    }

    return action;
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

    if (this.dispatchingActionIds.has(actionId)) {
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

    // Re-verify all safety invariants synchronously BEFORE atomic claim
    if (settings.globalKillSwitch) {
      const paused = this.repo.updatePendingAction(action.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L2",
      });
      if (paused) {
        this.eventBus.emit({ type: "action.updated", payload: paused });
      }
      return;
    }

    if (
      settings.presenceMode === "focus" ||
      (settings.l1OnlyWhenAway && settings.presenceMode === "active")
    ) {
      const paused = this.repo.updatePendingAction(action.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L2",
        policyHits: action.policyHits.some((h) => h.code === "PRESENCE_MODE_HOLD")
          ? action.policyHits
          : [
              ...action.policyHits,
              {
                code: "PRESENCE_MODE_HOLD",
                severity: "L2",
                reason: "发送前检测到当前在线模式禁止自动直发，已降级为人工确认",
              },
            ],
      });
      if (paused) {
        this.eventBus.emit({ type: "action.updated", payload: paused });
      }
      return;
    }

    if (
      settings.quietHoursEnabled &&
      isWithinQuietHours(this.nowProvider(), settings.quietHoursStart, settings.quietHoursEnd)
    ) {
      const paused = this.repo.updatePendingAction(action.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L2",
        policyHits: action.policyHits.some((h) => h.code === "QUIET_HOURS_HOLD")
          ? action.policyHits
          : [
              ...action.policyHits,
              {
                code: "QUIET_HOURS_HOLD",
                severity: "L2",
                reason: `发送前检测到处于静默时段（${settings.quietHoursStart}–${settings.quietHoursEnd}），已降级为人工确认`,
              },
            ],
      });
      if (paused) {
        this.eventBus.emit({ type: "action.updated", payload: paused });
      }
      return;
    }

    if (contact.replyMode !== "auto" || !contact.autoWhitelist) {
      const downgraded = this.repo.updatePendingAction(action.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L2",
      });
      if (downgraded) {
        this.eventBus.emit({ type: "action.updated", payload: downgraded });
      }
      return;
    }

    if (
      this.repo.hasAmbiguousTarget(channel.id, contact.displayName, contact.disambiguationHint)
    ) {
      const blocked = this.repo.updatePendingAction(action.id, {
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

    // P0-07: Revalidate outgoing draft leak safety & work-progress ACL/freshness/trust right before dispatch!
    const leakPrecheck = detectSensitiveWorkspaceLeak(action.selectedDraft);
    if (leakPrecheck.hit) {
      const blocked = this.repo.updatePendingAction(action.id, {
        status: "pending",
        bufferSendAt: null,
        riskLevel: "L3",
        policyHits: [
          ...action.policyHits,
          {
            code: "WORKSPACE_LEAK_RISK",
            severity: "L3",
            reason: `发送前校验发现草稿包含受限敏感特征（${leakPrecheck.category ?? "SENSITIVE"}），已触发 L3 拦截`,
            matchedText: `[REDACTED:${leakPrecheck.category ?? "LEAK"}]`,
          },
        ],
        uncertaintyReason: "自动发送前防泄密复检命中，已降级拦截",
      });
      this.repo.createAuditLog({
        eventType: "policy_block",
        channelId: channel.id,
        actionId: action.id,
        detail: { code: "WORKSPACE_LEAK_RISK", stage: "auto_send_precheck" },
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
        const downgraded = this.repo.updatePendingAction(action.id, {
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
      const failed = this.repo.updatePendingAction(action.id, {
        status: "failed",
        bufferSendAt: null,
        uncertaintyReason: `未找到通道 '${channel.id}' 的可用发送适配器`,
      });
      if (failed) {
        this.eventBus.emit({ type: "action.updated", payload: failed });
      }
      return;
    }

    // P0-1: Atomic SQLite claim ('buffering' -> 'sending') + in-flight lock
    if (!this.repo.claimActionForDispatch(action.id, ["buffering"])) {
      return;
    }
    this.dispatchingActionIds.add(action.id);

    try {
      const formatted = formatReplyWithDisclosure(
        action.selectedDraft,
        settings,
        "auto_whitelist",
      );

      const sendRes = await adapter.sendMessage({
        actionId: action.id,
        idempotencyKey: action.id,
        channel,
        contact,
        text: formatted.text,
        mode: "auto_whitelist",
      });

      if (!sendRes.ok) {
        const failed = this.repo.updatePendingAction(action.id, {
          status: "failed",
          bufferSendAt: null,
          uncertaintyReason: sendRes.errorMessage || sendRes.errorCode || "自动发送失败",
        });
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
      this.eventBus.emit({ type: "message.created", payload: outboundMsg });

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

      if (sentAction) {
        this.eventBus.emit({ type: "action.updated", payload: sentAction });
      }
    } catch (err) {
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
      this.dispatchingActionIds.delete(action.id);
    }
  }

  async approveAction(actionId: string, req: ApproveActionRequest): Promise<ApproveActionResult> {
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    if (
      this.dispatchingActionIds.has(actionId) ||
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

    // P0-07: Check final outgoing human-edited text for accidental workspace secret/path leaks
    const finalLeakCheck = detectSensitiveWorkspaceLeak(req.finalText);
    if (finalLeakCheck.hit && req.l3Confirmed !== true) {
      throw new HttpStatusError(
        400,
        `发送内容包含受限敏感特征（${finalLeakCheck.category ?? "SENSITIVE"}），请脱敏或在工作台显式二次确认后再发送`,
        "WORKSPACE_LEAK_RISK",
      );
    }

    const channel = this.repo.getChannelById(action.channelId);
    const contact = this.repo.getContactById(action.contactId);
    if (!channel || !contact) {
      throw new HttpStatusError(404, "Channel or contact associated with action not found");
    }

    // P0-3: Re-check ambiguous target BEFORE claiming or dispatching!
    if (
      this.repo.hasAmbiguousTarget(channel.id, contact.displayName, contact.disambiguationHint)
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
      throw new HttpStatusError(500, `No adapter registered for channel '${channel.id}'`);
    }

    this.clearBufferTimer(action.id);

    // P0-1: Atomic SQLite claim ('pending'|'buffering' -> 'sending') + in-flight lock
    if (!this.repo.claimActionForDispatch(action.id, ["pending", "buffering"])) {
      throw new HttpStatusError(
        409,
        `Action '${actionId}' is already being dispatched or has reached a terminal state`,
      );
    }
    this.dispatchingActionIds.add(action.id);

    try {
      const settings = this.repo.getSettings();
      const formatted = formatReplyWithDisclosure(
        req.finalText,
        settings,
        "human_approved",
      );

      const sendRes = await adapter.sendMessage({
        actionId: action.id,
        idempotencyKey: action.id,
        channel,
        contact,
        text: formatted.text,
        mode: "human_approved",
      });

      if (!sendRes.ok) {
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
      this.eventBus.emit({ type: "message.created", payload: outboundMessage });

      // Clean human text without boilerplate disclosure tag for style learning
      const cleanHumanFinalText = stripReplyDisclosureTag(
        formatted.text,
        settings.replyDisclosureTag,
      );

      // Update pending action to approved
      const approved = this.repo.updatePendingAction(action.id, {
        status: "approved",
        bufferSendAt: null,
        selectedDraft: cleanHumanFinalText,
        finalSentText: formatted.text,
        externalSentId: sendRes.externalSentId,
      })!;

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

      const feedback = this.repo.createStyleFeedback({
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

      this.eventBus.emit({ type: "action.updated", payload: approved });

      return {
        ok: true,
        action: approved,
        outboundMessage,
        feedback,
      };
    } catch (err) {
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
      this.dispatchingActionIds.delete(action.id);
    }
  }

  async cancelBuffer(actionId: string): Promise<PendingAction> {
    const action = this.repo.getPendingActionById(actionId, false);
    if (!action) {
      throw new HttpStatusError(404, `Action '${actionId}' not found`);
    }
    if (this.dispatchingActionIds.has(actionId) || action.status !== "buffering") {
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
      this.dispatchingActionIds.has(actionId) ||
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
    if (
      this.dispatchingActionIds.has(actionId) ||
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
    if (action.status === "buffering") {
      this.clearBufferTimer(action.id);
      const cancelled = this.repo.updatePendingActionIfStatus(action.id, ["buffering"], {
        status: "pending",
        bufferSendAt: null,
        riskLevel: action.riskLevel === "L3" ? "L3" : "L2",
      });
      if (!cancelled) {
        throw new HttpStatusError(
          409,
          `Action '${actionId}' changed state before polishing could begin`,
        );
      }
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
    if (this.dispatchingActionIds.has(action.id)) {
      throw new HttpStatusError(409, `Action '${actionId}' is currently being dispatched`);
    }
    const latestBeforeWrite = this.repo.getPendingActionById(action.id, false);
    const polishLeak = detectSensitiveWorkspaceLeak(result.polishedText);
    const nextPolicyHits = [...(latestBeforeWrite?.policyHits ?? action.policyHits)];
    let nextRiskLevel = latestBeforeWrite?.riskLevel ?? action.riskLevel;
    if (polishLeak.hit) {
      nextRiskLevel = "L3";
      if (!nextPolicyHits.some((h) => h.code === "WORKSPACE_LEAK_RISK")) {
        nextPolicyHits.push({
          code: "WORKSPACE_LEAK_RISK",
          severity: "L3",
          reason: `润色后文本命中敏感特征（${polishLeak.category ?? "SENSITIVE"}），已升级为 L3 拦截`,
          matchedText: `[REDACTED:${polishLeak.category ?? "LEAK"}]`,
        });
      }
    } else if (action.status === "buffering" && nextRiskLevel === "L1") {
      nextRiskLevel = "L2";
    }

    const updated = this.repo.updatePendingActionIfStatus(action.id, ["pending", "buffering"], {
      selectedDraft: result.polishedText,
      status: "pending",
      bufferSendAt: null,
      riskLevel: nextRiskLevel,
      policyHits: nextPolicyHits,
    });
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

  setKillSwitch(
    enabled: boolean,
    reason?: string,
  ): { enabled: boolean; cancelledBufferingCount: number } {
    this.repo.updateSettings({ globalKillSwitch: enabled });
    let cancelledBufferingCount = 0;

    if (enabled) {
      const bufferingActions = this.repo.listBufferingActions();
      for (const act of bufferingActions) {
        if (this.dispatchingActionIds.has(act.id)) {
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
        const updated = this.repo.updatePendingAction(act.id, {
          status: "pending",
          riskLevel: act.riskLevel === "L3" ? "L3" : "L2",
          bufferSendAt: null,
          policyHits: nextHits,
          uncertaintyReason: "全局熔断开关已开启，缓冲自动发已撤回为人工确认",
        });
        cancelledBufferingCount += 1;
        if (updated) {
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
    if (this.dispatchingActionIds.has(actionId) || this.refreshingActionIds.has(actionId)) {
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
        dataProvider: this.repo,
        maxTurns: MAX_AGENT_TURNS,
        probedWorkItemIds: new Set(authorizedItems.map((i) => i.id)),
      });

      const isAmbiguousTarget = this.repo.hasAmbiguousTarget(
        channel.id,
        contact.displayName,
        contact.disambiguationHint,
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

      // P1-12: Preserve any unresolved L3 hard blocks from the original action
      const preservedL3Hits = claimed.policyHits.filter(
        (h) => h.severity === "L3" && !decision.policyHits.some((nh) => nh.code === h.code),
      );
      const mergedPolicyHits = [...preservedL3Hits, ...decision.policyHits];
      const mergedRiskLevel =
        decision.riskLevel === "L3" || preservedL3Hits.length > 0 ? "L3" : "L2";

      if (this.dispatchingActionIds.has(actionId)) {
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
    await this.debounceAggregator.clearAll();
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
