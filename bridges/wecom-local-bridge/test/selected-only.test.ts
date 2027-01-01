import assert from "node:assert/strict";
import { it } from "node:test";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { SyntheticAx, chat } from "./synthetic-ax.js";

for (const variant of ["selected", "default", "leave", "other", "conflict", "owner-loss"]) {
  it("a selected-chat scope can only restrict native access: " + variant, async (t) => {
    const ax = new SyntheticAx();
    ax.chats = [chat("小甲", 0, true), chat("小乙")];
    const probes: string[][] = [];
    const tr = new NativeAxWeComTransport({
      dryRun: false,
      execRunner: async (args, timeout, input) => {
        if (args.includes("--approval-idle")) {
          probes.push(input ? ["unexpected-payload"] : args);
          return { ok: true, approval_idle: true };
        }
        return ax.runner(args, timeout, input);
      },
      stateDbPath: ":memory:",
      ...(variant === "default"
        ? {}
        : { macSendAction: "verified_return", selectedChat: { name: "小甲", hint: "一组" } }),
    });
    t.after(() => tr.close());
    const list = await tr.listLiveBindings();
    assert.equal(list.contacts.length, variant === "default" ? 2 : 1);
    await tr.pollNewMessages();
    ax.arrive("新消息");
    const [frame] = await tr.pollNewMessages();
    assert.ok(frame);
    tr.confirmInbound(frame.event_id);
    if (variant === "leave" || variant === "other") {
      ax.chats[0].selected = false;
      ax.chats[1].selected = true;
      ax.chats[0].unread_count = variant === "other" ? 1 : 0;
      ax.arrive("接管");
      const before = ax.calls.length;
      assert.deepEqual(await tr.pollNewMessages(), []);
      assert.ok(ax.calls.slice(before).every((c) => c[0] === "chats"));
    }
    if (variant === "conflict") ax.chats.push(chat("小甲", 0, false, "二组"));
    if (variant === "owner-loss") tr.interruptConnection();
    const res = await tr.sendText(
      { externalId: frame.contact.external_id, displayName: "小甲", disambiguationHint: "一组" },
      "测试",
      "human_approved",
      {
        deadlineMs: Date.now() + 5500,
        idempotencyKey: "key",
        triggerExternalMsgId: frame.external_msg_id,
        isCurrent: () => true,
      },
    );
    assert.equal(res.ok, variant === "selected" || variant === "default");
    const settle = process.platform === "darwin" && ["selected", "conflict"].includes(variant);
    assert.deepEqual(probes, settle ? [["status", "--permission-only", "--approval-idle"]] : []);
    if (res.ok) {
      const action = ax.calls.find((c) => c[0] === "send-verified")!;
      assert.equal(action.includes("--current-only"), variant === "selected");
      assert.equal(
        action.includes("--verified-return"),
        variant === "selected" && process.platform === "darwin",
      );
    } else assert.equal(ax.writes.length, 0);
  });
}
