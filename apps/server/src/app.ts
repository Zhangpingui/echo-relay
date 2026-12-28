import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { testLlmProfileConnectivity } from "@echo-relay/agent-runtime";
import {
  ALLOWED_API_KEY_ENV_REGEX,
  ActionStatusSchema,
  ApproveActionRequestSchema,
  ChatTypeSchema,
  CreateMemoryRequestSchema,
  CreateWorkItemRequestSchema,
  FeishuConnectRequestSchema,
  KillSwitchRequestSchema,
  LearningSuggestionStatusSchema,
  MASKED_API_KEY_PLACEHOLDER,
  MemoryTypeSchema,
  OneBotConnectRequestSchema,
  OutboundSyncRequestSchema,
  PolishRequestSchema,
  PromoteWorkStatementRequestSchema,
  ReconcileWorkRequestSchema,
  RejectActionRequestSchema,
  RelationTagSchema,
  ReplyModeSchema,
  RiskLevelSchema,
  SimulatorInjectRequestSchema,
  TestLlmProfileRequestSchema,
  TonePresetSchema,
  UpdateChannelRequestSchema,
  UpdateContactRequestSchema,
  UpdateMemoryRequestSchema,
  UpdateSettingsRequestSchema,
  UpdateWorkItemRequestSchema,
  WeComAppConnectRequestSchema,
  isLikelyWeComGroupName,
  isWeComSystemOrOaChat,
  type Channel,
  type FeishuConnectRequest,
  type LlmProfile,
  type MsgType,
  type ServerSseEvent,
  type SystemSettings,
  type TraySummary,
  type TraySummaryItem,
} from "@echo-relay/shared";
import { ChannelAdapterRegistry } from "./adapters/base.js";
import { BridgeGateway } from "./adapters/bridge-gateway.js";
import {
  FeishuAdapter,
  type FeishuAdapterOptions,
  type FeishuCardActionPayload,
  type FeishuReceiveEventPayload,
} from "./adapters/feishu-ws.js";
import { OneBotV11Adapter } from "./adapters/onebot-v11.js";
import { SimulatorAdapter } from "./adapters/simulator.js";
import {
  loadExternalReadonlySnapshots,
  reconcileWorkDashboard,
  WorkItemNotFoundError,
} from "./work/reconciler.js";
import { WeComAppAdapter, type WeComAppAdapterOptions } from "./adapters/wecom-app.js";
import { openDatabase, seedDemoDataIfEmpty } from "./db/database.js";
import {
  EchoRelayRepository,
  WorkItemConflictError,
  WorkValidationError,
} from "./db/repository.js";
import { runOfflineReplayCalibration } from "./eval/replay.js";
import {
  acceptLearningSuggestion,
  analyzeStyleFeedback,
  dismissLearningSuggestion,
} from "./pipeline/distiller.js";
import { EventBus } from "./pipeline/event-bus.js";
import {
  EchoRelayOrchestrator,
  HttpStatusError,
  type OrchestratorOptions,
} from "./pipeline/orchestrator.js";
import { isWithinQuietHours } from "./pipeline/policy-gate.js";
import { maskChannelForResponse, preserveMaskedChannelSecrets } from "./utils/masking.js";

export interface BuildServerOptions {
  dbPath?: string;
  seedDemoData?: boolean;
  bridgeToken?: string;
  desktopSessionToken?: string;
  onebotToken?: string;
  onebotDelayRangeMs?: [number, number];
  onebotMaxSendsPerMinute?: number;
  debounceMs?: number;
  l1BufferSeconds?: number;
  l1BufferMsOverride?: number;
  bridgeSendTimeoutMs?: number;
  allowMetaTestOptions?: boolean;
  allowedOrigins?: string[];
  feishuOptions?: FeishuAdapterOptions;
  weComAppOptions?: WeComAppAdapterOptions;
  llmProbeFetch?: typeof fetch;
  wecomArchiveDbPath?: string;
  wecomBinPath?: string;
  orchestratorOptions?: Omit<OrchestratorOptions, "l1BufferMsOverride" | "allowMetaTestOptions">;
  logger?: boolean;
}

const execFileAsync = promisify(execFile);

export interface BuiltServer {
  app: FastifyInstance;
  db: DatabaseSync;
  repo: EchoRelayRepository;
  eventBus: EventBus;
  orchestrator: EchoRelayOrchestrator;
  bridgeGateway: BridgeGateway;
  oneBotAdapter: OneBotV11Adapter;
  feishuAdapter: FeishuAdapter;
  weComAppAdapter: WeComAppAdapter;
  connectFeishu: (req: FeishuConnectRequest) => Promise<Channel>;
  close: () => Promise<void>;
}

const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:3100",
  "http://127.0.0.1:3100",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
];

function safeBearerEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const CreateContactRequestSchema = z.object({
  channelId: z.string().min(1),
  externalId: z.string().min(1),
  chatType: ChatTypeSchema.default("direct"),
  displayName: z.string().min(1),
  disambiguationHint: z.string().default(""),
  relationTag: RelationTagSchema.default("unknown"),
  replyMode: ReplyModeSchema.optional(),
  tonePreset: TonePresetSchema.default("natural"),
  customInstructions: z.string().default(""),
  autoWhitelist: z.boolean().default(false),
});

const SimulatorBatchRequestSchema = z.object({
  messages: z.array(SimulatorInjectRequestSchema).min(1).max(50),
  intervalMs: z.number().int().min(0).max(5000).default(0),
});

const WeComImportHistoryRequestSchema = z.object({
  archiveDbPath: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(1000).default(200),
});

function mapArchiveMsgType(rawType: unknown): MsgType {
  const t = String(rawType ?? "").trim().toLowerCase();
  switch (t) {
    case "text":
      return "text";
    case "image_or_media":
      return "image";
    case "card_or_file":
      return "file";
    default:
      return "unknown";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildAllowedOriginsSet(extraOrigins?: string[]): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  const envRaw = process.env.ECHORELAY_ALLOWED_ORIGINS ?? "";
  for (const part of envRaw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) allowed.add(trimmed);
  }
  if (extraOrigins) {
    for (const origin of extraOrigins) {
      const trimmed = origin.trim();
      if (trimmed) allowed.add(trimmed);
    }
  }
  return allowed;
}

/**
 * P1-6: Never expose raw LLM API keys in GET/PATCH settings responses.
 */
function maskSettingsForResponse(settings: SystemSettings): SystemSettings {
  return {
    ...settings,
    llmProfiles: settings.llmProfiles.map((profile) =>
      profile.apiKey && profile.apiKey.trim().length > 0
        ? { ...profile, apiKey: MASKED_API_KEY_PLACEHOLDER }
        : { ...profile },
    ),
  };
}

