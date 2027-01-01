import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AX_PREWRITE_HOLD,
  MASKED_API_KEY_PLACEHOLDER,
  type AxContinuity,
  type AxHealth,
  type Channel,
  type Contact,
  type PendingAction,
  type SystemSettings,
  type TraySummaryItem,
} from "@echo-relay/shared";
import { autoReplyHold, ContactsView } from "../src/components/ContactsView";
import { mergeAction, mergeActionList } from "../src/components/EchoRelayApp";
import { hasDraftConflict, resolveDraftChoice } from "../src/components/DraftConflict";
import { overlayCanApprove, overlaySendHold } from "../src/components/OverlayView";
import {
  changeOneBotUrl, feishuFormFromConfig, oneBotFormFromConfig, quickModelProfile, quickModelTargets,
  changeWeComIdentity, weComAppFormFromConfig, weComCallbackError,
} from "../src/components/SettingsAuditView";
import { resolveSimulatorTarget, SimulatorDrawer } from "../src/components/SimulatorDrawer";
import { approvalKey, WorkbenchView } from "../src/components/WorkbenchView";
import { connectFeishu, connectWeComApp, getWeComLocalDiagnostics } from "../src/lib/api";
import { listenForOverlayRefresh } from "../src/lib/desktop-bridge";
import {
  actionOutcomeLabel, ambiguousRecipient, bufferCountdown, channelSendHold,
  hasRealModelBinding, weComCallbackConfigured, type WeComDeliveryReport,
} from "../src/lib/labels";

const noop = () => {};
it("refreshes the overlay when the desktop wakes it without focus, and cleans up listeners", () => {
  const surface = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: true });
  let reads = 0;
  const remove = listenForOverlayRefresh(() => { reads++; }, surface, page);
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads, 0);
  surface.dispatchEvent(new Event("echorelay:overlay-refresh"));
  assert.equal(reads, 1, "native show may precede the WebView visibility event");
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  surface.dispatchEvent(new Event("focus"));
  surface.dispatchEvent(new Event("pageshow"));
  assert.equal(reads, 4);
  remove();
  surface.dispatchEvent(new Event("echorelay:overlay-refresh"));
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(reads, 4);
});
const now = "2025-01-01T00:00:00.000Z";
const sim: Channel = {
  id: "sim-work", platform: "simulator", adapterType: "builtin", status: "online",
  privacyDomain: "work", displayName: "模拟通道", defaultMode: "draft",
  llmProfileId: "demo", config: {}, lastHeartbeat: null, createdAt: now, updatedAt: now,
};
const bridge: Channel = {
  ...sim, id: "wecom-local", adapterType: "external_bridge", platform: "wecom", displayName: "企微",
  config: { capabilities: { ax_guard: true, send_text: false, dry_run: true } },
};
const person: Contact = {
  id: "ct_one", channelId: sim.id, externalId: "sim_one", displayName: "测试联系人",
  chatType: "direct", relationTag: "colleague", replyMode: "draft", tonePreset: "polite",
  disambiguationHint: "研发组", customInstructions: "", autoWhitelist: false,
  allowedProjectIds: [], createdAt: now, updatedAt: now,
};
const realPerson: Contact = {
  ...person, id: "ct_real", channelId: bridge.id, externalId: "ax2_sample", displayName: "真实通道示例",
};
const settings = {
  llmProfiles: [{ id: "demo", provider: "mock", allowedDomains: ["work", "personal"] }],
  replyDisclosureEnabled: true, replyDisclosureTag: "【助手代回】",
  replyDisclosureMode: "all", replyDisclosurePosition: "prefix",
} as SystemSettings;
const pending: PendingAction = {
  id: "act_one", channelId: sim.id, contactId: person.id, contact: person, channel: sim,
  triggerBatchId: "batch_one", triggerSummary: "时间方便吗", triggerExternalMsgId: "msg_one",
  executionPath: "workflow", toolTrace: [], riskLevel: "L2", confidence: 0.8,
  uncertaintyReason: "", policyHits: [], citations: [], draftCandidates: ["我看一下安排。"],
  selectedDraft: "我看一下安排。", status: "pending", bufferSendAt: null, finalSentText: null,
  externalSentId: null, createdAt: now, updatedAt: now,
};
const realPending: PendingAction = {
  ...pending, channelId: bridge.id, channel: bridge, contactId: realPerson.id, contact: realPerson,
};
const prewrite: PendingAction = {
  ...realPending,
  updatedAt: "2025-01-01T00:00:01.000Z",
  uncertaintyReason: AX_PREWRITE_HOLD.message,
  policyHits: [{ code: AX_PREWRITE_HOLD.code, severity: "L2", reason: AX_PREWRITE_HOLD.message }],
  citations: [{ sourceType: "work_progress", sourceId: "work_1", title: "记录", excerpt: "已核验" }],
};
const renderWorkbench = (
  action?: PendingAction,
  contacts: Contact[] = action?.contact ? [action.contact] : [],
  selectedActionId: string | null = action?.id ?? null,
  waitingForSimulation = false,
) => renderToStaticMarkup(createElement(WorkbenchView, {
  actions: action ? [action] : [], contacts, channels: [sim, bridge], settings, l1BufferSeconds: 8,
  selectedActionId, waitingForSimulation, fallbackActionId: action?.id ?? null, nowMs: Date.parse(now),
  onActionUpdated: noop, onApprovedSuccess: noop, onOpenSimulator: noop, onNotify: noop,
  onGoToContacts: noop, onGoToSettingsChannels: noop, onGoToSettingsModels: noop,
}));
const button = (html: string, label: string) =>
  (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).find((item) => item.includes(label)) ?? "";

