import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { NativeAxWeComTransport } from "../src/native-ax-transport.js";
import { bubble, chat, SyntheticAx } from "./synthetic-ax.js";

function setup(t: TestContext, dryRun = false) {
  const ax = new SyntheticAx();
  const dir = mkdtempSync(join(tmpdir(), "er-continuity-"));
  const path = join(dir, "fixture.db");
  const view = { paused: false, available: true, anchor: "ready", race: false, unknown: false };
  const calls: string[][] = [];
  const open = () =>
    new NativeAxWeComTransport({
      stateDbPath: path,
      dryRun,
      ownerMode: () => "standalone",
      execRunner: async (args, timeout, input) => {
        calls.push(args);
        if (args[0] === "status")
          return {
            ok: true,
            running: true,
            window_found: true,
            ax_trusted: true,
            window_minimized: view.paused,
          };
        if (!view.available) return { ok: false };
        if (view.paused) {
          if (args[0] === "chats" && args.includes("--watch"))
            return {
              ok: true,
              observe_only: true,
              window_minimized: true,
              probe_context_id: ax.context,
              chats: view.unknown ? [] : ax.chats.map(({ preview, ...meta }) => meta),
              chat_list_found: !view.unknown,
            };
          return { ok: false };
        }
        const result = await ax.runner(args, timeout, input);
        if (args[0] === "chats" && args.includes("--watch")) {
          result.anchor_state = view.anchor;
          if (view.race) ax.chats[0].preview += "!";
        }
        return result;
      },
    });
  let transport = open();
  const health = () => transport.getAxHealth().continuity;
  const list = () => transport.listLiveBindings(true);
  const first = async () => (await list()).contacts[0]?.external_id;
  const poll = async () => {
    const frames = await transport.pollNewMessages();
    for (const f of frames) transport.confirmInbound(f.event_id);
    return frames;
  };
  const restart = () => {
    transport.close();
    transport = open();
  };
  const send = (binding: string, trigger: string, mode: "auto_whitelist" | "human_approved", revision = "") =>
    transport.sendText(
      { externalId: binding, displayName: "小甲", disambiguationHint: "一组" },
      "仅测试",
      mode,
      {
        idempotencyKey: mode + trigger + revision,
        triggerExternalMsgId: trigger,
        deadlineMs: Date.now() + 5000,
        isCurrent: () => true,
      },
    );
  t.after(() => {
    transport.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ax, view, calls, first, poll, restart, health, send, path, list, active: () => transport };
}

it("failed preview-only rows survive restart without switching or delaying new unread work", async (t) => {
  const f = setup(t);
  const oldRows = Array.from({ length: 7 }, (_, i) => chat("旧会话" + i));
  f.ax.chats = [...oldRows, chat("新会话"), chat("当前")];
  await f.poll();
  oldRows.forEach((row) => (row.preview = "预览变化"));
  f.ax.readPatch = (name) => (name.startsWith("旧会话") ? { verified: false } : {});
  await f.poll();
  await f.poll();
  assert.equal(f.active().getAxHealth().pendingReads, 7);
  f.restart();
  const before = f.calls.length;
  f.ax.chats[7] = chat("新会话", 1);
  f.ax.chats[8].selected = true;
  f.ax.messages.push(bubble("新"));
  const fresh = await f.poll();
  assert.deepEqual(
    fresh.map((row) => row.contact.display_name),
    ["新会话"],
  );
  assert.ok(f.calls.slice(before).some((args) => args[1] === "当前" && args.includes("--current-only")));
  for (let i = 0; i < 70; i++) assert.deepEqual(await f.poll(), []);
  assert.equal(f.calls.slice(before).filter((args) => args[1]?.startsWith("旧会话")).length, 0);
  assert.equal(f.active().getAxHealth().pendingReads, 7);
  oldRows[0].unread_count = 1;
  oldRows[0].preview = "新";
  await f.poll();
  oldRows[0].unread_count = 0;
  f.ax.readPatch = () => ({});
  const [recovered] = await f.poll();
  assert.equal(recovered?.contact.display_name, "旧会话0");
  assert.equal(recovered.meta.wecom_recovered, true);
  assert.deepEqual(await f.poll(), []);
  assert.deepEqual(f.ax.writes, []);
});

it("a different preview reopens a parked read once and keeps it manual", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  await f.poll();
  f.ax.chats[0].selected = false;
  f.ax.readPatch = () => ({ verified: false });
  f.ax.chats[0].preview = "变化";
  await f.poll();
  const before = f.calls.length;
  f.ax.chats[0].preview = "再变";
  for (let i = 0; i < 12; i++) await f.poll();
  assert.equal(f.calls.slice(before).filter((args) => args.includes("--restore")).length, 1);
  f.ax.messages.push(bubble("新正文"));
  f.ax.chats[0].preview = "新正文";
  f.ax.readPatch = () => ({});
  await f.list();
  const [item] = await f.poll();
  assert.equal(item?.content, "新正文");
  assert.equal(item.meta.wecom_recovered, true);
  assert.deepEqual(await f.poll(), []);
});

