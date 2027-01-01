import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

const swift = readFileSync(new URL("../native/wecom-ax.swift", import.meta.url), "utf8");
const rust = readFileSync(new URL("../native/wecom-uia/src/uia.rs", import.meta.url), "utf8");

function section(source: string, from: string, to: string) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert(start >= 0 && end > start, `Missing native guard boundary ${from} / ${to}`);
  return source.slice(start, end);
}

// Protocol/geometry fixtures run in the native suites. These checks also run on
// Linux, where falsely routing watch through the ordinary parsers would go unseen.
it("the minimized watch cannot read a full row label, preview, message, or draft", () => {
  const ax = section(swift, "func watchSidebarRows(", "func watchComposer(");
  const uia = section(rust, "fn watch_sidebar_rows(", "fn parse_chat_rows(");
  assert.match(ax, /watchHeaderFrame\(box, row: frame\)[\s\S]*axString\(node,/);
  assert.match(uia, /watch_header_frame\(b, frame\)[\s\S]*name_of\(node\)/);
  assert.doesNotMatch(
    ax,
    /axString\(row,|kAXDescriptionAttribute|collectTextNodes|parseChatRows|parseMessages/,
  );
  assert.doesNotMatch(uia, /name_of\(&?row\)|value_of\(|CurrentValue\(|collect_text_nodes|parse_messages/);
  const axBranch = section(swift, "if isMinimizedWatch(", "guard let context = contextID(app, win)");
  const uiaBranch = section(rust, "if is_minimized_watch(", "let Ok(root_el) = root");
  assert.match(axBranch, /writeJSON\(minimizedWatchSnapshot\(/);
  assert.match(uiaBranch, /return \(minimized_watch_snapshot\(/);
  assert.doesNotMatch(
    [ax, axBranch, uia, uiaBranch].join("\n"),
    /AXUIElementPerformAction|AXUIElementSetAttributeValue|\.activate\(|\.Invoke\(|\.Select\(|\.SetValue\(|\.Scroll\(|parseChatRows|parse_chat_rows|[Cc]omposer|[Mm]essageList|message_list|tail_token|"context_id"/,
  );
});

it("write and verified-read contexts still reject minimized windows and share only the epoch digest", () => {
  assert.match(
    section(swift, "func contextID(", "func parentConnected("),
    /guard !window.minimized[\s\S]*return probeContextID\(app, window\)/,
  );
  assert.match(
    section(rust, "fn compute_context_id(", "fn probe_context_id("),
    /if win.minimized[\s\S]*return None[\s\S]*probe_context_id\(win\)/,
  );
  assert.match(
    swift,
    /case "read-verified", "send-verified":[\s\S]*let context = contextID\(app, win\), context == flagValue\("--context-id"\)/,
  );
  assert.match(
    rust,
    /"read-verified" \| "send-verified" =>[\s\S]*compute_context_id\(&win\)[\s\S]*flag_value\(args, "--context-id"\)/,
  );
});

it("discard a watch snapshot if the process, window, or minimized state changed during sampling", () => {
  assert.match(swift, /watchWindowUnchanged\(app, win, probe\)/);
  assert.match(swift, /watchWindowUnchanged\(app, win, context\)/);
  assert.match(rust, /watch_window_unchanged\(&win, &probe\)/);
  assert.match(rust, /watch_window_unchanged\(&win, &context\)/);
});

it("AX composer diagnostics cannot inspect a draft, expand a menu, switch chats, or mutate controls", () => {
  const metadata = section(swift, "func inspectControls(", "func inspectTree(");
  assert.doesNotMatch(
    metadata,
    /ax(String|CopyValue)\([^,]+, kAXValueAttribute|AXUIElementPerformAction|AXUIElementSetAttributeValue|parseMessages|parseChatRows|inspectTree\(/,
  );
  assert.match(metadata, /kAXConfirmAction/);
  assert.match(metadata, /kAXPressAction/);
  assert.match(metadata, /kAXMenuItemCmdModifiersAttribute/);
});

it("the latest-row layout inspection reads roles and rectangles without contents", () => {
  const layout = section(swift, "func inspectMessageLayout(", "func inspectControls(");
  assert.match(layout, /visible\.suffix\(6\)/);
  assert.doesNotMatch(
    layout,
    /axString\(|collectTextNodes|kAXValueAttribute|kAXTitleAttribute|kAXDescriptionAttribute|parseMessages|parseChatRows|AXUIElementPerformAction|AXUIElementSetAttributeValue/,
  );
});

it("read-passive is isolated from the metadata watch and every interactive/read-write control", () => {
  const passive = section(swift, "func readPassive(", "func parentConnected(");
  const command = section(swift, 'case "read-passive":', 'case "read-verified", "send-verified":');
  const safe = readFileSync(new URL("../native/AxSafety.swift", import.meta.url), "utf8");
  const verification = section(safe, "struct PassiveReadRequest", "struct AxObservation");
  assert.match(passive, /guard win\.minimized[\s\S]*probeContextID\(app, win\) == target.context/);
  assert.match(passive, /try confirmCurrent\(\)[\s\S]*parseMessages\([\s\S]*try confirmCurrent\(\)/);
  assert.match(passive, /staticOnly: true/);
  assert.match(verification, /try checked\(\)[\s\S]*pause\(\)[\s\S]*try checked\(\)/);
  assert.doesNotMatch(
    [passive, command, verification].join("\n"),
    /LiveControls\(|guardedRead\(|guardedSend\(|VerifiedReturn\(|AXUIElementPerformAction|AXUIElementSetAttributeValue|\.activate\(|findComposerTextArea|watchComposer\(|\.select\(|\.press\(|\.token\b|tail_token|"context_id"/,
  );
});

it("UIA passive reads recheck the same minimized window, static header and selection before and after each sample", () => {
  const passive = section(rust, "fn read_passive(", "struct LiveControls");
  const command = section(rust, 'if cmd == "read-passive" {', "if is_minimized_watch(");
  const safe = readFileSync(new URL("../native/wecom-uia/src/safety.rs", import.meta.url), "utf8");
  const verification = section(safe, "impl PassiveReadRequest", "pub struct AxObservation");
  assert.match(passive, /check_window\(win\.minimized, probe_context_id\(win\)/);
  assert.match(passive, /confirm_current\(\)\?[\s\S]*parse_messages\([\s\S]*confirm_current\(\)\?/);
  assert.match(passive, /watch_window_unchanged\(win,/);
  assert.match(passive, /read_chat_header\(uia, root, frame, Some\(&list\), true\)/);
  assert.match(verification, /checked\(\)\?[\s\S]*pause\(\)[\s\S]*checked\(\)\?/);
  assert.doesNotMatch(
    [passive, command, verification].join("\n"),
    /LiveControls|guarded_read\(|guarded_send\(|\.Invoke\(|\.Select\(|\.SetValue\(|\.Scroll\(|find_composer\(|watch_composer\(|\.select\(|\.press\(|tail_token|"context_id"/,
  );
});

it("Windows forwards current-only to the guarded read before dispatch", () => {
  const safe = readFileSync(new URL("../native/wecom-uia/src/safety.rs", import.meta.url), "utf8");
  assert.match(
    section(rust, "let res = guarded_send(", 'if res.state == "local_visible"'),
    /has_flag\(args, "--current-only"\)/,
  );
  assert.match(
    section(safe, "pub fn guarded_send(", "#[cfg(test)]"),
    /guarded_read\(ui, target, current_only, false\)/,
  );
});

it("a UIA provider error or unexplained clock sibling cannot silently join two parts of a strict window", () => {
  const labels = section(rust, "fn collect_text_nodes(", "fn parse_unread_badge(");
  const divider = section(rust, "fn single_static_clock(", "fn parse_messages(");
  const parse = section(rust, "fn parse_messages(", "fn read_passive(");
  assert.match(labels, /checked_children\(uia, root\)\?/);
  assert.match(divider, /checked_children\(uia, &node\)/);
  assert.match(divider, /UIA_TextControlTypeId/);
  assert.match(parse, /collect_text_nodes\(uia, row, 0, 9, &mut nodes, recent_window\)\?/);
  assert.match(parse, /recent_window && \(!clock_only \|\| !single_static_clock\(uia, row\)\)/);
  assert.match(parse, /recent_window && !checked_children\(uia, row\)\?\.is_empty\(\)/);
});

it("macOS uses only the explicitly selected dispatch method and rechecks the exact same field and tail", () => {
  const live = section(swift, "final class LiveControls:", "// MARK: - Privacy-Safe");
  assert.match(live, /if returnIntent != nil/);
  assert.match(live, /CFEqual\(verifiedReturn\.composer, field\)/);
  assert.match(live, /selected\(\) == intent\.target[\s\S]*matching\(token: intent\.token\)/);
  assert.match(swift, /args\.suffix\(2\).*--recent-window.*--verified-return/);
  assert.match(swift, /if sending[\s\S]*controls\.returnIntent = \(target, expected\)/);
  const dispatch = readFileSync(new URL("../native/VerifiedReturn.swift", import.meta.url), "utf8");
  assert.equal(dispatch.match(/\.postToPid\(pid\)/g)?.length, 2);
  assert.doesNotMatch(
    dispatch,
    /\.post\(|\.activate\(|NSPasteboard|kAXRaiseAction|setKeyWindow|CGWarpMouseCursorPosition/,
  );
});
