import {
  type AxCommandRunner,
  type WeComAxChatItem,
  type WeComAxMessageItem,
} from "../src/native-ax-transport.js";

export const chat = (name = "小甲", unread = 0, selected = false, subtitle = "一组"): WeComAxChatItem => ({
  name,
  subtitle,
  selected,
  unread_count: unread,
  preview: unread ? "新" : "旧",
});

export const bubble = (text: string, direction = "inbound"): WeComAxMessageItem => ({
  text,
  direction,
  msg_type: "text",
});

/** The only production boundary substituted in the loopback tests. No AX APIs. */
export class SyntheticAx {
  context = "fixture-process-A";
  chats = [chat()];
  messages = [bubble("旧")];
  calls: string[][] = [];
  writes: string[] = [];
  readPatch: (name: string) => Record<string, unknown> = () => ({});
  beforeScan?: () => Promise<void>;
  beforeWrite?: () => Record<string, unknown> | undefined;
  onSend: () => Promise<Record<string, unknown>> = async () => ({
    ok: true,
    delivery_state: "local_visible",
    external_sent_id: "local-receipt",
  });

  runner: AxCommandRunner = async (args, _timeout, input) => {
    this.calls.push(args);
    const name = args[1];
    if (args[0] === "chats") {
      await this.beforeScan?.();
      return { ok: true, context_id: this.context, chats: structuredClone(this.chats) };
    }
    if (args[0] === "read-verified" || args[0] === "read") {
      const row = this.chats.find((x) => x.name === name);
      return {
        ok: true,
        verified: true,
        context_id: this.context,
        at_bottom: true,
        chat_name: name,
        active_header: name,
        subtitle: row?.subtitle ?? "",
        messages: structuredClone(this.messages),
        tail_token: "private-tail-secret",
        ...this.readPatch(name),
      };
    }
    if (args[0] === "send-verified" || args[0] === "send") {
      const refusal = this.beforeWrite?.();
      if (refusal) return refusal;
      this.writes.push(input?.text ?? "legacy");
      return this.onSend();
    }
    throw new Error("unexpected command");
  };

  arrive(text = "新", direction = "inbound") {
    this.messages.push(bubble(text, direction));
    this.chats[0].preview = text;
    if (direction === "inbound" && !this.chats[0].selected) {
      this.chats[0].unread_count = (this.chats[0].unread_count ?? 0) + 1;
    }
  }
}