it("an empty workspace offers a no-key simulation and checks the actual model binding", () => {
  const html = renderWorkbench();
  assert.match(html, /当前 Mock 模式/);
  assert.ok(button(html, "模拟来信"));
  assert.equal(hasRealModelBinding(bridge, settings), false);
  const local = { ...settings, llmProfiles: [{ ...settings.llmProfiles[0], provider: "ollama" as const }] };
  assert.equal(hasRealModelBinding(bridge, local), true);
  assert.equal(hasRealModelBinding({ ...bridge, llmProfileId: "missing" }, local), false);
});

it("simulator presets never reuse a real contact, a namesake or another channel", () => {
  const preset = { channelId: sim.id, contactName: person.displayName, fallbackExternalId: "sim_other", fallbackHint: "仿真" };
  assert.equal(resolveSimulatorTarget(preset, [bridge], [realPerson]), null);
  assert.equal(resolveSimulatorTarget({ ...preset, channelId: bridge.id }, [bridge, sim], [realPerson]), null);
  const result = resolveSimulatorTarget(preset, [bridge, sim], [realPerson, person]);
  assert.equal(result?.contactExternalId, preset.fallbackExternalId);
  assert.equal(result?.disambiguationHint, preset.fallbackHint);
  assert.equal(resolveSimulatorTarget({ ...preset, fallbackExternalId: person.externalId }, [sim], [person])?.disambiguationHint, person.disambiguationHint);
  const drawer = renderToStaticMarkup(createElement(SimulatorDrawer, {
    open: true, channels: [bridge], contacts: [realPerson], settings, onClose: noop,
  }));
  assert.doesNotMatch(drawer, /真实通道示例|ax2_sample/);
  assert.match(drawer, /未加载工作仿真通道/);
  assert.match(button(drawer, "注入老板提前评审排期"), / disabled=""/);
  assert.match(button(drawer, "注入仿真消息"), / disabled=""/);
});

it("quick model setup preserves simulator assignments even when the profile was shared", () => {
  const plan = quickModelTargets([sim, bridge], sim.llmProfileId);
  assert.notEqual(plan.profileId, sim.llmProfileId);
  assert.deepEqual(plan.targetChannels.map((ch) => ch.id), [bridge.id]);
  assert.equal(quickModelTargets([sim, bridge], "new-profile").profileId, "new-profile");
});

