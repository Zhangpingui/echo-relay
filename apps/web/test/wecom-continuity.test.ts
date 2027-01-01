import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AxContinuity, AxHealth, Contact } from "@echo-relay/shared";
import { bindWeComContact, getWeComLiveChats, type WeComLiveChatsResponse } from "../src/lib/api";
import {
  axDiagnosticLabels, contactBindingKind, weComMacButtonHint, WECOM_WINDOWS_BRIDGE_GUIDE, weComSendHold,
} from "../src/lib/labels";
import {
  ContactsView, discardWeComRows, nextWeComListRead, reconcileSavedWeComContacts, unverifiedWeComRules, verifiedWeComRows,
} from "../src/components/ContactsView";
import { mergeContactUpdates } from "../src/components/EchoRelayApp";
import { notifyWeComWindow, observeWeComWindow, WeComContinuity } from "../src/components/WeComContinuity";
import {
  alertReviewTarget,
  latestReviewTarget,
  needsIntakeRefresh,
  submitReview,
  WeComReviewAction,
} from "../src/components/WeComReview";
import {
  WeComRebindPanel,
  weComPickerProfile,
  weComRebindKey,
  weComRebindRequest,
  suggestedRuleLabel,
} from "../src/components/WeComRebindPanel";

const source: Contact = {
  id: "old",
  channelId: "wecom-local",
  externalId: "ax2_old",
  displayName: "小陈",
  chatType: "direct",
  disambiguationHint: "研发组",
  relationTag: "colleague",
  replyMode: "auto",
  autoWhitelist: true,
  allowedProjectIds: ["private"],
  tonePreset: "polite",
  customInstructions: "历史偏好",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const other: Contact = {
  ...source,
  id: "new",
  externalId: "ax2_new",
  createdAt: "2026-01-02T00:00:00Z",
  replyMode: "draft",
  autoWhitelist: false,
  allowedProjectIds: [],
};
const target = {
  displayName: "小陈",
  disambiguationHint: "研发组",
  externalId: "ax2_new",
  chatType: "direct" as const,
  boundContactId: null,
  replyMode: null,
  autoWhitelist: false,
  selected: false,
  unreadCount: 0,
  hasLegacyHistory: false,
};
const snapshot: WeComLiveChatsResponse = {
  ok: true,
  bridgeOnline: true,
  bridgeDryRun: true,
  conflictCount: 0,
  errorCode: null,
  chats: [target],
  activeExternalIds: ["ax2_new"],
  staleBoundContactIds: ["old"],
  profileIdByContactId: { old: "profile" },
  currentContactIdByProfileId: { profile: "old" },
  axHealth: null,
};
const health = (phase: AxContinuity["phase"], reason: AxContinuity["reason"]): AxHealth => ({
  status: "observing",
  pendingReads: 1,
  pendingAck: 0,
  continuity: {
    phase,
    reason,
    pendingHints: 7,
    offscreen: 2,
    unresolved: 1,
    visible: 3,
    since: null,
    lastVerifiedAt: null,
  },
});

it("a newer namesake cannot retire the current profile, even when both records are visible", () => {
  const independent = {
    ...snapshot,
    activeExternalIds: ["ax2_old", "ax2_new"],
    staleBoundContactIds: [],
    chats: [target, { ...target, externalId: "ax2_old", boundContactId: "old" }],
    profileIdByContactId: { old: "profile", new: "another" },
    currentContactIdByProfileId: { profile: "old", another: "new" },
  };
  assert.equal(contactBindingKind(source, [source, other], independent), "bound");
  assert.equal(
    contactBindingKind(source, [source, other], {
      ...independent,
      chats: [target, { ...target, externalId: "ax2_old", disambiguationHint: "测试组" }],
    }),
    "pending",
  );
  const retired = {
    ...snapshot,
    profileIdByContactId: { old: "profile", new: "profile" },
    currentContactIdByProfileId: { profile: "new" },
  };
  assert.equal(contactBindingKind(source, [source], retired), "history");
  assert.equal(contactBindingKind(other, [source, other], retired), "bound");
});

it("missing evidence keeps the saved binding pending, with no permanent loss on minimize or disconnect", () => {
  for (const patch of [
    { bridgeOnline: false },
    { ok: false },
    { activeExternalIds: null },
    { activeExternalIds: [], chats: [] },
    { staleBoundContactIds: [] },
    { axHealth: health("paused", "minimized") },
    { axHealth: health("blocked", "unavailable") },
  ]) {
    assert.equal(contactBindingKind(source, [source, other], { ...snapshot, ...patch }), "pending");
  }
  assert.equal(contactBindingKind(source, [source, other], snapshot), "stale");
});

it("relinking requires explicit confirmation of a unique, exact, inactive source and current target", () => {
  assert.equal(weComRebindRequest(source, snapshot, null), null);
  for (const patch of [
    { bridgeOnline: false },
    { ok: false },
    { activeExternalIds: null },
    { activeExternalIds: [] },
    { activeExternalIds: ["ax2_old", "ax2_new"] },
    { staleBoundContactIds: [] },
    { chats: [{ ...target, displayName: "小陈二" }] },
    { chats: [{ ...target, disambiguationHint: "其他组" }] },
    { chats: [{ ...target, chatType: "group" as const }] },
    { chats: [target, { ...target, externalId: "ax2_third" }] },
    {
      chats: [
        target,
        { ...target, externalId: "ax2_third", displayName: " 小陈 ", disambiguationHint: "测试组" },
      ],
    },
    { chats: [{ ...target, boundContactId: "new", replyMode: "auto" as const, autoWhitelist: true }] },
    {
      chats: [{ ...target, boundContactId: "new", replyMode: "draft" as const }],
      profileIdByContactId: { old: "profile", new: "another" },
    },
    { currentContactIdByProfileId: { profile: "different" } },
    { axHealth: health("paused", "minimized") },
  ]) {
    const changed = { ...snapshot, ...patch };
    assert.equal(weComRebindRequest(source, changed, weComRebindKey(source, changed.chats[0])), null);
  }
});

it("a previously confirmed binding cannot move again when a refresh changes the target ID", () => {
  const refreshed = {
    ...snapshot,
    activeExternalIds: ["ax2_third"],
    chats: [{ ...target, externalId: "ax2_third" }],
  };
  const reviewed = weComRebindKey(source, target);
  assert.ok(weComRebindRequest(source, snapshot, reviewed));
  assert.equal(weComRebindRequest(source, refreshed, reviewed, "auto"), null);
  assert.equal(weComRebindRequest({ ...source, updatedAt: other.createdAt }, snapshot, reviewed), null);
});

it("the default relink request never carries old send or project permissions, and auto is a separate choice", async (t) => {
  const body = weComRebindRequest(source, snapshot, weComRebindKey(source, target));
  assert.ok(body);
  const expected = {
    externalId: "ax2_new",
    displayName: "小陈",
    disambiguationHint: "研发组",
    replyMode: "draft",
    autoWhitelist: false,
    rebindFromContactId: "old",
    confirmIdentity: true,
  };
  assert.deepEqual(body, expected);
  const existingDraft = {
    ...snapshot,
    chats: [{ ...target, boundContactId: "new", replyMode: "draft" as const }],
  };
  assert.deepEqual(
    weComRebindRequest(source, existingDraft, weComRebindKey(source, existingDraft.chats[0]), "auto"),
    {
      ...expected,
      replyMode: "auto",
      autoWhitelist: true,
    },
  );
  let sent;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent = [new URL(url).pathname, init.method, JSON.parse(String(init.body))];
    return Response.json({ ok: true, contact: other, profileId: "profile" });
  });
  await bindWeComContact(body);
  assert.deepEqual(sent, ["/api/v1/channels/wecom-local/bind", "POST", expected]);
});

