import assert from "node:assert/strict";
import { it } from "node:test";
import { AxHealthSchema } from "@echo-relay/shared";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { chat, SyntheticAx } from "./synthetic-ax.js";

const mac = process.platform === "darwin";

function fixture(options: { verifiedReturn?: boolean; readOnly?: boolean } = {}) {
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 0, true), chat("小乙")];
  const view = { missing: false, passive: false, anchor: "ready", conflict: false };
  const transport = new NativeAxWeComTransport({
    ownerMode: () => (view.conflict ? "conflict" : "standalone"),
    dryRun: options.readOnly ?? false,
    stateDbPath: ":memory:",
    macSendAction: options.verifiedReturn ? "verified_return" : "button",
    execRunner: async (args, timeout, input) => {
      const [op] = args;
      if (op === "status") return { ok: true, running: true, ax_trusted: true, approval_idle: true };
      const res = await ax.runner(args, timeout, input);
      if (op !== "chats") return res;
      assert.ok(!input);
      if (view.passive) {
        return {
          ok: true, observe_only: true, window_minimized: true, probe_context_id: ax.context,
          chat_list_found: true, button_unavailable: true, chats: [],
        };
      }
      if (args.includes("--watch") || args.includes("--check-button")) {
        res.anchor_state = view.anchor;
        if (view.missing) res.button_unavailable = true;
      }
      return res;
    },
  });
  const notice = () => AxHealthSchema.parse(transport.getAxHealth()).macButtonUnavailable;
  const incoming = async () => {
    await transport.pollNewMessages();
    ax.arrive();
    const [frame] = await transport.pollNewMessages();
    assert.ok(frame);
    transport.confirmInbound(frame.event_id);
    return (mode: "auto_whitelist" | "human_approved", text = "新草稿", key = "one-action") =>
      transport.sendText({
        displayName: "小甲", externalId: frame.contact.external_id, disambiguationHint: "一组",
      }, text, mode, {
        idempotencyKey: key, triggerExternalMsgId: frame.external_msg_id,
        deadlineMs: Date.now() + 5000, isCurrent: () => true,
      });
  };
  return { ax, view, transport, notice, incoming };
}

for (const mode of ["auto_whitelist", "human_approved"] as const) {
  it("a missing Mac button stops " + mode + " before reserving, with no Return fallback", async (t) => {
    const { ax, view, transport, notice, incoming } = fixture();
    t.after(() => transport.close());
    const send = await incoming();
    assert.equal(notice(), undefined);
    view.missing = true; // The window changed after the last poll.
    const before = ax.calls.length;
    const refusal = await send(mode);
    const probe = ax.calls[before];
    assert.equal(probe[0], "chats");
    assert.equal(probe.includes("--watch"), false);
    assert.equal(probe.includes("--check-button"), mac);
    if (!mac) {
      assert.equal(refusal.ok, true);
      assert.equal(notice(), undefined);
      return;
    }
    assert.equal(refusal.errorCode, "AX_BUTTON_UNAVAILABLE");
    assert.equal(refusal.deliveryState, "not_attempted");
    assert.equal(notice(), true);
    assert.deepEqual(ax.writes, []);
    assert.equal(ax.calls.some(([op]) => op === "send-verified"), false);
    view.missing = false;
    assert.deepEqual(await send(mode), refusal);
    assert.equal((await send("auto_whitelist", "自行重试", "auto-retry")).ok, false);
    assert.deepEqual(ax.writes, []);
    const next = await send("human_approved", "重新确认的草稿", "review:2");
    assert.equal(next.ok, true);
    assert.equal(notice(), undefined);
    assert.equal((await send("human_approved", "重新确认的草稿", "review:2")).ok, true);
    assert.deepEqual(ax.writes, ["重新确认的草稿"]);
    assert.equal(ax.calls.some((args) => args.includes("--verified-return")), false);
  });
}

it("button diagnostics only describe the current visible selection and clear on interruption", async (t) => {
  const { ax, view, transport, notice } = fixture();
  t.after(() => transport.close());
  view.missing = true;
  view.anchor = "not_at_bottom";
  const chats = await transport.listLiveBindings();
  assert.equal(chats.contacts.length, 2);
  assert.equal(notice(), mac ? true : undefined);
  view.conflict = true;
  assert.equal(notice(), undefined);
  view.conflict = false;
  view.passive = true;
  await transport.pollNewMessages();
  assert.equal(notice(), undefined);
  view.passive = false;
  view.anchor = "ready";
  await transport.listLiveBindings();
  assert.equal(notice(), mac ? true : undefined);
  ax.chats[0].selected = false;
  await transport.listLiveBindings();
  assert.equal(notice(), undefined);
  ax.chats[0].selected = true;
  ax.chats[1].selected = true;
  await transport.listLiveBindings();
  assert.equal(notice(), undefined);
  ax.chats[1].selected = false;
  await transport.listLiveBindings();
  assert.equal(notice(), mac ? true : undefined);
  transport.interruptConnection();
  assert.equal(notice(), undefined);
});

it("a button warning for a different selected chat cannot replace native verification of this target", async (t) => {
  const { ax, view, transport, incoming } = fixture();
  t.after(() => transport.close());
  const send = await incoming();
  view.missing = true;
  ax.chats[0].selected = false;
  ax.chats[1].selected = true;
  ax.onSend = async () => ({ ok: false, delivery_state: "unknown" });
  assert.equal((await send("human_approved")).deliveryState, "unknown");
  assert.equal((await send("human_approved")).deliveryState, "unknown");
  assert.equal(ax.writes.length, 1);
});

it("only an opted-in Return session may ignore Mac button diagnostics, and dry run stays read-only", async (t) => {
  for (const readOnly of [true, false]) {
    const { ax, view, transport, notice, incoming } = fixture({ verifiedReturn: !readOnly, readOnly });
    t.after(() => transport.close());
    view.missing = true;
    const send = await incoming();
    assert.equal(notice(), undefined);
    const result = await send("human_approved");
    assert.equal(result.ok, !readOnly);
    assert.equal(ax.calls.some(args => args.includes("--verified-return")), mac && !readOnly);
    assert.equal(ax.writes.length, readOnly ? 0 : 1);
  }
});
