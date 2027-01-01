import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { AX_PREWRITE_HOLD } from "@echo-relay/shared";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { SyntheticAx, bubble, chat } from "./synthetic-ax.js";

const proof = (value: string) => createHash("sha256").update(value).digest("hex");

// The commands are the production bridge protocol. Only the native observation
// is simulated. Its short and full proofs are intentionally not interchangeable.
function fixture(t: TestContext, scoped = false) {
  const dir = mkdtempSync(join(tmpdir(), "wecom-recheck-"));
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 0, true)];
  ax.messages = [bubble("一"), bubble("二"), bubble("旧")];
  const view = {
    mode: "full" as "full" | "recent" | "partial",
    minimized: false, listFound: false, missingProof: false, changedMarker: false,
  };
  const open = () => new NativeAxWeComTransport({
    stateDbPath: join(dir, "state.sqlite"),
    dryRun: false,
    ...(scoped ? { selectedChat: { name: "小甲", hint: "一组" } } : {}),
    execRunner: async (args, timeout, input) => {
      if (view.minimized && args[0] === "chats" && args.includes("--watch")) {
        return {
          ok: true, observe_only: true, window_minimized: true,
          probe_context_id: ax.context, chat_list_found: view.listFound, chats: [],
        };
      }
      assert.equal(view.minimized, false);
      const result = await ax.runner(args, timeout, input);
      if (args[0] === "chats") result.anchor_state = "ready";
      if (args[0] === "read-verified") {
        const full = view.mode === "full";
        const partial = view.mode === "partial";
        const width = full ? ax.messages.length : partial ? 2 : 3;
        const token = partial ? "" : proof(view.mode + "-" + ax.messages.at(-1)?.text);
        return {
          ...result,
          messages: ax.messages.slice(-width),
          tail_token: token, recent_window: view.mode === "recent", partial_window: partial,
          ...(!view.missingProof && full && {
            recent_tail_token: proof((view.changedMarker ? "changed-" : "recent-") + ax.messages.at(-1)?.text),
          }),
        };
      }
      return result;
    },
  });
  let tr = open();
  const restart = () => { tr.close(); tr = open(); };
  t.after(() => { tr.close(); rmSync(dir, { recursive: true, force: true }); });
  const poll = async () => {
    const frames = await tr.pollNewMessages();
    for (const f of frames) tr.confirmInbound(f.event_id);
    return frames;
  };
  const seed = async () => {
    assert.deepEqual(await poll(), []);
    ax.arrive("来信");
    const [f] = await poll();
    const id = f.contact.external_id;
    const canApprove = () => tr.canApprove(id, f.external_msg_id);
    const send = (key = "approval", auto = false) => tr.sendText(
      { externalId: id, displayName: "小甲", disambiguationHint: "一组" },
      "测试回复", auto ? "auto_whitelist" : "human_approved",
      { triggerExternalMsgId: f.external_msg_id, idempotencyKey: key,
        deadlineMs: Date.now() + 4000, isCurrent: () => true },
    );
    assert.equal(canApprove(), true);
    return { id, canApprove, send };
  };
  return { ax, view, restart, poll, seed };
}

for (const restartBridge of [false, true]) {
  it("a wider view can retain the exact native recent proof" + (restartBridge ? " across restart" : ""), async (t) => {
    const { ax, view, seed, restart, poll } = fixture(t);
    view.mode = "recent";
    const { canApprove, send } = await seed();
    if (restartBridge) restart();
    view.mode = "full";
    assert.deepEqual(await poll(), []);
    assert.equal(canApprove(), true);
    assert.deepEqual(await poll(), []);
    assert.equal((await send()).deliveryState, "local_visible");
    assert.equal((await send()).deliveryState, "local_visible");
    assert.deepEqual(ax.writes, ["测试回复"]);
    const write = ax.calls.find((cmd) => cmd[0] === "send-verified")!;
    assert.equal(write[write.indexOf("--expected-tail") + 1], proof("recent-来信"));
  });
}