it("the relink panel shows both IDs, warns about namesakes and starts unchecked in draft mode", () => {
  const html = renderToStaticMarkup(
    createElement(WeComRebindPanel, {
      contact: source,
      snapshot,
      busy: false,
      onBind: () => {},
      onIndependent: () => {},
    }),
  );
  assert.match(html, /ax2_old/);
  assert.match(html, /ax2_new/);
  assert.match(html, /同名/);
  assert.match(html, /研发组/);
  assert.match(html, /私聊/);
  assert.match(html, /原规则.*自动托管/);
  assert.match(html, /<input[^>]+type="checkbox"/);
  assert.doesNotMatch(html, /<input[^>]+type="checkbox"[^>]+checked/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>[^<]*仅绑定/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>[^<]*开启自动托管/);
});

it("a restored draft can display a former whitelist as a suggestion without granting it", () => {
  const restored = {
    ...snapshot,
    profileIdByContactId: { old: "profile", new: "profile" },
    currentContactIdByProfileId: { profile: "new" },
    suggestedRulesByProfileId: { profile: { replyMode: "auto" as const, autoWhitelist: true } },
  };
  assert.match(suggestedRuleLabel(other, restored) ?? "", /自动托管.*仅供参考/);
  assert.equal(suggestedRuleLabel({ ...other, replyMode: "auto", autoWhitelist: true }, restored), null);
});

it("the independent picker distinguishes retired IDs, unrelated namesakes and new draft targets", () => {
  const restored = {
    ...snapshot,
    profileIdByContactId: { old: "profile", new: "profile" },
    currentContactIdByProfileId: { profile: "new" },
  };
  const oldRow = { ...target, externalId: "ax2_old", boundContactId: "old" };
  assert.equal(weComPickerProfile(oldRow, restored, [source, other]), "history");
  assert.equal(
    weComPickerProfile({ ...target, boundContactId: "new" }, restored, [source, other]),
    "current",
  );
  assert.equal(
    weComPickerProfile({ ...target, boundContactId: "new" }, snapshot, [source, other]),
    "namesake",
  );
  assert.equal(weComPickerProfile({ ...target, displayName: "小林" }, snapshot, [source]), null);
});