it("a keyless local model never inherits a preset's remote credentials or model tier", () => {
  const model = { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", model: "qwen-plus" };
  for (const presetKey of ["custom", "dashscope"]) {
    const { candidateProfile } = quickModelProfile([sim, bridge], { ...model, presetKey });
    assert.equal(candidateProfile.apiKeyEnv, undefined);
    assert.equal(candidateProfile.apiKey, undefined);
    assert.equal(candidateProfile.strongModel, model.model);
    assert.equal(candidateProfile.name, "自定义模型");
  }
  const { candidateProfile } = quickModelProfile([sim, bridge], {
    ...model, presetKey: "dashscope", apiKey: "sample", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1/",
  });
  assert.equal(candidateProfile.apiKeyEnv, "DASHSCOPE_API_KEY");
  assert.equal(candidateProfile.strongModel, "qwen-max");
});

it("WeCom callback fields preserve existing masks and require a complete pair", () => {
  const mask = MASKED_API_KEY_PLACEHOLDER;
  const saved = { corpId: "example", agentId: "17", corpSecret: mask, token: mask, encodingAesKey: mask };
  assert.deepEqual(weComAppFormFromConfig({ ...saved, agentId: 17 }), saved);
  assert.equal(changeWeComIdentity(saved, { agentId: "17 " }).corpSecret, mask);
  assert.deepEqual(changeWeComIdentity(saved, { corpId: "new" }), {
    corpId: "new", agentId: "17", corpSecret: "", token: "", encodingAesKey: "",
  });
  assert.equal(weComAppFormFromConfig({ token: "unmasked-example" }).token, "");
  assert.equal(weComCallbackError(mask, mask), null);
  assert.equal(weComCallbackError("", " "), null);
  assert.match(weComCallbackError("example", "") ?? "", /同时填写/);
  assert.match(weComCallbackError("", mask) ?? "", /同时填写/);
  assert.match(weComCallbackError("example", "x".repeat(42)) ?? "", /43/);
  assert.match(weComCallbackError("example", "x".repeat(42) + "=") ?? "", /43/);
  assert.equal(weComCallbackError("example", "a".repeat(41) + "+/"), null);
  assert.equal(weComCallbackConfigured(saved), true);
  assert.equal(weComCallbackConfigured({ fromEnv: true, callbackEnabled: true, token: "", encodingAesKey: "" }), true);
  assert.equal(weComCallbackConfigured({ ...saved, callbackEnabled: false }), false);
});

it("reconnecting Feishu and OneBot preserves only saved masks for the same target", () => {
  const mask = MASKED_API_KEY_PLACEHOLDER;
  const saved = {
    appId: "sample", appSecret: mask, verificationToken: mask, domain: "lark", ownerOpenId: "owner",
  };
  assert.deepEqual(feishuFormFromConfig(saved), saved);
  const unmasked = feishuFormFromConfig({ appSecret: "unmasked", verificationToken: "unmasked" });
  assert.equal(unmasked.appSecret, "");
  assert.equal(unmasked.verificationToken, "");
  const bot = { wsUrl: "ws://127.0.0.1:3001", accessToken: mask, selfId: "42" };
  assert.deepEqual(oneBotFormFromConfig(bot), bot);
  assert.equal(oneBotFormFromConfig({ accessToken: "unmasked" }).accessToken, "");
  assert.equal(changeOneBotUrl(bot, bot.wsUrl).accessToken, mask);
  assert.equal(changeOneBotUrl(bot, "ws://127.0.0.1:3002").accessToken, "");
});

it("reconnecting environment-backed apps posts only the environment selector", async (t) => {
  const calls: Array<[string, string, string]> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push([new URL(url).pathname, init.method ?? "", String(init.body)]);
    return Response.json({ ok: true, channel: { ...bridge, config: { fromEnv: true } } });
  });
  await connectFeishu({ fromEnv: true });
  await connectWeComApp({ fromEnv: true });
  assert.deepEqual(calls, [
    ["/api/v1/channels/feishu/connect", "POST", '{"fromEnv":true}'],
    ["/api/v1/channels/wecom-app/connect", "POST", '{"fromEnv":true}'],
  ]);
});

it("a saved whitelist cannot imply auto-send on a read-only bridge or a real channel using Mock", () => {
  assert.match(autoReplyHold(bridge, settings) ?? "", /只读/);
  const live = { ...bridge, config: { capabilities: { ax_guard: true, send_text: true, dry_run: false } } };
  assert.equal(channelSendHold(live), null);
  assert.match(autoReplyHold(live, settings) ?? "", /Mock/);
  assert.equal(autoReplyHold(sim, settings), null);
  assert.match(autoReplyHold(sim, { ...settings, globalKillSwitch: true }) ?? "", /熔断/);
  const html = renderToStaticMarkup(createElement(ContactsView, {
    channels: [bridge], contacts: [{ ...realPerson, replyMode: "auto", autoWhitelist: true }],
    settings, onContactUpdated: noop, onNotify: noop,
  }));
  assert.match(html, /本机桥只读|本机桥处于只读/);
  assert.doesNotMatch(html, /已自动托管|白名单自动发/);
});

it("a missing notification target never opens a different recipient's editor", () => {
  const html = renderWorkbench(pending, [person], "act_missing");
  assert.match(html, /未找到指定待办/);
  assert.doesNotMatch(html, /<textarea|模拟发送/);
});

it("waiting for a synthetic draft never offers the previous recipient's editor", () => {
  const html = renderWorkbench(realPending, [realPerson], realPending.id, true);
  assert.match(html, /正在为模拟来信拟稿/);
  assert.doesNotMatch(html, /真实通道示例|<textarea|复制草稿/);
});