it("a parked empty job cannot follow a name across an offscreen identity change", async (t) => {
  const f = setup(t);
  const before = await f.first();
  f.ax.chats[0].preview = "变化";
  f.ax.readPatch = () => ({ verified: false });
  await f.poll();
  const saved = f.ax.chats;
  f.ax.chats = [chat("小乙")];
  await f.poll();
  f.ax.chats = saved;
  const offset = f.calls.length;
  assert.notEqual(await f.first(), before);
  assert.deepEqual(await f.poll(), []);
  assert.ok(f.calls.slice(offset).every((args) => args[0] === "chats"));
  assert.equal(f.active().getAxHealth().pendingReads, 0);
});

it("manual reselection through a contacts-only refresh releases outstanding backoff without switching", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  f.ax.readPatch = () => ({ verified: false });
  for (let i = 0; i < 16; i++) await f.poll();
  f.ax.chats[0].selected = false;
  await f.poll();
  f.ax.chats[0].selected = true;
  f.ax.readPatch = () => ({});
  const before = f.calls.length;
  await f.list();
  assert.ok(f.calls.slice(before).every((args) => args[0] === "chats"));
  assert.deepEqual(await f.poll(), []);
  const reads = f.calls.slice(before).filter((args) => args[0] === "read-verified");
  assert.equal(reads.length, 2);
  assert.ok(reads.every((args) => args.includes("--current-only")));
  assert.equal(f.active().getAxHealth().pendingReads, 0);
});

it("watch collects only hints, preserves peak after mobile clears and recovers once after restart for review", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.view.paused = true;
  f.ax.arrive("模拟一");
  f.ax.arrive("模拟二");
  for (let i = 0; i < 3; i++) assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.phase, "paused");
  assert.equal(f.health()?.reason, "minimized");
  assert.equal(f.health()?.pendingHints, 2);
  assert.ok(f.calls.every((c) => c[0] === "status" || c[0] === "chats"));
  assert.equal((await f.list()).errorCode, "AX_WINDOW_MINIMIZED");
  assert.equal(f.active().pendingInbound().length, 0);
  f.restart();
  f.ax.chats[0].unread_count = 0;
  await f.poll();
  assert.equal(f.health()?.pendingHints, 2);
  f.view.paused = false;
  const rows = await f.poll();
  assert.deepEqual(
    rows.map((r) => r.content),
    ["模拟一", "模拟二"],
  );
  assert.ok(rows.every((r) => r.contact.external_id === id && r.meta.wecom_recovered === true));
  assert.equal(f.health()?.pendingHints, 0);
  assert.ok(f.health()?.lastVerifiedAt);
  assert.deepEqual(await f.poll(), []);
  assert.ok(!JSON.stringify(f.health()).includes("模拟"));
  const trigger = rows.at(-1)!.external_msg_id;
  assert.equal((await f.send(id, trigger, "auto_whitelist")).deliveryState, "not_attempted");
  assert.deepEqual(f.ax.writes, []);
  assert.equal((await f.send(id, trigger, "human_approved")).deliveryState, "local_visible");
  assert.equal(f.ax.writes.length, 1);
});