it("diagnostics show the actual Mac dispatch method only for a writable verified connection", () => {
  const mode = (macSendAction: "button" | "verified_return", bridgeDryRun = false, bridgeOnline = true) =>
    axDiagnosticLabels({
      bridgeOnline,
      axHealth: { ...health("watching", "none"), macSendAction },
      bridgeDryRun,
      axProbed: true,
      axAuthorized: true,
      axGuardNegotiated: true,
    }).mode;
  assert.match(mode("button"), /仅用发送按钮/);
  assert.match(mode("verified_return"), /定向 Return/);
  assert.match(mode("verified_return", true), /只读/);
  assert.doesNotMatch(mode("verified_return", false, false), /Return/);
});

it("a missing Mac button is a current-chat hint, never a restriction on another verified action", () => {
  const axHealth: AxHealth = { ...health("watching", "none"), macSendAction: "button", macButtonUnavailable: true };
  const live = {
    hostPlatform: "darwin", bridgeOnline: true, bridgeDryRun: false, axGuardNegotiated: true, axHealth,
  };
  const picker = { ...snapshot, bridgeDryRun: false, axHealth };
  const hint = weComMacButtonHint(live);
  assert.ok(hint);
  assert.match(hint, /当前.*会话.*按钮.*暂不能/);
  assert.match(hint, /保留.*绑定.*草稿/);
  assert.match(hint, /确认.*单按 Return.*发送.*托盘.*停止.*本次允许定向 Return.*启动/);
  assert.doesNotMatch(hint, /所有会话|自动切换|已允许|已启用/);
  assert.equal(weComMacButtonHint(picker), hint);
  for (const report of [
    null, { ...picker, ok: false }, { ...picker, bridgeDryRun: true }, { ...picker, bridgeOnline: false },
    { ...live, bridgeOnline: false }, { ...live, bridgeDryRun: true }, { ...live, axGuardNegotiated: false },
    { ...live, hostPlatform: "win32" }, { ...live, axHealth: null },
    { ...live, axHealth: { ...axHealth, ownerMode: "conflict" as const } },
    { ...live, axHealth: { ...axHealth, status: "identity_conflict" as const } },
    { ...live, axHealth: { ...axHealth, macSendAction: "verified_return" as const } },
    { ...live, axHealth: { ...axHealth, macSendAction: undefined } },
    { ...live, axHealth: { ...axHealth, macButtonUnavailable: undefined } },
    { ...live, axHealth: { ...axHealth, continuity: health("paused", "minimized").continuity } },
  ]) assert.equal(weComMacButtonHint(report), null);
  const action = { id: "another_action", updatedAt: other.updatedAt };
  assert.equal(weComSendHold({
    ...live, approvalCheck: { actionId: action.id, updatedAt: action.updatedAt, ready: true },
  }, action), null);
});

it("Windows UIA guidance and diagnostics distinguish read-only defaults, explicit opt-in and per-message checks", () => {
  assert.match(WECOM_WINDOWS_BRIDGE_GUIDE, /默认只读.*手动开启受控发送.*逐条核验/);
  const report = {
    bridgeOnline: true, bridgeDryRun: false, axGuardNegotiated: true,
    axProbed: true, axAuthorized: true, hostPlatform: "win32",
    axHealth: health("watching", "none"),
  };
  assert.match(axDiagnosticLabels(report).mode, /逐条核验/);
  assert.match(axDiagnosticLabels({ ...report, bridgeDryRun: true }).mode, /只读/);
  assert.match(axDiagnosticLabels({ ...report, bridgeOnline: false }).mode, /未连接/);
  assert.match(axDiagnosticLabels({ ...report, axGuardNegotiated: false }).mode, /未协商/);
  assert.match(axDiagnosticLabels({
    ...report, axHealth: { ...report.axHealth, ownerMode: "conflict" },
  }).mode, /暂停/);
  assert.doesNotMatch(axDiagnosticLabels({ ...report, axHealth: {
    ...report.axHealth, macSendAction: "verified_return",
  } }).mode, /允许发送|已授权发送|Return/);
});

