import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import { AX_PREWRITE_HOLD } from "@echo-relay/shared";
import { buildServer } from "../src/app.js";
import { NativeAxWeComTransport, WeComLocalBridge } from "../../../bridges/wecom-local-bridge/src/index.js";
import { SyntheticAx, chat } from "../../../bridges/wecom-local-bridge/test/synthetic-ax.js";

async function fixture(t: TestContext, approvalIdle?: () => boolean) {
  const token = randomUUID(),
    bridgeToken = randomUUID();
  const srv = await buildServer({
    seedDemoData: false,
    debounceMs: 0,
    bridgeToken,
    desktopSessionToken: token,
    l1BufferMsOverride: 60_000,
    orchestratorOptions: {
      polisher: async (input) => ({ polishedText: "确认稿：" + input.currentText, presetUsed: "polite", note: "" }),
      drafter: async () => ({
        executionPath: "workflow",
        toolTrace: [],
        draftCandidates: ["收到"],
        confidence: 0.99,
        uncertaintyReason: "",
        citations: [],
        maxTurnsExceeded: false,
      }),
    },
  });
  srv.repo.updateSettings({ presenceMode: "away", quietHoursEnabled: false, globalKillSwitch: false });
  const base = await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const ax = new SyntheticAx();
  ax.onSend = async () => ({
    ok: true,
    delivery_state: "local_visible",
    external_sent_id: "fixture-" + randomUUID(),
  });
  const view = { paused: false, anchor: "ready", buttonMissing: false };
  const transport = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    dryRun: false,
    macSendAction: approvalIdle ? "verified_return" : "button",
    ownerMode: () => "standalone",
    execRunner: async (args, ms, stdin) => {
      if (args.includes("--approval-idle")) {
        assert.deepEqual(args, ["status", "--permission-only", "--approval-idle"]);
        assert.equal(stdin, undefined);
        return { ok: true, approval_idle: approvalIdle?.() };
      }
      if (args[0] === "status")
        return {
          ok: true,
          running: true,
          window_found: true,
          ax_trusted: true,
          window_minimized: view.paused,
        };
      if (view.paused)
        return args.includes("--watch")
          ? {
              ok: true,
              observe_only: true,
              window_minimized: true,
              probe_context_id: ax.context,
              chats: ax.chats.map(({ preview, ...rest }) => rest),
              chat_list_found: true,
            }
          : { ok: false };
      const result = await ax.runner(args, ms, stdin);
      return args[0] === "chats" ? {
        ...result,
        anchor_state: view.anchor,
        ...(view.buttonMissing ? { button_unavailable: true } : {}),
      } : result;
    },
  });
  const ws = new WeComLocalBridge({
    transport,
    bridgeToken,
    serverUrl: base.replace("http:", "ws:") + "/ws/bridge/wecom-local",
  });
  t.after(async () => {
    await ws.disconnect();
    transport.close();
    await srv.close();
  });
  await ws.connect();
  const api = async (path: string, payload?: unknown, expected = 200, method = payload ? "POST" : "GET") => {
    const res = await fetch(base + "/api/v1/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const json = (await res.json()) as any;
    assert.equal(res.status, expected, JSON.stringify(json));
    return json;
  };
  const list = () => api("channels/wecom-local/live-chats");
  const bind = async (id: string, from?: string) => {
    return api("channels/wecom-local/bind", {
      externalId: id,
      displayName: "小甲",
      disambiguationHint: "一组",
      replyMode: "auto",
      autoWhitelist: true,
      ...(from ? { rebindFromContactId: from, confirmIdentity: true } : {}),
    });
  };
  const initial = await bind((await list()).chats[0].externalId);
  return { srv, ws, ax, view, api, list, bind, initial, transport };
}

