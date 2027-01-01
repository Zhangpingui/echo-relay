import { isLikelyWeComGroupName } from "@echo-relay/shared";
import { nameKey } from "./ax-state.js";
import type { AxCommandRunner, WeComAxChatItem, WeComAxMessageItem } from "./native-ax-transport.js";

/** There is deliberately no free-form command or send capability on this API. */
export type Observation =
  | { op: "status" | "window-state" }
  | { op: "chats"; limit?: number; unreadOnly?: boolean }
  | { op: "read"; target: string; limit?: number }
  | { op: "check"; target: string; subtitle?: string; isGroup?: boolean };

type Result = Record<string, unknown>;

export function isObservation(value: unknown): value is Observation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Result;
  const exact = (...keys: string[]) => Object.keys(item).every((k) => k === "op" || keys.includes(k));
  const label = (v: unknown) =>
    typeof v === "string" &&
    v.length <= 512 &&
    v.trim() === v &&
    !v.startsWith("--") &&
    !/[\x00-\x1f]/.test(v);
  const target = !!item.target && label(item.target);
  const limit =
    item.limit === undefined ||
    (typeof item.limit === "number" && Number.isInteger(item.limit) && item.limit >= 1 && item.limit <= 200);
  switch (item.op) {
    case "status":
    case "window-state":
      return exact();
    case "chats":
      return (
        exact("limit", "unreadOnly") &&
        limit &&
        (item.unreadOnly === undefined || typeof item.unreadOnly === "boolean")
      );
    case "read":
      return exact("target", "limit") && target && limit;
    case "check":
      return (
        exact("target", "subtitle", "isGroup") &&
        target &&
        (item.subtitle === undefined || label(item.subtitle)) &&
        (item.isGroup === undefined || typeof item.isGroup === "boolean")
      );
    default:
      return false;
  }
}

export const rejected = (error_code: string) => ({
  ok: false,
  error_code,
  error: "企微本机桥未执行操作 (" + error_code + ")",
});

export function visibleRows(res: Result): { context: string; rows: WeComAxChatItem[] } | null {
  if (
    res.ok !== true ||
    typeof res.context_id !== "string" ||
    !res.context_id.trim() ||
    !Array.isArray(res.chats) ||
    !res.chats.every(
      (row) =>
        typeof row?.name === "string" &&
        row.name.trim() &&
        (row.subtitle === undefined || typeof row.subtitle === "string") &&
        (row.preview === undefined || typeof row.preview === "string") &&
        (row.selected === undefined || typeof row.selected === "boolean") &&
        (row.has_unread_dot === undefined || typeof row.has_unread_dot === "boolean") &&
        (row.time_text === undefined || typeof row.time_text === "string") &&
        Number.isSafeInteger(row.unread_count ?? 0) &&
        (row.unread_count ?? 0) >= 0,
    )
  )
    return null;
  return { context: res.context_id, rows: res.chats };
}

export function verifiedMessages(
  res: Result,
  target: { context: string; name: string; hint: string },
  limit: number,
): WeComAxMessageItem[] | null {
  const messages = res.messages;
  if (
    res.ok !== true ||
    res.verified !== true ||
    res.at_bottom !== true ||
    res.context_id !== target.context ||
    res.chat_name !== target.name ||
    res.active_header !== target.name ||
    res.subtitle !== target.hint ||
    typeof res.tail_token !== "string" ||
    (res.partial_window !== undefined && typeof res.partial_window !== "boolean") ||
    (res.partial_window === true && res.tail_token !== "") ||
    !Array.isArray(messages) ||
    (res.recent_window !== undefined && typeof res.recent_window !== "boolean") ||
    (res.recent_tail_token !== undefined && (
      res.recent_window !== false || res.partial_window !== false || messages.length < 3 ||
      !res.tail_token || typeof res.recent_tail_token !== "string" || !/^[a-f0-9]{64}$/.test(res.recent_tail_token)
    )) ||
    (res.recent_window === true && (res.partial_window === true || messages.length !== 3 ||
      !["image", "text"].includes(messages[0]?.msg_type) || messages.slice(1).some((m) => m?.msg_type !== "text"))) ||
    !messages.length ||
    messages.length > limit ||
    !messages.every(
      (m) =>
        (m?.direction === "inbound" || m?.direction === "outbound") &&
        typeof m.text === "string" &&
        m.text.trim().length > 0 &&
        (m.sender === undefined || typeof m.sender === "string") &&
        (m.msg_type === undefined || typeof m.msg_type === "string") &&
        (m.time_text === undefined || typeof m.time_text === "string"),
    )
  )
    return null;
  return messages;
}