it("diagnostics distinguish readable content, background hints, recovery and manual review", () => {
  const observation = (axHealth: AxHealth, bridgeOnline = true) =>
    axDiagnosticLabels({
      bridgeOnline,
      axHealth,
      bridgeDryRun: true,
      axProbed: true,
      axAuthorized: true,
      axGuardNegotiated: true,
    }).observation;
  assert.match(observation(health("paused", "minimized")), /最小化.*仅观察/);
  assert.match(observation(health("recovering", "window_gap")), /补读/);
  assert.match(observation(health("review", "unverified_anchor")), /人工核对/);
  assert.match(observation(health("blocked", "user_draft")), /暂停|草稿/);
  assert.doesNotMatch(observation(health("watching", "none"), false), /正文可读|已扫描/);
  assert.doesNotMatch(observation(health("watching", "none")), /正文可读/);
  assert.match(
    observation({
      status: "observing",
      pendingReads: 0,
      pendingAck: 0,
      continuity: {
        ...health("watching", "none").continuity!,
        pendingHints: 0,
        unresolved: 0,
        offscreen: 0,
        lastVerifiedAt: "2026-01-01T00:00:00Z",
      },
    }),
    /已核验正文|正文已核验/,
  );
});

it("the contacts view does not retire a namesake or advertise automatic replies before loading the profile map", () => {
  const html = renderToStaticMarkup(
    createElement(ContactsView, {
      contacts: [source, other],
      channels: [],
      onContactUpdated: () => {},
      onNotify: () => {},
    }),
  );
  assert.doesNotMatch(html, /历史记录|绑定已失效|已授权白名单/);
  assert.match(html, /绑定待核对/);
  assert.equal(html.match(/移出白名单/g)?.length, 1);
  assert.match(html, /原规则.*仅供参考/);
});

it("the background banner separates hints, off-screen sessions and unverified sessions from message counts", () => {
  const render = (axHealth: AxHealth, bridgeOnline = true) =>
    renderToStaticMarkup(createElement(WeComContinuity, { bridgeOnline, axHealth }));
  const minimized = render(health("paused", "minimized"));
  assert.match(minimized, /桥在线/);
  assert.match(minimized, /最小化.*仅观察/);
  assert.match(minimized, /提示 7/);
  assert.match(minimized, /列表外.*2/);
  assert.match(minimized, /人工核对.*1/);
  assert.match(minimized, /还原/);
  assert.doesNotMatch(minimized, /漏信|漏收|7 条消息|正文可读/);
  assert.doesNotMatch(render(health("paused", "minimized"), false), /桥在线|提示 7/);
  assert.match(render(health("review", "user_draft")), /草稿/);
  assert.match(render(health("recovering", "window_gap")), /补读/);
  assert.match(render(health("blocked", "unverified_anchor")), /请.*打开.*会话/);
});

const selectedChat = {
  ...target,
  selected: true,
  boundContactId: "new",
  replyMode: "draft" as const,
  hasMessages: false,
};
const fresh = {
  ...snapshot,
  chats: [selectedChat],
  profileIdByContactId: { new: "profile" },
  currentContactIdByProfileId: { profile: "new" },
};
const alert = { ...health("review", "window_gap").continuity!, reviewId: "a".repeat(64) };

it("a clipped last message explains how to resume verification and clears after recovery", () => {
  const clipped = health("blocked", "not_at_bottom");
  const normal = health("watching", "none");
  for (const surface of ["settings", "contacts", "inbox"] as const) {
    const render = (axHealth: AxHealth, bridgeOnline = true) =>
      renderToStaticMarkup(createElement(WeComContinuity, { surface, bridgeOnline, axHealth }));
    const html = render(clipped);
    assert.match(html, /企微当前会话.*滚动到底部.*最后一条消息.*完整/);
    assert.match(html, /尝试补读/);
    assert.doesNotMatch(html, /处理未发送的草稿|最小化|自动发送|已补读/);
    assert.doesNotMatch(render(normal), /滚动到底部/);
    assert.doesNotMatch(render(clipped, false), /滚动到底部/);
    assert.doesNotMatch(render({ ...clipped, ownerMode: "conflict" }), /滚动到底部/);
  }
});

it("reading history leaves the verified sidebar usable but cannot import an unverified latest message", () => {
  const axHealth = health("blocked", "not_at_bottom");
  const list = { ...snapshot, axHealth };
  assert.equal(contactBindingKind(source, [], list), "stale");
  assert.equal(contactBindingKind(other, [], { ...fresh, axHealth }), "bound");
  assert.equal(latestReviewTarget({ ...fresh, axHealth }, [other], 1), null);
  const pair = weComRebindKey(source, target);
  assert.equal(weComRebindRequest(source, list, null), null);
  assert.equal(weComRebindRequest(source, list, pair)?.replyMode, "draft");
  assert.equal(weComRebindRequest(source, { ...list, bridgeOnline: false }, pair), null);
  for (const blocked of [health("blocked", "user_draft"), health("blocked", "unverified_anchor"),
    { ...axHealth, ownerMode: "conflict" as const }, { ...axHealth, status: "sidebar_unavailable" as const }]) {
    assert.equal(weComRebindRequest(source, { ...list, axHealth: blocked }, pair), null);
  }
});

