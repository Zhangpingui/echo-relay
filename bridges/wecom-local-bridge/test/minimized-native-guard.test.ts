import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

// Native suites exercise the decision and expiry cases. Check its position in
// each real CLI too. A fixture that starts at guarded_send skips this boundary.
const swift = readFileSync(new URL("../native/wecom-ax.swift", import.meta.url), "utf8");
const rust = readFileSync(new URL("../native/wecom-uia/src/uia.rs", import.meta.url), "utf8");

function refusal(source: string, permission: string, handler: string, next: string) {
  const start = source.indexOf(handler);
  const end = source.indexOf(next, start);
  const trusted = source.lastIndexOf(permission, start);
  assert(trusted >= 0 && start > trusted && end > start, handler);
  const branch = source.slice(start, end);
  assert.doesNotMatch(branch, /guarded[Ss_]|[Cc]hat[Ll]ist|chat_list|\.press\(|\.write\(|local_visible|tail_token/);
  assert.match(branch, /"ok":\s*false,\s*"delivery_state":\s*result\.state,\s*"error_code":\s*result\.code/);
  return branch;
}

it("AX handles a newly minimized send after permission checks and exits before command dispatch", () => {
  const ax = refusal(swift, "guard axTrusted else", "func refuseMinimizedSend(", "switch cmd {");
  assert.match(ax, /if writing && win\.minimized \{\s*refuseMinimizedSend\(win\)/);
  assert.match(ax, /AxSendResult\.minimizedRefusal\([\s\S]*probeContextID\(app, win\)/);
  assert.match(ax, /watchWindowUnchanged\(app, win, [^,]+, writing: true\)/);
  assert.match(ax, /AXIsProcessTrusted\(\)/);
  assert.match(ax, /!captureOnlyEnabled\(home\)/);
  assert.match(ax, /parentConnected\(\)/);
  assert.match(ax, /writeJSON\(/);
});

it("UIA handles a newly minimized send after UIPI checks and returns before acquiring the root", () => {
  const uia = refusal(
    rust,
    "if !accessible {",
    "let refuse_minimized_send =",
    "let root = unsafe { uia.ElementFromHandle(win.hwnd)",
  );
  assert.match(uia, /if writing && win\.minimized \{\s*return refuse_minimized_send\(&win\)/);
  assert.match(uia, /AxSendResult::minimized_refusal\([\s\S]*probe_context_id\(win\)/);
  assert.match(uia, /window_unchanged\(win, [^,]+, true\)/);
  assert.match(uia, /!capture_only_enabled\(home\)/);
  assert.match(uia, /parent_connected\(\)/);
  assert.match(uia, /\(json!\(/);
});

it("a failed pre-write lookup rechecks the original window for a minimize, never after dispatch", () => {
  const ax = swift.slice(swift.indexOf('case "read-verified", "send-verified":'));
  const uia = rust.slice(rust.indexOf("let Ok(root_el) = root else"));
  assert.match(ax, /guard let chatList = findChatListContainer\(win: win\) else \{\s*if sending,/);
  assert.match(ax, /boundWindow\(app, win, context, writing: true\), current\.minimized \{\s*refuseMinimizedSend\(current\)/);
  assert.match(rust, /let minimized_after_lookup_failure = \|\| \{\s*if !writing \{\s*return None;/);
  assert.match(rust, /bound_window\(&win, [^,]+, true\)\?;\s*current\.minimized\.then\(\|\| refuse_minimized_send\(&current\)\)/);
  assert.match(uia, /let Ok\(root_el\) = root else \{\s*return minimized_after_lookup_failure\(\)/);
  assert.match(uia, /let Some\(chat_list\) = find_chat_list_container\([^\n]+else \{\s*return minimized_after_lookup_failure\(\)/);
  assert.doesNotMatch(ax.slice(ax.indexOf("let result = guardedSend(")), /refuseMinimizedSend/);
  assert.doesNotMatch(uia.slice(uia.indexOf("let res = guarded_send(")), /minimized_after_lookup_failure|refuse_minimized_send/);
});