it("a read-only bridge offers a draft copy without consuming the approval", () => {
  const html = renderWorkbench(realPending);
  assert.match(html, /只读模式/);
  assert.ok(button(html, "复制草稿"));
  assert.match(button(html, ">发送<"), / disabled=""/);
  assert.doesNotMatch(button(html, "复制草稿"), / disabled=""/);
  const highRisk = renderWorkbench({ ...realPending, riskLevel: "L3" });
  assert.match(button(highRisk, "复制草稿"), / disabled=""/);
});

it("the collapsed WeCom headline explains a preserved draft even at high confidence, below L3 warnings", () => {
  const reason = "企微当前会话未检测到可核验的发送按钮，未发送，待人工确认";
  const held = { ...realPending, uncertaintyReason: reason, confidence: 0.98 };
  const html = renderWorkbench(held);
  assert.ok(button(html, "未检测到企微发送按钮，草稿已保留"));
  assert.doesNotMatch(html, /AI 建议人工确认/);
  const highRisk = renderWorkbench({ ...held, riskLevel: "L3" });
  assert.ok(button(highRisk, "已拦截自动外发"));
  assert.equal(button(highRisk, "未检测到企微发送按钮"), "");
  assert.equal(button(renderWorkbench({ ...pending, uncertaintyReason: reason }), "未检测到企微发送按钮"), "");
});

it("an interrupted pre-write is clear alongside evidence, other risks and local send restrictions", () => {
  const notice = /未发送.*草稿已保留.*核对.*企微原会话.*重新确认/;
  const html = renderWorkbench(prewrite);
  assert.match(html, notice);
  assert.match(html, /已查证 1 项/);
  assert.match(html, /只读模式/);
  assert.match(button(html, "重新确认发送"), / disabled=""/);
  assert.doesNotMatch(button(html, "复制草稿"), / disabled=""/);
  assert.doesNotMatch(html, /AX_PREWRITE_HOLD|即将自动发|<textarea[^>]*readonly/i);
  const l3 = renderWorkbench({ ...prewrite, riskLevel: "L3", policyHits: [
    ...prewrite.policyHits,
    { code: "MONEY_OR_PAYMENT_RISK", severity: "L3", reason: "风险" },
    { code: "WECOM_RECOVERED", severity: "L2", reason: "补读" },
  ] });
  assert.match(l3, notice);
  assert.match(l3, /资金与付款红线/);
  assert.match(l3, /中断期间补读/);
  assert.match(l3, /我已核对收件人、风险提示和当前回复内容/);
  assert.match(button(l3, "核验发送"), / disabled=""/);
  assert.match(button(l3, "复制草稿"), / disabled=""/);
  for (const status of ["approved", "sending", "rejected", "expired", "failed"] as const) {
    const later = renderWorkbench({ ...prewrite, status });
    assert.doesNotMatch(later, /草稿已保留|重新确认|<textarea/);
  }
  const unknown = renderWorkbench({ ...prewrite, status: "failed", policyHits: [
    ...prewrite.policyHits,
    { code: "SEND_OUTCOME_UNKNOWN", severity: "L3", reason: "回执未确认" },
  ] });
  assert.match(unknown, /发送结果待核对/);
  assert.match(unknown, /不会自动重试/);
  assert.doesNotMatch(unknown, /未发送|草稿已保留|重新确认|<textarea/);
  assert.doesNotMatch(renderWorkbench({ ...prewrite, channelId: sim.id, channel: sim, contact: person }), notice);
});

it("stale pending snapshots cannot erase a fresh pre-write review or reuse L3 consent", () => {
  const old = { ...realPending, riskLevel: "L3" as const, updatedAt: prewrite.updatedAt };
  const held = { ...prewrite, riskLevel: "L3" as const };
  const key = approvalKey(held, realPerson, "保留的文本");
  assert.notEqual(approvalKey(old, realPerson, "保留的文本"), key);
  assert.notEqual(approvalKey(prewrite, realPerson, "保留的文本"), key);
  assert.notEqual(approvalKey(held, realPerson, "重新编辑"), key);
  for (const stale of [realPending, old]) {
    assert.deepEqual(mergeAction(held, stale).policyHits, held.policyHits);
  }
  const sent = { ...held, status: "approved" as const };
  assert.equal(mergeAction(sent, held).status, "approved");
});