it("verified passive reads describe only the selected conversation and keep other chats pending", () => {
  const passiveVerifiedAt = "2026-08-15T00:10:11.000Z";
  const paused = health("paused", "minimized");
  const axHealth = { ...paused, continuity: { ...paused.continuity!, passiveVerifiedAt, visible: 0 } };
  for (const surface of ["settings", "contacts", "inbox"] as const) {
    const html = renderToStaticMarkup(
      createElement(WeComContinuity, { surface, bridgeOnline: true, axHealth }),
    );
    assert.match(html, /最小化.*已核验当前会话正文/);
    assert.match(html, /仅记录.*待审/);
    assert.match(html, /其余会话.*恢复.*补读/);
    assert.doesNotMatch(html, /仅观察|红点|暂无记录|可见会话 0|可发送/);
  }
  const stale = renderToStaticMarkup(createElement(WeComContinuity, { bridgeOnline: false, axHealth }));
  assert.doesNotMatch(stale, /已核验当前会话正文/);
});

it("only Settings offers alert acknowledgment, only with a current unresolved alert revision", () => {
  function render(surface: "contacts" | "inbox" | "settings", continuity: AxContinuity, bridgeOnline = true) {
    return renderToStaticMarkup(
      createElement(WeComContinuity, {
        bridgeOnline,
        surface,
        axHealth: { ...health("review", "window_gap"), continuity },
      }),
    );
  }
  const current = render("settings", alert);
  assert.match(current, /已在企微核对/);
  assert.match(current, /不删除.*不补读.*不发送/);
  assert.doesNotMatch(current, /确认取消提醒|aaaaaaa/);
  for (const html of [
    render("settings", { ...alert, reviewId: undefined }),
    render("settings", { ...alert, reviewId: "invalid" }),
    render("settings", { ...alert, unresolved: 0 }),
    render("settings", alert, false),
    render("contacts", alert),
    render("inbox", alert),
    renderToStaticMarkup(
      createElement(WeComContinuity, {
        surface: "settings",
        bridgeOnline: true,
        refreshing: true,
        axHealth: { ...health("review", "window_gap"), continuity: alert },
      }),
    ),
  ])
    assert.doesNotMatch(html, /已在企微核对/);
});

it("newly binding the selected private chat refreshes eligibility only where its message history was unavailable", () => {
  const openRow = { ...target, selected: true };
  assert.equal(needsIntakeRefresh({ ...snapshot, chats: [openRow] }, target.externalId), true);
  assert.equal(needsIntakeRefresh(fresh, target.externalId), false);
  assert.equal(needsIntakeRefresh(snapshot, target.externalId), false);
  assert.equal(needsIntakeRefresh({ ...snapshot, chats: [openRow] }, "ax2_elsewhere"), false);
  assert.equal(
    needsIntakeRefresh({ ...snapshot, chats: [{ ...openRow, chatType: "group" }] }, target.externalId),
    false,
  );
});

it("manual intake requires a fresh, unique selected direct chat with its own current empty profile", () => {
  assert.equal(latestReviewTarget(fresh, [other], null), null);
  assert.equal(latestReviewTarget(fresh, [], 1), null);
  assert.equal(latestReviewTarget(fresh, [{ ...other, disambiguationHint: "已变更" }], 1), null);
  for (const patch of [
    { ok: false },
    { bridgeOnline: false },
    { activeExternalIds: [] },
    { axHealth: health("paused", "minimized") },
    { axHealth: health("blocked", "user_draft") },
    { chats: [selectedChat, { ...selectedChat, externalId: "ax2_extra", displayName: "小林" }] },
    { chats: [selectedChat, { ...selectedChat, externalId: "ax2_second", selected: false }] },
    { chats: [{ ...selectedChat, selected: false }] },
    { chats: [{ ...selectedChat, unreadCount: 1 }] },
    { chats: [{ ...selectedChat, boundContactId: null }] },
    { chats: [{ ...selectedChat, chatType: "group" as const }] },
    { chats: [{ ...selectedChat, hasMessages: true }] },
    { chats: [{ ...selectedChat, hasMessages: undefined }] },
    { profileIdByContactId: {} },
    { currentContactIdByProfileId: { profile: "another" } },
  ])
    assert.equal(latestReviewTarget({ ...fresh, ...patch }, [other], 1), null);
  const current = latestReviewTarget(fresh, [other], 1);
  assert.ok(current);
  const html = renderToStaticMarkup(createElement(WeComReviewAction, { target: current }));
  assert.match(html, /小陈.*研发组/);
  assert.match(html, /补入最新来信/);
  assert.match(html, /收件箱.*审批.*不会自动回复/);
  assert.doesNotMatch(html, /确认补入|已发送/);
});

