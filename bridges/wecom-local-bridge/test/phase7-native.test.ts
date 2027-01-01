import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";
import { AX_PREWRITE_HOLD } from "@echo-relay/shared";
import { NativeAxWeComTransport, type WeComSendGuard } from "../src/index.js";
import { bubble, chat, SyntheticAx } from "./synthetic-ax.js";

function rig(t: TestContext, maxChatsPerPoll = 5, dryRun = false) {
  const ax = new SyntheticAx();
  const dir = mkdtempSync(join(tmpdir(), "ax-state-"));
  const path = join(dir, "state.db");
  const handles: NativeAxWeComTransport[] = [];
  const open = () => {
    const tr = new NativeAxWeComTransport({
      stateDbPath: path,
      dryRun,
      maxChatsPerPoll,
      execRunner: ax.runner,
    });
    handles.push(tr);
    return tr;
  };
  t.after(() => {
    handles.forEach((tr) => tr.close());
    rmSync(dir, { recursive: true, force: true });
  });
  return { ax, open, path, tr: open() };
}

it("TC-701 queue survives a restart between five plus one, then drains", async (t) => {
  const { ax, open, tr } = rig(t);
  ax.chats = Array.from({ length: 6 }, (_, i) => chat("合成" + i));
  await tr.pollNewMessages();
  ax.chats.forEach((x) => {
    x.unread_count = 1;
    x.preview = "新";
  });
  ax.messages.push(bubble("新"));
  const five = await tr.pollNewMessages();
  assert.equal(five.length, 5);
  tr.close();
  const again = open();
  const last = await again.pollNewMessages();
  assert.equal(last.length, 1);
  assert.equal(new Set([...five, ...last].map((m) => m.contact.external_id)).size, 6);
  assert.equal((await again.pollNewMessages()).length, 0);
  assert.equal(again.pendingInbound().length, 6);
});

it("TC-701 failed and now read rows retain evidence without starving the next chat", async (t) => {
  const { ax, tr } = rig(t, 1);
  ax.chats = [chat("甲"), chat("乙")];
  await tr.pollNewMessages();
  ax.chats = [chat("甲", 1), chat("乙", 1)];
  ax.messages.push(bubble("新"));
  ax.readPatch = (name) => (name === "甲" ? { ok: false } : {});
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.chats[0].unread_count = 0;
  assert.equal((await tr.pollNewMessages())[0]?.contact.display_name, "乙");
  ax.readPatch = () => ({});
  assert.equal((await tr.pollNewMessages())[0]?.contact.display_name, "甲");
  assert.deepEqual(await tr.pollNewMessages(), []);
});

it("TC-702 cold unread has no side effects, no fabricated zero-unread message, eight new rows after restart", async (t) => {
  const { ax, tr, open } = rig(t);
  ax.chats = [chat("甲", 2), chat("乙")];
  assert.deepEqual(await tr.pollNewMessages(), []);
  assert.deepEqual(
    ax.calls.map((x) => x[0]),
    ["chats"],
  );
  ax.chats.push(chat("历史", 0));
  assert.deepEqual(await tr.pollNewMessages(), []);
  tr.close();
  ax.chats[1] = { ...chat("乙", 8), preview: "新7" };
  ax.messages = [bubble("之前"), ...Array.from({ length: 8 }, (_, i) => bubble("新" + i))];
  const next = open();
  const all = await next.pollNewMessages();
  assert.deepEqual(
    all.map((x) => x.content),
    ax.messages.slice(1).map((x) => x.text),
  );
  assert.equal(new Set(all.map((x) => x.external_msg_id)).size, 8);
  assert.deepEqual(await next.pollNewMessages(), []);
});

for (const [reason, patch] of Object.entries({
  wrong: { active_header: "乙" },
  empty: { active_header: "" },
  unverified: { verified: false },
  drift: { chat_name: "乙" },
  context: { context_id: "" },
  other: { context_id: "other" },
  subtitle: { subtitle: "二组" },
  scroll: { at_bottom: false },
  unknown: { messages: [bubble("新", "unknown")] },
  missing: { messages: [{ text: "新", msg_type: "text" }] },
})) {
  it("TC-703 rejects " + reason + " then recovers without consuming the window", async (t) => {
    const { ax, tr } = rig(t);
    await tr.pollNewMessages();
    ax.arrive();
    ax.readPatch = () => patch;
    assert.deepEqual(await tr.pollNewMessages(), []);
    ax.readPatch = () => ({});
    assert.equal((await tr.pollNewMessages())[0]?.content, "新");
  });
}

