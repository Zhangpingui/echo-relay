import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getDesktopWeComDriver,
  resolveBridgeDryRun,
  resolveDefaultWeComNativeBinPath,
  sameFileUrl,
} from "../src/native-driver.js";

describe("Cross-platform desktop WeCom driver abstraction", () => {
  it("returns platform-specific driver metadata for darwin, win32, and unsupported OSes", () => {
    assert.deepEqual(getDesktopWeComDriver("darwin"), {
      platform: "darwin",
      binaryName: "wecom-ax",
      supportsLegacyPairing: true,
      requiresExplicitSendOptIn: false,
    });
    assert.deepEqual(getDesktopWeComDriver("win32"), {
      platform: "win32",
      binaryName: "wecom-uia.exe",
      supportsLegacyPairing: false,
      requiresExplicitSendOptIn: true,
    });
    assert.equal(getDesktopWeComDriver("linux"), null);
    assert.equal(getDesktopWeComDriver("freebsd"), null);
  });

  it("resolves default native binary path per platform", () => {
    const darwinBin = resolveDefaultWeComNativeBinPath(import.meta.url, "darwin");
    const winBin = resolveDefaultWeComNativeBinPath(import.meta.url, "win32");
    const linuxBin = resolveDefaultWeComNativeBinPath(import.meta.url, "linux");

    assert.equal(basename(darwinBin), "wecom-ax");
    assert.equal(basename(winBin), "wecom-uia.exe");
    assert.equal(basename(linuxBin), "wecom-ax");
  });

  it("compares file URLs case-insensitively on win32 and strictly on POSIX", () => {
    const upper = "file:///C:/Users/Alice/EchoRelay/dist/index.js";
    const lower = "file:///c:/users/alice/echorelay/dist/index.js";
    const diff = "file:///C:/Users/Bob/EchoRelay/dist/index.js";

    assert.equal(sameFileUrl(upper, lower, "win32"), true);
    assert.equal(sameFileUrl(upper, diff, "win32"), false);
    assert.equal(sameFileUrl(upper, lower, "darwin"), false);
    assert.equal(sameFileUrl(upper, upper, "darwin"), true);
    assert.equal(sameFileUrl(upper, lower, "linux"), false);
  });

  it("enforces fail-closed read-only default and explicit dual opt-in on Windows", () => {
    // macOS: single flag controls dryRun
    assert.equal(resolveBridgeDryRun({}, "darwin"), true);
    assert.equal(resolveBridgeDryRun({ WECOM_BRIDGE_DRY_RUN: "true" }, "darwin"), true);
    assert.equal(resolveBridgeDryRun({ WECOM_BRIDGE_DRY_RUN: "false" }, "darwin"), false);

    // Windows: requires BOTH WECOM_BRIDGE_DRY_RUN=false AND WECOM_WIN_ALLOW_SEND=true
    assert.equal(resolveBridgeDryRun({}, "win32"), true);
    assert.equal(resolveBridgeDryRun({ WECOM_BRIDGE_DRY_RUN: "false" }, "win32"), true);
    assert.equal(resolveBridgeDryRun({ WECOM_WIN_ALLOW_SEND: "true" }, "win32"), true);
    assert.equal(
      resolveBridgeDryRun({ WECOM_BRIDGE_DRY_RUN: "false", WECOM_WIN_ALLOW_SEND: "false" }, "win32"),
      true,
    );
    assert.equal(
      resolveBridgeDryRun({ WECOM_BRIDGE_DRY_RUN: "false", WECOM_WIN_ALLOW_SEND: "true" }, "win32"),
      false,
    );
  });

  it("native Windows UIA driver enforces ValuePattern/InvokePattern only with no synthetic input or clipboard", () => {
    const uiaDir = fileURLToPath(new URL("../native/wecom-uia/src/", import.meta.url));
    const uiaSource = readFileSync(join(uiaDir, "uia.rs"), "utf8");
    const mainSource = readFileSync(join(uiaDir, "main.rs"), "utf8");

    assert.match(uiaSource, /"read-verified"/);
    assert.match(uiaSource, /"send-verified"/);
    assert.match(uiaSource, /IUIAutomationValuePattern/);
    assert.match(uiaSource, /IUIAutomationInvokePattern/);
    assert.doesNotMatch(
      uiaSource + "\n" + mainSource,
      /SendInput|keybd_event|mouse_event|SetClipboardData|OpenClipboard|SetForegroundWindow|PostMessage/,
    );
  });
});