it("a held WeCom reply requires the workbench even with an older tray summary", async (t) => {
  const item = { status: "pending", platform: "wecom", riskLevel: "L2", redacted: false,
    policyHitLabels: ["前一条风险", AX_PREWRITE_HOLD.message] } as TraySummaryItem;
  assert.equal(overlayCanApprove(item, Date.parse(now)), false);
  assert.equal(overlayCanApprove({ ...item, policyHitLabels: ["普通原因"] }, Date.parse(now)), true);
  const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected call"); });
  assert.match(await overlaySendHold(prewrite) ?? "", /工作台.*核对/);
  assert.equal(request.mock.callCount(), 0);
});

it("the inbox flags recovered WeCom content before opening details and preserves stronger risk warnings", () => {
  const recovered = {
    ...realPending,
    policyHits: [{ code: "WECOM_RECOVERED" as const, severity: "L2" as const, reason: "补读" }],
  };
  const html = renderWorkbench(recovered);
  assert.match(html, /中断期间补读，请人工核对/);
  assert.doesNotMatch(html, /WECOM_RECOVERED|即将自动发/);
  assert.match(button(html, ">发送<"), / disabled=""/);
  const blocked = renderWorkbench({ ...recovered, riskLevel: "L3", policyHits: [
    ...recovered.policyHits, { code: "MONEY_OR_PAYMENT_RISK", severity: "L3", reason: "风险" },
  ] });
  assert.match(blocked, /资金与付款红线/);
  assert.match(blocked, /中断期间补读，请人工核对/);
});

it("diagnostics pass one encoded action ID only on approval reads", async (t) => {
  const queries: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    queries.push(new URL(url).search);
    return Response.json({});
  });
  await getWeComLocalDiagnostics();
  await getWeComLocalDiagnostics("act_42&admin=true#x");
  assert.deepEqual(queries, ["", "?approvalActionId=act_42%26admin%3Dtrue%23x"]);
});