it("TC-704 samples only the current window, handles same-text appends, drops time relabels and gaps", async (t) => {
  const { ax, tr } = rig(t);
  ax.chats = [chat("甲", 0, true)];
  ax.messages = [bubble("收到")];
  await tr.pollNewMessages();
  ax.messages.push(bubble("收到"));
  const fresh = await tr.pollNewMessages();
  assert.deepEqual(
    fresh.map((f) => f.content),
    ["收到"],
  );
  ax.messages[0].time_text = "昨天 12:30";
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.messages.push(bubble("收到"));
  const second = await tr.pollNewMessages();
  assert.equal(second.length, 1);
  assert.notEqual(fresh[0].external_msg_id, second[0].external_msg_id);
  ax.messages = [bubble("早期历史"), bubble("无连续证据")];
  assert.deepEqual(await tr.pollNewMessages(), []);
  assert(ax.calls.filter((x) => x[0] !== "chats").every((x) => x.includes("--current-only")));
});

it("TC-705 duplicate rows, changed departments and changed process epochs never restore a prior binding", async (t) => {
  const { ax, tr } = rig(t);
  await tr.pollNewMessages();
  ax.arrive();
  const [one] = await tr.pollNewMessages();
  assert.match(one.contact.external_id, /^ax2_[a-zA-Z0-9_-]+$/);
  assert(!one.contact.external_id.includes("小甲"));
  tr.confirmInbound(one.event_id);
  ax.chats.push({ ...ax.chats[0] });
  assert.equal((await tr.findMatchingContacts("小甲", "一组")).length, 2);
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.chats[1].subtitle = "二组";
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.chats.pop();
  ax.chats[0].unread_count = 0;
  await tr.pollNewMessages();
  ax.arrive("更新");
  const [two] = await tr.pollNewMessages();
  assert.notEqual(two.contact.external_id, one.contact.external_id);
  ax.chats[0].subtitle = "二组";
  ax.chats[0].unread_count = 0;
  await tr.pollNewMessages();
  ax.arrive("部门变更");
  const [three] = await tr.pollNewMessages();
  ax.context = "new-process";
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.arrive("重启新消息");
  const [four] = await tr.pollNewMessages();
  assert.equal(new Set([one, two, three, four].map((m) => m.contact.external_id)).size, 4);
});

it("TC-706 transaction rollback does not advance the window, pending id survives crash and clears individually", async (t) => {
  const { ax, tr, open, path } = rig(t);
  await tr.pollNewMessages();
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TRIGGER abort_outbox BEFORE INSERT ON ax2_outbox BEGIN SELECT RAISE(ABORT,'fixture abort'); END",
    );
    ax.arrive("一");
    ax.arrive("二");
    await assert.rejects(tr.pollNewMessages(), /fixture abort/);
    assert.deepEqual(tr.pendingInbound(), []);
    db.exec("DROP TRIGGER abort_outbox");
  } finally {
    db.close();
  }
  tr.close();
  const restarted = open();
  const frames = await restarted.pollNewMessages();
  assert.deepEqual(
    frames.map((m) => m.content),
    ["一", "二"],
  );
  assert(!JSON.stringify(frames).includes("private-tail-secret"));
  restarted.close();
  const again = open();
  assert.deepEqual(await again.pollNewMessages(), []);
  assert.deepEqual(again.pendingInbound(), frames);
  again.confirmInbound("wrong");
  again.confirmInbound(frames[0].event_id);
  assert.deepEqual(again.pendingInbound(), [frames[1]]);
});

async function seeded(t: TestContext, dry = false, acknowledge = true) {
  const env = rig(t, 5, dry);
  const { tr, ax } = env;
  if (dry) ax.chats[0].selected = true;
  await tr.pollNewMessages();
  ax.arrive();
  const [event] = await tr.pollNewMessages();
  if (acknowledge) tr.confirmInbound?.(event.event_id);
  const target = { externalId: event.contact.external_id, displayName: "小甲", disambiguationHint: "一组" };
  const guard: WeComSendGuard = {
    idempotencyKey: "first",
    triggerExternalMsgId: event.external_msg_id,
    deadlineMs: Date.now() + 10000,
    isCurrent: () => true,
  };
  const send = (driver = tr, text = "（助手代回）收到", g = guard) =>
    driver.sendText(target, text, "human_approved", g);
  return { ...env, event, guard, send, target };
}

