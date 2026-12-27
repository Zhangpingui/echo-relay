import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer } from "./app.js";

const currentDir = dirname(fileURLToPath(import.meta.url));
const candidateRepoRoot = resolve(currentDir, "../../..");
const repoRoot = existsSync(resolve(candidateRepoRoot, "package.json"))
  ? candidateRepoRoot
  : process.cwd();

/**
 * Automatically loads local `.env` (repo root or cwd) using Node 24's built-in
 * `process.loadEnvFile` without overwriting already-exported shell variables.
 */
function loadLocalDotEnvIfPresent(): void {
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

const port = Number(process.env.PORT ?? 4100);
const host = process.env.HOST ?? "127.0.0.1";
const rawDbPath =
  process.env.ECHORELAY_DB_PATH ??
  process.env.DATABASE_PATH ??
  "data/agent_relay.db";
const dbPath =
  rawDbPath === ":memory:" || isAbsolute(rawDbPath)
    ? rawDbPath
    : resolve(repoRoot, rawDbPath);
const seedDemoData = process.env.ECHORELAY_SEED_DEMO === "true";
const bridgeToken =
  process.env.ECHORELAY_BRIDGE_TOKEN ?? process.env.BRIDGE_TOKEN ?? "dev-bridge-token";

async function main(): Promise<void> {
  const server = await buildServer({
    dbPath,
    seedDemoData,
    bridgeToken,
    allowMetaTestOptions: false,
    feishuOptions: { allowOfflineMock: false },
    logger: process.env.NODE_ENV !== "test",
  });

  const shutdown = async (signal: string) => {
    console.log(`\n[EchoRelay Server] Received ${signal}, shutting down cleanly...`);
    await server.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await server.app.listen({ port, host });
  console.log(`[EchoRelay Server] Listening on http://${host}:${port}`);
  console.log(`[EchoRelay Server] SQLite DB: ${dbPath}`);
  console.log(`[EchoRelay Server] Bridge WS: ws://${host}:${port}/ws/bridge/:channelId`);
  console.log(`[EchoRelay Server] OneBot WS: ws://${host}:${port}/ws/onebot/:channelId`);

  if (process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET) {
    try {
      await server.connectFeishu({
        appId: process.env.FEISHU_APP_ID,
        appSecret: process.env.FEISHU_APP_SECRET,
        ownerOpenId: process.env.FEISHU_OWNER_OPEN_ID,
        verificationToken: process.env.FEISHU_VERIFICATION_TOKEN,
        domain: process.env.FEISHU_DOMAIN === "lark" ? "lark" : "feishu",
        validateRemote: true,
      });
      console.log("[EchoRelay Server] Feishu WSClient long-connection established automatically");
    } catch (err) {
      console.error(
        "[EchoRelay Server] Auto-connecting Feishu WSClient failed (continuing startup):",
        err instanceof Error ? err.message : err,
      );
    }
  }
}

main().catch((err) => {
  console.error("[EchoRelay Server] Fatal startup error:", err);
  process.exit(1);
});