it("a read-only watcher never switches, and reads only after the target is selected", async (t) => {
  const f = setup(t, true);
  await f.first();
  f.view.paused = true;
  f.ax.arrive();
  await f.poll();
  f.view.paused = false;
  assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.phase, "recovering");
  f.ax.chats[0].selected = true;
  assert.equal((await f.poll())[0]?.meta.wecom_recovered, true);
  assert.ok(f.calls.filter((x) => x[0] === "read-verified").every((x) => x.includes("--current-only")));
});

it("a verified interruption invalidates old approvals, no automatic trigger is restored by the same window", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.ax.arrive();
  const [a] = await f.poll();
  assert.ok(a);
  f.view.paused = true;
  await f.poll();
  f.view.paused = false;
  await f.poll();
  assert.equal((await f.send(id, a.external_msg_id, "human_approved")).deliveryState, "not_attempted");
  assert.equal(f.ax.writes.length, 0);
  f.ax.arrive("新的来信");
  const [b] = await f.poll();
  assert.ok(b && !b.meta.wecom_recovered);
  assert.equal((await f.send(id, b.external_msg_id, "auto_whitelist")).deliveryState, "local_visible");
});

for (const variant of ["selected", "restart", "takeover", "new-message", "unrelated", "late-preview"]) {
  it(
    "a suspended trigger needs a fresh manual confirmation on the same verified chat: " + variant,
    async (t) => {
      const f = setup(t);
      f.ax.chats[0].selected = true;
      await f.poll();
      f.ax.arrive("需确认");
      const [inbound] = await f.poll();
      const id = inbound.contact.external_id,
        trigger = inbound.external_msg_id;
      if (variant === "restart") f.restart();
      else {
        f.view.paused = true;
        await f.poll();
        f.view.paused = false;
      }
      if (variant === "takeover") f.ax.arrive("本人已回复", "outbound");
      if (variant === "new-message") f.ax.arrive("等等");
      if (variant === "unrelated") f.ax.chats[0].subtitle = "另一个部门";
      if (variant === "late-preview") f.ax.chats[0].preview = "延迟";
      await f.poll();
      assert.equal((await f.send(id, trigger, "auto_whitelist")).deliveryState, "not_attempted");
      if (variant === "late-preview") {
        assert.equal((await f.send(id, trigger, "human_approved")).deliveryState, "not_attempted");
        f.ax.chats[0].preview = "需确认";
        await f.poll();
        await f.poll();
        assert.equal((await f.send(id, trigger, "human_approved")).deliveryState, "not_attempted");
      }
      const accepted = ["selected", "restart", "late-preview"].includes(variant);
      assert.equal(
        (await f.send(id, trigger, "human_approved", ":new-review")).deliveryState,
        accepted ? "local_visible" : "not_attempted",
      );
      assert.equal(f.ax.writes.length, Number(accepted));
    },
  );
}

it("uncertain recovery never accepts a single changing sample or a lost transcript", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  await f.poll();
  const id = await f.first();
  f.view.paused = true;
  f.view.unknown = true;
  await f.poll();
  f.ax.arrive("真实新行");
  f.view.paused = false;
  f.view.race = true;
  assert.deepEqual(await f.poll(), []);
  f.view.race = false;
  f.ax.messages = [bubble("不连续")];
  f.ax.chats[0].preview = "不连续";
  assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.phase, "review");
  assert.equal(f.health()?.unresolved, 1);
  assert.notEqual(await f.first(), id);
  assert.deepEqual(f.ax.writes, []);
});

it("a new client epoch cannot inherit hidden unread deltas or an old permission", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.view.paused = true;
  f.ax.arrive();
  await f.poll();
  f.ax.context = "other-client";
  f.view.paused = false;
  assert.deepEqual(await f.poll(), []);
  assert.notEqual(await f.first(), id);
  assert.equal(f.health()?.reason, "context_changed");
  assert.equal(f.health()?.unresolved, 1);
  assert.ok(!f.calls.some((c) => c[0] === "read-verified"));
  f.restart();
  await f.poll();
  assert.equal(f.health()?.unresolved, 1);
});