for (const reason of [
  "unconfirmed",
  "context",
  "unread",
  "duplicate",
  "hint",
  "stale",
  "expired",
  "disconnected",
  "outbound",
  "unverified",
]) {
  it("TC-709 stops before a native write on " + reason, async (t) => {
    const { ax, tr, guard, send } = await seeded(t, false, reason !== "unconfirmed");
    if (reason === "context") ax.context = "other-process";
    if (reason === "duplicate") ax.chats.push({ ...ax.chats[0] });
    if (reason === "hint") ax.chats[0].subtitle = "改";
    if (reason === "unread") ax.arrive("新内容");
    if (reason === "expired") guard.deadlineMs = Date.now() - 1;
    if (reason === "disconnected") guard.isCurrent = () => false;
    if (reason === "stale") guard.triggerExternalMsgId = "another";
    if (reason === "outbound" || reason === "unverified") {
      ax.arrive("人工接管", "outbound");
      if (reason === "unverified") ax.readPatch = () => ({ at_bottom: false });
      for (const f of await tr.pollNewMessages()) tr.confirmInbound?.(f.event_id);
    }
    const result = await send();
    assert.equal(result.ok, false);
    assert.deepEqual(ax.writes, []);
  });
}

it("TC-709 rechecks a dropped connection after waiting for the AX lock", async (t) => {
  const { ax, tr, guard, send } = await seeded(t);
  const { promise, resolve } = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  ax.beforeScan = async () => {
    entered.resolve();
    await promise;
  };
  const tick = tr.pollNewMessages();
  await entered.promise;
  const pending = send();
  guard.isCurrent = () => false;
  resolve();
  await tick;
  assert.equal((await pending).ok, false);
  assert.deepEqual(ax.writes, []);
});

it("TC-708 dry run never dispatches send or claims a local receipt", async (t) => {
  const { ax, send } = await seeded(t, true);
  const r = await send();
  assert.equal(r.deliveryState, "dry_run");
  assert.equal(r.ok, false);
  assert.equal(r.externalSentId, null);
  assert.deepEqual(ax.writes, []);
});

it("TC-711 serial and concurrent replay uses one reservation, exact payload, single trigger even across restart", async (t) => {
  const { ax, tr, guard, send, open, target } = await seeded(t);
  const both = await Promise.all([send(), send()]);
  assert(both.every((x) => x.ok && x.deliveryState === "local_visible"));
  assert.equal((await send(tr, "改文")).ok, false);
  assert.equal(
    (await tr.sendText({ ...target, externalId: "ax2_other" }, "（助手代回）收到", "human_approved", guard))
      .ok,
    false,
  );
  assert.equal((await send(tr, undefined, { ...guard, idempotencyKey: "changed" })).ok, false);
  tr.close();
  assert.equal((await send(open())).externalSentId, "local-receipt");
  assert.deepEqual(ax.writes, ["（助手代回）收到"]);
  assert(!JSON.stringify(ax.calls).includes("助手代回"));
  assert(
    ax.calls.some(
      (a) => a[0] === "send-verified" && a.includes("private-tail-secret") && a.includes("--deadline-ms"),
    ),
  );
});

const prewriteHold = { ok: false, delivery_state: "not_attempted", error_code: AX_PREWRITE_HOLD.code };

