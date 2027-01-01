import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { z } from "zod";
import { testLlmProfileConnectivity } from "@echo-relay/agent-runtime";
import {
  ALLOWED_API_KEY_ENV_REGEX,
  BindWeComContactRequestSchema,
  isWeComAxBinding,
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
  QuickDraftPolishRequestSchema,
  QuickDraftRequestSchema,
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
  WeComReviewRequestSchema,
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
  type WeComAppConnectRequest,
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

import { checkAccount, feishuEnvironment, restoreConfiguredChannels, weComEnvironment } from "./channel-startup.js";
import { extractCiphertext, openWeComCallback, type WeComQuery } from "./utils/wecom-callback.js";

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
  connectFeishu: (req: FeishuConnectRequest, fromEnv?: boolean) => Promise<Channel>;
  connectWeComApp: (req: WeComAppConnectRequest, fromEnv?: boolean) => Promise<Channel>;
  restoreConnections: (env: NodeJS.ProcessEnv) => Promise<void>;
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

// Manual imports and simulator calls cannot manufacture native bindings,
// including calls that try to occupy a future message id before the bridge.
function assertUnreservedInput(
  input: { channelId: string; contactExternalId: string; externalMsgId?: string },
  raw: unknown,
) {
  if (input.channelId !== "wecom-local") return;
  const meta = (raw as { meta?: Record<string, unknown> })?.meta;
  if (
    isWeComAxBinding(input.channelId, input.contactExternalId.trim()) ||
    input.externalMsgId?.trim().startsWith("axm_") ||
    meta?.source === "wecom_native_ax" ||
    meta?.tail_token !== undefined
  ) {
    throw new HttpStatusError(
      400,
      "本机企微的会话和消息编号仅供已核验的桥接连接使用。",
      "AX_GUARD_REQUIRED",
    );
  }
}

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

function profileKey(incoming: LlmProfile, stored?: LlmProfile | null) {
  if (incoming.apiKey?.trim() !== MASKED_API_KEY_PLACEHOLDER) return incoming.apiKey;
  const endpoint = (p: LlmProfile) => (p.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!stored?.apiKey || stored.id !== incoming.id || stored.provider !== incoming.provider ||
      endpoint(incoming) !== endpoint(stored)) {
    throw new HttpStatusError(400, "模型配置或服务地址已变化，请重新输入对应的 API Key。", "PROFILE_KEY_REQUIRED");
  }
  return stored.apiKey;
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

  const sharedBridgeToken = options.bridgeToken?.trim() || process.env.ECHORELAY_BRIDGE_TOKEN?.trim()
    || process.env.BRIDGE_TOKEN?.trim() || randomBytes(32).toString("hex");

  const bridgeGateway = new BridgeGateway(repo, eventBus, {
    bridgeToken: sharedBridgeToken,
    sendTimeoutMs: options.bridgeSendTimeoutMs,
    onAxInterruption: () => orchestratorRef?.interruptWeComBridge(),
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
          wecomRecovered: frame.meta.wecom_recovered === true,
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
      options.onebotToken?.trim() || process.env.ECHORELAY_ONEBOT_TOKEN?.trim() || sharedBridgeToken,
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

  const connectFeishu = async (rawReq: FeishuConnectRequest, fromEnv = false): Promise<Channel> => {
    checkAccount(repo, "feishu-main", { appId: rawReq.appId, domain: rawReq.domain ?? "feishu" },
      [rawReq.appSecret, rawReq.verificationToken]);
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

    if (resolvedReq.appSecret === MASKED_API_KEY_PLACEHOLDER) {
      throw new HttpStatusError(400, "请重新输入飞书应用密钥");
    }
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
                appSecret: fromEnv ? "" : resolvedReq.appSecret.trim(),
                fromEnv,
                autoConnect: true,
                ownerOpenId: resolvedReq.ownerOpenId?.trim() ?? "",
                verificationToken: fromEnv ? "" : resolvedReq.verificationToken?.trim() ?? "",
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

  const connectWeComApp = async (request: WeComAppConnectRequest, fromEnv = false): Promise<Channel> => {
    checkAccount(repo, "wecom-app", { corpId: request.corpId, agentId: request.agentId },
      [request.corpSecret, request.token, request.encodingAesKey]);
    const saved = repo.getChannelById("wecom-app")!.config;
    const secrets = preserveMaskedChannelSecrets({
      corpSecret: request.corpSecret, token: request.token, encodingAesKey: request.encodingAesKey,
    }, saved);
    const corpSecret = String(secrets.corpSecret ?? "").trim();
    const token = String(secrets.token ?? "").trim();
    const encodingAesKey = String(secrets.encodingAesKey ?? "").trim();
    if (!corpSecret || corpSecret === MASKED_API_KEY_PLACEHOLDER) {
      throw new HttpStatusError(400, "请提供企业微信应用密钥");
    }
    if (Boolean(token) !== Boolean(encodingAesKey) || (encodingAesKey && !/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey))) {
      throw new HttpStatusError(400, "接收企微消息需要同时配置 Token 与 43 位 EncodingAESKey");
    }
    const agentId = request.agentId.trim();
    const corpId = request.corpId.trim();
    const { tokenExpiresAt } = await weComAppAdapter.verifyAndConnect({
      ...request, corpId, agentId, corpSecret, token, encodingAesKey,
    });
    const updated = repo.updateChannelStatus("wecom-app", "online", new Date().toISOString(), {
      corpId, agentId, tokenExpiresAt, autoConnect: true, fromEnv,
      corpSecret: fromEnv ? "" : corpSecret,
      token: fromEnv ? "" : token,
      encodingAesKey: fromEnv ? "" : encodingAesKey,
      callbackEnabled: Boolean(token && encodingAesKey),
    })!;
    repo.createAuditLog({ eventType: "wecom_app_connected", channelId: "wecom-app", detail: { corpId, agentId } });
    eventBus.emit({ type: "channel.updated", payload: maskChannelForResponse(updated) });
    return updated;
  };

  let channelEnv = process.env;
  const restoreConnections = (env: NodeJS.ProcessEnv) => {
    channelEnv = env;
    return restoreConfiguredChannels({ repo, connectFeishu, connectWeComApp, oneBotAdapter }, env);
  };

  // Auto-push L2/L3 approval cards to owner's Feishu mobile DM when Feishu is online & ownerOpenId is configured
  const unsubscribeFeishuCardPush = eventBus.subscribe((ev) => {
    if (closed || ev.type !== "action.created") return;
    const action = ev.payload;
    // Authorization for the Feishu bot does not also authorize exporting
    // simulations or conversations from other messengers to its mobile cards.
    if (action.channelId !== "feishu-main") return;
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

  for (const id of ["wecom-app", "feishu-main"]) {
    if (repo.getChannelById(id)?.status !== "offline") repo.updateChannelStatus(id, "offline");
  }

  const app = Fastify({
    logger: options.logger ?? false,
    // Callback query strings carry signatures. Request bodies and auth headers
    // must also stay outside routine logs.
    logController: new LogController({ disableRequestLogging: true }),
  });

  // Support XML callbacks (e.g. WeCom Official App callback events)
  app.addContentTypeParser(
    ["application/xml", "text/xml"],
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, typeof body === "string" ? body : body.toString("utf8"));
    },
  );

  const desktopSessionToken = options.desktopSessionToken?.trim() ||
    process.env.ECHORELAY_DESKTOP_TOKEN?.trim() || process.env.ECHORELAY_ADMIN_TOKEN?.trim() ||
    process.env.ECHORELAY_API_TOKEN?.trim() || "";
  const nowProvider = options.orchestratorOptions?.nowProvider ?? (() => new Date());

  const isLoopbackIp = (ip: string | undefined): boolean => {
    const clean = (ip ?? "").trim().toLowerCase();
    return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
  };

  // SEC-501 / P0-3 / P0-01: Enforce session auth in desktop/admin mode, Origin checks,
  // and loopback-only protection for work dashboard & scanner endpoints when unauthenticated
  app.addHook("onRequest", async (req, reply) => {
    if (closed) return reply.code(503).send({ error: "Server closing" });
    const pathname = req.routeOptions.url ?? "";
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      return reply.code(403).send({ error: "Origin not allowed", errorCode: "FORBIDDEN_ORIGIN" });
    }
    if (req.method === "OPTIONS" || pathname === "/api/v1/health" || pathname.startsWith("/ws/")) return;
    // Platform callbacks carry their own mandatory authentication. In particular
    // never require the platform to know the operator's desktop/admin token.
    if (pathname === "/api/v1/adapters/wecom/events") return;
    if (pathname === "/api/v1/adapters/feishu/events" || pathname === "/api/v1/adapters/feishu/card-action") {
      if (repo.getChannelById("feishu-main")?.config.autoConnect === false) {
        return reply.code(403).send({ error: "飞书应用已断开" });
      }
      if (feishuAdapter.verificationToken?.trim()) return;
      if (!feishuAdapter.allowOfflineMock) {
        return reply.code(403).send({ error: "飞书 HTTP 回调未启用，请使用长连接或配置 Verification Token" });
      }
    }

    if (desktopSessionToken) {
      const authHeader = req.headers.authorization?.trim() ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token || !safeBearerEquals(token, desktopSessionToken)) {
        return reply.code(401).send({ error: "管理令牌缺失或不正确", errorCode: "UNAUTHORIZED" });
      }
    } else if (!isLoopbackIp(req.ip)) {
      return reply.code(403).send({
        error: "管理接口仅允许本机访问。远程使用请配置 ECHORELAY_ADMIN_TOKEN。",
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
      authRequired: Boolean(desktopSessionToken),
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
          updatedAt: a.updatedAt,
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
          updatedAt: a.updatedAt,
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
        updatedAt: a.updatedAt,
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
    const action = repo.getPendingActionById(req.params.id, false);
    // Keep the actionable offline/minimized diagnostic for older clients.
    // approveAction enforces the required version again before any change.
    if (action && parsed.data.expectedUpdatedAt !== undefined)
      orchestrator.checkApprovalVersion(action, parsed.data.expectedUpdatedAt);
    if (
      action?.channelId === "wecom-local" &&
      (action.status === "pending" || action.status === "buffering") &&
      isWeComAxBinding(action.channelId, repo.getContactById(action.contactId)?.externalId ?? "")
    ) {
      if (!bridgeGateway.isConnected("wecom-local") || !bridgeGateway.hasAxGuard()) {
        return reply.code(409).send({
          errorCode: "AX_BRIDGE_OFFLINE",
          error: "企微本机桥暂未连接，请恢复后重新核对。审批已保留，未发送。",
        });
      }
      const health = bridgeGateway.getAxHealth();
      if (health?.continuity?.phase === "blocked") {
        return reply.code(409).send({
          errorCode: "AX_ANCHOR_UNAVAILABLE",
          error: health.continuity.reason === "not_at_bottom"
            ? "请将企微当前会话滚动到底部，完整显示最后一条消息。审批已保留，未发送。"
            : "请在企微中核对当前会话并处理未发送的草稿。审批已保留，未发送。",
        });
      }
      if (health?.continuity?.phase === "paused" || health?.ownerMode === "conflict") {
        const minimized = health.continuity?.reason === "minimized";
        return reply.code(409).send({
          errorCode: minimized ? "AX_WINDOW_MINIMIZED" : "AX_SIDEBAR_UNAVAILABLE",
          error: minimized
            ? "请先还原企微并核对最新来信。审批已保留，未发送。"
            : "企微窗口暂不可核对。审批已保留，未发送。",
        });
      }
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

  // ── Stateless Quick-Draft (Clipboard Workflow) ─────────────────────────────

  app.post("/api/v1/quick-draft", async (req, reply) => {
    const parsed = QuickDraftRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid quick-draft payload", details: parsed.error.issues });
    }
    return orchestrator.quickDraft(parsed.data);
  });

  app.post("/api/v1/quick-draft/polish", async (req, reply) => {
    const parsed = QuickDraftPolishRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid quick-draft polish payload", details: parsed.error.issues });
    }
    return orchestrator.quickPolish(parsed.data);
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
    assertUnreservedInput(parsed.data, req.body);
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
    if (isWeComAxBinding(parsed.data.channelId, parsed.data.externalId.trim())) {
      return reply.code(400).send({ error: "本机企微绑定仅能通过已核验的企微桥建立。" });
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
    const prior = repo.getContactById(req.params.id);
    const patch = parsed.data;
    // An editor can stay open while the native window, account or visible
    // rows change. Only increases in automation authority require a fresh
    // sidebar. Removing a permission must still work with the bridge down.
    if (
      prior && isWeComAxBinding(prior.channelId, prior.externalId) &&
      ((patch.autoWhitelist === true && !prior.autoWhitelist) ||
        (patch.replyMode === "auto" && prior.replyMode !== "auto" && (patch.autoWhitelist ?? prior.autoWhitelist)))
    ) {
      const snapshot = await bridgeGateway.listWeComLiveContacts(true);
      const target = bridgeGateway.getVerifiedLiveBinding(prior.externalId, snapshot);
      if (!target || target.displayName !== prior.displayName ||
          target.disambiguationHint !== prior.disambiguationHint || target.chatType !== prior.chatType) {
        return reply.code(409).send({
          errorCode: "AX_BINDING_STALE", error: "无法核对当前企微会话，未开启托管。请刷新并重新核对绑定。",
        });
      }
      // A revocation that landed during the round trip must win, even if it
      // simply reaffirmed the previous draft-only settings.
      const contact = repo.transaction(() => {
        const current = repo.getContactById(prior.id);
        return current?.updatedAt === prior.updatedAt ? repo.updateContact(prior.id, patch) : null;
      });
      if (!contact) return reply.code(409).send({
        errorCode: "AX_BINDING_STALE", error: "核对期间联系人规则已更新，请刷新后确认当前设置。",
      });
      return { contact };
    }
    const contact = repo.updateContact(req.params.id, patch);
    if (!contact) {
      return reply.code(404).send({ error: `Contact '${req.params.id}' not found` });
    }
    if (prior?.autoWhitelist && prior.replyMode === "auto" && isWeComAxBinding(prior.channelId, prior.externalId) &&
        (!contact.autoWhitelist || contact.replyMode !== "auto")) {
      orchestrator.revokeWeComAuto(contact.id);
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

    // Account selection and lifecycle belong to the connect/disconnect APIs.
    // Generic UI preferences must not make a saved grant refer to another account.
    const managedKeys = ["appId", "domain", "corpId", "agentId", "selfId", "ownerOpenId",
      "autoConnect", "fromEnv", "wsUrl", "connectionMode", "callbackEnabled"];
    if (parsed.data.config && managedKeys.some((key) => key in parsed.data.config!
        && parsed.data.config![key] !== existing.config[key])) {
      return reply.code(400).send({ error: "请通过通道连接和断开操作管理账号。" });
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
    const fromEnv = z.object({ fromEnv: z.literal(true) }).strict().safeParse(req.body).success;
    const parsed = FeishuConnectRequestSchema.safeParse(fromEnv ? feishuEnvironment(channelEnv) : req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid Feishu connect payload", details: parsed.error.issues });
    }
    const channel = await connectFeishu({ ...parsed.data, validateRemote: true }, fromEnv);
    return { ok: true, channel: maskChannelForResponse(channel) };
  });

  app.post("/api/v1/channels/feishu/disconnect", async () => {
    repo.updateChannelConfig("feishu-main", { config: { autoConnect: false } });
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
    if (parsed.data.accessToken === MASKED_API_KEY_PLACEHOLDER &&
        (parsed.data.wsUrl.trim() !== existingCfg.wsUrl || !existingCfg.accessToken)) {
      return reply.code(400).send({ error: "请为新的 OneBot 地址重新输入访问令牌。" });
    }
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
    const fromEnv = z.object({ fromEnv: z.literal(true) }).strict().safeParse(req.body).success;
    const parsed = WeComAppConnectRequestSchema.safeParse(fromEnv ? weComEnvironment(channelEnv) : req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid WeCom App connect payload", details: parsed.error.issues });
    }

    const channel = await connectWeComApp({ ...parsed.data, validateRemote: true }, fromEnv);
    return { ok: true, channel: maskChannelForResponse(channel) };
  });

  app.post("/api/v1/channels/wecom-app/disconnect", async () => {
    weComAppAdapter.disconnect();
    const updated = repo.updateChannelStatus("wecom-app", "offline", null, { autoConnect: false }) ?? repo.getChannelById("wecom-app")!;
    repo.createAuditLog({
      eventType: "wecom_app_disconnected",
      channelId: "wecom-app",
      detail: {},
    });
    const masked = maskChannelForResponse(updated);
    eventBus.emit({ type: "channel.updated", payload: masked });
    return { ok: true, channel: masked };
  });

  app.get<{ Querystring: {approvalActionId?:string} }>("/api/v1/channels/wecom-local/diagnostics", async (req, reply) => {
    const actionId = req.query.approvalActionId;
    if (
      actionId !== undefined &&
      (typeof actionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(actionId))
    ) {
      return reply.code(400).send({ error: "无效的待办编号。" });
    }
    const approvalCheck = actionId ? await bridgeGateway.checkWeComApproval(actionId) : undefined;
    const archivePath =
      options.wecomArchiveDbPath ??
      join(homedir(), ".local/share/wecom-bridge/archive/archive.db");
    const isWindows = process.platform === "win32";
    const nativeBinName = isWindows ? "wecom-uia.exe" : "wecom-ax";
    const envAxBin = process.env.WECOM_AX_BIN?.trim() || "";
    const packagedAxBin = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "wecom",
      nativeBinName,
    );
    const builtinAxBin = join(
      process.cwd(),
      "bridges/wecom-local-bridge/dist",
      nativeBinName,
    );
    const wecomBinPath =
      options.wecomBinPath ??
      (envAxBin && existsSync(envAxBin)
        ? envAxBin
        : existsSync(packagedAxBin)
          ? packagedAxBin
          : existsSync(builtinAxBin)
            ? builtinAxBin
            : join(homedir(), ".local/bin/wecom"));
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
    // An HTTP diagnostics request must never launch the CLI or another AX
    // process. Only the current negotiated socket may report a recent probe.
    const axHealth = bridgeGateway.getAxHealth();
    const probe = axHealth?.ownerMode === "standalone" || axHealth?.ownerMode === "paired"
      ? axHealth.probe : undefined;
    const wecomRunning = probe?.running === true;
    const axAuthorized = probe?.trusted === true;
    const axProbed = !!probe;
    const autoPrefix = null;
    const statusSummary = axHealth?.ownerMode === "conflict"
      ? "旧桥未接入或已被更改，本机操作暂停。"
      : !probe ? "暂无本机探测结果" : probe.running ? "企业微信运行中" : "企业微信未运行";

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
      axProbed,
      axGuardNegotiated: bridgeGateway.hasAxGuard(),
      axHealth,
      ...(approvalCheck ? {approvalCheck} : {}),
      autoPrefix,
      statusSummary,
      bridgeOnline,
      bridgeDryRun,
      hostPlatform: process.platform,
      liveSendCommand: isWindows ? "" : "./scripts/start-wecom-live.sh",
      axSettingsCommand: isWindows
        ? ""
        : 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"',
    };
  });

  app.get<{ Querystring: { refresh?: string } }>(
    "/api/v1/channels/wecom-local/live-chats",
    async (req) => {
      const refresh = req.query.refresh !== "false";
      const snap = await bridgeGateway.listWeComLiveContacts(refresh);
      const wecomContacts = repo.listContacts("wecom-local");
      const byExternalId = new Map(wecomContacts.map((c) => [c.externalId, c]));
      const legacyNames = new Set(
        wecomContacts
          .filter((c) => !isWeComAxBinding("wecom-local", c.externalId))
          .map((c) => c.displayName.trim().toLowerCase()),
      );

      const chats = snap.contacts.map((item) => {
        const existing = byExternalId.get(item.externalId);
        return {
          externalId: item.externalId,
          displayName: item.displayName,
          disambiguationHint: item.disambiguationHint,
          chatType: item.chatType,
          selected: item.selected,
          unreadCount: item.unreadCount,
          boundContactId: existing?.id ?? null,
          ...(item.selected && existing ? { hasMessages: repo.contactHasMessages(existing.id) } : {}),
          replyMode: existing?.replyMode ?? null,
          autoWhitelist: existing?.autoWhitelist ?? false,
          hasLegacyHistory: legacyNames.has(item.displayName.trim().toLowerCase()),
        };
      });

      const activeExternalIds = snap.ok ? snap.contacts.map((c) => c.externalId) : null;
      const activeSet = activeExternalIds ? new Set(activeExternalIds) : null;
      const staleBoundContactIds = activeSet
        ? wecomContacts
            .filter((c) => isWeComAxBinding("wecom-local", c.externalId) && !activeSet.has(c.externalId))
            .map((c) => c.id)
        : [];

      return {
        ok: snap.ok,
        bridgeOnline: snap.bridgeOnline,
        bridgeDryRun: snap.bridgeDryRun,
        conflictCount: snap.conflictCount,
        errorCode: snap.errorCode,
        chats,
        activeExternalIds,
        staleBoundContactIds,
        axHealth: bridgeGateway.getAxHealth(),
        ...repo.listWeComLocalProfiles(),
      };
    },
  );

  app.post("/api/v1/channels/wecom-local/review", async (req, reply) => {
    const parsed = WeComReviewRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, errorCode: "INVALID_REVIEW", error: "无效的企微复核请求。" });
    }
    const result = await bridgeGateway.reviewWeCom(parsed.data);
    return reply.code(result.ok ? 200 : 409).send(result);
  });

  app.post("/api/v1/channels/wecom-local/bind", async (req, reply) => {
    const parsed = BindWeComContactRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid WeCom bind payload", details: parsed.error.issues });
    }
    if (!bridgeGateway.isConnected("wecom-local") || !bridgeGateway.hasAxGuard()) {
      return reply.code(409).send({
        error: "企微本机桥未连接或未完成安全握手，请确认企业微信与桌面桥正在运行。",
        errorCode: "AX_BRIDGE_OFFLINE",
      });
    }
    const { rebindFromContactId, replyMode, autoWhitelist } = parsed.data;
    const externalId = parsed.data.externalId.trim();
    // A fresh native lookup is asynchronous. Do not let an earlier grant
    // replace a more recent revocation on either side of a rebind.
    const expected = autoWhitelist ? {
      target: repo.getContactByExternalId("wecom-local", externalId)?.updatedAt,
      source: rebindFromContactId ? repo.getContactById(rebindFromContactId)?.updatedAt : undefined,
    } : undefined;
    // New peers must re-attest even a first bind. Old guarded v1 peers can
    // still use their current picker proof for a non-migrating bind only.
    const previous = bridgeGateway.getVerifiedLiveBinding(externalId);
    const snapshot = rebindFromContactId || bridgeGateway.requiresFreshWeComBinding()
      ? await bridgeGateway.listWeComLiveContacts(true)
      : null;
    const live = bridgeGateway.getVerifiedLiveBinding(externalId, snapshot);
    if (!live) {
      return reply.code(409).send({
        error: "该企微会话绑定已失效，请刷新企微列表后重新选择。",
        errorCode: "AX_BINDING_STALE",
      });
    }
    if (
      (previous && previous.chatType !== live.chatType) ||
      live.displayName !== parsed.data.displayName ||
      live.disambiguationHint !== parsed.data.disambiguationHint
    ) {
      return reply.code(409).send({
        error: "该企微会话的姓名或部门已变化，请刷新企微列表后重新核对。",
        errorCode: "AX_IDENTITY_CHANGED",
      });
    }

    const prior = repo.getContactByExternalId("wecom-local", externalId);
    const result = repo.bindWeComLocalContact(
      { ...live, replyMode, autoWhitelist },
      rebindFromContactId && snapshot
        ? { fromContactId: rebindFromContactId, activeIds: new Set(snapshot.contacts.map((c) => c.externalId)) }
        : undefined,
      expected,
    );
    if (!result.ok) return reply.code(409).send(result);
    if (prior?.autoWhitelist && prior.replyMode === "auto" &&
        (!result.contact.autoWhitelist || result.contact.replyMode !== "auto")) {
      orchestrator.revokeWeComAuto(result.contact.id);
    }
    if (rebindFromContactId) orchestrator.revokeWeComAuto(rebindFromContactId);
    for (const action of result.expired) eventBus.emit({ type: "action.updated", payload: action });
    return reply.code(200).send({ ok: true, contact: result.contact, profileId: result.profileId });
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
    let skippedIdentityConflicts = 0;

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
                 c.subtitle, c.is_group, c.category, c.matches
          FROM messages m
          JOIN (
            SELECT LOWER(TRIM(chat_name)) AS name_key, COUNT(*) AS matches, MIN(subtitle) AS subtitle,
                   MIN(is_group) AS is_group, MIN(category) AS category
            FROM chats GROUP BY LOWER(TRIM(chat_name))
          ) c ON c.name_key = LOWER(TRIM(m.chat_name))
          WHERE c.matches > 1 OR c.category != 'broadcast_channel'
          ORDER BY m.id DESC
          LIMIT ?
        `,
        )
        .all(parsed.data.limit) as Array<Record<string, unknown>>;

      // Process chronologically (oldest -> newest) without triggering pending actions
      for (const row of rows.reverse()) {
        const chatName = String(row.chat_name ?? "").trim();
        if (!chatName) continue;
        if (Number(row.matches) !== 1) {
          skippedIdentityConflicts++;
          continue;
        }
        const category = row.category ? String(row.category) : undefined;
        if (isWeComSystemOrOaChat(chatName, category, extraIgnoreChats)) {
          skippedSystemChats += 1;
          continue;
        }

        const isGroup = isLikelyWeComGroupName(chatName, row.is_group as boolean | number | null);
        const subtitle = String(row.subtitle ?? "");
        const externalMsgId =
          typeof row.msg_fp === "string" && row.msg_fp.trim() ? row.msg_fp.trim() : String(row.id);

        if (repo.getMessageByExternalId("wecom-local", externalMsgId)) {
          skippedDuplicates += 1;
          continue;
        }

        const existingContact = repo.getContactByExternalId("wecom-local", chatName);
        if (
          isWeComAxBinding("wecom-local", chatName) ||
          externalMsgId.startsWith("axm_") ||
          (existingContact &&
            (existingContact.displayName !== chatName ||
              existingContact.disambiguationHint !== subtitle ||
              existingContact.chatType !== (isGroup ? "group" : "direct")))
        ) {
          skippedIdentityConflicts++;
          continue;
        }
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
        skippedIdentityConflicts,
        archivePath,
      },
    });

    return {
      ok: true,
      importedContacts,
      importedMessages,
      skippedDuplicates,
      skippedSystemChats,
      skippedIdentityConflicts,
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
        sanitizedProfiles.push({
          ...incoming,
          apiKey: profileKey(incoming, prev),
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
      targetProfile = {
        ...inlineProfile,
        apiKey: profileKey(inlineProfile, repo.findLlmProfileById(inlineProfile.id)),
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

  const assertSimulator = (entry: z.infer<typeof SimulatorInjectRequestSchema>) => {
    if (repo.getChannelById(entry.channelId)?.platform !== "simulator") {
      throw new HttpStatusError(400, "仅可向模拟通道投递演练消息", "SIMULATOR_CHANNEL_REQUIRED");
    }
  };

  app.post("/api/v1/simulator/inject", async (req, reply) => {
    const parsed = SimulatorInjectRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Invalid simulator inject payload", details: parsed.error.issues });
    }
    assertSimulator(parsed.data);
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
    for (const entry of parsed.data.messages) assertSimulator(entry);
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
    await orchestrator.ingestMessage(normalized, { waitForAction: false });
    return { ok: true };
  });

  // ── WeCom Official App Callback Events ──────────────────────────────────────
  app.get<{ Querystring: WeComQuery }>("/api/v1/adapters/wecom/events", async (req, reply) => {
    const challenge = openWeComCallback(weComAppAdapter, req.query, req.query.echostr);
    return reply.type("text/plain").send(challenge);
  });

  app.post<{ Querystring: WeComQuery }>("/api/v1/adapters/wecom/events", async (req, reply) => {
    const xml = openWeComCallback(weComAppAdapter, req.query, extractCiphertext(req.body));
    const normalized = weComAppAdapter.parseCallbackPayload(xml, "wecom-app");
    if (!normalized && !/<MsgType>\s*(?:<!\[CDATA\[event\]\]>|event)\s*<\/MsgType>/i.test(xml)) {
      throw new HttpStatusError(400, "企微回调消息缺少必要字段或接收方不匹配");
    }
    if (normalized) {
      if (normalized.meta?.agentId !== weComAppAdapter.agentId ||
          normalized.meta?.toUserName !== weComAppAdapter.corpId) {
        throw new HttpStatusError(403, "企微回调接收方与应用不一致");
      }
      await orchestrator.ingestMessage(normalized, { waitForAction: false });
    }
    return reply.type("text/plain").send("success");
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
    connectWeComApp,
    restoreConnections,
    close,
  };
}
