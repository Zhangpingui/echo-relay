import assert from "node:assert/strict";
import { it } from "node:test";
import type { Contact } from "@echo-relay/shared";
import {
  detectBrowserOs,
  fetchDesktopRuntimeConfig,
  formatQuickDraftShortcut,
  reportDesktopViewReady,
} from "../src/lib/desktop-bridge";
import { axDiagnosticLabels, contactBindingKind, weComPickerIssue } from "../src/lib/labels";

it("only the opt-in installer check reports the first view count, without runtime credentials", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  let smokeTest = false;
  const calls: unknown[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args?: unknown) => {
        if (cmd === "get_runtime_config") return { isDesktop: true, apiToken: "fixture", smokeTest };
        calls.push({ cmd, args });
      },
    } },
  });
  await fetchDesktopRuntimeConfig();
  reportDesktopViewReady(3);
  assert.deepEqual(calls, []);
  smokeTest = true;
  await fetchDesktopRuntimeConfig();
  reportDesktopViewReady(2);
  reportDesktopViewReady(1);
  assert.deepEqual(calls, [{ cmd: "desktop_view_ready", args: { pending: 2 } }]);
});

it("TC-811 online paired, standalone and conflicting clients are visibly distinct", () => {
  const info = (ownerMode: "paired" | "standalone" | "conflict") =>
    axDiagnosticLabels({
      bridgeOnline: true,
      bridgeDryRun: false,
      axProbed: false,
      axAuthorized: false,
      axGuardNegotiated: true,
      axHealth: { status: "waiting", pendingReads: 0, pendingAck: 0, ownerMode },
    });
  assert.match(info("paired").connection, /归档|统一/);
  assert.match(info("standalone").connection, /独立/);
  assert.match(info("conflict").mode, /暂停/);
  assert.match(info("conflict").observation, /旧桥/);
  assert.equal(info("conflict").permission, "未探明");
});

it("contactBindingKind marks retired ax2 bindings as stale when activeExternalIds are known", () => {
  const legacy = {
    channelId: "wecom-local",
    externalId: "张三",
    displayName: "张三",
    createdAt: "2025-01-01",
  } as Contact;
  const live = { ...legacy, externalId: "ax2_live", createdAt: "2025-03-01" };
  const retired = {
    channelId: "wecom-local",
    externalId: "ax2_retired",
    displayName: "李四",
    createdAt: "2025-02-01",
  } as Contact;
  const peers = [legacy, live, retired];
  const activeIds = new Set(["ax2_live"]);

  assert.equal(contactBindingKind(legacy, peers, activeIds), "history");
  assert.equal(contactBindingKind(live, peers, activeIds), "bound");
  assert.equal(contactBindingKind(retired, peers, activeIds), "stale");
  assert.equal(contactBindingKind(retired, peers, null), "bound");
});

it("a minimized picker prompts restoration and retries on return without suggesting a permission change", () => {
  const minimized = weComPickerIssue("AX_WINDOW_MINIMIZED");
  assert.match(minimized.title, /最小化/);
  assert.match(minimized.hint, /恢复|还原/);
  assert.doesNotMatch(minimized.hint, /授权|权限/);
  assert.equal(minimized.retryOnFocus, true);
  const access = weComPickerIssue("AX_NOT_TRUSTED");
  assert.match(access.hint, /辅助功能/);
  assert.match(access.hint, /Windows/);
  assert.doesNotMatch(access.title, /最小化/);
  assert.match(weComPickerIssue("CHAT_LIST_NOT_FOUND").hint, /消息/);
  assert.match(weComPickerIssue("AX_SIDEBAR_UNAVAILABLE").hint, /最小化/);
  assert.equal(weComPickerIssue("unknown").retryOnFocus, false);
});

it("formatQuickDraftShortcut returns platform-appropriate shortcut hints", () => {
  assert.equal(formatQuickDraftShortcut("macos"), "⌘⇧K");
  assert.equal(formatQuickDraftShortcut("windows"), "Ctrl+Shift+K");
  assert.equal(formatQuickDraftShortcut("linux"), "Ctrl+Shift+K");
  assert.equal(formatQuickDraftShortcut("unknown"), "Ctrl+Shift+K");
});

it("detectBrowserOs identifies macOS, Windows, Linux, and unknown user agents", () => {
  assert.equal(
    detectBrowserOs(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    ),
    "macos",
  );
  assert.equal(
    detectBrowserOs(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    ),
    "windows",
  );
  assert.equal(
    detectBrowserOs("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"),
    "linux",
  );
  assert.equal(detectBrowserOs(""), "unknown");
  assert.equal(detectBrowserOs("", "Win32"), "windows");
  assert.equal(detectBrowserOs("", "MacIntel"), "macos");
});