for (const first of ["human_approved", "auto_whitelist"] as const) {
  it("a native pre-write interruption freezes " + first + " until a fresh manual decision", async (t) => {
    const { ax, tr, guard, send, target, open, path } = await seeded(t);
    ax.chats.push(chat("另一个会话", 0, true));
    ax.beforeWrite = () => prewriteHold;
    const start = (driver = tr) => driver.sendText(target, "原草稿", first, guard);
    const held = await start();
    assert.equal(held.errorCode, AX_PREWRITE_HOLD.code);
    assert.equal(held.errorMessage, AX_PREWRITE_HOLD.message);
    assert.equal(held.deliveryState, "not_attempted");
    ax.beforeWrite = undefined;
    assert.deepEqual(await start(), held);
    assert.equal((await send(tr, "改旧请求")).errorCode, "AX_INTENT_CONFLICT");
    assert.equal((await tr.sendText(target, "改编号", "auto_whitelist", {
      ...guard, idempotencyKey: "another-auto",
    })).ok, false);
    assert.deepEqual(ax.writes, []);
    const manual = { ...guard, idempotencyKey: "first:review-2" };
    assert.ok(tr.canApprove(target.externalId, guard.triggerExternalMsgId));
    const decisions = await Promise.all([send(tr, "本次核实的新文案", manual), send(tr, "本次核实的新文案", manual)]);
    assert.ok(decisions.every((r) => r.ok && r.externalSentId === "local-receipt"));
    assert.deepEqual(ax.writes, ["本次核实的新文案"]);
    tr.close();
    const again = open();
    assert.deepEqual(await start(again), held);
    assert.equal((await send(again, "新请求", { ...manual, idempotencyKey: "review-3" })).errorCode,
      "AX_ALREADY_ATTEMPTED");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const receipts = db.prepare("SELECT receipt,reserved FROM ax2_attempts ORDER BY rowid").all();
      assert.deepEqual(receipts.map((r) => r.reserved), [0, 1]);
      assert.doesNotMatch(JSON.stringify(receipts), /原草稿|本次核实的新文案/);
    } finally {
      db.close();
    }
  });
}

it("a sidebar lost after approval never invokes the writer, and recovery cannot restart the countdown", async (t) => {
  const { ax, tr, guard, send, target } = await seeded(t);
  ax.beforeScan = async () => { throw Error("fixture minimized"); };
  const stopped = await send();
  assert.equal(stopped.errorCode, AX_PREWRITE_HOLD.code);
  ax.beforeScan = undefined;
  assert.deepEqual(await send(), stopped);
  assert.equal((await tr.sendText(target, "旧倒计时", "auto_whitelist", {
    ...guard, idempotencyKey: "auto",
  })).ok, false);
  assert.equal(ax.calls.filter(([op]) => op === "send-verified").length, 0);
  assert.ok((await send(tr, "人工重审", { ...guard, idempotencyKey: "manual" })).ok);
  assert.deepEqual(ax.writes, ["人工重审"]);
});

it("a helper that already touched the draft cannot re-enter via another approval key", async (t) => {
  const { ax, tr, guard, send, target } = await seeded(t);
  ax.onSend = async () => ({ ...prewriteHold, error_code: "AX_CHECK_DRAFT" });
  assert.equal((await send()).errorCode, "AX_CHECK_DRAFT");
  assert.equal(tr.canApprove(target.externalId, guard.triggerExternalMsgId), false);
  assert.equal((await send(tr, "新决定", { ...guard, idempotencyKey: "manual" })).errorCode,
    "AX_ALREADY_ATTEMPTED");
  assert.equal(ax.writes.length, 1);
});

it("a stale native target is a terminal refusal and cannot be presented as a recoverable hold", async (t) => {
  const { ax, send } = await seeded(t);
  ax.beforeWrite = () => ({ ...prewriteHold, error_code: "AX_RECHECK_FAILED" });
  assert.equal((await send()).errorCode, "AX_RECHECK_FAILED");
  assert.deepEqual(ax.writes, []);
});

it("a crash saving a pre-write hold cannot release half a reservation", async (t) => {
  const { ax, tr, path, guard, send, open } = await seeded(t);
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TRIGGER abort_hold BEFORE INSERT ON ax2_manual_triggers BEGIN SELECT RAISE(ABORT,'fixture'); END");
    ax.beforeWrite = () => prewriteHold;
    assert.equal((await send()).errorCode, "SEND_OUTCOME_UNKNOWN");
    const row = db.prepare("SELECT reserved,receipt FROM ax2_attempts WHERE key=?").get(guard.idempotencyKey);
    assert.equal(row?.reserved, 1);
    assert.equal(row?.receipt, null);
    db.exec("DROP TRIGGER abort_hold");
    tr.close();
    ax.beforeWrite = undefined;
    const restarted = open();
    assert.equal((await send(restarted, "新决定", { ...guard, idempotencyKey: "new" })).deliveryState, "unknown");
    assert.deepEqual(ax.writes, []);
  } finally {
    db.close();
  }
});