it("review never uses a previous list, changed selection or replaced alert, even with the same count", async (t) => {
  const first = latestReviewTarget(fresh, [other], 1)!;
  const newer = latestReviewTarget(fresh, [other], 2)!;
  const ack = alertReviewTarget(alert)!;
  const replacement = alertReviewTarget({ ...alert, reviewId: "b".repeat(64) })!;
  const calls: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push([new URL(url).pathname, init.method, JSON.parse(String(init.body))]);
    return Response.json({ ok: true });
  });
  await assert.rejects(submitReview(newer, first.key), /重新核对/);
  await assert.rejects(submitReview(replacement, ack.key), /重新核对/);
  await assert.rejects(submitReview(first, null), /重新核对/);
  assert.deepEqual(calls, []);
  assert.match(await submitReview(first, first.key), /采集队列.*收件箱.*审批/);
  assert.match(await submitReview(ack, ack.key), /取消.*提醒/);
  assert.deepEqual(calls, [
    ["/api/v1/channels/wecom-local/review", "POST", { kind: "latest", externalId: "ax2_new" }],
    ["/api/v1/channels/wecom-local/review", "POST", { kind: "acknowledge", reviewId: alert.reviewId }],
  ]);
});

it("review conflicts and unknown responses never become successful intake or automatic retries", async (t) => {
  const first = latestReviewTarget(fresh, [other], 1)!;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++calls === 1
      ? Response.json(
          { ok: false, errorCode: "AX_REVIEW_EXISTS", error: "当前会话已有记录，请查看收件箱。" },
          { status: 409 },
        )
      : Response.json({ ok: false }),
  );
  await assert.rejects(submitReview(first, first.key), /已有记录.*收件箱/);
  await assert.rejects(submitReview(first, first.key), /未确认|未能确认/);
  assert.equal(calls, 2);
});

it("the open inbox checks a transition at once, the picker retries only on restore, and hidden tabs defer both", () => {
  const target = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: false });
  let inbox = 0;
  let picker = 0;
  const stopInbox = observeWeComWindow(() => inbox++, "diagnostics", target, page);
  const stopPicker = observeWeComWindow(() => picker++, "picker", target, page);
  notifyWeComWindow("paused", target);
  notifyWeComWindow("blocked", target);
  assert.deepEqual([inbox, picker], [2, 0]);
  notifyWeComWindow("watching", target);
  assert.deepEqual([inbox, picker], [3, 1]);
  page.hidden = true;
  target.dispatchEvent(new Event("focus"));
  notifyWeComWindow("watching", target);
  assert.deepEqual([inbox, picker], [3, 1]);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual([inbox, picker], [4, 2]);
  stopPicker();
  target.dispatchEvent(new Event("focus"));
  stopInbox();
  notifyWeComWindow("watching", target);
  assert.deepEqual([inbox, picker], [5, 2]);
});

it("restoring a picker while another chat is offscreen does not wait for all reads to finish", () => {
  const target = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: false });
  let retries = 0;
  const stop = observeWeComWindow(() => retries++, "picker", target, page);
  notifyWeComWindow("paused", target);
  notifyWeComWindow("recovering", target);
  assert.equal(retries, 1);
  stop();
});

it("a list first read during a suspension is replaced once on a real recovery, even with identical IDs", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(new URL(url).search);
    return Response.json(fresh);
  });
  for (const [blocked, recovery] of [
    [health("blocked", "user_draft"), "watching"],
    [health("paused", "minimized"), "recovering"],
    [health("paused", "unavailable"), "reconnected"],
  ] as const) {
    const events = new EventTarget();
    const page = Object.assign(new EventTarget(), { hidden: false });
    const wakes: string[] = [];
    const stop = observeWeComWindow((why) => wakes.push(why), "contacts", events, page);
    // Restoration races the initial response. A later focus must not replace it.
    page.hidden = true;
    notifyWeComWindow(recovery, events);
    assert.deepEqual(wakes, []);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    events.dispatchEvent(new Event("focus"));
    assert.deepEqual(wakes, ["observation", "visible"]);
    const list = verifiedWeComRows({ ...fresh, axHealth: blocked });
    assert.equal(contactBindingKind(other, [], list), "pending");
    assert.deepEqual(list.chats, []);
    const pageState = { online: true, pickerOpen: false, interrupted: false, refreshIntake: false };
    assert.equal(nextWeComListRead(list, "visible", pageState), null);
    assert.equal(nextWeComListRead(list, "observation", { ...pageState, online: false }), null);
    assert.equal(nextWeComListRead(list, "observation", { ...pageState, pickerOpen: true }), "refresh");
    const decision = nextWeComListRead(list, "observation", pageState);
    assert.ok(decision);
    const restored = verifiedWeComRows(await getWeComLiveChats(decision === "refresh"));
    assert.equal(decision, "cached");
    assert.equal(contactBindingKind(other, [], restored), "bound");
    assert.equal(nextWeComListRead(restored, "observation", pageState), null);
    assert.equal(nextWeComListRead(restored, "visible", pageState), null);
    stop();
  }
  assert.deepEqual(requests, Array(3).fill("?refresh=false"));
});