for (const narrower of ["recent", "full"] as const) {
  it("a pinned three-row approval survives a wider repaint, restart and intermediate " + narrower + " view", async (t) => {
    const { ax, view, seed, restart, poll } = fixture(t);
    view.mode = "recent";
    const { canApprove, send } = await seed();
    view.mode = "full";
    ax.messages.unshift(bubble("更早"));
    assert.equal(ax.messages.length, 5);
    assert.deepEqual(await poll(), []);
    restart();
    ax.messages.shift();
    view.mode = narrower;
    assert.deepEqual(await poll(), []);
    assert.equal(canApprove(), true);
    assert.equal((await send("old-auto", true)).ok, false);
    assert.equal((await send()).ok, true);
    assert.deepEqual(ax.writes, ["测试回复"]);
  });
}

for (const kind of ["recent", "partial", "missing-proof", "changed-marker"] as const) {
  it("a " + kind + " repaint parks the review until its original proof returns", async (t) => {
    const { ax, view, seed, poll, restart } = fixture(t);
    const initial = kind === "recent" || kind === "partial" ? "full" : "recent";
    view.mode = initial;
    const { canApprove, send } = await seed();
    view.mode = initial === "recent" ? "full" : kind === "recent" ? "recent" : "partial";
    view.missingProof = kind === "missing-proof";
    view.changedMarker = kind === "changed-marker";
    assert.deepEqual(await poll(), []);
    assert.equal(canApprove(), false);
    const hold = await send("old");
    assert.equal(hold.errorCode, AX_PREWRITE_HOLD.code);
    assert.equal(hold.deliveryState, "not_attempted");
    assert.deepEqual(ax.writes, []);
    restart();
    view.mode = initial;
    view.missingProof = view.changedMarker = false;
    assert.deepEqual(await poll(), []);
    assert.deepEqual(await poll(), []);
    assert.equal(canApprove(), true);
    assert.deepEqual(await send("old"), hold);
    assert.equal((await send("auto", true)).deliveryState, "not_attempted");
    assert.equal((await send()).deliveryState, "local_visible");
    assert.deepEqual(ax.writes, ["测试回复"]);
  });
}

it("a new inbound during a narrower repaint supersedes the old review", async (t) => {
  const { ax, view, poll, seed } = fixture(t);
  const { canApprove, send } = await seed();
  view.mode = "recent";
  assert.deepEqual(await poll(), []);
  ax.arrive("补充");
  const fresh = await poll();
  assert.deepEqual(fresh.map((row) => row.content), ["补充"]);
  assert.equal(fresh[0].meta.wecom_recovered, true);
  assert.equal(canApprove(), false);
  assert.equal((await send()).ok, false);
  assert.deepEqual(ax.writes, []);
});

for (const auto of [false, true]) {
  it("a " + (auto ? "countdown" : "confirmation") + " between the sidebar scan and read is held safely", async (t) => {
    const { ax, poll, seed } = fixture(t);
    const { canApprove, send } = await seed();
    const scanning = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    ax.beforeScan = async () => {
      scanning.resolve();
      await resume.promise;
    };
    const scan = poll();
    await scanning.promise;
    const waiting = send("racing", auto);
    resume.resolve();
    const held = await waiting;
    assert.deepEqual(await scan, []);
    assert.equal(held.errorCode, AX_PREWRITE_HOLD.code);
    assert.equal(held.deliveryState, "not_attempted");
    assert.deepEqual(await send("racing", auto), held);
    assert.equal(canApprove(), true);
    assert.equal((await send("new-auto", true)).ok, false);
    assert.deepEqual(ax.writes, []);
    assert.equal((await send()).ok, true);
    assert.deepEqual(ax.writes, ["测试回复"]);
  });
}

for (const listFound of [true, false]) {
  it("an empty minimized scoped view preserves its read cursor while suspending writes, list=" + listFound, async (t) => {
    const { ax, view, poll, seed } = fixture(t, true);
    const { id, canApprove } = await seed();
    view.listFound = listFound;
    view.minimized = true;
    ax.arrive("仅在后台出现");
    assert.deepEqual(await poll(), []);
    assert.equal(canApprove(), false);
    view.minimized = false;
    const fresh = await poll();
    assert.deepEqual(fresh.map((f) => f.content), ["仅在后台出现"]);
    assert.equal(fresh[0].meta.wecom_recovered, true);
    assert.equal(fresh[0].contact.external_id, id);
    assert.deepEqual(await poll(), []);
    assert.deepEqual(ax.writes, []);
  });
}