it("delayed jobs survive offscreen and restart but never inherit send approval", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.ax.arrive();
  f.ax.readPatch = () => ({ verified: false });
  await f.poll();
  const pending = f.ax.chats;
  f.ax.chats = [chat("小乙")];
  await f.poll();
  assert.equal(f.health()?.offscreen, 1);
  f.restart();
  f.ax.chats = pending;
  f.ax.readPatch = () => ({});
  const [item] = await f.poll();
  assert.ok(item && item.meta.wecom_recovered === true);
  assert.notEqual(item.contact.external_id, id);
  assert.equal(f.health()?.pendingHints, 0);
  assert.equal(f.health()?.offscreen, 0);
});

it("reading history leaves the picker live, holds the current and background queues, and resumes immediately", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  f.ax.chats.push(chat("小乙"));
  const id = await f.first();
  await f.poll();
  const readCount = () => f.calls.filter(([cmd]) => cmd === "read-verified").length;
  const before = readCount();
  f.view.anchor = "not_at_bottom";
  f.ax.arrive("新");
  f.ax.chats[1] = chat("小乙", 1);
  for (let i = 0; i < 4; i++) assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.phase, "blocked");
  assert.equal(f.health()?.reason, "not_at_bottom");
  assert.equal(await f.first(), id);
  assert.equal(f.health()?.pendingHints, 1);
  assert.equal(readCount(), before);
  f.ax.chats[1].unread_count = 0;
  f.restart();
  assert.deepEqual(await f.poll(), []);
  assert.equal(readCount(), before);
  f.view.anchor = "ready";
  // A picker refresh can see the restored position before the next poll.
  assert.equal(await f.first(), id);
  assert.equal(readCount(), before);
  const resumed = await f.poll();
  assert.deepEqual(resumed.map((m) => m.contact.display_name).sort(), ["小乙", "小甲"]);
  assert.ok(resumed.every((m) => m.meta.wecom_recovered));
  assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.pendingHints, 0);
  assert.equal(f.health()?.phase, "watching");
  assert.deepEqual(f.ax.writes, []);
});

it("returning to the bottom clears a long selected retry delay without restoring an automatic grant", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  const id = await f.first();
  await f.poll();
  f.ax.arrive("需要审批");
  const [row] = await f.poll();
  assert.equal(f.active().canApprove(id, row.external_msg_id), true);
  f.ax.readPatch = () => ({ verified: false });
  for (let i = 0; i < 32; i++) await f.poll();
  const start = f.calls.length;
  f.view.anchor = "not_at_bottom";
  await f.poll();
  assert.equal(f.active().canApprove(id, row.external_msg_id), false);
  assert.equal((await f.send(id, row.external_msg_id, "human_approved")).deliveryState, "not_attempted");
  f.ax.readPatch = () => ({});
  f.view.anchor = "ready";
  assert.deepEqual(await f.poll(), []);
  const calls = f.calls.slice(start);
  assert.equal(calls.filter(([cmd]) => cmd === "read-verified").length, 2);
  assert.equal(f.active().canApprove(id, row.external_msg_id), true);
  assert.equal((await f.send(id, row.external_msg_id, "auto_whitelist")).deliveryState, "not_attempted");
  assert.equal((await f.send(id, row.external_msg_id, "human_approved")).deliveryState, "not_attempted");
  assert.equal((await f.send(id, row.external_msg_id, "human_approved", ":new-review")).deliveryState, "local_visible");
  assert.equal(f.ax.writes.length, 1);
});

