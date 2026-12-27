import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { WebSocketServer } from "ws";
import type {
  BridgeDeliveryReceiptFrame,
  ServerMessageSendFrame,
} from "@echo-relay/shared";
import {
  DryRunWeComTransport,
  LocalCliWeComTransport,
  WeComLocalBridge,
  extractLivePollCandidateNames,
  prepareWeComAutoSendText,
  resolveWeComMessageTimestamp,
  type WeComTransport,
} from "../src/index.js";

describe("WeComLocalBridge (FR-11, TC-107, P0-1, P0-2, P2-5)", () => {
  it("TC-107a: deduplicates duplicate idempotency_key so transport sends strictly once", async () => {
    const transport = new DryRunWeComTransport([
      {
        externalId: "wc_zhang_rd",
        displayName: "张三",
        disambiguationHint: "研发部-算法组",
      },
    ]);
    const bridge = new WeComLocalBridge({ transport });

    const cmd1: ServerMessageSendFrame = {
      type: "message.send",
      command_id: "cmd_001",
      idempotency_key: "act_same_key",
      target: {
        external_id: "wc_zhang_rd",
        display_name: "张三",
        disambiguation_hint: "研发部-算法组",
      },
      text: "收到，马上发你链接。",
      mode: "human_approved",
    };

    const cmd2: ServerMessageSendFrame = {
      ...cmd1,
      command_id: "cmd_002",
    };

    const receipt1 = await bridge.handleSendCommand(cmd1);
    const receipt2 = await bridge.handleSendCommand(cmd2);

    assert.equal(receipt1.ok, true);
    assert.ok(receipt1.external_sent_id);
    assert.equal(receipt2.ok, true);
    assert.equal(receipt2.command_id, "cmd_002");
    assert.equal(receipt2.external_sent_id, receipt1.external_sent_id);
    assert.equal(transport.sentLog.length, 1);
  });

  it("P0-1: deduplicates concurrent in-flight handleSendCommand calls with identical idempotency_key", async () => {
    let sendCount = 0;
    const slowTransport: WeComTransport = {
      async findMatchingContacts() {
        await new Promise((r) => setTimeout(r, 30));
        return [{ externalId: "wc_li", displayName: "李同学", disambiguationHint: "测试组" }];
      },
      async sendText() {
        sendCount += 1;
        await new Promise((r) => setTimeout(r, 40));
        return {
          ok: true,
          externalSentId: `wc_once_${sendCount}`,
          errorCode: null,
          errorMessage: null,
        };
      },
    };

    const bridge = new WeComLocalBridge({ transport: slowTransport });
    const baseCmd: ServerMessageSendFrame = {
      type: "message.send",
      command_id: "cmd_conc_1",
      idempotency_key: "same_inflight_key",
      target: { external_id: "wc_li", display_name: "李同学", disambiguation_hint: "测试组" },
      text: "同时到达",
      mode: "human_approved",
    };

    const [r1, r2] = await Promise.all([
      bridge.handleSendCommand(baseCmd),
      bridge.handleSendCommand({ ...baseCmd, command_id: "cmd_conc_2" }),
    ]);

    assert.equal(sendCount, 1);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.external_sent_id, r2.external_sent_id);
    assert.equal(r2.command_id, "cmd_conc_2");
  });

  it("TC-107b: rejects ambiguous duplicate display_name without valid disambiguation_hint", async () => {
    const transport = new DryRunWeComTransport([
      { externalId: "wc_z_1", displayName: "张三", disambiguationHint: "研发部-算法组" },
      { externalId: "wc_z_2", displayName: "张三", disambiguationHint: "市场部-商务组" },
    ]);
    const bridge = new WeComLocalBridge({ transport });

    // Missing disambiguation_hint -> AMBIGUOUS_TARGET, 0 sent
    const blocked = await bridge.handleSendCommand({
      type: "message.send",
      command_id: "cmd_amb_1",
      idempotency_key: "act_amb_1",
      target: {
        external_id: "wc_z_1",
        display_name: "张三",
        disambiguation_hint: "",
      },
      text: "发错人就惨了",
      mode: "human_approved",
    });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.error_code, "AMBIGUOUS_TARGET");
    assert.equal(transport.sentLog.length, 0);

    // Unique disambiguation_hint -> succeeds safely
    const allowed = await bridge.handleSendCommand({
      type: "message.send",
      command_id: "cmd_amb_2",
      idempotency_key: "act_amb_2",
      target: {
        external_id: "wc_z_1",
        display_name: "张三",
        disambiguation_hint: "研发部-算法组",
      },
      text: "精确发送给研发部张三",
      mode: "human_approved",
    });

    assert.equal(allowed.ok, true);
    assert.equal(transport.sentLog.length, 1);
    assert.equal(transport.sentLog[0].target.disambiguationHint, "研发部-算法组");
  });

  it("P0-2 & TC-410: LocalCliWeComTransport queries real archive.db schema mapping direction='in'->'inbound' and direction='out'->'outbound' while filtering broadcast_channel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wecom-archive-test-"));
    const dbPath = join(dir, "archive.db");

    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE chats (
          chat_name TEXT PRIMARY KEY,
          subtitle TEXT,
          is_group INTEGER DEFAULT 0,
          category TEXT DEFAULT 'direct'
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_name TEXT NOT NULL,
          direction TEXT NOT NULL,
          sender TEXT,
          msg_type TEXT,
          text TEXT,
          msg_time TEXT,
          msg_epoch INTEGER,
          msg_fp TEXT,
          captured_at TEXT NOT NULL
        );
      `);

      db.prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("张三", "研发部-算法组", 0, "direct");
      db.prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("研发同步群", "技术研发中心", 1, "group");
      db.prepare("INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)")
        .run("公司公告号", "官方通知", 0, "broadcast_channel");

      const insertMsg = db.prepare(`
        INSERT INTO messages (chat_name, direction, sender, msg_type, text, msg_time, msg_epoch, msg_fp, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      // Inbound direct text (should map direction='inbound')
      insertMsg.run("张三", "in", "张三", "text", "测试环境链接发我一下", "10:00", 1735120800, "fp_001", "2026-12-25T10:00:00Z");
      // Owner native outbound message (TC-410: MUST be synced with direction='outbound')
      insertMsg.run("张三", "out", "我", "text", "好的马上发", "10:01", 1735120860, "fp_002", "2026-12-25T10:01:00Z");
      // Group image_or_media (should map chat_type='group', msg_type='image', direction='inbound')
      insertMsg.run("研发同步群", "in", "李同学", "image_or_media", "[图片]", "10:02", 1735120920, "fp_003", "2026-12-25T10:02:00Z");
      // Direct card_or_file (should map msg_type='file', direction='inbound')
      insertMsg.run("张三", "in", "张三", "card_or_file", "方案.pdf", "10:03", 1735120980, "", "2026-12-25T10:03:00Z");
      // Broadcast channel inbound & outbound messages (MUST be filtered out)
      insertMsg.run("公司公告号", "in", "公司公告号", "text", "全员放假通知", "10:04", 1735121040, "fp_005", "2026-12-25T10:04:00Z");
      insertMsg.run("公司公告号", "out", "我", "text", "收到通知", "10:05", 1735121100, "fp_006", "2026-12-25T10:05:00Z");
      db.close();

      const transport = new LocalCliWeComTransport({ archiveDbPath: dbPath, dryRun: true });

      const contacts = await transport.findMatchingContacts("张三", "");
      assert.equal(contacts.length, 1);
      assert.equal(contacts[0].displayName, "张三");
      assert.equal(contacts[0].disambiguationHint, "研发部-算法组");

      const polled = await transport.pollNewMessages("2026-12-25T09:59:00Z");
      assert.equal(polled.length, 4);

      assert.equal(polled[0].external_msg_id, "fp_001");
      assert.equal(polled[0].direction, "inbound");
      assert.equal(polled[0].chat_type, "direct");
      assert.equal(polled[0].contact.disambiguation_hint, "研发部-算法组");
      assert.equal(polled[0].msg_type, "text");

      assert.equal(polled[1].external_msg_id, "fp_002");
      assert.equal(polled[1].direction, "outbound");
      assert.equal(polled[1].chat_type, "direct");
      assert.equal(polled[1].content, "好的马上发");

      assert.equal(polled[2].external_msg_id, "fp_003");
      assert.equal(polled[2].direction, "inbound");
      assert.equal(polled[2].chat_type, "group");
      assert.equal(polled[2].msg_type, "image");
      assert.equal(polled[2].contact.disambiguation_hint, "技术研发中心");

      assert.equal(polled[3].direction, "inbound");
      assert.equal(polled[3].msg_type, "file");
      assert.equal(polled[3].external_msg_id, "4"); // fallback to m.id when msg_fp empty

      assert.ok(
        polled.every((m) => m.contact.display_name !== "公司公告号"),
        "broadcast_channel must still be excluded for both in and out directions",
      );

      // Startup watermark strictly skips historical messages at or before pollWatermark
      const afterWatermark = await transport.pollNewMessages("2026-12-25T10:03:00Z");
      assert.equal(afterWatermark.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TC-107c & P2-5: completes WS handshake with fetch_history=false and emits BRIDGE_EXEC_ERROR on transport throw", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    const receivedAuthHeaders: string[] = [];
    let receivedHello: Record<string, unknown> | null = null;
    const receipts: BridgeDeliveryReceiptFrame[] = [];
    let resolveBoth!: () => void;
    const bothDone = new Promise<void>((resolve) => {
      resolveBoth = resolve;
    });

    wss.on("connection", (socket, req) => {
      if (typeof req.headers.authorization === "string") {
        receivedAuthHeaders.push(req.headers.authorization);
      }

      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (frame.type === "bridge.hello") {
          receivedHello = frame;
          socket.send(JSON.stringify({ type: "server.ack", ref_id: "bridge.hello", ok: true }));
          socket.send(
            JSON.stringify({
              type: "message.send",
              command_id: "cmd_ws_ok",
              idempotency_key: "act_ws_ok",
              target: { external_id: "wc_li", display_name: "李同学", disambiguation_hint: "测试组" },
              text: "联调通过了",
              mode: "human_approved",
            } satisfies ServerMessageSendFrame),
          );
          socket.send(
            JSON.stringify({
              type: "message.send",
              command_id: "cmd_ws_throw",
              idempotency_key: "act_ws_throw",
              target: { external_id: "wc_err", display_name: "触发异常", disambiguation_hint: "" },
              text: "boom",
              mode: "human_approved",
            } satisfies ServerMessageSendFrame),
          );
        } else if (frame.type === "delivery.receipt") {
          receipts.push(frame as unknown as BridgeDeliveryReceiptFrame);
          if (receipts.length === 2) {
            resolveBoth();
          }
        }
      });
    });

    const throwingTransport: WeComTransport = {
      async findMatchingContacts(displayName) {
        if (displayName === "触发异常") {
          throw new Error("Simulated AX crash");
        }
        return [{ externalId: "wc_li", displayName: "李同学", disambiguationHint: "测试组" }];
      },
      async sendText() {
        return { ok: true, externalSentId: "wc_sent_1", errorCode: null, errorMessage: null };
      },
    };

    const bridge = new WeComLocalBridge({
      serverUrl: `ws://127.0.0.1:${addr.port}/ws/bridge/wecom-local`,
      bridgeToken: "ws-test-token",
      heartbeatIntervalMs: 60_000,
      transport: throwingTransport,
    });

    try {
      await bridge.connect();
      await bothDone;

      assert.equal(receivedAuthHeaders[0], "Bearer ws-test-token");
      assert.ok(receivedHello);
      assert.equal(
        ((receivedHello as Record<string, unknown>).capabilities as Record<string, unknown>)
          .fetch_history,
        false,
      );

      const okReceipt = receipts.find((r) => r.command_id === "cmd_ws_ok")!;
      assert.equal(okReceipt.ok, true);

      const errReceipt = receipts.find((r) => r.command_id === "cmd_ws_throw")!;
      assert.equal(errReceipt.ok, false);
      assert.equal(errReceipt.error_code, "BRIDGE_EXEC_ERROR");
      assert.ok(errReceipt.error_message?.includes("Simulated AX crash"));
    } finally {
      await bridge.disconnect();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("Filters real-world WeCom OA/system/notification bots and infers group chat_type on *群 names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wecom-oa-filter-test-"));
    const dbPath = join(dir, "archive.db");

    try {
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE chats (
          chat_name TEXT PRIMARY KEY,
          subtitle TEXT,
          is_group INTEGER DEFAULT 0,
          category TEXT DEFAULT 'colleague_or_group'
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_name TEXT NOT NULL,
          direction TEXT NOT NULL,
          sender TEXT,
          msg_type TEXT,
          text TEXT,
          msg_time TEXT,
          msg_epoch INTEGER,
          msg_fp TEXT,
          captured_at TEXT NOT NULL
        );
      `);

      const insChat = db.prepare(
        "INSERT INTO chats (chat_name, subtitle, is_group, category) VALUES (?, ?, ?, ?)",
      );
      insChat.run("公司OA", "", 0, "colleague_or_group");
      insChat.run("行政OA", "", 0, "colleague_or_group");
      insChat.run("考勤消息推送", "", 0, "colleague_or_group");
      insChat.run("门户消息推送", "", 0, "colleague_or_group");
      insChat.run("文件传输助手", "", 0, "colleague_or_group");
      insChat.run("公告", "", 0, "colleague_or_group");
      insChat.run("智能助手：总结未读消息", "", 0, "colleague_or_group");
      insChat.run("自定义忽略频道", "", 0, "colleague_or_group");
      insChat.run("张敏", "算法组", 0, "colleague_or_group");
      insChat.run("项目研发交流群", "", 0, "colleague_or_group"); // is_group=0 in archive, ends with 群

      const insMsg = db.prepare(`
        INSERT INTO messages (chat_name, direction, sender, msg_type, text, msg_time, msg_epoch, msg_fp, captured_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insMsg.run("公司OA", "in", "公司OA", "card_or_file", "账号安全通知", "08:23", 1735120801, "oa_1", "2026-12-26T08:23:01Z");
      insMsg.run("行政OA", "in", "行政OA", "card_or_file", "系统公告", "08:23", 1735120802, "oa_2", "2026-12-26T08:23:02Z");
      insMsg.run("考勤消息推送", "in", "考勤消息推送", "text", "打卡提醒", "08:23", 1735120803, "oa_3", "2026-12-26T08:23:03Z");
      insMsg.run("门户消息推送", "in", "门户消息推送", "text", "新闻推送", "08:23", 1735120804, "oa_4", "2026-12-26T08:23:04Z");
      insMsg.run("文件传输助手", "in", "文件传输助手", "text", "自发备忘", "08:23", 1735120805, "oa_5", "2026-12-26T08:23:05Z");
      insMsg.run("公告", "in", "公告", "text", "全员通知", "08:23", 1735120806, "oa_6", "2026-12-26T08:23:06Z");
      insMsg.run("智能助手：总结未读消息", "in", "智能助手", "text", "今日摘要", "08:23", 1735120807, "oa_7", "2026-12-26T08:23:07Z");
      insMsg.run("自定义忽略频道", "in", "bot", "text", "忽略消息", "08:23", 1735120808, "oa_8", "2026-12-26T08:23:08Z");
      insMsg.run("张敏", "in", "张敏", "text", "在吗，测一下链接", "08:24", 1735120860, "hum_1", "2026-12-26T08:24:00Z");
      insMsg.run("项目研发交流群", "in", "群友A", "text", "中午吃啥", "08:24", 1735120865, "grp_1", "2026-12-26T08:24:05Z");
      db.close();

      const transport = new LocalCliWeComTransport({
        archiveDbPath: dbPath,
        dryRun: true,
        ignoreChats: ["自定义忽略频道"],
      });
      assert.equal(transport.isDryRun, true);

      const polled = await transport.pollNewMessages("2026-12-26T08:00:00Z");
      assert.equal(polled.length, 2);
      assert.equal(polled[0].contact.display_name, "张敏");
      assert.equal(polled[0].chat_type, "direct");
      assert.equal(polled[1].contact.display_name, "项目研发交流群");
      assert.equal(polled[1].chat_type, "group");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prepareWeComAutoSendText prevents double disclosure prefix when local wecom CLI has its own auto_reply_prefix", () => {
    // Different EchoRelay prefix + local CLI prefix in auto_whitelist -> strip EchoRelay prefix so CLI prepends once
    assert.equal(
      prepareWeComAutoSendText("【AI助手代回】 收到，马上看。", "auto_whitelist", "【助理代回】"),
      "收到，马上看。",
    );
    // Identical prefix -> preserved as-is so CLI sees startsWith(prefix) and won't duplicate
    assert.equal(
      prepareWeComAutoSendText("【助理代回】 收到，马上看。", "auto_whitelist", "【助理代回】"),
      "【助理代回】 收到，马上看。",
    );
    // human_approved (--direct) never triggers CLI auto prefix -> preserve EchoRelay prefix verbatim
    assert.equal(
      prepareWeComAutoSendText("【AI助手代回】 收到，马上看。", "human_approved", "【助理代回】"),
      "【AI助手代回】 收到，马上看。",
    );
  });

  it("extractLivePollCandidateNames picks changed/unread real chats while filtering OA/broadcast noise", () => {
    const picked = extractLivePollCandidateNames(
      {
        changed_colleague_chats: [
          { name: "公司OA", category: "colleague_or_group", is_new_since_last_poll: true },
          { name: "张敏", category: "colleague_or_group", is_new_since_last_poll: true },
        ],
        actionable_unread: [
          { name: "考勤消息推送", category: "colleague_or_group", is_new_since_last_poll: true },
          { name: "林工", category: "colleague_or_group", is_new_since_last_poll: true },
          { name: "已看过的旧未读", category: "colleague_or_group", is_new_since_last_poll: false },
          { name: "张敏", category: "colleague_or_group", is_new_since_last_poll: true },
        ],
      },
      [],
      5,
    );
    assert.deepEqual(picked, ["张敏", "林工"]);
  });

  it("resolveWeComMessageTimestamp uses captured_at for live messages under coarse HH:MM headers and preserves msg_epoch for old history", () => {
    assert.equal(
      resolveWeComMessageTimestamp(1798362000, "2026-12-27T09:07:26.558Z"),
      "2026-12-27T09:07:26.558Z",
    );
    assert.equal(
      resolveWeComMessageTimestamp(1797777240, "2026-12-21T07:55:11.166Z"),
      new Date(1797777240 * 1000).toISOString(),
    );
  });
});
