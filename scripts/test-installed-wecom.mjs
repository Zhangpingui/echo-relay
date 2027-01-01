// Exercise the installed JS bridge, packaged server and their actual SQLite /
// WebSocket protocol. The only replacement is the native UI command boundary.
// There is no real chat access, credential, permission change or recipient.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function exerciseInstalledWeCom({ request, base, bridge, bridgeKey, until, dir, modelUrl, subscribe }) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(process.env.ECHORELAY_RUN_WECOM_BRIDGE_CLI, "true");
  const { NativeAxWeComTransport, WeComLocalBridge } = await import(pathToFileURL(bridge).href);
  const name = "安装演练",
    hint = "本地";
  let minimized = false,
    otherOnly = false,
    buttonMissing = false,
    interruptBeforeWrite = false,
    interruptions = 0,
    epoch = "fixture-one";
  const messages = [],
    sends = [],
    violations = [];
  const add = (text, direction = "inbound") => messages.push({ text, direction, msg_type: "text" });
  add("历史一");
  add("历史二");
  const transport = new NativeAxWeComTransport({
    stateDbPath: join(dir, "continuity.db"),
    axBinPath: join(dir, "no-native-access"),
    ownerMode: () => "standalone",
    dryRun: false,
    ignoreChats: [],
    execRunner: async (args, _timeout, input) => {
      const [op, target] = args;
      const window = minimized
        ? { observe_only: true, window_minimized: true, probe_context_id: epoch }
        : { context_id: epoch, anchor_state: "ready" };
      const tail = "proof-" + messages.length;
      const row = { name, subtitle: hint, selected: true, unread_count: 0 };
      if (op === "status") return { ok: true, running: true, ax_trusted: true };
      if (op === "chats" && (!minimized || args.includes("--watch"))) {
        if (!minimized) row.preview = messages.at(-1).text;
        const checkButton = args.includes("--watch") || args.includes("--check-button");
        return {
          ok: true, ...window, chat_list_found: true,
          chats: otherOnly ? [{ name: "另一个演练", subtitle: hint, selected: false, unread_count: 0 }] : [row],
          ...(!minimized && checkButton && buttonMissing ? { button_unavailable: true } : {}),
        };
      }
      if (
        target === name &&
        (minimized ? op === "read-passive" : op === "read-verified" && args.includes("--current-only"))
      ) {
        return {
          ok: true,
          ...window,
          chat_name: name,
          active_header: name,
          subtitle: hint,
          verified: true,
          at_bottom: true,
          partial_window: false,
          messages: structuredClone(messages),
          ...(!minimized && { tail_token: tail }),
        };
      }
      if (
        !minimized &&
        !buttonMissing &&
        op === "send-verified" &&
        target === name &&
        args[args.indexOf("--expected-tail") + 1] === tail &&
        input?.isCurrent()
      ) {
        if (interruptBeforeWrite) {
          interruptions++;
          return { ok: false, delivery_state: "not_attempted", error_code: "AX_PREWRITE_HOLD" };
        }
        sends.push(input.text);
        add(input.text, "outbound");
        return {
          ok: true,
          delivery_state: "local_visible",
          external_sent_id: "fixture-echo-" + sends.length,
        };
      }
      violations.push(op);
      throw Error("Unexpected synthetic UI command");
    },
  });
  const client = new WeComLocalBridge({
    transport,
    bridgeToken: bridgeKey,
    serverUrl: base.replace("http:", "ws:") + "/ws/bridge/wecom-local",
  });
  const api = "/channels/wecom-local";
  const list = async () => (await request("GET", api + "/live-chats")).chats[0];
  const action = async (status) =>
    (await request("GET", "/actions?channelId=wecom-local&status=" + status)).actions[0];
  try {
    const { settings } = await request("GET", "/settings");
    await request("PATCH", "/settings", {
      debounceMs: 0,
      l1BufferSeconds: 1,
      quietHoursEnabled: false,
      presenceMode: "away",
      replyDisclosureEnabled: true,
      replyDisclosureMode: "all",
      llmProfiles: [
        ...settings.llmProfiles,
        {
          id: "fixture-work",
          name: "Installer work",
          provider: "ollama",
          baseUrl: modelUrl,
          fastModel: "local-test",
          strongModel: "local-test",
          allowedDomains: ["work"],
        },
      ],
    });
    await request("PATCH", api, { llmProfileId: "fixture-work" });
    await client.connect();
    const first = await list();
    const identity = { displayName: name, disambiguationHint: hint, externalId: first.externalId };
    const bound = await request("POST", api + "/bind", {
      ...identity,
      replyMode: "draft",
      autoWhitelist: false,
    });
    assert.ok(bound.profileId);
    const grant = { replyMode: "auto", autoWhitelist: true };
    const enabled = await request("PATCH", "/contacts/" + bound.contact.id, grant);
    assert.equal(enabled.contact.autoWhitelist, true);
    assert.equal(await client.pollOnce(), 0);
    minimized = true;
    add("早上好");
    assert.equal(await client.pollOnce(), 1);
    assert.equal(await client.pollOnce(), 0);
    const hold = await until("manual-only minimized WeCom", () => action("pending"));
    assert.ok(hold.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
    const check = async () =>
      (await request("GET", api + "/diagnostics?approvalActionId=" + hold.id)).approvalCheck;
    assert.equal((await check()).ready, false);
    const approve = "/actions/" + hold.id + "/approve";
    const edit = { finalText: "已核对。" };
    assert.equal((await request("POST", approve, edit, 409)).errorCode, "AX_WINDOW_MINIMIZED");
    assert.deepEqual(sends, []);
    minimized = false;
    assert.equal(await client.pollOnce(), 0);
    assert.equal((await list()).externalId, first.externalId);
    assert.deepEqual(await check(), { actionId: hold.id, updatedAt: hold.updatedAt, ready: true });
    if (process.platform === "darwin") {
      // Change the selected chat's controls after the last heartbeat. No write
      // or idempotency reservation may occur before a new human decision.
      buttonMissing = true;
      const deferred = await request("POST", approve, { finalText: "先保留这条改稿。" });
      assert.equal(deferred.errorCode, "AX_BUTTON_UNAVAILABLE");
      assert.equal(deferred.action.status, "pending");
      assert.deepEqual(sends, []);
      assert.deepEqual(violations, []);
      buttonMissing = false;
      assert.equal(await client.pollOnce(), 0);
      assert.equal((await check()).ready, true);
      assert.equal((await request("POST", approve, edit, 409)).errorCode, "ACTION_STALE");
      assert.deepEqual(sends, []);
    }
    // Between the last sidebar sample and a native composer write the user
    // takes over. Replay the old HTTP click only after the controls recover.
    interruptBeforeWrite = true;
    const firstEdit = { finalText: "保留这次人工改稿。", expectedUpdatedAt: (await check()).updatedAt };
    const interrupted = await request("POST", approve, firstEdit);
    assert.equal(interrupted.errorCode, "AX_PREWRITE_HOLD");
    const review = interrupted.action;
    assert.equal(review.status, "pending");
    assert.equal(review.selectedDraft, firstEdit.finalText);
    assert.notEqual(review.updatedAt, firstEdit.expectedUpdatedAt);
    assert.ok(review.policyHits.some((hit) => hit.code === "AX_PREWRITE_HOLD"));
    assert.ok(review.policyHits.some((hit) => hit.code === "WECOM_RECOVERED"));
    interruptBeforeWrite = false;
    assert.equal((await request("POST", approve, firstEdit, 409)).errorCode, "ACTION_STALE");
    assert.equal((await request("POST", approve, edit, 409)).errorCode, "ACTION_STALE");
    const polish = "/actions/" + hold.id + "/polish";
    for (const expectedUpdatedAt of [undefined, firstEdit.expectedUpdatedAt]) {
      const stale = await request("POST", polish, { currentText: "上次的草稿", expectedUpdatedAt }, 409);
      assert.equal(stale.errorCode, "ACTION_STALE");
      assert.equal((await action("pending")).selectedDraft, firstEdit.finalText);
    }
    assert.equal(interruptions, 1);
    assert.deepEqual(sends, []);
    assert.deepEqual(await check(), { actionId: hold.id, updatedAt: review.updatedAt, ready: true });
    const freshEdit = { ...edit, expectedUpdatedAt: review.updatedAt };
    assert.equal((await request("POST", approve, freshEdit)).action.status, "approved");
    assert.equal((await check()).ready, false);
    await request("POST", approve, freshEdit, 409);
    await client.pollOnce();
    add("你好");
    assert.equal(await client.pollOnce(), 1);
    const sent = await until("automatic WeCom acknowledgement", () => action("auto_sent"));
    assert.equal(sent.riskLevel, "L1");
    await client.pollOnce();
    assert.equal(await client.pollOnce(), 0);
    assert.equal(transport.pendingInbound().length, 0);
    assert.equal(sends.length, 2);
    assert.match(sends[0], /^【AI助手代回】.*已核对。$/s);
    assert.match(sends[1], /^【AI助手代回】.*收到，谢谢。$/s);
    // The same interruption after a real automatic countdown must leave
    // exactly one manual action, with no replacement timer.
    interruptBeforeWrite = true;
    add("早安");
    assert.equal(await client.pollOnce(), 1);
    const heldAuto = await until("manual review after interrupted countdown", () => action("pending"));
    assert.equal(heldAuto.riskLevel, "L2");
    assert.equal(heldAuto.bufferSendAt, null);
    assert.ok(heldAuto.policyHits.some((hit) => hit.code === "AX_PREWRITE_HOLD"));
    interruptBeforeWrite = false;
    assert.equal(await client.pollOnce(), 0);
    assert.equal(interruptions, 2);
    assert.equal(await action("buffering"), undefined);
    assert.equal((await action("pending")).id, heldAuto.id);
    await request("POST", "/actions/" + heldAuto.id + "/reject", { reason: "安装演练已核对" });
    // No unread, phase or row count change. A picker with an open confirmation
    // must receive the invalidation before making its next list request.
    const events = await subscribe();
    assert.equal(events.status, 200);
    epoch = "fixture-two";
    assert.equal(await client.pollOnce(), 0);
    let partial = "", changed;
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      const frames = (partial + chunk).split("\n\n");
      partial = frames.pop();
      for (const frame of frames) {
        if (!frame.startsWith("data: ")) continue;
        const event = JSON.parse(frame.slice(6));
        if (event.type === "wecom.observation.changed" && event.payload.bindingsChanged) changed = event.payload;
      }
      if (changed) break;
    }
    assert.deepEqual(changed, { phase: "watching", bindingsChanged: true });
    const replacement = await list();
    assert.notEqual(replacement.externalId, first.externalId);
    const renewed = await request("POST", api + "/bind", {
      ...identity,
      externalId: replacement.externalId,
      replyMode: "draft",
      autoWhitelist: false,
      rebindFromContactId: bound.contact.id,
      confirmIdentity: true,
    });
    assert.equal(renewed.profileId, bound.profileId);
    assert.equal(renewed.contact.autoWhitelist, false);
    assert.equal(renewed.contact.replyMode, "draft");
    // No intervening poll. The server must verify new grants against the
    // actual current sidebar, even when an old editor is still visible.
    epoch = "fixture-three";
    const contactPath = "/contacts/" + renewed.contact.id;
    assert.equal((await request("PATCH", contactPath, grant, 409)).errorCode, "AX_BINDING_STALE");
    assert.equal((await request("GET", contactPath)).contact.autoWhitelist, false);
    // The installer must also enforce the identity gap inside one client
    // epoch. A verified, nonempty minimized roster shows a different row.
    const beforeGap = await list();
    const granted = await request("POST", api + "/bind", {
      ...identity, ...grant, externalId: beforeGap.externalId,
    });
    assert.equal(granted.contact.autoWhitelist, true);
    assert.equal(await client.pollOnce(), 0);
    otherOnly = minimized = true;
    assert.equal(await client.pollOnce(), 0);
    otherOnly = minimized = false;
    assert.equal(await client.pollOnce(), 0);
    const afterGap = await list();
    assert.notEqual(afterGap.externalId, beforeGap.externalId);
    add("你好");
    assert.equal(await client.pollOnce(), 1);
    assert.equal(await client.pollOnce(), 0);
    const heldNew = await until("review after a minimized identity gap", () => action("pending"));
    assert.notEqual(heldNew.contactId, granted.contact.id);
    assert.equal(heldNew.bufferSendAt, null);
    assert.equal((await request("GET", "/contacts/" + heldNew.contactId)).contact.autoWhitelist, false);
    assert.equal(await action("buffering"), undefined);
    assert.deepEqual(violations, []);
    assert.equal(sends.length, 2);
    console.log(
      "PASS packaged WeCom loopback (synthetic UI): minimized manual hold, one approval, duplicate 409, one L1 reply, rebind without whitelist" +
        ", two pre-write holds, stale and unversioned approvals blocked, anonymous roster change via SSE, stale grant blocked" +
        ", stale polish blocked, minimized identity gap isolated" +
        (process.platform === "darwin" ? ", missing button held before write" : ""),
    );
  } finally {
    await client.disconnect();
    await transport.drain();
    transport.close();
  }
}