it("blocked anchor defers non-current polling, selected is read safely without a switch", async (t) => {
  const f = setup(t);
  await f.first();
  f.view.anchor = "draft";
  f.ax.arrive();
  await f.poll();
  assert.equal(f.health()?.reason, "user_draft");
  assert.ok(!f.calls.some((c) => c[0] === "read-verified"));
  f.view.anchor = "no_composer";
  await f.poll();
  assert.equal(f.health()?.reason, "unverified_anchor");
  f.ax.chats[0].selected = true;
  const [row] = await f.poll();
  assert.equal(row?.meta.wecom_recovered, true);
  assert.ok(f.calls.filter((c) => c[0] === "read-verified").every((c) => c.includes("--current-only")));
});

it("transport gap before unread ACK never turns durable backlog into a live automatic send", async (t) => {
  const f = setup(t);
  await f.first();
  f.ax.arrive();
  const [m] = await f.active().pollNewMessages();
  f.view.available = false;
  await f.poll();
  f.restart();
  assert.equal(f.active().pendingInbound()[0]?.event_id, m.event_id);
  assert.equal(f.active().pendingInbound()[0]?.meta.wecom_recovered, true);
  f.active().confirmInbound(m.event_id);
  f.view.available = true;
  assert.deepEqual(await f.poll(), []);
});

it("long offline interval before a new poll demotes unverified arrivals even when process stayed alive", async (t) => {
  const f = setup(t);
  await f.first();
  const db = new DatabaseSync(f.path);
  db.exec("UPDATE runtime_meta SET updated_at='2000-01-01T00:00:00.000Z' WHERE key='last_ax_poll_status'");
  db.close();
  f.ax.arrive("离线期间");
  const [row] = await f.poll();
  assert.equal(row?.meta.wecom_recovered, true);
});

it("restart immediately revokes pending send authority and downgrades an unacknowledged event without changing its ID", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.ax.arrive("原来信");
  const [prior] = await f.poll();
  f.restart();
  assert.equal((await f.send(id, prior.external_msg_id, "auto_whitelist")).deliveryState, "not_attempted");
  assert.deepEqual(await f.poll(), []);
  f.ax.arrive("第二封");
  const [missed] = await f.active().pollNewMessages();
  assert.ok(missed && !missed.meta.wecom_recovered);
  f.restart();
  const [replayed] = f.active().pendingInbound();
  assert.equal(replayed.event_id, missed.event_id);
  assert.equal(replayed.meta.wecom_recovered, true);
  assert.deepEqual(f.ax.writes, []);
});

for (const shape of ["prefix", "repeated", "shrink"]) {
  it("a temporarily regressed message table cannot replay an acknowledged row: " + shape, async (t) => {
    const f = setup(t);
    f.ax.chats[0].selected = true;
    if (shape !== "prefix") f.ax.messages = ["头", "甲", "乙"].map((s) => bubble(s));
    await f.poll();
    for (const text of shape === "prefix" ? ["新"] : ["丙", "甲", "乙"]) f.ax.arrive(text);
    const fresh = await f.poll();
    assert.equal(fresh.length, shape === "prefix" ? 1 : 3);
    const all = f.ax.messages;
    if (shape === "shrink") {
      f.ax.messages = all.slice(-2);
      assert.deepEqual(await f.poll(), []);
    }
    f.ax.messages = shape === "prefix" ? all.slice(0, 1) : all.slice(1, 4);
    f.ax.chats[0].preview = f.ax.messages.at(-1)!.text;
    assert.deepEqual(await f.poll(), []);
    f.restart();
    f.ax.messages = all;
    f.ax.chats[0].preview = all.at(-1)!.text;
    assert.deepEqual(await f.poll(), []);
    assert.deepEqual(await f.poll(), []);
    const original = fresh.at(-1)!;
    assert.equal(
      (await f.send(original.contact.external_id, original.external_msg_id, "auto_whitelist")).deliveryState,
      "not_attempted",
    );
    f.ax.arrive("下一条");
    assert.deepEqual(
      (await f.poll()).map((v) => v.content),
      ["下一条"],
    );
  });
}

it("a minimized collision revokes a binding even if only one row is left when the window returns", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.view.paused = true;
  f.ax.chats.push(chat("小甲", 0, false, "二组"));
  await f.poll();
  f.ax.chats.pop();
  f.view.paused = false;
  assert.notEqual(await f.first(), id);
  f.ax.arrive();
  const rows = await f.poll();
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].contact.external_id, id);
});

