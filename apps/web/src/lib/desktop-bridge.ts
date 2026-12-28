export interface DesktopRuntimeConfig {
  apiBaseUrl: string;
  apiToken: string | null;
  isDesktop: boolean;
  platform: string;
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

export async function fetchDesktopRuntimeConfig(): Promise<DesktopRuntimeConfig | null> {
  return invokeDesktop<DesktopRuntimeConfig>("get_runtime_config");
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
