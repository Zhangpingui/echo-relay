import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer } from "./app.js";

const desktopMode = process.env.ECHORELAY_DESKTOP_MODE === "true";
const currentDir = dirname(fileURLToPath(import.meta.url));
const candidateRepoRoot = resolve(currentDir, "../../..");
const repoRoot = existsSync(resolve(candidateRepoRoot, "package.json"))
  ? candidateRepoRoot
  : process.cwd();

/**
 * Automatically loads local `.env` (repo root or cwd) using Node 24's built-in
 * `process.loadEnvFile` without overwriting already-exported shell variables.
 * Disabled in desktop sidecar mode to avoid reading unrelated cwd `.env` files.
 */
function loadLocalDotEnvIfPresent(): void {
  if (desktopMode || process.env.ECHORELAY_SKIP_DOTENV === "true") return;
  const candidates = [
    resolve(repoRoot, ".env"),
    resolve(process.cwd(), ".env"),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!existsSync(candidate)) continue;
    try {
      if (typeof process.loadEnvFile === "function") {
        process.loadEnvFile(candidate);
      }
      break;
    } catch {
      // Ignore unreadable or malformed optional .env file
    }
  }
}

loadLocalDotEnvIfPresent();

const preferredPort = Number(process.env.PORT ?? 4100);
if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
  throw new Error("PORT must be an integer between 0 and 65535");
}
const allowDynamicPortFallback =
  desktopMode || process.env.ECHORELAY_ALLOW_DYNAMIC_PORT === "true";
const host = desktopMode ? "127.0.0.1" : (process.env.HOST?.trim() || "127.0.0.1");
const rawDbPath =
  process.env.ECHORELAY_DB_PATH ??
  process.env.DATABASE_PATH ??
  "data/agent_relay.db";
const dbPath =
  rawDbPath === ":memory:" || isAbsolute(rawDbPath)
    ? rawDbPath
    : resolve(repoRoot, rawDbPath);
const seedDemoData = process.env.ECHORELAY_SEED_DEMO === "true";
const desktopSessionToken = process.env.ECHORELAY_DESKTOP_TOKEN?.trim()
  || process.env.ECHORELAY_ADMIN_TOKEN?.trim() || process.env.ECHORELAY_API_TOKEN?.trim();
if (!desktopSessionToken && (desktopMode || !["127.0.0.1", "localhost", "::1"].includes(host))) {
  throw new Error("设置 ECHORELAY_ADMIN_TOKEN 后才能监听非本机地址。桌面模式需要独立的会话令牌。");
}
const webPort = process.env.WEB_PORT || "3100";
const allowedOrigins = ["localhost", "127.0.0.1"].map((name) => `http://${name}:${webPort}`);

async function main(): Promise<void> {
  const server = await buildServer({
    dbPath,
    seedDemoData,
    allowedOrigins,
    desktopSessionToken,
    allowMetaTestOptions: false,
    feishuOptions: { allowOfflineMock: false },
    logger: process.env.NODE_ENV !== "test",
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[EchoRelay Server] Received ${signal}, shutting down cleanly...`);
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  // Cross-platform zero-orphan watchdog: exit immediately if parent Tauri supervisor dies
  if (process.env.ECHORELAY_EXIT_ON_PARENT_EOF === "true") {
    process.stdin.resume();
    process.stdin.once("end", () => {
      void shutdown("PARENT_EOF");
    });
    process.stdin.once("close", () => {
      void shutdown("PARENT_EOF");
    });
  }

  try {
    await server.app.listen({ port: preferredPort, host });
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "EADDRINUSE" && allowDynamicPortFallback && preferredPort !== 0) {
      await server.app.listen({ port: 0, host });
    } else {
      throw err;
    }
  }

  const addr = server.app.server.address() as AddressInfo | null;
  const actualPort = addr?.port ?? preferredPort;

  // Start background incremental work-progress reconciler (Phase 6, skipped in quiet hours)
  server.orchestrator.startWorkReconcileScheduler();

  // Structured readiness line parsed atomically by desktop sidecar supervisors
  console.log(
    `ECHORELAY_READY ${JSON.stringify({
      host,
      port: actualPort,
      authRequired: Boolean(desktopSessionToken),
    })}`,
  );
  console.log(`[EchoRelay Server] Listening on http://${host}:${actualPort}`);
  console.log(`[EchoRelay Server] SQLite DB: ${dbPath}`);
  console.log(`[EchoRelay Server] Bridge WS: ws://${host}:${actualPort}/ws/bridge/:channelId`);
  console.log(`[EchoRelay Server] OneBot WS: ws://${host}:${actualPort}/ws/onebot/:channelId`);

  // One broken provider must not prevent the workbench or other channels from starting.
  await server.restoreConnections(process.env);
}

main().catch((err) => {
  console.error("[EchoRelay Server] Fatal startup error:", err);
  process.exit(1);
});