it("invalid list responses do not expose old candidates or retire saved profiles, while a clipped tail keeps the sidebar", () => {
  for (const bad of [
    { ok: false }, { bridgeOnline: false }, { activeExternalIds: null }, { activeExternalIds: ["ax2_other"] },
    { axHealth: { ...health("watching", "none"), status: "sidebar_unavailable" as const } },
    { axHealth: { ...health("watching", "none"), ownerMode: "conflict" as const } },
  ]) {
    const list = verifiedWeComRows({ ...snapshot, ...bad });
    assert.equal(list.ok, false);
    assert.deepEqual(list.chats, []);
    assert.equal(contactBindingKind(source, [], list), "pending");
    assert.deepEqual(list.currentContactIdByProfileId, snapshot.currentContactIdByProfileId);
  }
  const clipped = { ...fresh, axHealth: health("blocked", "not_at_bottom") };
  assert.equal(verifiedWeComRows(clipped), clipped);
});

it("late saves reconcile only persisted contact rows without a visible page or another sidebar read", async (t) => {
  const saved = { ...other, replyMode: "auto" as const, autoWhitelist: true, updatedAt: "2026-01-03T00:00:00Z" };
  const retired = { ...source, replyMode: "draft" as const, autoWhitelist: false, updatedAt: saved.updatedAt };
  const unrelated = { ...other, id: "unrelated" };
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    paths.push(new URL(url).pathname);
    return Response.json({ contacts: [saved, unrelated, retired] });
  });
  let rows = [source, other];
  const publish = (row: Contact) => { rows = mergeContactUpdates(rows, [row]); };
  await reconcileSavedWeComContacts([other.id], publish);
  assert.equal(rows.find((c) => c.id === other.id)?.autoWhitelist, true);
  assert.equal(rows.find((c) => c.id === source.id), source);
  const newer = { ...other, updatedAt: "2026-01-04T00:00:00Z", customInstructions: "最新修改" };
  publish(newer);
  await reconcileSavedWeComContacts([source.id, other.id], publish);
  assert.equal(rows.find((c) => c.id === source.id)?.autoWhitelist, false);
  assert.equal(rows.find((c) => c.id === other.id), newer);
  assert.equal(rows.length, 2);
  assert.deepEqual(paths, ["/api/v1/contacts", "/api/v1/contacts"]);
});

it("a late workspace refresh cannot restore old privileges or drop a binding saved during the read", () => {
  const newer = { ...source, autoWhitelist: false, updatedAt: "2026-01-03T00:00:00Z" };
  const removed = { ...source, id: "removed" };
  const rows = mergeContactUpdates([newer, other, removed], [source], [source, removed]);
  assert.deepEqual(rows, [newer, other]);
});

it("saved rule changes in either direction stay pending until the corresponding contact version is readable", () => {
  const grant = { ...other, replyMode: "auto" as const, autoWhitelist: true };
  const grantedList = { ...fresh, chats: [{ ...selectedChat, replyMode: grant.replyMode, autoWhitelist: true }] };
  assert.deepEqual(unverifiedWeComRules(fresh, [grant]), [other.id]);
  assert.deepEqual(unverifiedWeComRules(grantedList, [other]), [other.id]);
  assert.deepEqual(unverifiedWeComRules(grantedList, [{ ...grant, autoWhitelist: false }]), [other.id]);
  assert.deepEqual(unverifiedWeComRules(grantedList, [grant]), []);
  assert.deepEqual(unverifiedWeComRules(fresh, [other]), []);
  assert.deepEqual(unverifiedWeComRules(snapshot, [source]), []);
});

it("a same-phase identity change retires both contact and picker evidence before the next read", () => {
  for (const surface of ["contacts", "picker"] as const) {
    const events = new EventTarget();
    const page = Object.assign(new EventTarget(), { hidden: false });
    const active = { ...snapshot, chats: [{ ...target, externalId: source.externalId, boundContactId: source.id }],
      activeExternalIds: [source.externalId], staleBoundContactIds: [] };
    let evidence: WeComLiveChatsResponse | null = active;
    const calls: string[] = [];
    const stop = observeWeComWindow(
      () => calls.push(contactBindingKind(source, [], evidence) ?? "missing"),
      surface, events, page, (reason) => {
        calls.push(reason ?? "offline");
        evidence = discardWeComRows(evidence);
      },
    );
    notifyWeComWindow({ phase: "watching" }, events);
    notifyWeComWindow({ phase: "watching", bindingsChanged: true }, events);
    assert.deepEqual(calls, ["bound", "bindings", "pending"]);
    assert.deepEqual(evidence?.profileIdByContactId, active.profileIdByContactId);
    assert.equal(contactBindingKind(source, [], snapshot), "stale");
    stop();
  }
});

