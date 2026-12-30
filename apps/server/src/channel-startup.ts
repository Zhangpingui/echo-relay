import { FeishuConnectRequestSchema, MASKED_API_KEY_PLACEHOLDER, OneBotConnectRequestSchema, WeComAppConnectRequestSchema } from "@echo-relay/shared";
import type { BuiltServer } from "./app.js";
import type { EchoRelayRepository } from "./db/repository.js";
import { HttpStatusError } from "./pipeline/orchestrator.js";

type ConnectionServices = Pick<BuiltServer, "repo" | "connectFeishu" | "connectWeComApp" | "oneBotAdapter">;

// A channel owns its history, permission grants and external identifiers. Those
// identifiers are not portable to another business, app or bot.
export function checkAccount(
  repo: EchoRelayRepository, channelId: string, principal: Record<string, string>,
  credentials: Array<string | undefined>,
) {
  const config = repo.getChannelById(channelId)?.config;
  const changed = config && Object.entries(principal).some(([key, value]) =>
    config[key] && String(config[key]) !== value.trim());
  if (changed && repo.channelHasContactsOrMessages(channelId)) {
    throw new HttpStatusError(409, "该通道已有联系人或历史。切换账号请使用独立数据库，避免沿用原有授权。", "CHANNEL_ACCOUNT_CHANGED");
  }
  if (changed && credentials.some(value => value?.trim() === MASKED_API_KEY_PLACEHOLDER)) {
    throw new HttpStatusError(400, "应用身份已变化，请重新输入该应用的凭据。", "CHANNEL_CREDENTIALS_REQUIRED");
  }
}

export function feishuEnvironment(env: NodeJS.ProcessEnv) {
  return {
    appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET,
    ownerOpenId: env.FEISHU_OWNER_OPEN_ID, verificationToken: env.FEISHU_VERIFICATION_TOKEN,
    domain: env.FEISHU_DOMAIN || "feishu",
  };
}

export function weComEnvironment(env: NodeJS.ProcessEnv) {
  return {
    corpId: env.WECOM_CORP_ID, agentId: env.WECOM_AGENT_ID, corpSecret: env.WECOM_CORP_SECRET,
    token: env.WECOM_CALLBACK_TOKEN, encodingAesKey: env.WECOM_ENCODING_AES_KEY,
  };
}

// This is invoked only by the actual entrypoint after listen(), never by unit
// tests constructing a server or while another instance still owns its port.
export async function restoreConfiguredChannels(
  services: ConnectionServices, env: NodeJS.ProcessEnv,
): Promise<void> {
  const { repo, connectFeishu, connectWeComApp, oneBotAdapter } = services;
  const restore = async (id: string, connect: (cfg: Record<string, unknown>) => Promise<unknown>) => {
    const cfg = repo.getChannelById(id)?.config;
    if (!cfg || cfg.autoConnect === false) return;
    try {
      await connect(cfg);
    } catch {
      // Provider exceptions may carry API URLs or credentials.
      console.warn("[EchoRelay] 未能自动连接 " + id + "，请在「设置 → 消息通道」检查配置。");
    }
  };

  await Promise.all([
    restore("feishu-main", async (cfg) => {
      if (env.FEISHU_APP_ID || env.FEISHU_APP_SECRET) {
        await connectFeishu(FeishuConnectRequestSchema.parse(feishuEnvironment(env)), true);
      } else if (cfg.autoConnect && !cfg.fromEnv) {
        await connectFeishu(FeishuConnectRequestSchema.parse({ ...cfg, validateRemote: true }));
      }
    }),
    restore("wecom-app", async (cfg) => {
      if (env.WECOM_CORP_ID || env.WECOM_AGENT_ID || env.WECOM_CORP_SECRET) {
        await connectWeComApp(WeComAppConnectRequestSchema.parse(weComEnvironment(env)), true);
      } else if (cfg.autoConnect && !cfg.fromEnv) {
        await connectWeComApp(WeComAppConnectRequestSchema.parse({ ...cfg, validateRemote: true }));
      }
    }),
    restore("qq-onebot", async (cfg) => {
      if (cfg.autoConnect && cfg.connectionMode === "forward") {
        await oneBotAdapter.connectForward("qq-onebot", { ...OneBotConnectRequestSchema.parse(cfg), restore: true });
      }
    }),
  ]);
}