it("local WeCom approvals require live recovery evidence, independent of old draft and whitelist settings", () => {
  const active = { ...bridge, config: { capabilities: { ax_guard: true, send_text: true, dry_run: false } } };
  const state: AxContinuity = {
    phase: "watching", reason: "none", visible: 1, pendingHints: 0, unresolved: 0, offscreen: 0,
    since: null, lastVerifiedAt: now,
  };
  const health: AxHealth = { status: "observing", pendingReads: 0, pendingAck: 0, continuity: state };
  const live = { bridgeOnline: true, bridgeDryRun: false, axGuardNegotiated: true, axHealth: health };
  function render(report: WeComDeliveryReport | null,
                  channel: Channel = active, action = realPending) {
    return renderToStaticMarkup(createElement(WorkbenchView, {
      actions: [action], contacts: [realPerson, person], channels: [channel], settings, l1BufferSeconds: 8,
      selectedActionId: action.id, fallbackActionId: action.id, nowMs: Date.parse(now),
      onActionUpdated: noop, onApprovedSuccess: noop, onOpenSimulator: noop, onNotify: noop,
      weComDiagnostics: report,
    }));
  }
  const withState = (patch: Partial<AxContinuity>) => ({
    ...live, axHealth: { ...health, continuity: { ...state, ...patch } },
  });
  const paused = withState({ phase: "paused", reason: "minimized", passiveVerifiedAt: now });
  for (const report of [
    null, paused, { ...live, bridgeOnline: false }, { ...live, axHealth: null },
    { ...live, bridgeDryRun: true }, { ...live, axGuardNegotiated: false },
    { ...live, axHealth: { ...health, ownerMode: "conflict" as const } },
    { ...live, axHealth: { ...health, status: "sidebar_unavailable" as const } },
    withState({ visible: 0 }), withState({ lastVerifiedAt: "invalid" }),
    withState({ phase: "paused", reason: "unavailable" }),
    withState({ phase: "recovering", reason: "offscreen" }),
    withState({ phase: "blocked", reason: "user_draft" }),
    withState({ phase: "review", reason: "window_gap" }),
    withState({ lastVerifiedAt: null }), withState({ passiveVerifiedAt: now }),
  ]) {
    const html = render(report);
    assert.match(button(html, ">发送<"), / disabled=""/);
    assert.match(html, /恢复|还原/);
    assert.match(html, /重新核对|重新核验/);
    assert.doesNotMatch(button(html, "复制草稿"), / disabled=""/);
  }
  assert.match(render(paused), /最小化/);
  assert.match(render(paused, { ...active, status: "offline" }), /消息通道未连接/);
  assert.ok(button(render(live), ">发送<"));
  assert.doesNotMatch(button(render(live), ">发送<"), / disabled=""/);
  const simulator = render(paused, sim, pending);
  assert.doesNotMatch(button(simulator, "模拟发送"), / disabled=""/);
  assert.doesNotMatch(simulator, /企微.*还原|已最小化/);

  // A valid check for one action may supersede another conversation's gap,
  // never a pause, loss of the owner, or a prior revision of this action.
  const approvalCheck = { actionId: realPending.id, updatedAt: realPending.updatedAt, ready: true };
  const checked = { ...live, approvalCheck };
  const currentReview = { ...live, approvalCheck: { ...approvalCheck, updatedAt: prewrite.updatedAt } };
  const reviewed = render(currentReview, active, prewrite);
  assert.ok(button(reviewed, "重新确认发送"));
  assert.doesNotMatch(button(reviewed, "重新确认发送"), / disabled=""/);
  assert.doesNotMatch(reviewed, /type="checkbox"/);
  assert.match(button(render(checked, active, prewrite), "重新确认发送"), / disabled=""/);
  assert.match(button(render(currentReview, active, { ...prewrite, riskLevel: "L3" }), "核验发送"), / disabled=""/);
  const clipped = render({ ...withState({ phase: "blocked", reason: "not_at_bottom" }), approvalCheck });
  assert.match(clipped, /企微当前会话.*滚动到底部.*最后一条消息.*完整/);
  assert.match(button(clipped, ">发送<"), / disabled=""/);
  assert.doesNotMatch(button(clipped, "复制草稿"), / disabled=""/);
  assert.doesNotMatch(button(clipped, "委婉"), / disabled=""/);
  assert.match(clipped, /<textarea[^>]*aria-label="回复草稿"/);
  assert.doesNotMatch(clipped, /<textarea[^>]*readonly/i);
  assert.doesNotMatch(render(checked), /滚动到底部/);
  const otherGap: AxContinuity = { ...state, phase: "review", reason: "window_gap", unresolved: 3 };
  const otherPending: AxContinuity = { ...state, phase: "recovering", reason: "offscreen", pendingHints: 5, offscreen: 1 };
  for (const partial of [
    { ...health, status: "identity_conflict" as const },
    { ...health, status: "gap" as const, continuity: otherGap },
    { ...health, status: "read_pending" as const, pendingReads: 5, continuity: otherPending },
    { ...health, status: "observation_incomplete" as const, continuity: otherPending },
  ]) {
    assert.match(button(render({ ...live, axHealth: partial }), ">发送<"), / disabled=""/);
    const eligible = button(render({ ...checked, axHealth: partial }), ">发送<");
    assert.ok(eligible);
    assert.doesNotMatch(eligible, / disabled=""/);
  }
  for (const invalid of [
    { ...approvalCheck, ready: false },
    { ...approvalCheck, updatedAt: "2024-12-28T00:00:00.000Z" },
    { ...approvalCheck, actionId: "act_other" },
  ]) {
    const html = render({ ...live, approvalCheck: invalid });
    assert.match(button(html, ">发送<"), / disabled=""/);
    assert.match(html, /打开.*会话.*刷新.*重新核对/);
  }
  for (const globalHold of [
    paused, { ...live, bridgeOnline: false }, { ...live, bridgeDryRun: true },
    { ...live, axGuardNegotiated: false }, { ...live, axHealth: null },
    { ...live, axHealth: { ...health, ownerMode: "conflict" as const } },
    { ...live, axHealth: { ...health, status: "sidebar_unavailable" as const } },
    { ...live, axHealth: { ...health, status: "waiting" as const } },
    withState({ phase: "paused", reason: "unavailable" }), withState({ phase: "blocked", reason: "user_draft" }),
    withState({ phase: "blocked", reason: "unverified_anchor" }), withState({ visible: 0 }),
    withState({ passiveVerifiedAt: now }),
  ]) assert.match(button(render({ ...globalHold, approvalCheck }), ">发送<"), / disabled=""/);
  assert.match(button(render(checked, bridge), ">发送<"), / disabled=""/);
  assert.match(button(render(checked, active, { ...realPending, riskLevel: "L3" }), "核验发送"), / disabled=""/);
});

it("concurrent edits require a fresh choice and never borrow the other draft's polish tag", () => {
  const local = { text: "小窗改稿", sourceDraft: "第一版", tag: "formal" };
  const edits = { first: local, other: { text: "另一待办", sourceDraft: "草稿", tag: "polite" } };
  assert(!hasDraftConflict("第一版", local));
  assert(!hasDraftConflict("小窗改稿", local), "a refusal retaining this very edit is ready for review");
  assert(hasDraftConflict("工作台已更新", local));
  const kept = resolveDraftChoice(edits, "first", "工作台已更新", "local");
  assert(!hasDraftConflict("工作台已更新", kept.first));
  assert.equal(kept.first.text, "小窗改稿");
  assert.equal(kept.first.tag, "formal");
  assert(hasDraftConflict("再次更新", kept.first));
  const latest = resolveDraftChoice(kept, "first", "再次更新", "latest");
  assert.equal(latest.first, undefined);
  assert.deepEqual(latest.other, edits.other);
  assert(!hasDraftConflict("再次更新", latest.first));
});