it("a same-size roster replacement invalidates stale binding evidence once, before the next picker request", async (t) => {
  const { srv, ws, ax, list, initial, api } = await fixture(t);
  const old = initial.contact.externalId;
  assert.ok(srv.bridgeGateway.getVerifiedLiveBinding(old));
  const updates: unknown[] = [];
  t.after(srv.eventBus.subscribe((e) => {
    if (e.type === "wecom.observation.changed") updates.push(e.payload);
  }));
  ax.context = "replacement-with-private-identity";
  await ws.pollOnce();
  for (let i = 0; i < 100 && !updates.length; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(updates, [{ phase: "watching", bindingsChanged: true }]);
  assert.equal(srv.bridgeGateway.getVerifiedLiveBinding(old), null);
  const diagnostics = await api("channels/wecom-local/diagnostics");
  assert.doesNotMatch(JSON.stringify(diagnostics.axHealth), /revision|ax2_|private-identity|小甲/i);
  const fresh = (await list()).chats[0];
  assert.notEqual(fresh.externalId, old);
  assert.ok(srv.bridgeGateway.getVerifiedLiveBinding(fresh.externalId));
  ax.chats[0].selected = true;
  await ws.pollOnce();
  await ws.pollOnce();
  await list();
  assert.deepEqual(updates, [{ phase: "watching", bindingsChanged: true }]);
  assert.deepEqual(ax.writes, []);
});

it("new automation grants require a verified sidebar while viewing history still permits binding", async (t) => {
  const { api, ax, view, initial, srv, ws } = await fixture(t);
  ax.chats[0].selected = true;
  const id = initial.contact.id;
  const rules = (enable: boolean, expected = 200) => api(
    "contacts/" + id,
    { replyMode: enable ? "auto" : "draft", autoWhitelist: enable },
    expected,
    "PATCH",
  );
  await rules(false);
  view.paused = true;
  assert.equal((await rules(true, 409)).errorCode, "AX_BINDING_STALE");
  view.paused = false;
  view.anchor = "draft";
  await ws.pollOnce();
  assert.equal((await rules(true, 409)).errorCode, "AX_BINDING_STALE");
  assert.equal(srv.repo.getContactById(id)?.autoWhitelist, false);
  view.anchor = "not_at_bottom";
  await ws.pollOnce();
  assert.equal((await rules(true)).contact.autoWhitelist, true);
  await ws.disconnect();
  assert.equal((await rules(false)).contact.autoWhitelist, false);
  assert.equal((await rules(true, 409)).errorCode, "AX_BINDING_STALE");
  assert.deepEqual(ax.writes, []);
});

for (const via of ["PATCH", "bind"] as const) {
  it("revoking via " + via + " then re-enabling never revives a previous WeCom countdown", async (t) => {
    const { srv, ws, ax, api, initial, bind } = await fixture(t);
    const { id, externalId, displayName, disambiguationHint } = initial.contact;
    ax.chats[0].selected = true;
    await ws.pollOnce();
    ax.arrive("你好");
    assert.equal(await ws.pollOnce(), 1);
    const [action] = srv.repo.listBufferingActions(id);
    assert.ok(action);
    if (via === "PATCH") {
      const result = await api("contacts/" + id, { autoWhitelist: false }, 200, "PATCH");
      assert.equal(result.contact.autoWhitelist, false);
      assert.equal(result.contact.replyMode, "auto");
    } else {
      await api("channels/wecom-local/bind", {
        externalId, displayName, disambiguationHint, replyMode: "draft", autoWhitelist: false,
      });
    }
    const held = srv.repo.getPendingActionById(action.id)!;
    assert.equal(held.status, "pending");
    assert.equal(held.bufferSendAt, null);
    assert.match(held.uncertaintyReason, /撤销/);
    assert.equal((await bind(externalId)).contact.autoWhitelist, true);
    await srv.orchestrator.autoSendBufferedAction(action.id);
    assert.deepEqual(ax.writes, []);
    assert.equal(srv.repo.getPendingActionById(action.id)?.status, "pending");
    ax.arrive("早上好");
    assert.equal(await ws.pollOnce(), 1);
    assert.equal(srv.repo.listBufferingActions(id).length, 1);
  });
}

it("a delayed polish or click cannot replace the latest version of a reviewed reply", async (t) => {
  const { srv, ws, ax, api, initial } = await fixture(t);
  ax.arrive("你好");
  assert.equal(await ws.pollOnce(), 1);
  const [action] = srv.repo.listBufferingActions(initial.contact.id);
  const path = "actions/" + action.id;
  const edit = { currentText: "人工改稿", expectedUpdatedAt: action.updatedAt };
  const polished = await api(path + "/polish", edit);
  assert.equal(polished.action.status, "pending");
  assert.equal(polished.action.selectedDraft, "确认稿：人工改稿");
  for (const expectedUpdatedAt of [undefined, action.updatedAt]) {
    const stale = await api(path + "/polish", { currentText: "旧草稿", expectedUpdatedAt }, 409);
    assert.equal(stale.errorCode, "ACTION_STALE");
    const click = await api(path + "/approve", { finalText: "旧草稿", expectedUpdatedAt }, 409);
    assert.equal(click.errorCode, "ACTION_STALE");
    assert.deepEqual(ax.writes, []);
    assert.equal(srv.repo.getPendingActionById(action.id)?.selectedDraft, polished.action.selectedDraft);
  }
  const result = await api(path + "/approve", {
    finalText: polished.action.selectedDraft, expectedUpdatedAt: polished.action.updatedAt,
  });
  assert.equal(result.action.status, "approved");
  assert.equal(ax.writes.length, 1);
  assert.match(ax.writes[0], /确认稿：人工改稿/);
});

it("a stale polish cannot overwrite the retained human edit after a pre-write hold", async (t) => {
  const { srv, ws, ax, api, initial } = await fixture(t);
  ax.arrive("你好");
  await ws.pollOnce();
  const [original] = srv.repo.listBufferingActions(initial.contact.id);
  const path = "actions/" + original.id;
  ax.beforeWrite = () => ({ ok: false, delivery_state: "not_attempted", error_code: AX_PREWRITE_HOLD.code });
  const held = await api(path + "/approve", { finalText: "人工定稿", expectedUpdatedAt: original.updatedAt });
  assert.equal(held.errorCode, AX_PREWRITE_HOLD.code);
  for (const expectedUpdatedAt of [original.updatedAt, undefined]) {
    const stale = await api(path + "/polish", { currentText: "旧文", expectedUpdatedAt }, 409);
    assert.equal(stale.errorCode, "ACTION_STALE");
    assert.equal(srv.repo.getPendingActionById(original.id)?.selectedDraft, "人工定稿");
  }
  const fresh = await api(path + "/polish", { currentText: "新文", expectedUpdatedAt: held.action.updatedAt });
  assert.equal(fresh.action.selectedDraft, "确认稿：新文");
  assert.deepEqual(ax.writes, []);
});

it("the picker and approval refusal reflect a fresh selected-chat button probe without another poll", async (t) => {
  const { srv, ws, ax, api, initial, view, list } = await fixture(t);
  ax.chats[0].selected = true;
  view.buttonMissing = true;
  const snapshot = await list();
  assert.equal(snapshot.chats[0].externalId, initial.contact.externalId);
  assert.equal(snapshot.axHealth?.macButtonUnavailable, process.platform === "darwin" ? true : undefined);
  view.buttonMissing = false;
  assert.equal((await list()).axHealth?.macButtonUnavailable, undefined);
  if (process.platform !== "darwin") return;
  assert.equal(await ws.pollOnce(), 0); // Establish the selected chat's baseline.
  ax.arrive("你好");
  assert.equal(await ws.pollOnce(), 1);
  const [action] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(action);
  view.buttonMissing = true;
  const path = "actions/" + action.id + "/approve";
  const held = await api(path, { finalText: "等我确认" });
  assert.equal(held.errorCode, "AX_BUTTON_UNAVAILABLE");
  assert.equal(held.action.status, "pending");
  assert.equal(held.action.selectedDraft, "等我确认");
  assert.equal((await api("channels/wecom-local/diagnostics")).axHealth?.macButtonUnavailable, true);
  assert.deepEqual(ax.writes, []);
  view.buttonMissing = false;
  assert.equal((await api(path, { finalText: "未核对" }, 409)).errorCode, "ACTION_STALE");
  assert.equal((await api(path, { finalText: "已确认", expectedUpdatedAt: held.action.updatedAt })).action.status, "approved");
  assert.equal(ax.writes.length, 1);
  assert.match(ax.writes[0], /已确认/);
});

it("pre-write interruption keeps the old bridge receipt and only a fresh edit reaches the synthetic composer", async (t) => {
  const { srv, ws, ax, api, initial, transport } = await fixture(t);
  const dispatch = transport.sendText.bind(transport);
  const attempts: Parameters<typeof dispatch>[] = [];
  transport.sendText = (...args) => {
    attempts.push(args);
    return dispatch(...args);
  };
  ax.arrive("你好");
  assert.equal(await ws.pollOnce(), 1);
  const [action] = srv.repo.listBufferingActions(initial.contact.id);
  ax.beforeWrite = () => ({ ok: false, delivery_state: "not_attempted", error_code: AX_PREWRITE_HOLD.code });
  await srv.orchestrator.autoSendBufferedAction(action.id);
  const held = srv.repo.getPendingActionById(action.id, false)!;
  assert.equal(held.status, "pending");
  assert.equal(held.uncertaintyReason, AX_PREWRITE_HOLD.message);
  assert.equal(attempts[0][3]?.idempotencyKey, action.id);
  ax.beforeWrite = undefined;
  const path = "actions/" + action.id + "/approve";
  const stale = await api(path, { finalText: "迟到的旧改稿", expectedUpdatedAt: action.updatedAt }, 409);
  assert.equal(stale.errorCode, "ACTION_STALE");
  assert.equal(attempts.length, 1);
  assert.equal((await dispatch(...attempts[0])).errorCode, AX_PREWRITE_HOLD.code);
  assert.deepEqual(ax.writes, []);
  const reviewed = { finalText: "重新核对的改稿", expectedUpdatedAt: held.updatedAt };
  const receipt = await api(path, reviewed);
  assert.equal(receipt.action.status, "approved");
  assert.equal(attempts[1][3]?.idempotencyKey, held.id + ":" + held.updatedAt);
  assert.equal((await dispatch(...attempts[0])).errorCode, AX_PREWRITE_HOLD.code);
  assert.equal((await dispatch(...attempts[1])).externalSentId, receipt.action.externalSentId);
  await api(path, reviewed, 409);
  assert.equal(attempts.length, 2);
  assert.equal(ax.writes.length, 1);
  assert.match(ax.writes[0], /重新核对的改稿/);
});

it("manual Return checks recent input before reserving and preserves the approval on takeover", async (t) => {
  let idle = false, probes = 0;
  const { srv, ws, ax, api, initial } = await fixture(t, () => {
    probes++;
    return idle;
  });
  ax.arrive("你好");
  await ws.pollOnce();
  const [action] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(action);
  const path = "actions/" + action.id + "/approve";
  const first = await api(path, { finalText: "人工回复" });
  if (process.platform === "darwin") {
    assert.equal(first.errorCode, "AX_APPROVAL_BUSY");
    assert.equal(first.action.status, "pending");
    assert.equal(ax.writes.length, 0);
    idle = true;
    assert.equal((await api(path, { finalText: "人工回复" }, 409)).errorCode, "ACTION_STALE");
    assert.equal((await api(path, { finalText: "重新确认", expectedUpdatedAt: first.action.updatedAt })).action.status, "approved");
    assert.equal(probes, 2);
    assert.match(ax.writes[0], /重新确认/);
  } else {
    assert.equal(probes, 0);
    assert.equal(first.action.status, "approved");
  }
  assert.equal(ax.writes.length, 1);
  await api(path, { finalText: "重复" }, 409);
  const before = probes;
  ax.arrive("下午好");
  await ws.pollOnce();
  const [next] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(next);
  await srv.orchestrator.autoSendBufferedAction(next.id);
  assert.equal(ax.writes.length, 2);
  assert.equal(probes, before);
});

it("an authenticated recovered event requires approval, then a fresh event is eligible again", async (t) => {
  const { srv, ws, ax, view, api, initial, transport } = await fixture(t);
  view.paused = true;
  ax.arrive("下午好");
  assert.equal(await ws.pollOnce(), 0);
  assert.equal(srv.repo.listMessages().length, 0);
  view.paused = false;
  ax.chats[0].unread_count = 0;
  assert.equal(await ws.pollOnce(), 1);
  const [m] = srv.repo.listMessages();
  assert.equal(m.rawMeta.wecom_recovered, true);
  const [a] = srv.repo.listPendingActions();
  assert.equal(a.status, "pending");
  assert.ok(a.policyHits.some((h) => h.code === "WECOM_RECOVERED"));
  await srv.orchestrator.autoSendBufferedAction(a.id);
  assert.equal(ax.writes.length, 0);
  const sent = await api("actions/" + a.id + "/approve", { finalText: "已核对收到" });
  assert.equal(sent.action.status, "approved");
  assert.equal(ax.writes.length, 1);
  await api("actions/" + a.id + "/approve", { finalText: "重复" }, 409);
  assert.equal(await ws.pollOnce(), 0);
  ax.arrive("你好");
  assert.equal(await ws.pollOnce(), 1);
  const [fresh] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(fresh);
  await srv.orchestrator.autoSendBufferedAction(fresh.id);
  assert.equal(srv.repo.getPendingActionById(fresh.id, false)?.status, "auto_sent");
  assert.equal(ax.writes.length, 2);
  assert.ok(ax.writes.every((s) => s.includes("助手代回")));
  assert.equal(transport.pendingInbound().length, 0);
});

it("approval diagnostics check only the requested current trigger without invoking the native UI", async (t) => {
  const { srv, ws, ax, api, view, initial, list } = await fixture(t);
  ax.chats[0].selected = true;
  ax.chats.push(chat("小乙"));
  await ws.pollOnce();
  view.paused = true;
  ax.chats[1].unread_count = 2;
  await ws.pollOnce();
  view.paused = false;
  ax.chats.pop();
  await ws.pollOnce();
  ax.arrive("你好");
  await ws.pollOnce();
  await list();
  const [a] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(a);
  const diagnostics = "channels/wecom-local/diagnostics";
  const check = () => api(diagnostics + "?approvalActionId=" + a.id);
  const count = ax.calls.length;
  const report = await check();
  assert.equal(report.axHealth.continuity.offscreen, 1);
  assert.deepEqual(report.approvalCheck, { actionId: a.id, updatedAt: a.updatedAt, ready: true });
  assert.equal((await api(diagnostics)).approvalCheck, undefined);
  assert.equal((await api(diagnostics + "?approvalActionId=missing")).approvalCheck.ready, false);
  await api(
    "channels/wecom-local/review",
    { kind: "check_approval", externalId: initial.contact.externalId, trigger: a.triggerExternalMsgId },
    400,
  );
  assert.equal(ax.calls.length, count);
  view.paused = true;
  await ws.pollOnce();
  assert.equal((await check()).approvalCheck.ready, false);
  view.paused = false;
  await ws.pollOnce();
  await list();
  const held = srv.repo.getPendingActionById(a.id, false)!;
  assert.equal(held.status, "pending");
  assert.deepEqual((await check()).approvalCheck, { actionId: a.id, updatedAt: held.updatedAt, ready: true });
  ax.arrive("本人先回", "outbound");
  await ws.pollOnce();
  assert.equal((await check()).approvalCheck.ready, false);
  assert.equal(ax.writes.length, 0);
});

it("a manual draft in the client interrupts automatic replies and preserves unsubmitted approvals", async (t) => {
  const { srv, ws, ax, api, view, initial, list } = await fixture(t);
  ax.chats[0].selected = true;
  await ws.pollOnce();
  ax.arrive("你好");
  await ws.pollOnce();
  const [a] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(a);
  view.anchor = "draft";
  await ws.pollOnce();
  await list();
  assert.equal(srv.repo.getPendingActionById(a.id, false)?.status, "pending");
  assert.equal(
    (await api("channels/wecom-local/diagnostics?approvalActionId=" + a.id)).approvalCheck.ready,
    false,
  );
  await api("actions/" + a.id + "/approve", { finalText: "我还在写" }, 409);
  ax.arrive("第二条");
  await ws.pollOnce();
  assert.equal(srv.repo.listBufferingActions(initial.contact.id).length, 0);
  assert.equal(ax.writes.length, 0);
});

it("a lost transport leaves an unsubmitted manual action intact", async (t) => {
  const { srv, ws, ax, api, initial } = await fixture(t);
  ax.arrive("你好");
  await ws.pollOnce();
  const [a] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(a);
  await ws.disconnect();
  for (let i = 0; i < 100 && srv.bridgeGateway.isConnected("wecom-local"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(srv.bridgeGateway.isConnected("wecom-local"), false);
  const denied = await api("actions/" + a.id + "/approve", { finalText: "确认一下" }, 409);
  assert.equal(denied.errorCode, "AX_BRIDGE_OFFLINE");
  assert.equal(srv.repo.getPendingActionById(a.id, false)?.status, "pending");
  assert.equal(ax.writes.length, 0);
});

it("minimize revokes the picker proof even with an open bridge; identity remains an explicit choice", async (t) => {
  const { srv, ws, ax, view, api, initial, list, bind } = await fixture(t);
  const old = initial.contact;
  assert.ok(srv.bridgeGateway.getVerifiedLiveBinding(old.externalId));
  view.paused = true;
  await ws.pollOnce();
  // An authenticated round trip is a barrier after the preceding heartbeat.
  const denied = await ws
    .forwardInboundMessage({
      type: "message.received",
      event_id: "evt_axm_bad",
      external_msg_id: "axm_bad",
      direction: "inbound",
      contact: { external_id: "ax2_bad", display_name: "模拟", disambiguation_hint: "" },
      chat_type: "direct",
      sender_name: "模拟",
      msg_type: "text",
      content: "模拟",
      timestamp: new Date().toISOString(),
      meta: { source: "wecom_native_ax" },
    })
    .then(
      () => false,
      () => true,
    );
  assert.equal(denied, true);
  assert.equal(srv.bridgeGateway.getAxHealth()?.continuity?.phase, "paused");
  assert.equal(srv.bridgeGateway.getVerifiedLiveBinding(old.externalId), null);
  await api(
    "channels/wecom-local/bind",
    {
      externalId: old.externalId,
      displayName: "小甲",
      disambiguationHint: "一组",
      replyMode: "auto",
      autoWhitelist: true,
    },
    409,
  );
  view.paused = false;
  ax.chats = [chat("小乙")];
  await ws.pollOnce();
  ax.chats = [chat()];
  const current = (await list()).chats[0];
  assert.notEqual(current.externalId, old.externalId);
  assert.equal(current.autoWhitelist, false);
  const next = await bind(current.externalId, old.id);
  assert.equal(initial.profileId, next.profileId);
  assert.equal(srv.repo.getContactById(old.id)?.autoWhitelist, false);
  assert.equal(next.contact.autoWhitelist, true);
});

it("a paused window cancels pending countdowns and declines approval without consuming the action", async (t) => {
  const { srv, ws, ax, view, api, initial, list } = await fixture(t);
  ax.arrive("你好");
  assert.equal(await ws.pollOnce(), 1);
  const [fresh] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(fresh);
  view.paused = true;
  await ws.pollOnce();
  await list();
  assert.equal(srv.bridgeGateway.getAxHealth()?.continuity?.phase, "paused");
  assert.equal(srv.repo.getPendingActionById(fresh.id, false)?.status, "pending");
  const res = await api("actions/" + fresh.id + "/approve", { finalText: "暂未发送" }, 409);
  assert.equal(res.errorCode, "AX_WINDOW_MINIMIZED");
  assert.equal(srv.repo.getPendingActionById(fresh.id, false)?.status, "pending");
  assert.deepEqual(ax.writes, []);
  view.paused = false;
  ax.chats[0].unread_count = 0;
  await ws.pollOnce();
  await list();
  // The badge has cleared but no normal read has yet proved the old tail.
  const waiting = await api("actions/" + fresh.id + "/approve", {
    finalText: "暂未核对", expectedUpdatedAt: srv.repo.getPendingActionById(fresh.id, false)!.updatedAt,
  });
  assert.equal(waiting.errorCode, "AX_APPROVAL_WAITING");
  assert.equal(srv.repo.getPendingActionById(fresh.id, false)?.status, "pending");
  assert.deepEqual(ax.writes, []);
  ax.chats[0].selected = true;
  await ws.pollOnce();
  await list();
  assert.equal((await api("actions/" + fresh.id + "/approve", { finalText: "旧确认" }, 409)).errorCode, "ACTION_STALE");
  const approved = await api("actions/" + fresh.id + "/approve", { finalText: "已核对", expectedUpdatedAt: waiting.action.updatedAt });
  assert.equal(approved.action.status, "approved");
  assert.equal(ax.writes.length, 1);
  await api("actions/" + fresh.id + "/approve", { finalText: "请勿重复" }, 409);
  assert.equal(ax.writes.length, 1);
});

it("a clipped last bubble keeps contacts visible but holds approval and invalidates the countdown", async (t) => {
  const { srv, ws, ax, view, api, initial, list } = await fixture(t);
  ax.chats[0].selected = true;
  await ws.pollOnce();
  ax.arrive("你好");
  await ws.pollOnce();
  const [action] = srv.repo.listBufferingActions(initial.contact.id);
  assert.ok(action);
  const updates: unknown[] = [];
  const unsubscribe = srv.eventBus.subscribe((e) => {
    if (e.type === "wecom.observation.changed") updates.push(e.payload);
  });
  t.after(unsubscribe);
  const path = "actions/" + action.id + "/approve";
  view.anchor = "not_at_bottom";
  await ws.pollOnce();
  await ws.pollOnce();
  const snap = await list();
  assert.equal(snap.chats[0].externalId, initial.contact.externalId);
  assert.deepEqual(updates, [{ phase: "blocked", reason: "not_at_bottom" }]);
  const held = await api(path, { finalText: "等待核验" }, 409);
  assert.equal(held.errorCode, "AX_ANCHOR_UNAVAILABLE");
  assert.match(held.error, /底部/);
  assert.doesNotMatch(held.error, /草稿/);
  assert.equal(srv.repo.getPendingActionById(action.id, false)?.status, "pending");
  view.anchor = "ready";
  await ws.pollOnce();
  await list();
  await srv.orchestrator.autoSendBufferedAction(action.id);
  assert.deepEqual(ax.writes, []);
  assert.equal((await api(path, { finalText: "已复核",
    expectedUpdatedAt: srv.repo.getPendingActionById(action.id, false)!.updatedAt })).action.status, "approved");
  assert.equal(ax.writes.length, 1);
});

it("window transitions invalidate the open workbench without exposing the chat or flooding it on every poll", async (t) => {
  const { srv, ws, ax, view, api } = await fixture(t);
  ax.chats[0].selected = true;
  const updates: unknown[] = [];
  const unsubscribe = srv.eventBus.subscribe((e) => {
    if (e.type === "wecom.observation.changed") updates.push(e.payload);
  });
  t.after(unsubscribe);
  async function sample(expected: string) {
    await ws.pollOnce();
    for (let i = 0; i < 100; i++) {
      const report = await api("channels/wecom-local/diagnostics");
      if (report.axHealth?.continuity?.phase === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("no heartbeat for " + expected);
  }
  await sample("watching");
  updates.length = 0;
  view.paused = true;
  await sample("paused");
  await sample("paused");
  view.paused = false;
  await sample("watching");
  await sample("watching");
  assert.deepEqual(updates, [{ phase: "paused" }, { phase: "watching" }]);
  assert.deepEqual(ax.writes, []);
});
