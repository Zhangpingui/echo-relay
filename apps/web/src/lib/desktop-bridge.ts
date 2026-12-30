export interface DesktopRuntimeConfig {
  apiBaseUrl: string;
  apiToken: string | null;
  isDesktop: boolean;
  platform: string;
  smokeTest?: boolean;
}

export type ClientOs = "macos" | "windows" | "linux" | "unknown";

export function detectBrowserOs(
  userAgent?: string,
  platformHint?: string,
): ClientOs {
  const hasExplicitInput =
    userAgent !== undefined || platformHint !== undefined;
  const rawPlatform =
    platformHint !== undefined
      ? platformHint
      : !hasExplicitInput && typeof navigator !== "undefined"
        ? ((
            navigator as Navigator & {
              userAgentData?: { platform?: string };
            }
          ).userAgentData?.platform ??
            navigator.platform ??
            "")
        : "";
  const rawUa =
    userAgent !== undefined
      ? userAgent
      : !hasExplicitInput && typeof navigator !== "undefined"
        ? (navigator.userAgent ?? "")
        : "";

  const combined = `${rawPlatform} ${rawUa}`.toLowerCase();
  if (!combined.trim()) return "unknown";
  if (combined.includes("mac") || combined.includes("darwin")) return "macos";
  if (combined.includes("win")) return "windows";
  if (combined.includes("linux") || combined.includes("x11")) return "linux";
  return "unknown";
}

export async function getClientPlatformInfo(): Promise<{
  os: ClientOs;
  isDesktop: boolean;
}> {
  const desktopCfg = await fetchDesktopRuntimeConfig();
  if (desktopCfg) {
    const p = (desktopCfg.platform ?? "").toLowerCase();
    let os: ClientOs = "unknown";
    if (p.includes("mac") || p.includes("darwin")) os = "macos";
    else if (p.includes("win")) os = "windows";
    else if (p.includes("linux")) os = "linux";
    else os = detectBrowserOs();
    return { os, isDesktop: Boolean(desktopCfg.isDesktop) };
  }
  return { os: detectBrowserOs(), isDesktop: isTauriDesktop() };
}

export function formatQuickDraftShortcut(os: ClientOs): string {
  return os === "macos" ? "⌘⇧K" : "Ctrl+Shift+K";
}

interface TauriInternalsLike {
  invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    __ECHORELAY_API_BASE__?: string;
    __ECHORELAY_API_TOKEN__?: string;
    __echoRelayHost?: {
      close?: () => void;
      openMain?: (actionId?: string) => void;
      setExpanded?: (expanded: boolean, height?: number) => void;
    };
  }
}

export function isTauriDesktop(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.__TAURI_INTERNALS__?.invoke === "function"
  );
}

export async function invokeDesktop<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await window.__TAURI_INTERNALS__!.invoke<T>(cmd, args);
  } catch {
    return null;
  }
}

let installerProbe = false;
let reported = false;

export async function fetchDesktopRuntimeConfig(): Promise<DesktopRuntimeConfig | null> {
  const config = await invokeDesktop<DesktopRuntimeConfig>("get_runtime_config");
  installerProbe = config?.smokeTest === true;
  return config;
}

// Called after React has committed the authenticated initial data in each
// WebView. Normal launches and browser builds never make this IPC call.
export function reportDesktopViewReady(pending: number): void {
  if (!installerProbe || reported) return;
  reported = true;
  void invokeDesktop("desktop_view_ready", { pending });
}

// A hidden WebView may suspend its event stream. Showing the non-activating
// overlay doesn't always cause focus or visibilitychange on both platforms.
export function listenForOverlayRefresh(
  refresh: () => void,
  surface: EventTarget = window,
  page: EventTarget & { readonly hidden: boolean } = document,
): () => void {
  const whenVisible = () => { if (!page.hidden) refresh(); };
  surface.addEventListener("echorelay:overlay-refresh", refresh);
  surface.addEventListener("focus", whenVisible);
  surface.addEventListener("pageshow", whenVisible);
  page.addEventListener("visibilitychange", whenVisible);
  return () => {
    surface.removeEventListener("echorelay:overlay-refresh", refresh);
    surface.removeEventListener("focus", whenVisible);
    surface.removeEventListener("pageshow", whenVisible);
    page.removeEventListener("visibilitychange", whenVisible);
  };
}

export async function setOverlayExpanded(
  expanded: boolean,
  height?: number,
): Promise<void> {
  if (typeof window !== "undefined" && window.__echoRelayHost?.setExpanded) {
    window.__echoRelayHost.setExpanded(expanded, height);
    return;
  }
  await invokeDesktop("overlay_set_expanded", {
    expanded,
    height: height ?? (expanded ? 404 : 64),
  });
}

export async function hideDesktopOverlay(): Promise<void> {
  if (typeof window !== "undefined" && window.__echoRelayHost?.close) {
    window.__echoRelayHost.close();
    return;
  }
  await invokeDesktop("overlay_hide");
}

export async function openMainWorkbench(actionId?: string): Promise<void> {
  if (typeof window !== "undefined" && window.__echoRelayHost?.openMain) {
    window.__echoRelayHost.openMain(actionId);
    return;
  }
  if (isTauriDesktop()) {
    await invokeDesktop("open_main_window", { actionId: actionId ?? null });
    return;
  }
  if (typeof window !== "undefined") {
    const url = actionId
      ? `/?action=${encodeURIComponent(actionId)}`
      : "/";
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

/**
 * SEC-503: Only allow safe http/https URLs to be opened in the OS browser.
 */
export async function openExternalSafeUrl(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return;
  }
  if (isTauriDesktop()) {
    await invokeDesktop("open_external_url", { url: parsed.toString() });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(parsed.toString(), "_blank", "noopener,noreferrer");
  }
}

export async function openMacAccessibilitySettings(): Promise<void> {
  await invokeDesktop("open_accessibility_settings");
}

/**
 * Opens the native OS folder picker (Finder on macOS, Explorer on Windows, Zenity on Linux)
 * and returns selected absolute directory paths.
 */
export async function pickWorkspaceFoldersDesktop(): Promise<string[] | null> {
  return invokeDesktop<string[]>("pick_workspace_folders");
}