it("changed bindings discard consent while hidden, suspended or clipped, with no early reads", () => {
  for (const surface of ["contacts", "picker"] as const) {
    const events = new EventTarget();
    const page = Object.assign(new EventTarget(), { hidden: true });
    let evidence: WeComLiveChatsResponse | null = snapshot;
    const calls: string[] = [];
    const stop = observeWeComWindow(() => calls.push("read"), surface, events, page, (reason) => {
      evidence = discardWeComRows(evidence);
      calls.push(reason ?? "offline");
    });
    notifyWeComWindow({ phase: "recovering", bindingsChanged: true }, events);
    assert.equal(weComRebindRequest(source, evidence!, weComRebindKey(source, target)), null);
    assert.deepEqual(calls, ["bindings"]);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    notifyWeComWindow({ phase: "paused", bindingsChanged: true }, events);
    events.dispatchEvent(new Event("focus"));
    notifyWeComWindow({ phase: "blocked", reason: "user_draft", bindingsChanged: true }, events);
    page.dispatchEvent(new Event("visibilitychange"));
    assert.deepEqual(calls, ["bindings", "read", "paused", "blocked"]);
    notifyWeComWindow({ phase: "blocked", reason: "not_at_bottom", bindingsChanged: true }, events);
    assert.deepEqual(calls.slice(-2), ["bindings", "read"]);
    stop();
    const count = calls.length;
    notifyWeComWindow({ phase: "watching", bindingsChanged: true }, events);
    assert.equal(calls.length, count);
  }
});

it("a scroll-only block wakes a failed picker without treating the sidebar as unavailable", () => {
  const target = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: false });
  const events: string[] = [];
  const stop = observeWeComWindow(() => events.push("visible"), "picker", target, page,
    (phase) => events.push(phase ?? "offline"));
  notifyWeComWindow("paused", target);
  notifyWeComWindow({ phase: "blocked", reason: "not_at_bottom" }, target);
  notifyWeComWindow({ phase: "blocked", reason: "user_draft" }, target);
  notifyWeComWindow({ phase: "paused", reason: "not_at_bottom" }, target);
  notifyWeComWindow({ phase: "blocked" }, target);
  notifyWeComWindow({ phase: null }, target);
  notifyWeComWindow({ phase: "watching" }, target);
  assert.deepEqual(events, ["paused", "visible", "blocked", "paused", "blocked", "offline", "visible"]);
  stop();
});

it("reconnecting after missing a transition asks for fresh evidence without waiting for another heartbeat change", () => {
  const target = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: false });
  const calls: string[] = [];
  const stop = observeWeComWindow(
    () => calls.push("read"), "picker", target, page,
    (reason) => calls.push(reason ?? "offline"),
  );
  notifyWeComWindow("blocked", target);
  notifyWeComWindow(null, target);
  notifyWeComWindow("reconnected", target);
  assert.deepEqual(calls, ["blocked", "offline", "read"]);
  stop();
});

it("an interrupted picker discards current rows even while hidden and defers requests until restored", () => {
  const target = new EventTarget();
  const page = Object.assign(new EventTarget(), { hidden: true });
  const calls: string[] = [];
  const stop = observeWeComWindow(() => calls.push("read"), "picker", target, page, () => calls.push("invalidate"));
  for (const phase of ["paused", "blocked", null] as const) {
    notifyWeComWindow(phase, target);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    target.dispatchEvent(new Event("focus"));
    assert.deepEqual(calls, ["invalidate"]);
    page.hidden = true;
    notifyWeComWindow("recovering", target);
    assert.deepEqual(calls, ["invalidate"]);
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    assert.deepEqual(calls, ["invalidate", "read"]);
    calls.length = 0;
    page.hidden = true;
  }
  stop();
  notifyWeComWindow("paused", target);
  assert.deepEqual(calls, []);
});

it("retiring picker evidence revokes intake and rebind consent while preserving saved profile links", () => {
  const oldIntake = latestReviewTarget(fresh, [other], 3);
  assert.ok(oldIntake);
  const invalid = discardWeComRows(fresh)!;
  assert.deepEqual(invalid.chats, []);
  assert.equal(invalid.activeExternalIds, null);
  assert.equal(invalid.axHealth, null);
  assert.deepEqual(invalid.profileIdByContactId, fresh.profileIdByContactId);
  assert.deepEqual(invalid.currentContactIdByProfileId, fresh.currentContactIdByProfileId);
  assert.equal(latestReviewTarget(invalid, [other], 3), null);
  const pair = weComRebindKey(source, target);
  assert.ok(weComRebindRequest(source, snapshot, pair));
  const invalidSource = discardWeComRows(snapshot)!;
  assert.equal(contactBindingKind(source, [], invalidSource), "pending");
  assert.equal(weComRebindRequest(source, invalidSource, pair), null);
});