it("overlay checks a local WeCom approval against diagnostics without touching other channels", async (t) => {
  const active = {
    ...bridge, config: { capabilities: { ax_guard: true, send_text: true, dry_run: false } },
  };
  const request = { ...realPending, channel: active };
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const parsed = new URL(url);
    paths.push(parsed.pathname + parsed.search);
    if (paths.length > 1) return Response.json({
      bridgeOnline: true, bridgeDryRun: false, axGuardNegotiated: true,
      approvalCheck: { actionId: realPending.id, updatedAt: now, ready: true },
      axHealth: { status: "gap", continuity: { phase: "review", reason: "window_gap", visible: 1, unresolved: 1 } },
    });
    return Response.json({
      bridgeOnline: true, bridgeDryRun: false, axGuardNegotiated: true,
      axHealth: { continuity: { phase: "paused", reason: "minimized", passiveVerifiedAt: now } },
    });
  });
  assert.equal(await overlaySendHold(pending), null);
  assert.equal(await overlaySendHold({ ...request, channelId: "wecom-app",
    channel: { ...active, id: "wecom-app" } }), null);
  assert.match(await overlaySendHold(realPending) ?? "", /只读/);
  assert.match(await overlaySendHold({ ...request, channel: { ...active, status: "offline" } }) ?? "", /通道未连接/);
  assert.deepEqual(paths, []);
  const summary = {
    actionId: request.id, contactId: request.contactId, updatedAt: request.updatedAt,
    selectedDraft: request.selectedDraft, status: request.status, riskLevel: request.riskLevel,
  } as TraySummaryItem;
  for (const changed of [
    { updatedAt: undefined }, { updatedAt: "2024-01-01T00:00:00.000Z" }, { actionId: "other" },
    { selectedDraft: "旧版" }, { contactId: "other" }, { riskLevel: "L1" as const },
    { status: "buffering" as const },
  ]) {
    assert.match(await overlaySendHold(request, { ...summary, ...changed }) ?? "", /待办.*核对/);
  }
  assert.deepEqual(paths, [], "old tray contents cannot borrow a fresh diagnostic proof");
  assert.match(await overlaySendHold(request) ?? "", /最小化.*重新核对/);
  assert.equal(await overlaySendHold(request, summary), null);
  assert.match(await overlaySendHold({ ...request, updatedAt: "2026-01-02T00:00:00.000Z" }) ?? "", /重新核对/);
  assert.deepEqual(paths, Array(3).fill("/api/v1/channels/wecom-local/diagnostics?approvalActionId=act_one"));
});

it("a high-risk decision only applies to the checked text, recipient and action revision", () => {
  const action = { ...pending, riskLevel: "L3" as const };
  const reviewed = approvalKey(action, person, "确认");
  assert.notEqual(approvalKey(action, person, "修改"), reviewed);
  assert.notEqual(approvalKey(action, realPerson, "确认"), reviewed);
  assert.notEqual(approvalKey({ ...action, updatedAt: "2025-01-01T00:00:01.000Z" }, person, "确认"), reviewed);
  assert.match(button(renderWorkbench(action), "模拟发送"), / disabled=""/);
  assert.doesNotMatch(button(renderWorkbench(pending), "模拟发送"), / disabled=""/);
});

it("same-name recipients are held until saved disambiguation is unique", () => {
  const other = { ...person, id: "ct_two", externalId: "sim_two" };
  assert.equal(ambiguousRecipient(person, [person, other]), true);
  assert.equal(ambiguousRecipient(person, [person, { ...other, disambiguationHint: "" }]), true);
  assert.equal(ambiguousRecipient(person, [person, { ...other, disambiguationHint: "测试组" }]), false);
  const html = renderWorkbench(pending, [person, other]);
  assert.match(html, /重名联系人尚未区分/);
  assert.match(button(html, "模拟发送"), / disabled=""/);
});

