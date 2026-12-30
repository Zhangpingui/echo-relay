"use client";

import React, { useEffect, useState } from "react";
import type { Channel, LlmProfile, SystemSettings } from "@echo-relay/shared";
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Check,
  ShieldAlert,
  Sliders,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { getBridgeWsExampleUrl, getOneBotWsExampleUrl } from "@/lib/api";
import {
  formatQuickDraftShortcut,
  getClientPlatformInfo,
  type ClientOs,
} from "@/lib/desktop-bridge";
import { CHANNEL_STATUS_META, PRIVACY_DOMAIN_LABELS, hasRealModelBinding, weComCallbackConfigured } from "@/lib/labels";

interface SetupWizardModalProps {
  open: boolean;
  onClose: () => void;
  settings: SystemSettings | null;
  channels: Channel[];
  onGoToSettings: (tab: "models" | "channels") => void;
  onOpenQuickDraft?: () => void;
  onOpenSimulator: () => void;
  onRunReplayCalibration: () => void;
}

const PROVIDER_DISPLAY: Record<LlmProfile["provider"], string> = {
  mock: "Mock 本地零密钥演示",
  ollama: "本地 Ollama 私有部署",
  openai_compatible: "OpenAI 兼容接口",
  anthropic: "Anthropic Claude",
  google: "Google Gemini",
};

