import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const web = join(root, "apps/web");
const require = createRequire(join(web, "package.json"));

function port(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(name + " must be an integer from 1 to 65535");
  }
  return parsed;
}

async function preflight(host, port) {
  const socket = createServer();
  await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen({ host, port, exclusive: true }, () => socket.close(resolve));
  });
}

function devPrerequisites(env) {
  // Always refresh both local packages. Existing dist files may belong to another checkout.
  for (const name of ["shared", "agent-runtime"]) {
    const result = spawnSync(process.execPath, [
      require.resolve("typescript/bin/tsc"), "-p", join(root, "packages", name, "tsconfig.json"),
    ], { stdio: "inherit", cwd: root, env });
    if (result.status !== 0) throw result.error || new Error("Could not build @echo-relay/" + name);
  }
}

export async function launch(dev) {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("EchoRelay 需要 Node.js 24 或更高版本");
  if (process.env.ECHORELAY_SKIP_DOTENV !== "true" && existsSync(join(root, ".env"))) {
    process.loadEnvFile(join(root, ".env"));
  }
  const env = { ...process.env, ECHORELAY_SKIP_DOTENV: "true" };
  const apiPort = port(env.PORT || "4100", "PORT");
  const webPort = port(env.WEB_PORT || "3100", "WEB_PORT");
  const host = env.HOST || "127.0.0.1";
  const webHost = env.WEB_HOST || "127.0.0.1";
  if (apiPort === webPort) throw new Error("Web 和 API 需要不同的端口，请检查 WEB_PORT 与 PORT");
  const apiOrigin = new URL(env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:" + apiPort);
  if (!["http:", "https:"].includes(apiOrigin.protocol) || apiOrigin.username || apiOrigin.password ||
      apiOrigin.search || apiOrigin.hash || apiOrigin.pathname !== "/") {
    throw new Error("NEXT_PUBLIC_API_BASE_URL 仅可包含协议、主机和端口");
  }
  const withBridge = process.argv.includes("--with-wecom-bridge") || env.ECHORELAY_START_WECOM_BRIDGE === "true";
  const serverEntry = join(root, "apps/server", dev ? "src/index.ts" : "dist/index.js");
  const bridgeEntry = join(root, "bridges/wecom-local-bridge", dev ? "src/index.ts" : "dist/index.js");
  if (!dev && (!existsSync(serverEntry) || !existsSync(join(web, ".next/BUILD_ID")) ||
      (withBridge && !existsSync(bridgeEntry)))) throw new Error("构建产物不完整，请先运行 npm run build");
  // Check both ports before opening a database or starting any live channel.
  await preflight(host, apiPort);
  await preflight(webHost, webPort);
  if (dev) devPrerequisites(env);
  if (withBridge && (env.WECOM_TRANSPORT || "native_ax") === "native_ax") {
    if (!["darwin", "win32"].includes(process.platform)) {
      throw new Error("本机企微桥只支持 macOS 和 Windows，其他系统可使用企业微信官方应用通道。");
    }
    const helper = env.WECOM_AX_BIN || join(root, "bridges/wecom-local-bridge/dist",
      process.platform === "darwin" ? "wecom-ax" : "wecom-uia.exe");
    if (!env.WECOM_AX_BIN && (dev || !existsSync(helper))) {
      const args = [join(root, "bridges/wecom-local-bridge/scripts/build-native.mjs")];
      if (!existsSync(helper)) args.push("--require-native");
      const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
      if (result.status !== 0) throw result.error || new Error("无法构建企微本机助手");
    }
    if (!existsSync(helper)) throw new Error("找不到企微本机助手，请检查 WECOM_AX_BIN 或安装原生编译工具。");
  }
  env.PORT = String(apiPort);
  env.WEB_PORT = String(webPort);
  env.ECHORELAY_ALLOW_DYNAMIC_PORT = "false";
  if (withBridge) {
    env.ECHORELAY_BRIDGE_TOKEN = env.ECHORELAY_BRIDGE_TOKEN?.trim() || env.BRIDGE_TOKEN?.trim() || randomBytes(32).toString("hex");
    env.ECHORELAY_SERVER_URL ||= "ws://127.0.0.1:" + apiPort + "/ws/bridge/wecom-local";
  }

  const children = new Set();
  let stopping = false;
  let forceTimer;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const child of children) {
      if (child.stdin) child.stdin.end(); // Node sidecar EOF also works on Windows.
      else child.kill("SIGTERM");
    }
    forceTimer = setTimeout(() => {
      for (const child of children) child.kill("SIGKILL");
    }, 15000);
    forceTimer.unref();
  };
  function run(name, args, cwd, childEnv, useEof = false) {
    const child = spawn(process.execPath, args, {
      env: useEof ? { ...childEnv, ECHORELAY_EXIT_ON_PARENT_EOF: "true" } : childEnv,
      cwd, windowsHide: true, stdio: [useEof ? "pipe" : "ignore", "inherit", "inherit"],
    });
    children.add(child);
    child.once("error", (error) => {
      console.error("[EchoRelay]", name, error.message);
      stop(1);
    });
    child.once("exit", (code, signal) => {
      children.delete(child);
      if (!stopping) {
        console.error("[EchoRelay]", name, "意外退出", signal || code);
        stop(code || 1);
      }
      if (children.size === 0) clearTimeout(forceTimer);
    });
  }
  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));
  if (process.send) process.once("disconnect", () => stop(0));
  // Spawn executables directly so no npm/shell intermediary can leave an orphaned service.
  run("API", dev ? ["--watch", "--import", "tsx", serverEntry] : [serverEntry], root, env, !dev);
  const nextEnv = {
    ...env, ECHORELAY_WEB_API_ORIGIN: apiOrigin.origin, PORT: String(webPort),
    NODE_ENV: dev ? "development" : "production",
  };
  // The Next process needs the public URL only.
  for (const key of Object.keys(nextEnv)) {
    if (/^(FEISHU_|WECOM_|ECHORELAY_(?!WEB_API_ORIGIN$)|BRIDGE_TOKEN$)|(?:API_KEY|SECRET|ACCESS_TOKEN)$/.test(key)) delete nextEnv[key];
  }
  run("Web", [require.resolve("next/dist/bin/next"), dev ? "dev" : "start", "-H", webHost, "-p", String(webPort)], web, nextEnv);
  if (withBridge) run("WeCom", dev ? ["--import", "tsx", bridgeEntry] : [bridgeEntry], root, env, true);
}
