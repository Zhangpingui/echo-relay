// Run with Node 24: node --import tsx scripts/replay-wecom-ax.mjs
// Same synthetic sidebars and bubbles on the pre-guard bridge and Phase 7.
// The helper is replaced completely. No live process, network or disk database.
import assert from "node:assert/strict";
import { NativeAxWeComTransport } from "../bridges/wecom-local-bridge/src/native-ax-transport.ts";
const chat = (name = "小甲", preview = "旧预览", unread_count = 0, subtitle = "", selected = false) => ({
  name,
  preview,
  unread_count,
  subtitle,
  selected,
});
const row = (text, direction = "inbound") => ({ text, direction, msg_type: "text" });
const read = (name, text, active_header = name) => ({
  ok: true,
  chat_name: name,
  active_header,
  messages: [row(text)],
});

async function run(id, ticks) {
  let current;
  const bridge = new NativeAxWeComTransport({
    stateDbPath: ":memory:",
    ignoreChats: [],
    // Permit simulated background reads. The runner has no send command.
    dryRun: false,
    execRunner: async (args) => {
      if (args[0] === "chats") return { ok: true, context_id: "fixture", chats: current.chats };
      assert(["read-verified", "read"].includes(args[0]), "Unsupported operation in synthetic replay");
      const target = current.chats.find((row) => row.name === args[1]);
      assert(target);
      return {
        context_id: "fixture",
        subtitle: target.subtitle,
        verified: true,
        at_bottom: true,
        tail_token: "synthetic",
        ...current.read(args[1], args),
      };
    },
  });
  const rounds = [];
  try {
    for (current of ticks) {
      const frames = await bridge.pollNewMessages();
      rounds.push(frames.map((frame) => frame.content));
    }
  } finally {
    bridge.close();
  }
  return { id, counts: rounds.map((frames) => frames.length), rounds };
}

const start = { chats: [chat()] };
const changed = { chats: [chat("小甲", "新消息", 1)], read: (n) => read(n, "新消息") };
const records = [];
for (const [id, title, body] of [
  ["normal", "小甲", "新消息"],
  ["wrongHeader", "小乙", "乙的旧内容"],
  ["blankHeader", "", "标题缺失的内容"],
]) {
  records.push(await run(id, [start, { ...changed, read: (n) => read(n, body, title) }, changed]));
}
records.push(
  await run("readError", [
    start,
    { ...changed, read: () => ({ ok: false, error_code: "MESSAGE_LIST_NOT_FOUND" }) },
    changed,
    changed,
  ]),
);
const names = ["小甲", "小乙", "小丙", "小丁", "小戊", "小己"];
const burst = { chats: names.map((n) => chat(n, "新消息" + n, 1)), read: (n) => read(n, "新消息" + n) };
records.push(await run("burst", [{ chats: names.map((n) => chat(n)) }, burst, burst, burst]));
const old = { chats: [chat(), chat("小乙", "旧记录", 0)], read: (n) => read(n, "旧记录") };
records.push(await run("scroll", [start, old, old]));
const active = { chats: [chat("小甲", "收到", 0, "", true)] };
records.push(
  await run("samePreview", [
    { ...active, read: (n) => read(n, "收到") },
    { ...active, read: (n) => ({ ...read(n, "收到"), messages: [row("收到"), row("收到")] }) },
  ]),
);
const dups = {
  chats: [chat("小林", "一组消息", 1, "一组"), chat("小林", "二组消息", 1, "二组")],
  read: (n, args) => read(n, args[args.indexOf("--subtitle") + 1] + "消息"),
};
records.push(
  await run("namesake", [
    { chats: [chat("小林", "一组旧", 0, "一组"), chat("小林", "二组旧", 0, "二组")] },
    dups,
    dups,
  ]),
);

const result = Object.fromEntries(records.map((r) => [r.id, r.counts]));
console.log(JSON.stringify(result, null, 2));
if (!process.argv.includes("--observe-only")) {
  assert.deepEqual(result, {
    normal: [0, 1, 0],
    wrongHeader: [0, 0, 1],
    blankHeader: [0, 0, 1],
    readError: [0, 0, 1, 0],
    burst: [0, 5, 1, 0],
    scroll: [0, 0, 0],
    samePreview: [0, 1],
    namesake: [0, 0, 0],
  });
  for (const r of records.filter((r) =>
    ["normal", "wrongHeader", "blankHeader", "readError"].includes(r.id),
  )) {
    assert.deepEqual(r.rounds.flat(), ["新消息"]);
  }
  assert.deepEqual(
    records
      .find((r) => r.id === "burst")
      .rounds.flat()
      .sort(),
    names.map((n) => "新消息" + n).sort(),
  );
  assert.deepEqual(records.find((r) => r.id === "samePreview").rounds.flat(), ["收到"]);
}