it("an uncounted dot cannot silently disappear on mobile read when no transcript was observed", async (t) => {
  const f = setup(t);
  await f.first();
  f.view.paused = true;
  f.ax.arrive("未计数");
  f.ax.chats[0].unread_count = 0;
  f.ax.chats[0].has_unread_dot = true;
  await f.poll();
  await f.poll();
  assert.equal(f.health()?.pendingHints, 1);
  f.ax.chats[0].has_unread_dot = false;
  f.view.paused = false;
  const rows = await f.poll();
  assert.equal(f.health()?.unresolved, 1);
  assert.ok(rows.every((x) => x.meta.wecom_recovered === true));
  assert.deepEqual(await f.poll(), []);
  assert.deepEqual(f.ax.writes, []);
});

it("a minimized dot with a verified baseline recovers all actual arrivals at most once", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  await f.poll();
  f.view.paused = true;
  f.ax.arrive("甲");
  f.ax.arrive("乙");
  f.ax.chats[0].has_unread_dot = true;
  await f.poll();
  await f.poll();
  assert.equal(f.health()?.pendingHints, 1);
  f.ax.chats[0].has_unread_dot = false;
  f.view.paused = false;
  const rows = await f.poll();
  assert.deepEqual(
    rows.map((v) => v.content),
    ["甲", "乙"],
  );
  assert.ok(rows.every((x) => x.meta.wecom_recovered === true));
  assert.equal(f.health()?.pendingHints, 0);
  assert.deepEqual(await f.poll(), []);
});

it("offscreen and newly visible rows use only current unread counts, never a stale higher pause hint", async (t) => {
  const f = setup(t);
  const id = await f.first();
  f.view.paused = true;
  f.ax.arrive("甲");
  f.ax.arrive("乙");
  await f.poll();
  f.view.paused = false;
  const saved = f.ax.chats;
  f.ax.chats = [chat("小乙")];
  await f.poll();
  f.ax.chats = saved;
  f.ax.chats[0].unread_count = 1;
  const rows = await f.poll();
  assert.deepEqual(
    rows.map((v) => v.content),
    ["乙"],
  );
  assert.ok(rows.every((x) => x.contact.external_id !== id && x.meta.wecom_recovered === true));
  assert.equal(f.health()?.unresolved, 1);
});

it("a restored preview change without an unread count or a transcript is not a successful catch-up", async (t) => {
  const f = setup(t);
  await f.first();
  f.view.paused = true;
  f.view.unknown = true;
  await f.poll();
  f.ax.arrive("手机已读");
  f.ax.chats[0].unread_count = 0;
  f.view.paused = false;
  assert.deepEqual(await f.poll(), []);
  assert.equal(f.health()?.unresolved, 1);
});

it("an explicit first review captures only the last selected, verified inbound; never grants automation", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  const id = await f.first();
  await f.poll();
  const request = { kind: "latest" as const, externalId: id };
  const result = await f.active().review(request, () => true);
  assert.ok(result.ok);
  const rows = f.active().pendingInbound();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].content, "旧");
  assert.equal(rows[0].meta.wecom_recovered, true);
  f.active().confirmInbound(rows[0].event_id);
  assert.equal((await f.send(id, rows[0].external_msg_id, "auto_whitelist")).deliveryState, "not_attempted");
  assert.equal((await f.active().review(request, () => true)).ok, false);
  assert.equal((await f.send(id, rows[0].external_msg_id, "human_approved")).deliveryState, "local_visible");
  assert.equal(f.ax.writes.length, 1);
  f.restart();
  assert.equal((await f.active().review(request, () => true)).ok, false);
  assert.deepEqual(await f.poll(), []);
});