it("the first L1 frame after 12 idle seconds shows the scheduled 8 seconds, never 20", () => {
  const createdAt = new Date(Date.parse(now) + 12_000).toISOString();
  const action = {
    ...pending, createdAt, updatedAt: createdAt, riskLevel: "L1" as const, status: "buffering" as const,
    bufferSendAt: new Date(Date.parse(createdAt) + 8_000).toISOString(),
  };
  const html = renderWorkbench(action);
  assert.equal(html.match(/\d+ 秒后将自动发送/)?.[0], "8 秒后将自动发送");
  assert.deepEqual(bufferCountdown(action, Date.parse(now)), { remainingSec: 8, progressPct: 100 });
});

it("a late L1 event uses its original deadline even after settings change or resume", () => {
  const start = Date.parse(now);
  const action = {
    ...pending, riskLevel: "L1" as const, status: "buffering" as const,
    bufferSendAt: new Date(start + 8_000).toISOString(),
  };
  assert.deepEqual(bufferCountdown(action, start + 6000, 15), { remainingSec: 2, progressPct: 25 });
  assert.equal(bufferCountdown(action, start + 8000).remainingSec, 0);
  assert.equal(bufferCountdown(action, start + 9000).remainingSec, 0);
  assert.equal(bufferCountdown({ ...action, bufferSendAt: "invalid" }, start).remainingSec, 0);
});

it("an expired countdown cannot be sent, rewritten or rejected again while awaiting the result", () => {
  const html = renderWorkbench({ ...pending, riskLevel: "L1", status: "buffering", bufferSendAt: now });
  assert.match(html, /核对发送状态/);
  for (const label of ["模拟发送", "忽略", "撤回", "委婉"]) assert.match(button(html, label), / disabled=""/);
});

it("overlay approval is unavailable for redacted, high-risk, expired or in-flight items", () => {
  const item = {
    status: "pending", riskLevel: "L2", redacted: false,
  } as TraySummaryItem;
  const time = Date.parse(now);
  assert.equal(overlayCanApprove(item, time), true);
  assert.equal(overlayCanApprove({ ...item, redacted: true }, time), false);
  assert.equal(overlayCanApprove({ ...item, riskLevel: "L3" }, time), false);
  assert.equal(overlayCanApprove({ ...item, status: "sending" }, time), false);
  assert.equal(overlayCanApprove({ ...item, status: "buffering", bufferSendAt: now }, time), false);
  assert.equal(overlayCanApprove({ ...item, status: "buffering", bufferSendAt: now }, time - 1), true);
});

it("late data cannot restart a cancelled buffer or reopen a confirmed action", () => {
  const stale = { ...pending, status: "buffering" as const, bufferSendAt: now };
  assert.equal(mergeAction(pending, stale).status, "pending");
  const confirmed = { ...pending, status: "approved" as const, finalSentText: "最终文本" };
  const refreshed = mergeAction(confirmed, pending);
  assert.equal(refreshed.status, "approved");
  assert.equal(refreshed.finalSentText, "最终文本");
  const escalated = { ...pending, updatedAt: "2025-01-01T00:00:01.000Z", riskLevel: "L3" as const };
  assert.equal(mergeAction(escalated, pending).riskLevel, "L3");
});

it("a paged list refresh preserves new arrivals without retaining old pages", () => {
  const old = { ...pending, id: "old" };
  const fresh = { ...pending, id: "fresh" };
  const confirmed = { ...pending, status: "approved" as const };
  const result = mergeActionList([fresh, confirmed, old], [pending, old], [pending]);
  assert.deepEqual(result.map((action) => [action.id, action.status]), [
    [fresh.id, "pending"], [pending.id, "approved"],
  ]);
});

it("simulation, in-flight, failed, ignored and unknown outcomes remain visibly distinct and read-only", () => {
  assert.equal(actionOutcomeLabel({ ...pending, status: "approved" }), "已模拟发送");
  assert.equal(actionOutcomeLabel({ ...pending, status: "auto_sent" }), "已模拟发送");
  assert.equal(actionOutcomeLabel({ ...pending, status: "resolved_by_owner" }), "已模拟本人回复");
  for (const status of ["approved", "sending", "failed", "rejected", "expired"] as const) {
    const action = { ...pending, status, uncertaintyReason: "示例原因" };
    const html = renderWorkbench(action);
    assert.ok(html.includes(actionOutcomeLabel(action)));
    assert.doesNotMatch(html, /<textarea/);
    if (status === "failed") assert.match(html, /示例原因/);
  }
  const unknown = renderWorkbench({
    ...pending, status: "failed", policyHits: [{ code: "SEND_OUTCOME_UNKNOWN", severity: "L3", reason: "回执未确认" }],
  });
  assert.match(unknown, /发送结果待核对/);
  assert.match(unknown, /不会自动重试/);
  assert.doesNotMatch(unknown, /企微|企业微信|<textarea/);
});
