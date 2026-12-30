import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MASKED_API_KEY_PLACEHOLDER,
  type Channel,
  type Contact,
  type PendingAction,
  type SystemSettings,
  type TraySummaryItem,
} from "@echo-relay/shared";
import { autoReplyHold, ContactsView } from "../src/components/ContactsView";
import { mergeAction, mergeActionList } from "../src/components/EchoRelayApp";
import { overlayCanApprove } from "../src/components/OverlayView";
import {
  changeOneBotUrl, feishuFormFromConfig, oneBotFormFromConfig, quickModelProfile, quickModelTargets,
  changeWeComIdentity, weComAppFormFromConfig, weComCallbackError,
} from "../src/components/SettingsAuditView";
import { resolveSimulatorTarget, SimulatorDrawer } from "../src/components/SimulatorDrawer";
import { approvalKey, WorkbenchView } from "../src/components/WorkbenchView";
import { connectFeishu, connectWeComApp } from "../src/lib/api";
import { listenForOverlayRefresh } from "../src/lib/desktop-bridge";
import {
  actionOutcomeLabel, ambiguousRecipient, bufferCountdown, channelSendHold,
  hasRealModelBinding, weComCallbackConfigured,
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