/** Runs inside the transport transaction. Never updates reply eligibility or the inbound cursor. */
export async function observeWindow(
  request: Observation,
  run: AxCommandRunner,
  dryRun: boolean,
  current: () => boolean,
): Promise<Result> {
  if (!isObservation(request)) return rejected("INVALID_REQUEST");
  if (!current()) return rejected("AX_EXPIRED");
  if (request.op === "status" || request.op === "window-state") {
    const s = await run(["status"], 10000);
    if (!current() || s.ok !== true) return rejected("AX_UNAVAILABLE");
    const state = {
      ok: true,
      running: s.running === true,
      window_open: s.window_found === true,
      window_minimized: s.window_minimized === true,
      is_active: s.is_active === true,
      is_hidden: s.is_hidden === true,
    };
    if (request.op === "window-state") return state;
    const title = typeof s.active_chat === "string" ? s.active_chat : "";
    return {
      ...state,
      ax_trusted: s.ax_trusted === true,
      pid: Number(s.pid) || 0,
      loaded_chat_rows: Number(s.chat_rows_loaded) || 0,
      total_unread_badge: Number(s.unread_total) || 0,
      active_chat: { title, subtitle: "", is_group: isLikelyWeComGroupName(title) },
    };
  }
  const view = visibleRows(await run(["chats", "--limit", "200"], 10000));
  if (!view || !current()) return rejected("AX_SIDEBAR_UNAVAILABLE");
  const { context, rows } = view;
  if (request.op === "chats") {
    const selected = rows.filter((c) => c.selected);
    const chats = rows
      .map((c, row_index) => ({
        row_index,
        name: c.name,
        subtitle: c.subtitle ?? "",
        time: c.time_text ?? "",
        preview: c.preview ?? "",
        unread_count: c.unread_count ?? 0,
        has_unread_dot: !!c.has_unread_dot,
        selected: !!c.selected,
      }))
      .filter((c) => !request.unreadOnly || c.unread_count || c.has_unread_dot)
      .slice(0, request.limit ?? 60);
    return {
      ok: true,
      scope: "visible",
      total_unread_badge: rows.reduce((sum, c) => sum + (c.unread_count ?? 0), 0),
      active_chat: selected.length === 1 ? selected[0].name : "",
      count: chats.length,
      chats,
    };
  }
  if (!("target" in request)) return rejected("INVALID_REQUEST");
  const matches = rows.filter((c) => nameKey(c.name) === nameKey(request.target));
  if (matches.length !== 1 || matches[0].name !== request.target) return rejected("AMBIGUOUS_TARGET");
  const row = matches[0],
    name = row.name,
    hint = row.subtitle ?? "";
  const group = isLikelyWeComGroupName(name);
  if (request.op === "check") {
    if (
      (request.subtitle !== undefined && request.subtitle !== hint) ||
      (request.isGroup !== undefined && request.isGroup !== group)
    )
      return rejected("AX_RECHECK_FAILED");
    return { ok: true, dry_run: true, sent: false, target: name, scope: "visible" };
  }
  if (!row.selected && (dryRun || row.has_unread_dot || row.unread_count)) return rejected("AX_CURRENT_ONLY");
  const limit = request.limit ?? 20;
  const args = [
    "read-verified",
    name,
    "--subtitle",
    hint,
    "--context-id",
    context,
    "--limit",
    String(limit),
    "--archive",
    "--recent-window",
    row.selected ? "--current-only" : "--restore",
  ];
  const value = await run(args, 15000);
  const items = verifiedMessages(value, { context, name, hint }, limit);
  if (!items || !current()) return rejected("AX_OBSERVATION_INCOMPLETE");
  const messages = items.map((m) => ({
    direction: m.direction === "inbound" ? "in" : "out",
    sender: m.direction === "inbound" ? m.sender || name : "我",
    text: m.text,
    type: m.msg_type ?? "unknown",
    time_context: m.time_text ?? "",
  }));
  return {
    ok: true,
    scope: "visible",
    target_requested: name,
    chat_title: name,
    partial_window: value.partial_window === true,
    chat_subtitle: hint,
    is_group: group,
    switched_chat: !row.selected,
    unread_before_read: row.unread_count ?? 0,
    scroll_pages_captured: 0,
    total_loaded_messages: messages.length,
    returned_messages: messages.length,
    messages,
  };
}