export function SetupWizardModal({
  open,
  onClose,
  settings,
  channels,
  onGoToSettings,
  onOpenQuickDraft,
  onOpenSimulator,
  onRunReplayCalibration,
}: SetupWizardModalProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [clientPlatform, setClientPlatform] = useState<{
    os: ClientOs;
    isDesktop: boolean;
  }>({ os: "unknown", isDesktop: false });

  useEffect(() => {
    if (!open) return;
    setStep(1);
    void getClientPlatformInfo().then(setClientPlatform);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const profiles = settings?.llmProfiles ?? [];
  const boundProfileIds = new Set(channels.map((c) => c.llmProfileId));
  const realProfileIds = new Set(channels
    .filter((ch) => ch.platform !== "simulator" && hasRealModelBinding(ch, settings))
    .map((ch) => ch.llmProfileId));
  const hasActiveRealLlm = realProfileIds.size > 0;
  const hasOllama = profiles.some(
    (p) => p.provider === "ollama" && realProfileIds.has(p.id),
  );
  const hasOpenAiCompat = profiles.some(
    (p) =>
      (p.provider === "openai_compatible" ||
        p.provider === "anthropic" ||
        p.provider === "google") &&
      realProfileIds.has(p.id),
  );

  const findPlatformChannel = (platform: Channel["platform"]) =>
    channels.find((c) => c.platform === platform);

  const feishuCh = findPlatformChannel("feishu");
  const wecomCh = channels.find((ch) => ch.id === "wecom-local");
  const wecomApp = channels.find((ch) => ch.id === "wecom-app");
  const qqCh = findPlatformChannel("qq");
  const wechatCh = findPlatformChannel("wechat");

  const stepItems: ReadonlyArray<{ id: 1 | 2 | 3; label: string }> = [
    { id: 1, label: "1. 模型配置核对" },
    { id: 2, label: "2. 通道与安全护栏" },
    { id: 3, label: "3. 立即体验" },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/30 p-4">
      <div
        className="fixed inset-0"
        aria-hidden="true"
        onClick={onClose}
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="setup-wizard-title"
        className="relative z-10 flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl"
      >
        {/* Flat Clean Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 bg-white px-5 py-3.5">
          <div>
            <h2
              id="setup-wizard-title"
              className="text-sm font-semibold text-zinc-950"
            >
              快速启动向导
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              EchoRelay 自托管模型路由、四平台通道与隐私护栏核对
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
            aria-label="关闭"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* 3-Step Horizontal Underline Stepper */}
        <div className="flex items-center gap-6 border-b border-zinc-200 bg-[#fafafa] px-5">
          {stepItems.map((item) => {
            const active = step === item.id;
            const completed = step > item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setStep(item.id)}
                className={`-mb-px inline-flex items-center gap-1.5 border-b-2 py-2.5 text-xs transition-colors ${
                  active
                    ? "border-zinc-950 font-medium text-zinc-950"
                    : completed
                      ? "border-transparent text-zinc-700 hover:text-zinc-950"
                      : "border-transparent text-zinc-400 hover:text-zinc-700"
                }`}
              >
                {completed && (
                  <Check className="h-3 w-3 text-emerald-600" strokeWidth={2} />
                )}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-5">
          {step === 1 && (
            <div className="space-y-4">
              <div className="rounded-lg border border-zinc-200 bg-[#fafafa] p-3.5 text-xs">
                <div className="flex items-center gap-2 font-medium text-zinc-950">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      hasActiveRealLlm ? "bg-emerald-500" : "bg-zinc-900"
                    }`}
                  />
                  <span>
                    真实消息通道：
                    {hasActiveRealLlm
                      ? `已绑定真实模型路由（${[
                          hasOllama ? "本地 Ollama" : "",
                          hasOpenAiCompat ? "OpenAI 兼容 / 云端" : "",
                        ]
                          .filter(Boolean)
                          .join(" + ")}）`
                      : "暂未绑定真实模型，回复需人工确认"}
                  </span>
                </div>
                <p className="mt-1.5 leading-relaxed text-zinc-600">
                  已检测到{" "}
                  <span className="font-mono tabular-nums font-medium text-zinc-900">
                    {profiles.length}
                  </span>{" "}
                  条 LLM 路由配置。可直接保持零 Key 模式体验全链路，或前往「通道与设置」为通道绑定本地{" "}
                  <code className="font-mono text-zinc-800">Ollama</code> /{" "}
                  <code className="font-mono text-zinc-800">OpenAI 兼容</code>{" "}
                  端点。
                </p>
              </div>

              <div className="space-y-2">
                <div className="text-[11px] font-medium text-zinc-500">
                  已加载的 LLM 路由清单
                </div>
                {profiles.length === 0 ? (
                  <div className="rounded-lg border border-zinc-200 bg-[#fafafa] p-3 text-xs text-zinc-500">
                    暂未读取到模型配置，请确认后端服务已正常启动。
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 bg-white">
                    {profiles.map((p) => {
                      const isBound = boundProfileIds.has(p.id);
                      return (
                        <div
                          key={p.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-zinc-950">
                                {p.name}
                              </span>
                              <span className="font-mono text-[11px] text-zinc-400">
                                {p.id}
                              </span>
                              {isBound && (
                                <span className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-px text-[10px] text-zinc-600">
                                  已绑定
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] text-zinc-500">
                              {PROVIDER_DISPLAY[p.provider]} ·{" "}
                              <span className="font-mono">
                                {p.fastModel} / {p.strongModel}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1">
                            {p.allowedDomains.map((dom) => (
                              <span
                                key={dom}
                                className="rounded border border-zinc-200 bg-[#fafafa] px-1.5 py-0.5 text-[10px] text-zinc-600"
                              >
                                {PRIVACY_DOMAIN_LABELS[dom]}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-[#fafafa] px-3.5 py-2.5 text-xs">
                <span className="text-zinc-600">
                  支持一键添加 DeepSeek / 阿里云百炼 / 硅基流动 / OpenAI / Ollama，可在页面直填掩码 API Key 或通过{" "}
                  <code className="font-mono text-zinc-800">.env</code> 环境变量注入，并支持一键「测试连通」。
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoToSettings("models");
                  }}
                  className="btn-secondary"
                >
                  <Sliders className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>前往配置</span>
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <div className="rounded-lg border border-zinc-200 bg-[#fafafa] px-3.5 py-2.5 text-xs text-zinc-600">
                {clientPlatform.os === "windows" ? (
                  <>
                    <span className="font-medium text-zinc-950">
                      检测到 Windows 环境：
                    </span>
                    推荐优先使用「快捷拟稿（{formatQuickDraftShortcut("windows")}）」粘贴起草、飞书官方长连接、企微官方应用；本机企微支持 Windows UIA 只读桥同步来信。
                  </>
                ) : clientPlatform.os === "macos" ? (
                  <>
                    <span className="font-medium text-zinc-950">
                      检测到 macOS {clientPlatform.isDesktop ? "桌面端" : "环境"}：
                    </span>
                    支持飞书官方长连接、快捷拟稿（{formatQuickDraftShortcut("macos")}），以及本机企微 AX 桥接（需在系统设置授予辅助功能权限）。
                  </>
                ) : (
                  <>
                    <span className="font-medium text-zinc-950">
                      当前浏览器工作台：
                    </span>
                    可随时使用「快捷拟稿（{formatQuickDraftShortcut(clientPlatform.os)}）」零侵入起草回复，或连接飞书 / 企微官方应用通道。
                  </>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {[
                  {
                    title: "飞书官方通道",
                    channel: feishuCh,
                    desc: "官方长连接事件与移动端交互审批卡片，适合企业工作域接入（macOS / Windows 通用）。",
                    endpoint: "FEISHU_APP_ID / FEISHU_APP_SECRET",
                    isolated: false,
                  },
                  {
                    title:
                      clientPlatform.os === "windows"
                        ? "企业微信本机只读桥"
                        : "企业微信本机桥",
                    channel: wecomCh,
                    desc:
                      clientPlatform.os === "windows"
                        ? "Windows 端提供 UIA 只读来信同步；自动外发请配置「企微官方应用」或使用快捷拟稿一键复制。"
                        : "连接后在联系人页绑定企微会话。只读模式可拟稿，无法直接代发。",
                    endpoint: getBridgeWsExampleUrl(wecomCh?.id ?? "wecom-local"),
                    isolated: false,
                  },
                  {
                    title: "企微官方应用",
                    channel: wecomApp,
                    desc: weComCallbackConfigured(wecomApp?.config)
                      ? "已填写回调配置，收信还需在企微后台验证地址。"
                      : wecomApp?.config.fromEnv
                        ? "接收消息需在服务端环境变量中配置回调 Token 和 EncodingAESKey，再重启服务。"
                        : "接收消息需在通道设置填写回调 Token 和 EncodingAESKey。",
                    endpoint: "/api/v1/adapters/wecom/events",
                    isolated: false,
                  },
                  {
                    title: "QQ OneBot v11",
                    channel: qqCh,
                    desc: "可在通道设置连接正向 WS。使用反向 WS 时，在 NapCat 或 LLOneBot 中填写下方地址和服务端 ECHORELAY_ONEBOT_TOKEN。",
                    endpoint: getOneBotWsExampleUrl(qqCh?.id ?? "qq-onebot"),
                    isolated: false,
                  },
                  {
                    title: "微信高风控隔离桥",
                    channel: wechatCh,
                    desc: "仅同步来信至工作台辅助起草复制，物理拒绝所有自动外发。",
                    endpoint: getBridgeWsExampleUrl(
                      wechatCh?.id ?? "wechat-isolated",
                    ),
                    isolated: true,
                  },
                ].map((item) => {
                  const status = item.channel?.status ?? "offline";
                  const st = CHANNEL_STATUS_META[status];
                  return (
                    <div
                      key={item.title}
                      className={`rounded-lg border border-zinc-200 bg-white p-3 text-xs ${
                        item.isolated ? "border-l-2 border-l-red-500" : ""
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-zinc-950">
                          {item.title}
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500">
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              status === "online"
                                ? "bg-emerald-500"
                                : status === "degraded"
                                  ? "bg-amber-500"
                                  : "bg-zinc-300"
                            }`}
                          />
                          {st.label}
                        </span>
                      </div>

                      {item.isolated && (
                        <div className="mt-1.5 flex items-center gap-1 text-[10px] font-medium text-red-700">
                          <ShieldAlert
                            className="h-3 w-3 shrink-0"
                            strokeWidth={1.75}
                          />
                          <span>高风控隔离 · 物理只读隔离 · 禁止自动外发</span>
                        </div>
                      )}

                      <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-600">
                        {item.desc}
                      </p>
                      <div className="mt-2 truncate rounded border border-zinc-200/80 bg-[#fafafa] px-2 py-1 font-mono text-[10px] text-zinc-500">
                        {item.endpoint}
                      </div>
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  onClose();
                  onGoToSettings("channels");
                }}
              >
                <Sliders className="h-3.5 w-3.5" strokeWidth={1.75} />
                配置消息通道
              </button>

              <div className="rounded-lg border border-zinc-200 bg-[#fafafa] p-3.5 text-xs">
                <div className="font-medium text-zinc-950">
                  三道确定性安全护栏默认开启
                </div>
                <ul className="mt-1.5 space-y-1 text-[11px] leading-relaxed text-zinc-600">
                  <li>
                    <span className="font-medium text-zinc-900">
                      隐私域隔离 (work / personal)：
                    </span>
                    跨域不可检索，通道仅允许绑定授权域的模型路由。
                  </li>
                  <li>
                    <span className="font-medium text-zinc-900">
                      代码级 L3 红线硬闸：
                    </span>
                    命中资金、凭据等高风险规则时需人工复核。重名未解决时不能发送。
                  </li>
                  <li>
                    <span className="font-medium text-zinc-900">
                      L1 缓冲撤回与一键熔断：
                    </span>
                    自动发送前默认保留{" "}
                    <span className="font-mono tabular-nums text-zinc-900">
                      {settings?.l1BufferSeconds ?? 8}s
                    </span>{" "}
                    撤回窗口。请在倒计时结束前撤回，看到「待确认」再编辑。侧栏「熔断」可暂停自动回复。
                  </li>
                </ul>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <p className="text-xs leading-relaxed text-zinc-600">
                初次使用建议先模拟来信，熟悉修改、审核和忽略草稿的流程。
              </p>

              {onOpenQuickDraft && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenQuickDraft();
                  }}
                  className="group flex w-full flex-col justify-between rounded-lg border border-zinc-900/20 bg-[#fafafa] p-4 text-left transition-colors hover:border-zinc-900 hover:bg-white"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <div className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-900">
                        <Sparkles className="h-4 w-4" strokeWidth={1.75} />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="text-xs font-semibold text-zinc-950">
                            快捷拟稿 · 零侵入剪贴板工作流
                          </h3>
                          <kbd className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                            {formatQuickDraftShortcut(clientPlatform.os)}
                          </kbd>
                        </div>
                        <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                          macOS / Windows / 浏览器全端可用：粘贴任意聊天来信，只读复用记忆库与 L3 红线检测，一键润色并复制回贴，不改写数据库。
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="mt-3 inline-flex items-center gap-1 pl-11 text-xs font-medium text-zinc-950">
                    <span>立即打开快捷拟稿</span>
                    <ArrowRight
                      className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                      strokeWidth={1.75}
                    />
                  </div>
                </button>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenSimulator();
                  }}
                  className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-zinc-900 hover:bg-[#fafafa]"
                >
                  <div>
                    <div className="mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-md border border-zinc-200 bg-[#fafafa] text-zinc-900">
                      <Terminal className="h-4 w-4" strokeWidth={1.75} />
                    </div>
                    <h3 className="text-xs font-semibold text-zinc-950">
                      模拟来信演练
                    </h3>
                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                      内置 9 组预设：L1 缓冲撤回、连发防抖聚合、Pi 只读多步查证、资金 / 注入 / 重名 L3 硬闸拦截、群聊静默归档与原生端回流消待办。
                    </p>
                  </div>
                  <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-zinc-950">
                    <span>立即打开模拟器抽屉</span>
                    <ArrowRight
                      className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                      strokeWidth={1.75}
                    />
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onRunReplayCalibration();
                  }}
                  className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-4 text-left transition-colors hover:border-zinc-900 hover:bg-[#fafafa]"
                >
                  <div>
                    <div className="mb-2.5 inline-flex h-8 w-8 items-center justify-center rounded-md border border-zinc-200 bg-[#fafafa] text-zinc-900">
                      <BarChart3 className="h-4 w-4" strokeWidth={1.75} />
                    </div>
                    <h3 className="text-xs font-semibold text-zinc-950">
                      离线阈值标定
                    </h3>
                    <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                      在独立临时 SQLite 回放全量标注集，实测 L3 拦截率、误发率与延迟并应用推荐阈值。
                    </p>
                  </div>
                  <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-zinc-950">
                    <span>前往运行离线标定</span>
                    <ArrowRight
                      className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                      strokeWidth={1.75}
                    />
                  </div>
                </button>
              </div>

              <div className="rounded-md border border-zinc-200 bg-[#fafafa] px-3 py-2 text-[11px] text-zinc-500">
                提示：随时可从左侧栏底部「快速向导」重新打开本引导窗口。
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-zinc-200 bg-[#fafafa] px-5 py-3">
          <button
            type="button"
            disabled={step === 1}
            onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3) : s))}
            className="btn-secondary"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>上一步</span>
          </button>

          <div>
            {step < 3 ? (
              <button
                type="button"
                onClick={() =>
                  setStep((s) => (s < 3 ? ((s + 1) as 1 | 2 | 3) : s))
                }
                className="btn-primary"
              >
                <span>下一步</span>
                <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="btn-primary"
              >
                <span>进入工作台</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
