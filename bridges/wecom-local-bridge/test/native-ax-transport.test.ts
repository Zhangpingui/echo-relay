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
        {
          direction: "inbound",
          sender: "张敏",
          text: "昨天那份文档看到了",
          msg_type: "text",
          time_text: "09:00",
        },
      ],
      项目研发群: [
        { direction: "inbound", sender: "林工", text: "早安", msg_type: "text", time_text: "09:01" },
      ],
    };

    const runner: AxCommandRunner = async (args) => {
      if (args[0] === "chats") {
        pollRound += 1;
        return { ok: true, context_id: "process", count: chatsState.length, chats: chatsState };
      }
      if (args[0] === "read-verified") {
        const chatName = args[1];
        return {
          ok: true,
          chat_name: chatName,
          active_header: chatName,
          at_bottom: true,
          verified: true,
          context_id: "process",
          subtitle: chatsState.find((r) => r.name === chatName)!.subtitle,
          tail_token: "test",
          messages: messagesByChat[chatName] ?? [],
        };
      }
      return { ok: false, error_code: "UNEXPECTED" };
    };

    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: false, // Only a synthetic runner can receive these live-read requests.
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

  it("surfaces duplicate names without granting either a name-only dry-run receipt", async () => {
    const calls: string[][] = [];
    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: true,
      execRunner: async (args) => {
        calls.push(args);
        return {
          ok: true,
          context_id: "process",
          chats: [
            { name: "张伟", subtitle: "研发一部" },
            { name: "张伟", subtitle: "市场部" },
          ],
        };
      },
    });
    try {
      const candidates = await transport.findMatchingContacts("张伟", "");
      assert.equal(candidates.length, 2);
      for (const hint of ["", "研发一部"]) {
        const blocked = await transport.sendText(
          { externalId: "张伟", displayName: "张伟", disambiguationHint: hint },
          "收到，我核对一下",
          "human_approved",
        );
        assert.equal(blocked.ok, false);
        assert.equal(blocked.errorCode, "AX_GUARD_REQUIRED");
        assert.equal(blocked.externalSentId, null);
      }
      assert.deepEqual(
        calls.map((c) => c[0]),
        ["chats"],
      );
    } finally {
      transport.close();
    }
  });

  it("serializes concurrent pollNewMessages and guarded sendText via axLock", async () => {
    const timeline: string[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    let unread = 0;
    const runner: AxCommandRunner = async (args) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      timeline.push("start:" + args[0]);
      await new Promise((r) => setTimeout(r, 10));
      timeline.push("end:" + args[0]);
      inFlight -= 1;
      if (args[0] === "chats")
        return {
          ok: true,
          context_id: "process",
          chats: [{ name: "陈工", subtitle: "", preview: "在吗", unread_count: unread }],
        };
      if (args[0] === "read-verified")
        return {
          ok: true,
          context_id: "process",
          chat_name: "陈工",
          subtitle: "",
          at_bottom: true,
          verified: true,
          active_header: "陈工",
          tail_token: "fixture",
          messages: [{ direction: "inbound", text: "在吗", msg_type: "text" }],
        };
      if (args[0] === "send-verified")
        return { ok: true, delivery_state: "local_visible", external_sent_id: "mock-receipt" };
      return { ok: false };
    };
    const transport = new NativeAxWeComTransport({
      stateDbPath: ":memory:",
      dryRun: false,
      execRunner: runner,
    });
    try {
      await transport.pollNewMessages();
      unread++;
      const [frame] = await transport.pollNewMessages();
      transport.confirmInbound(frame.event_id);
      timeline.length = 0;
      const [pollRes, sendRes] = await Promise.all([
        transport.pollNewMessages(),
        transport.sendText(
          { externalId: frame.contact.external_id, displayName: "陈工", disambiguationHint: "" },
          "收到，马上看",
          "human_approved",
          {
            triggerExternalMsgId: frame.external_msg_id,
            idempotencyKey: "mutex",
            deadlineMs: Date.now() + 5000,
            isCurrent: () => true,
          },
        ),
      ]);
      assert.equal(pollRes.length, 0);
      assert.equal(sendRes.ok, true);
      assert.equal(maxConcurrent, 1, "AX subprocess calls must never overlap");
      assert.deepEqual(timeline, [
        "start:chats",
        "end:chats",
        "start:chats",
        "end:chats",
        "start:send-verified",
        "end:send-verified",
      ]);
    } finally {
      transport.close();
    }
  });

  it("never re-emits older historical rows when direction/time_text shifts above already-seen tail messages, while still emitting repeated tail phrases", async () => {
    let chatsState: WeComAxChatItem[] = [
      { name: "王敏", selected: true, subtitle: "", preview: "收到", unread_count: 1 },
    ];
    let messagesState: WeComAxMessageItem[] = [
      {
        direction: "outbound",
        sender: "Me",
        text: "等我弄好了发群里",
        msg_type: "text",
        time_text: "1:00",
      },
      { direction: "inbound", sender: "王敏", text: "好的", msg_type: "text", time_text: "1:01" },
      { direction: "outbound", sender: "Me", text: "收到", msg_type: "text", time_text: "1:02" },
    ];

    const runner: AxCommandRunner = async (args) => {
      if (args[0] === "chats") {
        return { ok: true, context_id: "process", count: chatsState.length, chats: chatsState };
      }
      if (args[0] === "read-verified") {
        return {
          ok: true,
          chat_name: "王敏",
          messages: messagesState,
          at_bottom: true,
          verified: true,
          context_id: "process",
          subtitle: "",
          active_header: "王敏",
          tail_token: "fixture",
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
      // Tick 1: baseline seed (all 3 messages seeded silently)
      assert.equal((await transport.pollNewMessages()).length, 0);

      // Tick 2: Simulate midnight relabeling ("1:00" -> "昨天 1:00") AND an older message above tail
      // shifting direction, PLUS a brand-new repeated phrase "好的" at the very bottom tail!
      chatsState = [{ name: "王敏", selected: true, subtitle: "", preview: "好的", unread_count: 1 }];
      messagesState = [
        {
          direction: "inbound",
          sender: "王敏",
          text: "等我弄好了发群里",
          msg_type: "text",
          time_text: "昨天 1:00",
        },
        { direction: "inbound", sender: "王敏", text: "好的", msg_type: "text", time_text: "昨天 1:01" },
        { direction: "outbound", sender: "Me", text: "收到", msg_type: "text", time_text: "昨天 1:02" },
        { direction: "inbound", sender: "王敏", text: "好的", msg_type: "text", time_text: "00:05" },
      ];

      const emitted = await transport.pollNewMessages();
      assert.equal(emitted.length, 1, "Only the genuinely new bottom tail message may emit");
      assert.equal(emitted[0].content, "好的");
      assert.equal(emitted[0].direction, "inbound");

      // Tick 3: Simulate viewport sliding down (oldest rows pushed off top + timestamp header changing
      // "昨天 1:01" -> "昨天 1:02" -> "") AND another repeated "好的" at the bottom tail (unread 1 -> 2)!
      chatsState = [{ name: "王敏", selected: true, subtitle: "", preview: "好的", unread_count: 2 }];
      messagesState = [
        { direction: "outbound", sender: "Me", text: "收到", msg_type: "text", time_text: "" },
        { direction: "inbound", sender: "王敏", text: "好的", msg_type: "text", time_text: "昨天 1:02" },
        { direction: "inbound", sender: "王敏", text: "好的", msg_type: "text", time_text: "00:08" },
      ];

      const emitted3 = await transport.pollNewMessages();
      assert.equal(emitted3.length, 1, "Sliding window must emit only the newly appended duplicate tail");
      assert.equal(emitted3[0].content, "好的");
      assert.notEqual(emitted3[0].external_msg_id, emitted[0].external_msg_id);
    } finally {
      transport.close();
    }
  });
});