for (const response of [
  "throw", "unknown", "missing", "fake", "crash", "conflicting-id", "conflicting-ok", "conflicting-unknown", "expired-hold",
]) {
  it(
    "TC-711 " + response + " cannot become a successful receipt or be retried under a different key",
    async (t) => {
      const { ax, tr, guard, send, open } = await seeded(t);
      ax.onSend = async () => {
        if (response === "throw") throw new Error("private-tail-secret");
        if (response === "crash") tr.close();
        if (response === "missing") return { ok: true, delivery_state: "local_visible" };
        if (response === "fake") return { ok: true, external_sent_id: "made-up" };
        if (response === "conflicting-id") return { ...prewriteHold, external_sent_id: "conflict" };
        if (response === "conflicting-ok") return { ...prewriteHold, ok: true };
        if (response === "conflicting-unknown") return { ...prewriteHold, error_code: "SEND_OUTCOME_UNKNOWN" };
        if (response === "expired-hold") {
          guard.isCurrent = () => false;
          return prewriteHold;
        }
        return { ok: false, delivery_state: "unknown", error_message: "private-tail-secret" };
      };
      const result = await send();
      assert.equal(result.errorCode, "SEND_OUTCOME_UNKNOWN");
      assert(!JSON.stringify(result).includes("private-tail-secret"));
      guard.isCurrent = () => true;
      tr.close();
      const again = open();
      assert.equal((await send(again)).ok, false);
      assert.equal((await send(again, undefined, { ...guard, idempotencyKey: "other" })).ok, false);
      assert.equal(ax.writes.length, 1);
    },
  );
}

for (const reason of ["disappear", "disjoint"]) {
  it(
    "TC-705 lost continuity " + reason + " revokes prior rights even at the same name and department",
    async (t) => {
      const { ax, tr, event, send } = await seeded(t);
      const original = ax.chats[0];
      if (reason === "disappear") {
        ax.chats = [];
        await tr.pollNewMessages();
        ax.chats = [original];
      }
      ax.chats[0].unread_count = 0;
      ax.chats[0].selected = true;
      ax.messages = [bubble("另一段历史")];
      assert.deepEqual(await tr.pollNewMessages(), []);
      assert.equal((await send()).ok, false);
      ax.arrive("新的来信");
      const [fresh] = await tr.pollNewMessages();
      assert.equal(fresh.content, "新的来信");
      assert.notEqual(fresh.contact.external_id, event.contact.external_id);
    },
  );
}

it("TC-705 reappearance cannot reuse a binding even if the other history happens to contain identical phrases", async (t) => {
  const { ax, tr, event } = await seeded(t);
  const [original] = ax.chats;
  ax.chats = [chat("其他")];
  await tr.pollNewMessages();
  ax.chats = [{ ...original, selected: true, unread_count: 0 }];
  await tr.pollNewMessages();
  ax.arrive("又一条");
  const [fresh] = await tr.pollNewMessages();
  assert.notEqual(fresh.contact.external_id, event.contact.external_id);
});

it("TC-708 dry observation only reads selected rows, keeps others pending without switching", async (t) => {
  const { tr, ax } = rig(t, 5, true);
  await tr.pollNewMessages();
  ax.arrive();
  assert.deepEqual(await tr.pollNewMessages(), []);
  assert(ax.calls.every((c) => c[0] === "chats"));
  ax.chats[0].selected = true;
  assert.equal((await tr.pollNewMessages()).length, 1);
  assert(ax.calls.at(-1)?.includes("--current-only"));
});

for (const mismatch of ["unread count", "weak alignment"]) {
  it("TC-704 no prior authority across " + mismatch, async (t) => {
    const { tr, ax, event, send } = await seeded(t);
    if (mismatch === "weak alignment") ax.messages[0] = bubble("冲突的前文");
    ax.arrive("疑似新消息");
    if (mismatch === "unread count") ax.chats[0].unread_count = 9;
    const result = await tr.pollNewMessages();
    assert.deepEqual(result, []);
    assert.equal((await send()).ok, false);
    ax.arrive("后续");
    const [newEvent] = await tr.pollNewMessages();
    assert.notEqual(newEvent.contact.external_id, event.contact.external_id);
    assert.deepEqual(ax.writes, []);
  });
}