for (const reason of [
  "not-selected",
  "owner",
  "context",
  "duplicate",
  "target",
  "preview",
  "outbound",
  "partial",
  "image",
  "invalid-recent",
  "draft",
  "unread",
  "race",
  "expired",
]) {
  it("explicit review never switches or creates a trigger on " + reason, async (t) => {
    const f = setup(t);
    f.ax.chats[0].selected = true;
    let id = await f.first();
    if (reason === "not-selected") f.ax.chats[0].selected = false;
    if (reason === "duplicate") f.ax.chats.push(chat());
    if (reason === "target") id = "ax2_other";
    if (reason === "preview") f.ax.chats[0].preview = "不一致";
    if (reason === "context") f.ax.context = "changed";
    if (reason === "draft") f.view.anchor = "draft";
    if (reason === "unread") f.ax.chats[0].unread_count = 1;
    if (reason === "outbound") f.ax.messages[0].direction = "outbound";
    if (reason === "partial") f.ax.readPatch = () => ({ partial_window: true, tail_token: "" });
    if (reason === "invalid-recent") f.ax.readPatch = () => ({ recent_window: true });
    if (reason === "image") f.ax.messages[0].msg_type = "image";
    let reads = 0;
    if (reason === "race") f.ax.readPatch = () => ({ tail_token: "token" + ++reads });
    let alive = true;
    if (reason === "expired")
      f.ax.readPatch = () => {
        alive = false;
        return {};
      };
    const result = await f
      .active()
      .review({ kind: "latest", externalId: id }, () => alive && reason !== "owner");
    assert.equal(result.ok, false);
    assert.deepEqual(f.active().pendingInbound(), []);
    assert.ok(f.calls.filter((c) => c[0] === "read-verified").every((c) => c.includes("--current-only")));
    assert.deepEqual(f.ax.writes, []);
  });
}

it("alert acknowledgment rejects a changed snapshot and never clears a queued or failed read", async (t) => {
  const f = setup(t);
  f.ax.chats[0].selected = true;
  await f.poll();
  f.ax.messages = [bubble("不连续")];
  await f.poll();
  const first = f.health()?.reviewId;
  assert.ok(first);
  f.ax.messages = [bubble("另一段")];
  await f.poll();
  const next = f.health()?.reviewId;
  assert.ok(next && next !== first);
  assert.equal((await f.active().review({ kind: "acknowledge", reviewId: first }, () => true)).ok, false);
  f.ax.readPatch = () => ({ verified: false });
  f.ax.arrive();
  await f.poll();
  assert.equal(f.active().getAxHealth().pendingReads, 1);
  assert.equal((await f.active().review({ kind: "acknowledge", reviewId: next }, () => true)).ok, true);
  assert.equal(f.health()?.unresolved, 0);
  assert.equal(f.active().getAxHealth().pendingReads, 1);
  assert.equal((await f.active().review({ kind: "acknowledge", reviewId: next }, () => true)).ok, false);
  assert.deepEqual(f.ax.writes, []);
});

for (const cause of ["owner-restart", "mini", "lost-socket", "unreadable", "not-at-bottom"]) {
  it("picker refresh cannot authorize a same-preview arrival after " + cause, async (t) => {
    const f = setup(t);
    f.ax.chats[0].selected = true;
    await f.poll();
    if (cause === "owner-restart") f.restart();
    if (cause === "mini") {
      f.view.paused = true;
      await f.poll();
      f.view.paused = false;
    }
    if (cause === "lost-socket") f.active().interruptConnection();
    if (cause === "not-at-bottom") {
      f.view.anchor = "not_at_bottom";
      await f.first();
      f.view.anchor = "ready";
    }
    if (cause === "unreadable") {
      f.view.available = false;
      await f.poll();
      f.view.available = true;
    }
    f.ax.arrive("旧");
    const before = f.calls.length;
    const id = await f.first();
    assert.ok(f.calls.slice(before).every((c) => c[0] === "chats"));
    const [frame] = await f.poll();
    assert.equal(frame?.meta.wecom_recovered, true);
    assert.equal((await f.send(id, frame.external_msg_id, "auto_whitelist")).deliveryState, "not_attempted");
    assert.deepEqual(f.ax.writes, []);
  });
}
