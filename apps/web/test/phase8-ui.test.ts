import assert from "node:assert/strict";
import { it } from "node:test";
import type { Contact } from "@echo-relay/shared";
import {
  detectBrowserOs,
  formatQuickDraftShortcut,
} from "../src/lib/desktop-bridge";
import { axDiagnosticLabels, contactBindingKind } from "../src/lib/labels";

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