it("TC-713 health distinguishes idle, pending, unreadable and awaiting ACK without exposing evidence", async (t) => {
  const { ax, tr } = rig(t);
  assert.deepEqual(tr.getAxHealth(), { status: "waiting", pendingReads: 0, pendingAck: 0 });
  await tr.pollNewMessages();
  ax.arrive("合成消息");
  ax.readPatch = () => ({ verified: false });
  await tr.pollNewMessages();
  assert.deepEqual(tr.getAxHealth(), { status: "observation_incomplete", pendingReads: 1, pendingAck: 0 });
  ax.readPatch = () => ({});
  await tr.pollNewMessages();
  assert.deepEqual(tr.getAxHealth(), { status: "observing", pendingReads: 0, pendingAck: 1 });
  ax.chats.push(chat("小甲", 0, false, "二组"));
  await tr.pollNewMessages();
  assert.deepEqual(tr.getAxHealth(), { status: "identity_conflict", pendingReads: 0, pendingAck: 1 });
  ax.beforeScan = async () => {
    throw new Error("not accessible");
  };
  await tr.pollNewMessages();
  assert.deepEqual(tr.getAxHealth(), { status: "sidebar_unavailable", pendingReads: 0, pendingAck: 1 });
});

for (const check of ["lookup", "send"]) {
  it(
    "TC-705 a disappeared target seen during " + check + " cannot use prior permission on reappearance",
    async (t) => {
      const { ax, tr, send, guard } = await seeded(t);
      const saved = ax.chats;
      ax.chats = [];
      if (check === "lookup") await tr.findMatchingContacts("小甲", "一组");
      else assert.equal((await send()).ok, false);
      ax.chats = saved;
      assert.equal((await send(tr, undefined, { ...guard, idempotencyKey: "later" })).ok, false);
      assert.deepEqual(ax.writes, []);
    },
  );
}

for (const preview of ["刚刚的新消息", "", "完全无关的…"]) {
  it("TC-703 first unread must agree with the visible preview " + (preview || "(empty)"), async (t) => {
    const { ax, tr } = rig(t);
    await tr.pollNewMessages();
    ax.chats[0] = { ...chat("小甲", 1), preview };
    assert.deepEqual(await tr.pollNewMessages(), []);
    assert.equal(tr.getAxHealth().pendingReads, 1);
    ax.chats[0] = { ...chat("小甲", 0), preview: "刚刚的新消息" };
    ax.messages.push(bubble("刚刚的新消息"));
    assert.deepEqual(
      (await tr.pollNewMessages()).map((x) => x.content),
      ["刚刚的新消息"],
    );
  });
}

it("TC-703 verifiable group sender prefix and literal truncation match the tail", async (t) => {
  const { ax, tr } = rig(t);
  ax.chats = [chat("项目研发群")];
  await tr.pollNewMessages();
  ax.chats[0] = { ...chat("项目研发群", 1), preview: "成员甲：大家好，今天…" };
  ax.messages.push({ ...bubble("大家好，今天开会"), sender: "成员甲" });
  assert.deepEqual(
    (await tr.pollNewMessages()).map((x) => x.content),
    ["大家好，今天开会"],
  );
});

