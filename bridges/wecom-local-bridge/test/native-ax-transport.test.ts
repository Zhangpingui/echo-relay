import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NativeAxWeComTransport,
  type AxCommandRunner,
  type WeComAxChatItem,
  type WeComAxMessageItem,
} from "../src/native-ax-transport.js";

describe("NativeAxWeComTransport (Open-Source Built-in macOS AX Engine)", () => {
  it("baselines existing chats on first poll without flooding, then emits only new human messages while filtering OA chats", async () => {
    let pollRound = 0;
    let chatsState: WeComAxChatItem[] = [
      { name: "公司OA", subtitle: "", preview: "打卡提醒", unread_count: 2 },
      { name: "张敏", subtitle: "算法组", preview: "昨天那份文档看到了", unread_count: 0 },
      { name: "项目研发群", subtitle: "", preview: "早安", unread_count: 0 },
    ];
    const messagesByChat: Record<string, WeComAxMessageItem[]> = {
      张敏: [
        { direction: "inbound", sender: "张敏", text: "昨天那份文档看到了", msg_type: "text", time_text: "09:00" },
      ],
      项目研发群: [
        { direction: "inbound", sender: "林工", text: "早安", msg_type: "text", time_text: "09:01" },
      ],
    };

    const runner: AxCommandRunner = async (args) => {
      if (args[0] === "chats") {
        pollRound += 1;
        return { ok: true, count: chatsState.length, chats: chatsState };
      }
      if (args[0] === "read") {
        const chatName = args[1];
        return {
          ok: true,
          chat_name: chatName,
          messages: messagesByChat[chatName] ?? [],
        };
      }
      return { ok: false, error_code: "UNEXPECTED" };
    };

    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: true,
      execRunner: runner,
    });

    try {
      // Poll 1: baseline snapshot only -> 0 emitted frames (no historical spam)
      const first = await transport.pollNewMessages();
      assert.equal(first.length, 0);
      assert.equal(pollRound, 1);

      // Poll 2: 张敏 sends a new text message + 项目研发群 gets an image + 公司OA gets unread
      chatsState = [
        { name: "公司OA", subtitle: "", preview: "新公告", unread_count: 3 },
        { name: "张敏", subtitle: "算法组", preview: "接口文档链接发我一下", unread_count: 1 },
        { name: "项目研发群", subtitle: "", preview: "[图片]", unread_count: 1 },
      ];
      messagesByChat["张敏"].push({
        direction: "inbound",
        sender: "张敏",
        text: "接口文档链接发我一下",
        msg_type: "text",
        time_text: "09:12",
      });
      messagesByChat["项目研发群"].push({
        direction: "inbound",
        sender: "林工",
        text: "[图片]",
        msg_type: "image",
        time_text: "09:13",
      });

      const second = await transport.pollNewMessages();
      assert.equal(second.length, 2);

      const dmFrame = second.find((f) => f.contact.display_name === "张敏")!;
      assert.ok(dmFrame);
      assert.equal(dmFrame.direction, "inbound");
      assert.equal(dmFrame.chat_type, "direct");
      assert.equal(dmFrame.contact.disambiguation_hint, "算法组");
      assert.equal(dmFrame.content, "接口文档链接发我一下");
      assert.equal(dmFrame.msg_type, "text");

      const grpFrame = second.find((f) => f.contact.display_name === "项目研发群")!;
      assert.ok(grpFrame);
      assert.equal(grpFrame.chat_type, "group");
      assert.equal(grpFrame.msg_type, "image");
      assert.equal(grpFrame.content, "", "Non-text image must map to empty content for L3 PolicyGate");

      // Poll 3: nothing changed -> 0 duplicates emitted
      const third = await transport.pollNewMessages();
      assert.equal(third.length, 0);
    } finally {
      transport.close();
    }
  });

  it("findMatchingContacts surfaces duplicate display names and sendText enforces dry-run and propagates AMBIGUOUS_TARGET", async () => {
    const calls: string[][] = [];
    const runner: AxCommandRunner = async (args) => {
      calls.push(args);
      if (args[0] === "chats") {
        return {
          ok: true,
          chats: [
            { name: "张伟", subtitle: "研发一部" },
            { name: "张伟", subtitle: "市场部" },
          ],
        };
      }
      if (args[0] === "send" && args[1] === "张伟" && !args.includes("--subtitle")) {
        return {
          ok: false,
          error_code: "AMBIGUOUS_TARGET",
          error_message: "存在多个同名联系人",
        };
      }
      if (args[0] === "send" && args[1] === "张伟" && args.includes("--subtitle")) {
        return {
          ok: true,
          dry_run: args.includes("--dry-run"),
          external_sent_id: "wecom_ax_dryrun_test123",
        };
      }
      return { ok: false, error_code: "UNKNOWN" };
    };

    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: true,
      execRunner: runner,
    });

    try {
      const candidates = await transport.findMatchingContacts("张伟", "");
      assert.equal(candidates.length, 2);

      const blocked = await transport.sendText(
        { externalId: "张伟", displayName: "张伟", disambiguationHint: "" },
        "你好",
        "human_approved",
      );
      assert.equal(blocked.ok, false);
      assert.equal(blocked.errorCode, "AMBIGUOUS_TARGET");

      const okDry = await transport.sendText(
        { externalId: "张伟", displayName: "张伟", disambiguationHint: "研发一部" },
        "收到，我核对一下",
        "human_approved",
      );
      assert.equal(okDry.ok, true);
      assert.equal(okDry.externalSentId, "wecom_ax_dryrun_test123");
      assert.ok(
        calls.some((c) => c[0] === "send" && c.includes("--subtitle") && c.includes("--dry-run")),
      );
    } finally {
      transport.close();
    }
  });

  it("serializes concurrent pollNewMessages and sendText via axLock so WeCom UI is never raced", async () => {
    const timeline: string[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;

    const runner: AxCommandRunner = async (args) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      timeline.push(`start:${args[0]}`);
      await new Promise((r) => setTimeout(r, 25));
      timeline.push(`end:${args[0]}`);
      inFlight -= 1;

      if (args[0] === "chats") {
        return {
          ok: true,
          chats: [{ name: "陈工", subtitle: "", preview: "在吗", unread_count: 1 }],
        };
      }
      if (args[0] === "read") {
        return { ok: true, chat_name: "陈工", messages: [] };
      }
      if (args[0] === "send") {
        return { ok: true, dry_run: true, external_sent_id: "wecom_ax_dryrun_mutex" };
      }
      return { ok: false, error_code: "UNKNOWN" };
    };

    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: true,
      execRunner: runner,
    });

    try {
      const [pollRes, sendRes] = await Promise.all([
        transport.pollNewMessages(),
        transport.sendText(
          { externalId: "陈工", displayName: "陈工", disambiguationHint: "" },
          "收到，马上看",
          "human_approved",
        ),
      ]);
      assert.equal(pollRes.length, 0);
      assert.equal(sendRes.ok, true);
      assert.equal(maxConcurrent, 1, "AX subprocess calls must never overlap");
      // poll's chats + read must finish completely before send starts
      assert.deepEqual(timeline, [
        "start:chats",
        "end:chats",
        "start:read",
        "end:read",
        "start:send",
        "end:send",
      ]);
    } finally {
      transport.close();
    }
  });
});