export async function buildServer(options: BuildServerOptions = {}): Promise<BuiltServer> {
  const dbPath = options.dbPath ?? ":memory:";
  const db = openDatabase(dbPath);
  if (options.seedDemoData !== false) {
    seedDemoDataIfEmpty(db);
  }

  const repo = new EchoRelayRepository(db);

  // Apply explicit test/startup timing overrides if provided
  const settingOverrides: { debounceMs?: number; l1BufferSeconds?: number } = {};
  if (options.debounceMs !== undefined) {
    settingOverrides.debounceMs = options.debounceMs;
  }
  if (options.l1BufferSeconds !== undefined) {
    settingOverrides.l1BufferSeconds = options.l1BufferSeconds;
  }
  if (Object.keys(settingOverrides).length > 0) {
    repo.updateSettings(settingOverrides);
  }

  const eventBus = new EventBus();
  const adapters = new ChannelAdapterRegistry();
  const allowedOrigins = buildAllowedOriginsSet(options.allowedOrigins);

  const simulatorAdapter = new SimulatorAdapter();
  const feishuAdapter = new FeishuAdapter(options.feishuOptions);
  const weComAppAdapter = new WeComAppAdapter(options.weComAppOptions);

  // Forward declaration via late-bound callback so gateways and Orchestrator share lifecycle
  let orchestratorRef: EchoRelayOrchestrator | null = null;
  let closed = false;

  const sharedBridgeToken =
    options.bridgeToken ??
    process.env.ECHORELAY_BRIDGE_TOKEN ??
    process.env.BRIDGE_TOKEN ??
    "dev-bridge-token";

  const bridgeGateway = new BridgeGateway(repo, eventBus, {
    bridgeToken: sharedBridgeToken,
    sendTimeoutMs: options.bridgeSendTimeoutMs,
    onInboundMessage: async (channelId, frame) => {
      if (!orchestratorRef) return;
      if (frame.direction === "outbound") {
        await orchestratorRef.handleNativeOutbound({
          channelId,
          externalMsgId: frame.external_msg_id,
          chatType: frame.chat_type,
          contactExternalId: frame.contact.external_id,
          contactName: frame.contact.display_name,
          disambiguationHint: frame.contact.disambiguation_hint,
          content: frame.content.trim() || `[${frame.msg_type}]`,
          timestamp: frame.timestamp,
        });
        return;
      }
      await orchestratorRef.ingestMessage({
        channelId,
        externalMsgId: frame.external_msg_id,
        chatType: frame.chat_type,
        contactExternalId: frame.contact.external_id,
        contactName: frame.contact.display_name,
        disambiguationHint: frame.contact.disambiguation_hint,
        senderName: frame.sender_name,
        msgType: frame.msg_type,
        content: frame.content,
        meta: {
          ...frame.meta,
          bridgeEventId: frame.event_id,
        },
        timestamp: frame.timestamp,
      });
    },
  });

  const oneBotAdapter = new OneBotV11Adapter(repo, eventBus, {
    accessToken:
      options.onebotToken ??
      process.env.ECHORELAY_ONEBOT_TOKEN ??
      sharedBridgeToken,
    sendTimeoutMs: options.bridgeSendTimeoutMs,
    delayRangeMs: options.onebotDelayRangeMs,
    maxSendsPerMinute: options.onebotMaxSendsPerMinute,
    onInboundMessage: async (normalized) => {
      if (!orchestratorRef) return;
      await orchestratorRef.ingestMessage({
        channelId: normalized.channelId,
        externalMsgId: normalized.externalMsgId,
        chatType: normalized.chatType,
        contactExternalId: normalized.contactExternalId,
        contactName: normalized.contactName,
        senderName: normalized.senderName,
        msgType: normalized.msgType,
        content: normalized.content,
        meta: normalized.meta,
        timestamp: normalized.timestamp,
      });
    },
  });

  adapters.register("simulator", simulatorAdapter);
  adapters.register("feishu", feishuAdapter);
  adapters.register("wecom-app", weComAppAdapter);
  adapters.register("external_bridge", bridgeGateway);
  adapters.register("onebot_v11", oneBotAdapter);

  const orchestrator = new EchoRelayOrchestrator(repo, adapters, eventBus, {
    ...options.orchestratorOptions,
    l1BufferMsOverride: options.l1BufferMsOverride,
    allowMetaTestOptions: options.allowMetaTestOptions ?? false,
  });
  orchestratorRef = orchestrator;

  const connectFeishu = async (rawReq: FeishuConnectRequest): Promise<Channel> => {
    const existingChannel = repo.getChannelById("feishu-main");
    const existingCfg = existingChannel?.config ?? {};
    const resolvedSecrets = preserveMaskedChannelSecrets(
      {
        appSecret: rawReq.appSecret,
        verificationToken: rawReq.verificationToken,
      },
      existingCfg,
    );

    const resolvedReq: FeishuConnectRequest = {
      ...rawReq,
      appSecret:
        typeof resolvedSecrets.appSecret === "string"
          ? resolvedSecrets.appSecret
          : rawReq.appSecret,
      verificationToken:
        typeof resolvedSecrets.verificationToken === "string"
          ? resolvedSecrets.verificationToken
          : rawReq.verificationToken,
    };

    await feishuAdapter.connectLongConnection(resolvedReq, {
      onInbound: async (normalized) => {
        if (closed) return;
        await orchestrator.ingestMessage(normalized);
      },
      onCardAction: async (payload) => {
        return feishuAdapter.handleCardAction(payload, orchestrator);
      },
      onStatusChange: (status, meta) => {
        if (closed) return;
        const now = new Date().toISOString();
        const updated =
          status === "online"
            ? repo.updateChannelStatus("feishu-main", "online", now, {
                appId: resolvedReq.appId.trim(),
                appSecret: resolvedReq.appSecret.trim(),
                ownerOpenId: resolvedReq.ownerOpenId?.trim() ?? "",
                verificationToken: resolvedReq.verificationToken?.trim() ?? "",
                domain: resolvedReq.domain ?? "feishu",
                connectionMode: "ws_long_connection",
                ...(meta ?? {}),
              })
            : repo.updateChannelStatus("feishu-main", status);
        if (updated) {
          eventBus.emit({
            type: "channel.updated",
            payload: maskChannelForResponse(updated),
          });
        }
      },
    });

    const latest = repo.getChannelById("feishu-main")!;
    repo.createAuditLog({
      eventType: "feishu_ws_connected",
      channelId: "feishu-main",
      detail: {
        appId: resolvedReq.appId.trim(),
        domain: resolvedReq.domain ?? "feishu",
        hasOwnerOpenId: Boolean(resolvedReq.ownerOpenId?.trim()),
      },
    });
    return latest;
  };

  // Auto-push L2/L3 approval cards to owner's Feishu mobile DM when Feishu is online & ownerOpenId is configured
  const unsubscribeFeishuCardPush = eventBus.subscribe((ev) => {
    if (closed || ev.type !== "action.created") return;
    const action = ev.payload;
    if (action.riskLevel !== "L2" && action.riskLevel !== "L3") return;
    if (action.status !== "pending" && action.status !== "buffering") return;
    if (!feishuAdapter.ownerOpenId || !feishuAdapter.isConfigured()) return;
    const feishuChannel = repo.getChannelById("feishu-main");
    if (!feishuChannel || feishuChannel.status !== "online") return;

    void feishuAdapter.pushApprovalCardToOwner(action).then((res) => {
      if (closed || res.skipped) return;
      if (!res.ok) {
        repo.createAuditLog({
          eventType: "feishu_card_push_error",
          channelId: "feishu-main",
          actionId: action.id,
          detail: {
            errorCode: res.errorCode ?? "UNKNOWN",
            errorMessage: res.errorMessage ?? "Failed to push Feishu approval card",
          },
        });
      }
    });
  });

  // P1-3: Crash recovery on startup (downgrade stale buffering/sending & reset transient bridges offline)
  orchestrator.recoverOnStartup();

  const app = Fastify({ logger: options.logger ?? false });

  // Support XML callbacks (e.g. WeCom Official App callback events)
  app.addContentTypeParser(
    ["application/xml", "text/xml"],
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, typeof body === "string" ? body : body.toString("utf8"));
    },
  );

  const desktopSessionToken = (
    options.desktopSessionToken ??
    process.env.ECHORELAY_DESKTOP_TOKEN ??
    process.env.ECHORELAY_ADMIN_TOKEN ??
    process.env.ECHORELAY_API_TOKEN ??
    ""
  ).trim();
  const nowProvider = options.orchestratorOptions?.nowProvider ?? (() => new Date());

  const isLoopbackIp = (ip: string | undefined): boolean => {
    const clean = (ip ?? "").trim().toLowerCase();
    return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
  };

  // SEC-501 / P0-3 / P0-01: Enforce session auth in desktop/admin mode, Origin checks,
  // and loopback-only protection for work dashboard & scanner endpoints when unauthenticated
  app.addHook("onRequest", async (req, reply) => {
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?")[0] ?? "";
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : null;

    if (
      originHeader &&
      (pathname === "/api/v1/events/stream" || pathname.startsWith("/ws/")) &&
      !allowedOrigins.has(originHeader)
    ) {
      return reply.code(403).send({
        error: "Origin not allowed",
        errorCode: "FORBIDDEN_ORIGIN",
      });
    }

    const isWorkSensitiveRoute =
      pathname.startsWith("/api/v1/work/") ||
      /^\/api\/v1\/actions\/[^/]+\/refresh-work$/.test(pathname);

    if (
      desktopSessionToken.length > 0 &&
      req.method !== "OPTIONS" &&
      pathname.startsWith("/api/v1/") &&
      pathname !== "/api/v1/health"
    ) {
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token || !safeBearerEquals(token, desktopSessionToken)) {
        return reply.code(401).send({
          error: "Desktop session authorization required",
          errorCode: "UNAUTHORIZED",
        });
      }
    } else if (
      isWorkSensitiveRoute &&
      req.method !== "OPTIONS" &&
      !isLoopbackIp(req.ip)
    ) {
      return reply.code(403).send({
        error: "Work dashboard APIs require loopback access or configured Bearer token",
        errorCode: "WORK_API_LOOPBACK_ONLY",
      });
    }
  });

  // P1-6: Restrict CORS to explicit localhost / Tauri / env allowlist
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (allowedOrigins.has(origin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });
  await app.register(websocket);

  const sseClients = new Set<{
    res: ServerResponse;
    cleanup: () => void;
  }>();

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpStatusError) {
      return reply.code(err.statusCode).send({
        error: err.message,
        ...(err.errorCode ? { errorCode: err.errorCode } : {}),
      });
    }
    if (err instanceof WorkValidationError) {
      return reply.code(400).send({ error: err.message, errorCode: "WORK_VALIDATION_ERROR" });
    }
    if (err instanceof WorkItemConflictError) {
      return reply.code(409).send({ error: err.message, errorCode: "WORK_CONFLICT" });
    }
    if (err instanceof WorkItemNotFoundError) {
      return reply.code(404).send({ error: err.message, errorCode: "WORK_ITEM_NOT_FOUND" });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    return reply.code(statusCode).send({
      error: err instanceof Error ? err.message : "Internal Server Error",
    });
  });

  // ── Health ──────────────────────────────────────────────────────────────────

  app.get("/api/v1/health", async () => {
    const settings = repo.getSettings();
    const channels = repo.listChannels();
    return {
      ok: true,
      status: "healthy",
      killSwitch: settings.globalKillSwitch,
      channelsOnline: channels.filter((c) => c.status === "online").length,
      totalChannels: channels.length,
      timestamp: new Date().toISOString(),
    };
  });

  // ── Phase 5 Desktop Tray & Floating Overlay Summary (FR-50.1, SEC-502) ──────

  app.get<{
    Querystring: { limit?: string; includeDrafts?: string };
  }>("/api/v1/tray/summary", async (req): Promise<TraySummary> => {
    const settings = repo.getSettings();
    const rawLimit = req.query.limit ? Number(req.query.limit) : 10;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 10;
    const includeDrafts = req.query.includeDrafts === "true";

    const counts = repo.getActivePendingActionCounts();
    const { totalActiveCount, l1BufferingCount, l2PendingCount, l3PendingCount } = counts;
    const activeActions = repo.listPendingActions(
      { statuses: ["pending", "buffering"], limit: Math.max(limit * 3, 100) },
      true,
    );

    // Priority: L3 highest -> L1 soonest countdown -> L2 newest
    const sorted = [...activeActions].sort((a, b) => {
      const rank = (x: typeof a): number =>
        x.riskLevel === "L3" ? 0 : x.status === "buffering" ? 1 : 2;
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 1) {
        const ta = a.bufferSendAt ? Date.parse(a.bufferSendAt) : Number.MAX_SAFE_INTEGER;
        const tb = b.bufferSendAt ? Date.parse(b.bufferSendAt) : Number.MAX_SAFE_INTEGER;
        return ta - tb;
      }
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });

    const now = nowProvider();
    const inQuietHours =
      settings.quietHoursEnabled &&
      isWithinQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd);

    const hasPopupEligibleAction =
      l3PendingCount > 0 || l2PendingCount > 0 || (settings.desktopNotifyL1 && l1BufferingCount > 0);
    const suppressedByFocusOrQuiet =
      settings.desktopSuppressInFocus && (settings.presenceMode === "focus" || inQuietHours);
    const shouldPopupOverlay =
      settings.desktopOverlayEnabled &&
      !settings.globalKillSwitch &&
      totalActiveCount > 0 &&
      hasPopupEligibleAction &&
      !suppressedByFocusOrQuiet;

    const privacyMode = settings.desktopPrivacyMode;
    const items: TraySummaryItem[] = sorted.slice(0, limit).map((a) => {
      const rawSnippet = (a.triggerSummary || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const rawContactName = a.contact?.displayName ?? "未知联系人";
      const platform = a.channel?.platform ?? "simulator";
      const chatType = a.contact?.chatType ?? "direct";
      const policyHitLabels = a.policyHits.map((h) => h.reason || h.code);
      const disclosureTag = settings.replyDisclosureEnabled
        ? (settings.replyDisclosureTag || null)
        : null;

      // Server-side redaction for collapsed tray / floating pill polls (SEC-502 / P0-5)
      if (!includeDrafts && privacyMode === "count_only") {
        return {
          actionId: a.id,
          contactId: a.contactId,
          contactName: "新待办消息",
          platform,
          chatType,
          riskLevel: a.riskLevel,
          status: a.status,
          incomingSnippet: "",
          selectedDraft: "",
          bufferSendAt: a.bufferSendAt,
          disclosureTag: null,
          policyHitLabels: a.riskLevel === "L3" ? ["命中高危风控规则"] : [],
          redacted: true,
          createdAt: a.createdAt,
        };
      }
      if (!includeDrafts && privacyMode === "sender_only") {
        return {
          actionId: a.id,
          contactId: a.contactId,
          contactName: rawContactName,
          platform,
          chatType,
          riskLevel: a.riskLevel,
          status: a.status,
          incomingSnippet: "",
          selectedDraft: "",
          bufferSendAt: a.bufferSendAt,
          disclosureTag,
          policyHitLabels: a.riskLevel === "L3" ? policyHitLabels : [],
          redacted: true,
          createdAt: a.createdAt,
        };
      }
      return {
        actionId: a.id,
        contactId: a.contactId,
        contactName: rawContactName,
        platform,
        chatType,
        riskLevel: a.riskLevel,
        status: a.status,
        incomingSnippet: rawSnippet,
        selectedDraft: a.selectedDraft,
        bufferSendAt: a.bufferSendAt,
        disclosureTag,
        policyHitLabels,
        redacted: false,
        createdAt: a.createdAt,
      };
    });

    return {
      totalActiveCount,
      l1BufferingCount,
      l2PendingCount,
      l3PendingCount,
      globalKillSwitch: settings.globalKillSwitch,
      presenceMode: settings.presenceMode,
      inQuietHours,
      desktopOverlayEnabled: settings.desktopOverlayEnabled,
      desktopOverlayPinIdle: settings.desktopOverlayPinIdle,
      desktopPrivacyMode: settings.desktopPrivacyMode,
      desktopNotifyL1: settings.desktopNotifyL1,
      desktopNotifySound: settings.desktopNotifySound,
      desktopSuppressInFocus: settings.desktopSuppressInFocus,
      shouldPopupOverlay,
      items,
      generatedAt: now.toISOString(),
    };
  });

  // ── SSE Event Stream (FR-05.1, TC-028, P1-6) ────────────────────────────────

  app.get("/api/v1/events/stream", (req, reply) => {
    reply.hijack();
    const raw = reply.raw;
    const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : null;

    const headers: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      Vary: "Origin",
    };
    if (reqOrigin && allowedOrigins.has(reqOrigin)) {
      headers["Access-Control-Allow-Origin"] = reqOrigin;
    }

    raw.writeHead(200, headers);
    raw.flushHeaders?.();

    const writeEvent = (ev: ServerSseEvent) => {
      if (raw.writableEnded || raw.destroyed) return;
      raw.write(`data: ${JSON.stringify(ev)}\n\n`);
    };

    // Immediate initial heartbeat so subscribers confirm live stream quickly
    writeEvent({
      type: "heartbeat",
      payload: { ts: new Date().toISOString() },
    });

    const unsubscribe = eventBus.subscribe(writeEvent);
    const heartbeatTimer = setInterval(() => {
      writeEvent({
        type: "heartbeat",
        payload: { ts: new Date().toISOString() },
      });
    }, 25_000);
    heartbeatTimer.unref?.();

    const clientEntry = {
      res: raw,
      cleanup: () => {
        clearInterval(heartbeatTimer);
        unsubscribe();
        sseClients.delete(clientEntry);
      },
    };
    sseClients.add(clientEntry);

    req.raw.on("close", () => {
      clientEntry.cleanup();
    });
    raw.on("error", () => {
      clientEntry.cleanup();
    });
  });

  // ── External Bridge WS Gateway (FR-10, TC-101..106, TC-306) ────────────────

  app.get<{ Params: { channelId: string } }>(
    "/ws/bridge/:channelId",
    { websocket: true },
    (socket, req) => {
      bridgeGateway.handleConnection(req.params.channelId, socket, req);
    },
  );

  // ── Phase 3 OneBot v11 Reverse WS Gateway (FR-30, TC-301..305) ─────────────

  app.get<{ Params: { channelId: string } }>(
    "/ws/onebot/:channelId",
    { websocket: true },
    (socket, req) => {
      oneBotAdapter.handleConnection(req.params.channelId, socket, req);
    },
  );

  // ── Actions (Approval Queue, Polish, Approve, Cancel Buffer, Reject) ────────

  app.get<{
    Querystring: {
      status?: string;
      channelId?: string;
      riskLevel?: string;
      contactId?: string;
      limit?: string;
    };
  }>("/api/v1/actions", async (req, reply) => {
    const statuses = req.query.status
      ? req.query.status
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    if (statuses) {
      for (const s of statuses) {
        if (!ActionStatusSchema.safeParse(s).success) {
          return reply.code(400).send({ error: `Invalid action status '${s}'` });
        }
      }
    }

    let riskLevel: z.infer<typeof RiskLevelSchema> | undefined;
    if (req.query.riskLevel) {
      const parsedRisk = RiskLevelSchema.safeParse(req.query.riskLevel);
      if (!parsedRisk.success) {
        return reply.code(400).send({ error: `Invalid riskLevel '${req.query.riskLevel}'` });
      }
      riskLevel = parsedRisk.data;
    }

    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const actions = repo.listPendingActions(
      {
        statuses: statuses as Array<z.infer<typeof ActionStatusSchema>> | undefined,
        channelId: req.query.channelId,
        riskLevel,
        contactId: req.query.contactId,
        limit: Number.isFinite(limit) ? limit : undefined,
      },
      true,
    );

    return { actions };
  });

  app.get<{ Params: { id: string } }>("/api/v1/actions/:id", async (req, reply) => {
    const action = repo.getPendingActionById(req.params.id, true);
    if (!action) {
      return reply.code(404).send({ error: `Action '${req.params.id}' not found` });
    }
    return { action };
  });

  app.post<{ Params: { id: string } }>("/api/v1/actions/:id/polish", async (req, reply) => {
    const parsed = PolishRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid polish payload", details: parsed.error.issues });
    }
    const result = await orchestrator.polishAction(req.params.id, parsed.data);
    return result;
  });

  app.post<{ Params: { id: string } }>("/api/v1/actions/:id/approve", async (req, reply) => {
    const parsed = ApproveActionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid approve payload", details: parsed.error.issues });
    }
    const result = await orchestrator.approveAction(req.params.id, parsed.data);
    return result;
  });

  app.post<{ Params: { id: string } }>("/api/v1/actions/:id/cancel-buffer", async (req) => {
    const action = await orchestrator.cancelBuffer(req.params.id);
    return { action };
  });

  app.post<{ Params: { id: string } }>("/api/v1/actions/:id/reject", async (req, reply) => {
    const parsed = RejectActionRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid reject payload", details: parsed.error.issues });
    }
    const action = await orchestrator.rejectAction(req.params.id, parsed.data.reason);
    return { action };
  });

  // ── Messages ────────────────────────────────────────────────────────────────

  app.get<{
    Querystring: { channelId?: string; contactId?: string; limit?: string };
  }>("/api/v1/messages", async (req) => {
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const messages = repo.listMessages({
      channelId: req.query.channelId,
      contactId: req.query.contactId,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return { messages };
  });

  app.post("/api/v1/messages/outbound-sync", async (req, reply) => {
    const parsed = OutboundSyncRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid outbound sync payload", details: parsed.error.issues });
    }
    const result = await orchestrator.handleNativeOutbound(parsed.data);
    return result;
  });

  // ── Contacts ────────────────────────────────────────────────────────────────

  app.get<{ Querystring: { channelId?: string } }>("/api/v1/contacts", async (req) => {
    const contacts = repo.listContacts(req.query.channelId);
    return { contacts };
  });

  app.post("/api/v1/contacts", async (req, reply) => {
    const parsed = CreateContactRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid contact payload", details: parsed.error.issues });
    }
    const channel = repo.getChannelById(parsed.data.channelId);
    if (!channel) {
      return reply.code(404).send({ error: `Channel '${parsed.data.channelId}' not found` });
    }
    const contact = repo.upsertContact(parsed.data);
    return reply.code(201).send({ contact });
  });

  app.get<{ Params: { id: string } }>("/api/v1/contacts/:id", async (req, reply) => {
    const contact = repo.getContactById(req.params.id);
    if (!contact) {
      return reply.code(404).send({ error: `Contact '${req.params.id}' not found` });
    }
    return { contact };
  });

  app.patch<{ Params: { id: string } }>("/api/v1/contacts/:id", async (req, reply) => {
    const parsed = UpdateContactRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid contact update payload", details: parsed.error.issues });
    }
    const contact = repo.updateContact(req.params.id, parsed.data);
    if (!contact) {
      return reply.code(404).send({ error: `Contact '${req.params.id}' not found` });
    }
    return { contact };
  });

  app.post<{ Params: { id: string } }>("/api/v1/contacts/:id/draft-latest", async (req) => {
    const action = await orchestrator.draftLatestForContact(req.params.id);
    return { ok: true, action };
  });

  app.post("/api/v1/simulator/clear-demo", async () => {
    const res = orchestrator.clearSimulatorDemoActions();
    return { ok: true, ...res };
  });

  // ── Memories ────────────────────────────────────────────────────────────────

  app.get<{
    Querystring: { scope?: string; memoryType?: string; q?: string };
  }>("/api/v1/memories", async (req, reply) => {
    let memoryType: z.infer<typeof MemoryTypeSchema> | undefined;
    if (req.query.memoryType) {
      const parsed = MemoryTypeSchema.safeParse(req.query.memoryType);
      if (!parsed.success) {
        return reply.code(400).send({ error: `Invalid memoryType '${req.query.memoryType}'` });
      }
      memoryType = parsed.data;
    }
    const memories = repo.listMemories({
      scope: req.query.scope,
      memoryType,
      q: req.query.q,
    });
    return { memories };
  });

  app.post("/api/v1/memories", async (req, reply) => {
    const parsed = CreateMemoryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid memory payload", details: parsed.error.issues });
    }
    const memory = repo.createMemory(parsed.data);
    return reply.code(201).send({ memory });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/memories/:id", async (req, reply) => {
    const parsed = UpdateMemoryRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid memory update payload", details: parsed.error.issues });
    }
    const memory = repo.updateMemory(req.params.id, parsed.data);
    if (!memory) {
      return reply.code(404).send({ error: `Memory '${req.params.id}' not found` });
    }
    return { memory };
  });

  app.delete<{ Params: { id: string } }>("/api/v1/memories/:id", async (req, reply) => {
    const ok = repo.deleteMemory(req.params.id);
    if (!ok) {
      return reply.code(404).send({ error: `Memory '${req.params.id}' not found` });
    }
    return { ok: true, id: req.params.id };
  });

  // ── Phase 2 Learning Suggestions & Offline Replay Eval ──────────────────────

  app.get<{ Querystring: { status?: string } }>(
    "/api/v1/learning/suggestions",
    async (req, reply) => {
      let status: z.infer<typeof LearningSuggestionStatusSchema> | undefined;
      if (req.query.status) {
        const parsed = LearningSuggestionStatusSchema.safeParse(req.query.status);
        if (!parsed.success) {
          return reply.code(400).send({ error: `Invalid suggestion status '${req.query.status}'` });
        }
        status = parsed.data;
      }
      return { suggestions: repo.listLearningSuggestions(status) };
    },
  );

  app.post("/api/v1/learning/suggestions/analyze", async () => {
    return analyzeStyleFeedback(repo);
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/learning/suggestions/:id/accept",
    async (req) => {
      return acceptLearningSuggestion(repo, req.params.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/learning/suggestions/:id/dismiss",
    async (req) => {
      return dismissLearningSuggestion(repo, req.params.id);
    },
  );

  app.post("/api/v1/eval/replay", async () => {
    return runOfflineReplayCalibration();
  });

  // ── Channels (with P0-4 privacyDomain & llmProfileId validation + secret masking) ──

  app.get("/api/v1/channels", async () => {
    return { channels: repo.listChannels().map(maskChannelForResponse) };
  });

  app.patch<{ Params: { id: string } }>("/api/v1/channels/:id", async (req, reply) => {
    const parsed = UpdateChannelRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid channel update payload", details: parsed.error.issues });
    }

    const existing = repo.getChannelById(req.params.id);
    if (!existing) {
      return reply.code(404).send({ error: `Channel '${req.params.id}' not found` });
    }

    // P0-4: Disallow mutating privacyDomain if channel already holds contacts or messages
    if (
      parsed.data.privacyDomain !== undefined &&
      parsed.data.privacyDomain !== existing.privacyDomain &&
      repo.channelHasContactsOrMessages(existing.id)
    ) {
      return reply.code(409).send({
        error: `Cannot change privacyDomain on channel '${existing.id}' because it already has contacts or messages`,
      });
    }

    const targetDomain = parsed.data.privacyDomain ?? existing.privacyDomain;
    const targetProfileId = parsed.data.llmProfileId ?? existing.llmProfileId;

    if (parsed.data.llmProfileId !== undefined || parsed.data.privacyDomain !== undefined) {
      const profile = repo.findLlmProfileById(targetProfileId);
      if (!profile) {
        return reply.code(400).send({
          error: `LLM profile '${targetProfileId}' does not exist`,
        });
      }
      if (!profile.allowedDomains.includes(targetDomain)) {
        return reply.code(400).send({
          error: `LLM profile '${targetProfileId}' is not permitted for privacy domain '${targetDomain}'`,
        });
      }
    }

    const sanitizedPatch = {
      ...parsed.data,
      ...(parsed.data.config
        ? { config: preserveMaskedChannelSecrets(parsed.data.config, existing.config) }
        : {}),
    };

    const updated = repo.updateChannelConfig(req.params.id, sanitizedPatch);
    if (!updated) {
      return reply.code(404).send({ error: `Channel '${req.params.id}' not found` });
    }
    const masked = maskChannelForResponse(updated);
    eventBus.emit({ type: "channel.updated", payload: masked });
    return { channel: masked };
  });

  // ── Real Channel Connectors (Feishu WSClient, OneBot Forward WS, WeCom App & Archive) ──

  app.post("/api/v1/channels/feishu/connect", async (req, reply) => {
    const parsed = FeishuConnectRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid Feishu connect payload", details: parsed.error.issues });
    }
    const channel = await connectFeishu(parsed.data);
    return { ok: true, channel: maskChannelForResponse(channel) };
  });

  app.post("/api/v1/channels/feishu/disconnect", async () => {
    const wasActive = feishuAdapter.isLongConnectionActive();
    feishuAdapter.stopLongConnection();
    const updated = repo.updateChannelStatus("feishu-main", "offline") ?? repo.getChannelById("feishu-main")!;
    const masked = maskChannelForResponse(updated);
    if (!wasActive) {
      eventBus.emit({ type: "channel.updated", payload: masked });
    }
    repo.createAuditLog({
      eventType: "feishu_ws_disconnected",
      channelId: "feishu-main",
      detail: { mode: "ws_long_connection" },
    });
    return { ok: true, channel: masked };
  });

  app.post("/api/v1/channels/onebot/connect", async (req, reply) => {
    const parsed = OneBotConnectRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid OneBot connect payload", details: parsed.error.issues });
    }
    const existingCfg = repo.getChannelById("qq-onebot")?.config ?? {};
    const resolvedSecrets = preserveMaskedChannelSecrets(
      { accessToken: parsed.data.accessToken },
      existingCfg,
    );
    const { selfId, channel } = await oneBotAdapter.connectForward("qq-onebot", {
      ...parsed.data,
      accessToken:
        typeof resolvedSecrets.accessToken === "string"
          ? resolvedSecrets.accessToken
          : parsed.data.accessToken,
    });
    return { ok: true, selfId, channel: maskChannelForResponse(channel) };
  });

  app.post("/api/v1/channels/onebot/disconnect", async () => {
    const channel =
      oneBotAdapter.disconnectForward("qq-onebot") ?? repo.getChannelById("qq-onebot")!;
    return { ok: true, channel: maskChannelForResponse(channel) };
  });

  app.post("/api/v1/channels/wecom-app/connect", async (req, reply) => {
    const parsed = WeComAppConnectRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid WeCom App connect payload", details: parsed.error.issues });
    }

    const existingCfg = repo.getChannelById("wecom-app")?.config ?? {};
    const resolvedSecrets = preserveMaskedChannelSecrets(
      {
        corpSecret: parsed.data.corpSecret,
        encodingAesKey: parsed.data.encodingAesKey,
      },
      existingCfg,
    );
    const resolvedReq = {
      ...parsed.data,
      corpSecret:
        typeof resolvedSecrets.corpSecret === "string"
          ? resolvedSecrets.corpSecret
          : parsed.data.corpSecret,
      encodingAesKey:
        typeof resolvedSecrets.encodingAesKey === "string"
          ? resolvedSecrets.encodingAesKey
          : parsed.data.encodingAesKey,
    };

    const { tokenExpiresAt } = await weComAppAdapter.verifyAndConnect(resolvedReq);
    const now = new Date().toISOString();
    const updated = repo.updateChannelStatus("wecom-app", "online", now, {
      corpId: resolvedReq.corpId.trim(),
      agentId: resolvedReq.agentId.trim(),
      corpSecret: resolvedReq.corpSecret.trim(),
      token: resolvedReq.token?.trim() ?? "",
      encodingAesKey: resolvedReq.encodingAesKey?.trim() ?? "",
      tokenExpiresAt,
    })!;

    repo.createAuditLog({
      eventType: "wecom_app_connected",
      channelId: "wecom-app",
      detail: {
        corpId: resolvedReq.corpId.trim(),
        agentId: resolvedReq.agentId.trim(),
      },
    });

    const masked = maskChannelForResponse(updated);
    eventBus.emit({ type: "channel.updated", payload: masked });
    return { ok: true, channel: masked };
  });

  app.post("/api/v1/channels/wecom-app/disconnect", async () => {
    weComAppAdapter.disconnect();
    const updated = repo.updateChannelStatus("wecom-app", "offline") ?? repo.getChannelById("wecom-app")!;
    repo.createAuditLog({
      eventType: "wecom_app_disconnected",
      channelId: "wecom-app",
      detail: {},
    });
    const masked = maskChannelForResponse(updated);
    eventBus.emit({ type: "channel.updated", payload: masked });
    return { ok: true, channel: masked };
  });

  app.get("/api/v1/channels/wecom-local/diagnostics", async () => {
    const archivePath =
      options.wecomArchiveDbPath ??
      join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
    const builtinAxBin = join(process.cwd(), "bridges/wecom-local-bridge/dist/wecom-ax");
    const wecomBinPath =
      options.wecomBinPath ??
      (existsSync(builtinAxBin) ? builtinAxBin : join(homedir(), ".local/bin/wecom"));
    const isBuiltinAxBin = wecomBinPath.endsWith("wecom-ax");
    const extraIgnoreChats = (process.env.WECOM_IGNORE_CHATS ?? "")
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    const archiveExists = existsSync(archivePath);
    let totalChats = 0;
    let humanChats = 0;
    let filteredSystemChats = 0;
    let totalMessages = 0;

    if (archiveExists) {
      let archiveDb: DatabaseSync | null = null;
      try {
        archiveDb = new DatabaseSync(archivePath, { readOnly: true });
        const tables = archiveDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>;
        const tableNames = new Set(tables.map((t) => t.name));
        if (tableNames.has("chats")) {
          const chatRows = archiveDb
            .prepare("SELECT chat_name, category FROM chats")
            .all() as Array<{ chat_name?: string; category?: string }>;
          totalChats = chatRows.length;
          for (const row of chatRows) {
            if (isWeComSystemOrOaChat(String(row.chat_name ?? ""), row.category, extraIgnoreChats)) {
              filteredSystemChats += 1;
            } else {
              humanChats += 1;
            }
          }
        }
        if (tableNames.has("messages")) {
          const countRow = archiveDb
            .prepare("SELECT COUNT(*) AS cnt FROM messages")
            .get() as { cnt?: number } | undefined;
          totalMessages = Number(countRow?.cnt ?? 0);
        }
      } catch {
        // Return partial diagnostics safely if archive is locked or malformed
      } finally {
        archiveDb?.close();
      }
    }

    const cliExists = existsSync(wecomBinPath);
    let wecomRunning = false;
    let axAuthorized = false;
    let autoPrefix: string | null = null;
    let statusSummary = "";

    if (cliExists) {
      try {
        const { stdout, stderr } = await execFileAsync(wecomBinPath, ["status"], {
          timeout: 4_000,
        });
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
        if (isBuiltinAxBin) {
          const parsed = JSON.parse(stdout.trim()) as {
            running?: boolean;
            ax_trusted?: boolean;
            status_summary?: string;
          };
          wecomRunning = Boolean(parsed.running);
          axAuthorized = Boolean(parsed.ax_trusted);
          statusSummary = String(parsed.status_summary ?? "").slice(0, 160);
        } else {
          statusSummary = combined.split("\n")[0]?.slice(0, 160) ?? "";
          wecomRunning = combined.includes("运行中") || /running/i.test(combined);
          axAuthorized =
            combined.includes("AX权限: 已授权") ||
            (combined.includes("已授权") && !combined.includes("未授权"));
          const prefixMatch = combined.match(/自动代回前缀:\s*"([^"]+)"/);
          if (prefixMatch) {
            autoPrefix = prefixMatch[1];
          }
        }
      } catch (err) {
        const out =
          err && typeof err === "object" && "stdout" in err
            ? String((err as { stdout?: unknown }).stdout ?? "")
            : "";
        statusSummary = out.split("\n")[0]?.slice(0, 160) || "wecom status 检查超时或失败";
        wecomRunning = out.includes("运行中");
        axAuthorized = out.includes("AX权限: 已授权");
      }
    }

    const wecomChannel = repo.getChannelById("wecom-local");
    const bridgeOnline = wecomChannel?.status === "online" && bridgeGateway.isConnected("wecom-local");
    const capabilities =
      wecomChannel?.config?.capabilities &&
      typeof wecomChannel.config.capabilities === "object"
        ? (wecomChannel.config.capabilities as Record<string, unknown>)
        : {};
    const bridgeDryRun =
      typeof capabilities.dry_run === "boolean" ? capabilities.dry_run : true;

    return {
      archiveExists,
      archivePath,
      totalChats,
      humanChats,
      filteredSystemChats,
      totalMessages,
      cliExists,
      wecomRunning,
      axAuthorized,
      autoPrefix,
      statusSummary,
      bridgeOnline,
      bridgeDryRun,
      liveSendCommand: "./scripts/start-wecom-live.sh",
      axSettingsCommand:
        'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"',
    };
  });

  app.post("/api/v1/channels/wecom-local/import-history", async (req, reply) => {
    const parsed = WeComImportHistoryRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid WeCom archive import payload", details: parsed.error.issues });
    }

    const defaultArchivePath =
      options.wecomArchiveDbPath ??
      join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
    const rawPath = parsed.data.archiveDbPath?.trim() || defaultArchivePath;
    const archivePath = rawPath.startsWith("~/")
      ? join(homedir(), rawPath.slice(2))
      : rawPath;

    if (!existsSync(archivePath)) {
      throw new HttpStatusError(404, `WeCom archive database not found: ${archivePath}`);
    }

    const extraIgnoreChats = (process.env.WECOM_IGNORE_CHATS ?? "")
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean);

    let importedContacts = 0;
    let importedMessages = 0;
    let skippedDuplicates = 0;
    let skippedSystemChats = 0;

    let archiveDb: DatabaseSync | null = null;
    try {
      archiveDb = new DatabaseSync(archivePath, { readOnly: true });
      const tables = archiveDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tables.map((t) => t.name));
      if (!tableNames.has("messages") || !tableNames.has("chats")) {
        throw new HttpStatusError(
          400,
          "WeCom archive database is missing required 'messages' or 'chats' table",
        );
      }

      const rows = archiveDb
        .prepare(
          `
          SELECT m.id, m.chat_name, m.direction, m.sender, m.msg_type, m.text,
                 m.msg_time, m.msg_epoch, m.msg_fp, m.captured_at,
                 c.subtitle, c.is_group, c.category
          FROM messages m
          JOIN chats c ON c.chat_name = m.chat_name
          WHERE c.category != 'broadcast_channel'
          ORDER BY m.id DESC
          LIMIT ?
        `,
        )
        .all(parsed.data.limit) as Array<Record<string, unknown>>;

      // Process chronologically (oldest -> newest) without triggering pending actions
      for (const row of rows.reverse()) {
        const chatName = String(row.chat_name ?? "").trim();
        if (!chatName) continue;
        const category = row.category ? String(row.category) : undefined;
        if (isWeComSystemOrOaChat(chatName, category, extraIgnoreChats)) {
          skippedSystemChats += 1;
          continue;
        }

        const isGroup = isLikelyWeComGroupName(chatName, row.is_group as boolean | number | null);
        const subtitle = String(row.subtitle ?? "");
        const existingContact = repo.getContactByExternalId("wecom-local", chatName);
        const contact = repo.upsertContact({
          channelId: "wecom-local",
          externalId: chatName,
          chatType: isGroup ? "group" : "direct",
          displayName: chatName,
          disambiguationHint: subtitle,
          replyMode: "draft",
        });
        if (!existingContact) {
          importedContacts += 1;
        }

        const externalMsgId =
          typeof row.msg_fp === "string" && row.msg_fp.trim()
            ? row.msg_fp.trim()
            : String(row.id);

        if (repo.getMessageByExternalId("wecom-local", externalMsgId)) {
          skippedDuplicates += 1;
          continue;
        }

        const direction =
          String(row.direction ?? "in").trim().toLowerCase() === "out"
            ? ("outbound" as const)
            : ("inbound" as const);
        const msgType = mapArchiveMsgType(row.msg_type);
        const rawEpoch = Number(row.msg_epoch);
        const createdAt =
          Number.isFinite(rawEpoch) && rawEpoch > 0
            ? new Date(rawEpoch < 1e11 ? rawEpoch * 1000 : rawEpoch).toISOString()
            : String(row.captured_at ?? new Date().toISOString());

        repo.createMessage({
          channelId: "wecom-local",
          contactId: contact.id,
          externalMsgId,
          direction,
          senderName: String(row.sender ?? (direction === "outbound" ? "Me" : chatName)),
          msgType,
          content: String(row.text ?? ""),
          rawMeta: {
            source: "wecom_archive_import",
            captured_at: row.captured_at ? String(row.captured_at) : undefined,
            msg_time: row.msg_time ? String(row.msg_time) : undefined,
            category,
          },
          createdAt,
        });
        importedMessages += 1;
      }
    } finally {
      archiveDb?.close();
    }

    repo.createAuditLog({
      eventType: "wecom_history_imported",
      channelId: "wecom-local",
      detail: {
        importedContacts,
        importedMessages,
        skippedDuplicates,
        skippedSystemChats,
        archivePath,
      },
    });

    return {
      ok: true,
      importedContacts,
      importedMessages,
      skippedDuplicates,
      skippedSystemChats,
      archivePath,
    };
  });

  // ── Kill Switch, Settings (P1-6 masked + validated), Feedback & Audit Logs ──

  app.post("/api/v1/system/kill-switch", async (req, reply) => {
    const parsed = KillSwitchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid kill-switch payload", details: parsed.error.issues });
    }
    return orchestrator.setKillSwitch(parsed.data.enabled, parsed.data.reason);
  });

  app.get("/api/v1/settings", async () => {
    return { settings: maskSettingsForResponse(repo.getSettings()) };
  });

  app.patch("/api/v1/settings", async (req, reply) => {
    const parsed = UpdateSettingsRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid settings payload", details: parsed.error.issues });
    }

    const currentSettings = repo.getSettings();
    const patch = { ...parsed.data };

    // P1-6: Validate apiKeyEnv against ALLOWED_API_KEY_ENV_REGEX and preserve masked apiKeys
    if (patch.llmProfiles !== undefined) {
      const existingById = new Map(currentSettings.llmProfiles.map((p) => [p.id, p]));
      const sanitizedProfiles = [];

      for (const incoming of patch.llmProfiles) {
        if (incoming.apiKeyEnv && incoming.apiKeyEnv.trim() !== "") {
          if (!ALLOWED_API_KEY_ENV_REGEX.test(incoming.apiKeyEnv.trim())) {
            return reply.code(400).send({
              error: `Invalid apiKeyEnv '${incoming.apiKeyEnv}': must match ${ALLOWED_API_KEY_ENV_REGEX.source}`,
            });
          }
        }
        const prev = existingById.get(incoming.id);
        const resolvedApiKey =
          incoming.apiKey === MASKED_API_KEY_PLACEHOLDER ? prev?.apiKey : incoming.apiKey;
        sanitizedProfiles.push({
          ...incoming,
          apiKey: resolvedApiKey,
        });
      }
      patch.llmProfiles = sanitizedProfiles;
    }

    if (
      patch.embeddingProfile?.apiKeyEnv &&
      patch.embeddingProfile.apiKeyEnv.trim() !== "" &&
      !ALLOWED_API_KEY_ENV_REGEX.test(patch.embeddingProfile.apiKeyEnv.trim())
    ) {
      return reply.code(400).send({
        error: `Invalid embedding apiKeyEnv '${patch.embeddingProfile.apiKeyEnv}': must match ${ALLOWED_API_KEY_ENV_REGEX.source}`,
      });
    }

    if (patch.globalKillSwitch !== undefined) {
      orchestrator.setKillSwitch(patch.globalKillSwitch, "settings_patch");
    }
    const settings = repo.updateSettings(patch);
    const masked = maskSettingsForResponse(settings);
    eventBus.emit({ type: "settings.updated", payload: masked });
    return { settings: masked };
  });

  app.post("/api/v1/settings/test-llm", async (req, reply) => {
    const parsed = TestLlmProfileRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid test-llm payload", details: parsed.error.issues });
    }

    const { profileId, profile: inlineProfile } = parsed.data;
    if (!profileId && !inlineProfile) {
      return reply.code(400).send({ error: "Either 'profileId' or 'profile' is required" });
    }

    let targetProfile: LlmProfile;
    if (inlineProfile) {
      if (inlineProfile.apiKeyEnv && inlineProfile.apiKeyEnv.trim() !== "") {
        if (!ALLOWED_API_KEY_ENV_REGEX.test(inlineProfile.apiKeyEnv.trim())) {
          return reply.code(400).send({
            error: `Invalid apiKeyEnv '${inlineProfile.apiKeyEnv}': must match ${ALLOWED_API_KEY_ENV_REGEX.source}`,
          });
        }
      }
      const storedById =
        repo.findLlmProfileById(inlineProfile.id) ??
        (profileId ? repo.findLlmProfileById(profileId) : null);
      const resolvedApiKey =
        inlineProfile.apiKey === MASKED_API_KEY_PLACEHOLDER
          ? storedById?.apiKey
          : inlineProfile.apiKey;
      targetProfile = {
        ...inlineProfile,
        apiKey: resolvedApiKey,
      };
    } else {
      const saved = repo.findLlmProfileById(profileId!);
      if (!saved) {
        return reply.code(404).send({ error: `LLM profile '${profileId}' not found` });
      }
      if (saved.apiKeyEnv && saved.apiKeyEnv.trim() !== "") {
        if (!ALLOWED_API_KEY_ENV_REGEX.test(saved.apiKeyEnv.trim())) {
          return reply.code(400).send({
            error: `Invalid apiKeyEnv '${saved.apiKeyEnv}': must match ${ALLOWED_API_KEY_ENV_REGEX.source}`,
          });
        }
      }
      targetProfile = saved;
    }

    const result = await testLlmProfileConnectivity(targetProfile, options.llmProbeFetch);
    return reply.code(200).send(result);
  });

  app.get<{
    Querystring: { contactId?: string; relationTag?: string; limit?: string };
  }>("/api/v1/feedback", async (req, reply) => {
    let relationTag: z.infer<typeof RelationTagSchema> | undefined;
    if (req.query.relationTag) {
      const parsed = RelationTagSchema.safeParse(req.query.relationTag);
      if (!parsed.success) {
        return reply.code(400).send({ error: `Invalid relationTag '${req.query.relationTag}'` });
      }
      relationTag = parsed.data;
    }
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const feedback = repo.listStyleFeedback({
      contactId: req.query.contactId,
      relationTag,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return { feedback };
  });

  app.get<{
    Querystring: { eventType?: string; channelId?: string; actionId?: string; limit?: string };
  }>("/api/v1/audit-logs", async (req) => {
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const logs = repo.listAuditLogs({
      eventType: req.query.eventType,
      channelId: req.query.channelId,
      actionId: req.query.actionId,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    return { logs };
  });

  // ── Simulator Endpoints (FR-01) ─────────────────────────────────────────────

  app.post("/api/v1/simulator/inject", async (req, reply) => {
    const parsed = SimulatorInjectRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid simulator inject payload", details: parsed.error.issues });
    }
    const result = await orchestrator.ingestMessage(parsed.data);
    return result;
  });

  app.post("/api/v1/simulator/batch", async (req, reply) => {
    const parsed = SimulatorBatchRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid simulator batch payload", details: parsed.error.issues });
    }
    const results = [];
    for (let i = 0; i < parsed.data.messages.length; i += 1) {
      if (i > 0 && parsed.data.intervalMs > 0) {
        await sleep(parsed.data.intervalMs);
      }
      const res = await orchestrator.ingestMessage(parsed.data.messages[i]);
      results.push(res);
    }
    return { count: results.length, results };
  });

  // ── Feishu Adapter Callbacks (FR-12, TC-108..110, P1-4) ─────────────────────

  app.post("/api/v1/adapters/feishu/card-action", async (req, reply) => {
    const payload = (req.body ?? {}) as FeishuCardActionPayload;
    const result = await feishuAdapter.handleCardAction(payload, orchestrator);
    return reply.code(result.statusCode).send(result.body);
  });

  app.post("/api/v1/adapters/feishu/events", async (req, reply) => {
    const payload = (req.body ?? {}) as FeishuReceiveEventPayload;
    // P1-4: Enforce verificationToken BEFORE challenge response when configured
    if (!feishuAdapter.verifyEventToken(payload)) {
      return reply.code(401).send({ ok: false, error: "Invalid Feishu verification token" });
    }
    if (payload.challenge) {
      return reply.code(200).send({ challenge: payload.challenge });
    }
    const normalized = feishuAdapter.parseReceiveEvent(payload, "feishu-main");
    if (!normalized) {
      return { ok: true, ignored: true };
    }
    const ingested = await orchestrator.ingestMessage(normalized);
    return { ok: true, ignored: false, ...ingested };
  });

  // ── WeCom Official App Callback Events ──────────────────────────────────────

  app.get<{ Querystring: { echostr?: string } }>("/api/v1/adapters/wecom/events", async (req, reply) => {
    if (req.query.echostr) {
      return reply.type("text/plain").code(200).send(req.query.echostr);
    }
    return { ok: true };
  });

  app.post("/api/v1/adapters/wecom/events", async (req, reply) => {
    const body = req.body as string | Record<string, unknown> | undefined;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      if (typeof body.challenge === "string") {
        return reply.code(200).send({ challenge: body.challenge });
      }
      if (typeof body.echostr === "string") {
        return reply.code(200).send({ echostr: body.echostr });
      }
    }
    const normalized = weComAppAdapter.parseCallbackPayload(body, "wecom-app");
    if (!normalized) {
      return { ok: true, ignored: true };
    }
    const ingested = await orchestrator.ingestMessage(normalized);
    return { ok: true, ignored: false, ...ingested };
  });

  // ── Phase 6: Core Work Dashboard & Live Work-Progress Memory APIs ───────────

  app.get("/api/v1/work/dashboard", async () => {
    const trust = repo.buildWorkBoardTrustHeader();
    const items = repo.listWorkItems({ activeOnly: false });
    const drifts = repo.listWorkDrifts();
    const lastRun = repo.getLatestWorkReconcileRun();
    const externalSnapshots = loadExternalReadonlySnapshots();
    return {
      trust,
      items,
      drifts,
      lastRun,
      externalSnapshots: externalSnapshots.enabled ? externalSnapshots : undefined,
    };
  });

  app.get("/api/v1/work/items", async () => {
    return { items: repo.listWorkItems({ activeOnly: false }) };
  });

  app.post("/api/v1/work/items", async (req, reply) => {
    const parsed = CreateWorkItemRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid work item payload", details: parsed.error.issues });
    }
    const created = repo.createWorkItem(parsed.data);
    repo.createAuditLog({
      eventType: "work_item_created",
      detail: { workItemId: created.id, name: created.name, visibility: created.visibility },
    });
    eventBus.emit({
      type: "work.updated",
      payload: { workItemId: created.id, reason: "item_created", ts: new Date().toISOString() },
    });
    return reply.code(201).send({ item: created });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/work/items/:id", async (req, reply) => {
    const parsed = UpdateWorkItemRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid work item patch payload", details: parsed.error.issues });
    }
    const updated = repo.updateWorkItem(req.params.id, parsed.data);
    if (!updated) {
      return reply.code(404).send({ error: `WorkItem '${req.params.id}' not found` });
    }
    eventBus.emit({
      type: "work.updated",
      payload: { workItemId: updated.id, reason: "item_updated", ts: new Date().toISOString() },
    });
    return { item: updated };
  });

  app.delete<{ Params: { id: string } }>("/api/v1/work/items/:id", async (req, reply) => {
    const deleted = repo.deleteWorkItem(req.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: `WorkItem '${req.params.id}' not found` });
    }
    eventBus.emit({
      type: "work.updated",
      payload: { workItemId: req.params.id, reason: "item_deleted", ts: new Date().toISOString() },
    });
    return { deleted: true };
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/work/items/:id/promote-statement",
    async (req, reply) => {
      const parsed = PromoteWorkStatementRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: "Invalid promote statement payload", details: parsed.error.issues });
      }
      const targetItem = repo.getWorkItemById(req.params.id);
      if (!targetItem) {
        return reply.code(404).send({ error: `WorkItem '${req.params.id}' not found` });
      }

      // P1-14: Server-side eligibility verification when promoting from a specific action
      if (parsed.data.actionId) {
        const sourceAction = repo.getPendingActionById(parsed.data.actionId, false);
        if (!sourceAction) {
          return reply.code(404).send({ error: `Action '${parsed.data.actionId}' not found` });
        }
        const sourceChannel = repo.getChannelById(sourceAction.channelId);
        const sourceContact = repo.getContactById(sourceAction.contactId);
        if (!sourceChannel || sourceChannel.privacyDomain !== targetItem.privacyDomain) {
          return reply.code(400).send({
            error: "禁止将其他隐私域对话内容沉淀到该项目对外口径",
            errorCode: "PROMOTE_DOMAIN_MISMATCH",
          });
        }
        const citedThisItem = sourceAction.citations.some(
          (c) => c.sourceType === "work_progress" && c.sourceId === targetItem.id,
        );
        const contactAuthorized = Boolean(
          sourceContact &&
            repo.evaluateContactProjectAccess(sourceContact, sourceChannel, targetItem) !== null,
        );
        if (!citedThisItem && !contactAuthorized) {
          return reply.code(403).send({
            error: "来源待办未引用或未授权该项目，禁止盲目沉淀对外口径",
            errorCode: "PROMOTE_TARGET_NOT_ELIGIBLE",
          });
        }
      }

      const updated = repo.updateWorkItem(req.params.id, {
        ownerStatement: parsed.data.statement,
        ...(parsed.data.ownerEta !== undefined ? { ownerEta: parsed.data.ownerEta } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ error: `WorkItem '${req.params.id}' not found` });
      }
      repo.createAuditLog({
        eventType: "work_statement_promoted",
        actionId: parsed.data.actionId ?? null,
        detail: { workItemId: updated.id, name: updated.name },
      });
      eventBus.emit({
        type: "work.updated",
        payload: { workItemId: updated.id, reason: "statement_promoted", ts: new Date().toISOString() },
      });
      return { item: updated };
    },
  );

  app.post("/api/v1/work/pick-folder", async () => {
    try {
      if (process.platform === "darwin") {
        const script = [
          'set picked to choose folder with prompt "选择要登记的本地项目目录（按住 ⌘ 可多选）" with multiple selections allowed',
          'set out to ""',
          "repeat with f in picked",
          "  set out to out & POSIX path of f & linefeed",
          "end repeat",
          "return out",
        ].join("\n");
        const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], {
          timeout: 120_000,
        });
        const paths = stdout
          .split(/\r?\n/)
          .map((line) => {
            const t = line.trim();
            return t.length > 1 ? t.replace(/\/+$/, "") : t;
          })
          .filter(Boolean);
        return { paths, cancelled: paths.length === 0 };
      }
      if (process.platform === "win32") {
        const ps =
          "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择要登记的本地项目目录'; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }";
        const { stdout } = await execFileAsync(
          "powershell",
          ["-NoProfile", "-STA", "-Command", ps],
          { timeout: 120_000 },
        );
        const paths = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        return { paths, cancelled: paths.length === 0 };
      }
      const { stdout } = await execFileAsync(
        "zenity",
        ["--file-selection", "--directory", "--multiple", "--separator=\n"],
        { timeout: 120_000 },
      );
      const paths = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return { paths, cancelled: paths.length === 0 };
    } catch {
      // User cancelled OS dialog or headless environment without GUI picker
      return { paths: [], cancelled: true };
    }
  });

  app.post("/api/v1/work/reconcile", async (req, reply) => {
    const parsed = ReconcileWorkRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid reconcile payload", details: parsed.error.issues });
    }
    const run = await reconcileWorkDashboard(repo, {
      workItemId: parsed.data.workItemId,
      force: parsed.data.force,
    });
    eventBus.emit({
      type: "work.updated",
      payload: {
        workItemId: parsed.data.workItemId,
        reason: "manual_reconcile",
        ts: run.finishedAt,
      },
    });
    return {
      run,
      trust: repo.buildWorkBoardTrustHeader(),
      items: repo.listWorkItems({ activeOnly: false }),
      drifts: repo.listWorkDrifts(),
    };
  });

  app.post<{ Params: { id: string } }>("/api/v1/work/drifts/:id/ack", async (req, reply) => {
    const updated = repo.updateWorkDriftStatus(req.params.id, "acked");
    if (!updated) {
      return reply.code(404).send({ error: `WorkDrift '${req.params.id}' not found` });
    }
    return { drift: updated };
  });

  app.post<{ Params: { id: string } }>("/api/v1/work/drifts/:id/resolve", async (req, reply) => {
    const updated = repo.updateWorkDriftStatus(req.params.id, "resolved");
    if (!updated) {
      return reply.code(404).send({ error: `WorkDrift '${req.params.id}' not found` });
    }
    return { drift: updated };
  });

  app.post<{ Params: { id: string } }>("/api/v1/actions/:id/refresh-work", async (req) => {
    return orchestrator.refreshWorkForAction(req.params.id);
  });

  // ── Lifecycle Cleanup ───────────────────────────────────────────────────────

  const close = async () => {
    if (closed) return;
    closed = true;

    unsubscribeFeishuCardPush();

    for (const client of Array.from(sseClients)) {
      client.cleanup();
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }

    feishuAdapter.stopLongConnection();
    weComAppAdapter.disconnect();
    await orchestrator.shutdown();
    bridgeGateway.closeAll();
    oneBotAdapter.closeAll();
    await app.close();
    db.close();
  };

  return {
    app,
    db,
    repo,
    eventBus,
    orchestrator,
    bridgeGateway,
    oneBotAdapter,
    feishuAdapter,
    weComAppAdapter,
    connectFeishu,
    close,
  };
}