it("TC-714 a legacy name-based bridge database is retained but cannot seed a new authorization", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-ax-"));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "legacy.db");
  const legacy = new DatabaseSync(path);
  cleanup.defer(() => { if (legacy.isOpen) legacy.close(); });
  legacy.exec(
    "CREATE TABLE runtime_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL);" +
      "CREATE TABLE chat_snapshots(chat_name TEXT PRIMARY KEY, subtitle TEXT, last_preview TEXT,last_unread INTEGER,updated_at TEXT);" +
      "CREATE TABLE seen_messages(fingerprint TEXT PRIMARY KEY,chat_name TEXT,direction TEXT,content TEXT,first_seen_at TEXT);" +
      "CREATE TABLE chat_window_state(chat_name TEXT PRIMARY KEY,window_json TEXT,seq INTEGER,updated_at TEXT);" +
      "INSERT INTO runtime_meta VALUES ('last_ax_poll_status','ok:1','then');" +
      "INSERT INTO chat_snapshots VALUES ('小甲','一组','私有旧预览',0,'then');" +
      "INSERT INTO seen_messages VALUES('fp','小甲','inbound','私有信息','then');" +
      "INSERT INTO chat_window_state VALUES ('小甲','[]',123,'then')",
  );
  legacy.close();
  const ax = new SyntheticAx();
  ax.chats = [chat("小甲", 3)];
  const tr = new NativeAxWeComTransport({ stateDbPath: path, execRunner: ax.runner, dryRun: false });
  cleanup.defer(() => tr.close());
  assert.equal(tr.getAxHealth().status, "waiting");
  assert.deepEqual(await tr.pollNewMessages(), []);
  ax.arrive("新来信");
  const [event] = await tr.pollNewMessages();
  assert.match(event.external_msg_id, /^axm_.*_1$/);
  assert.equal(event.content, "新来信");
  assert.deepEqual(ax.writes, []);
  const original = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(original.prepare("SELECT seq FROM chat_window_state").get()?.seq, 123);
    assert.equal(original.prepare("SELECT content FROM seen_messages").get()?.content, "私有信息");
    assert.equal(
      original.prepare("SELECT last_preview FROM chat_snapshots").get()?.last_preview,
      "私有旧预览",
    );
  } finally {
    original.close();
  }
});

it("TC-834 deferred mixed inbound rows survive manual open and restart with blank image payloads", async (t) => {
  const { tr, ax, open } = rig(t, 5, true);
  ax.chats = [chat("乙")];
  await tr.pollNewMessages();
  ax.chats[0].unread_count = 5;
  ax.chats[0].preview = "[图片]";
  assert.deepEqual(await tr.pollNewMessages(), []);
  const image = { ...bubble("[图片]"), msg_type: "image" };
  ax.messages = [image, bubble("早前", "outbound"), image, image, bubble("甲"), bubble("乙"), bubble("丙"), image];
  ax.chats[0].unread_count = 0;
  ax.chats[0].selected = true;
  const again = open();
  const batch = await again.pollNewMessages();
  assert.deepEqual(batch.map((m) => m.content), ["", "甲", "乙", "丙", ""]);
  assert.deepEqual(batch.map((m) => m.msg_type), ["image", "text", "text", "text", "image"]);
  assert.equal(new Set(batch.map((m) => m.external_msg_id)).size, 5);
  assert(batch.every((m) => m.direction === "inbound"));
  for (const frame of batch) again.confirmInbound(frame.event_id);
  assert.deepEqual(await again.pollNewMessages(), []);
  assert.deepEqual(again.pendingInbound(), []);
  assert.deepEqual(ax.writes, []);
});

for (const variant of ["same", "late", "count", "preview", "unselected", "writable", "latePreview"]) {
  it((variant === "latePreview" ? "TC-837" : "TC-835") + " delayed sidebar badge " + variant, async (t) => {
    const { tr, ax } = rig(t, 5, variant !== "writable");
    ax.chats = [chat("甲", 0, true)];
    ax.messages = [bubble("一"), bubble("二"), bubble("三"), bubble("四")];
    if (variant !== "writable") ax.readPatch = () => ({ partial_window: true, tail_token: "" });
    assert.deepEqual(await tr.pollNewMessages(), []);
    ax.arrive("新来信");
    if (variant === "latePreview") ax.chats[0].preview = "四";
    const [fresh] = await tr.pollNewMessages();
    tr.confirmInbound(fresh.event_id);
    if (variant === "late") await tr.pollNewMessages();
    ax.chats[0].unread_count = variant === "count" ? 2 : 1;
    if (variant === "preview") ax.chats[0].preview = "另一段正文";
    if (variant === "latePreview") ax.chats[0].preview = "新来信";
    if (variant === "unselected") {
      ax.chats[0].selected = false;
      await tr.pollNewMessages();
      ax.chats[0].selected = true;
    }
    assert.deepEqual(await tr.pollNewMessages(), []);
    ax.arrive("后续来信");
    const [next] = await tr.pollNewMessages();
    assert.equal(next.contact.external_id === fresh.contact.external_id, variant === "same" || variant === "latePreview");
    assert.deepEqual(ax.writes, []);
  });
}
