import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface DesktopWeComDriver {
  readonly platform: "darwin" | "win32";
  readonly binaryName: "wecom-ax" | "wecom-uia.exe";
  readonly supportsLegacyPairing: boolean;
  readonly requiresExplicitSendOptIn: boolean;
}

const DARWIN_DRIVER: DesktopWeComDriver = Object.freeze({
  platform: "darwin",
  binaryName: "wecom-ax",
  supportsLegacyPairing: true,
  requiresExplicitSendOptIn: false,
});

const WIN32_DRIVER: DesktopWeComDriver = Object.freeze({
  platform: "win32",
  binaryName: "wecom-uia.exe",
  supportsLegacyPairing: false,
  requiresExplicitSendOptIn: true,
});

export function getDesktopWeComDriver(
  platform: NodeJS.Platform = process.platform,
): DesktopWeComDriver | null {
  if (platform === "darwin") return DARWIN_DRIVER;
  if (platform === "win32") return WIN32_DRIVER;
  return null;
}

export function resolveDefaultWeComNativeBinPath(
  moduleUrl: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const binaryName = getDesktopWeComDriver(platform)?.binaryName ?? "wecom-ax";
  const here = dirname(fileURLToPath(moduleUrl));
  // Works from both dist/ and src/ (and bundled desktop sidecar resources/)
  const candidateDist = join(here, binaryName);
  if (existsSync(candidateDist)) return candidateDist;
  return join(here, "..", "dist", binaryName);
}

export function sameFileUrl(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

/**
 * Resolves the effective dry-run flag for the local WeCom bridge CLI.
 * - macOS / non-Windows: `WECOM_BRIDGE_DRY_RUN === "false"` enables live sends.
 * - Windows (`requiresExplicitSendOptIn`): fail-closed read-only unless BOTH
 *   `WECOM_BRIDGE_DRY_RUN === "false"` AND `WECOM_WIN_ALLOW_SEND === "true"`.
 */
export function resolveBridgeDryRun(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const driver = getDesktopWeComDriver(platform);
  if (driver?.requiresExplicitSendOptIn) {
    return !(env.WECOM_BRIDGE_DRY_RUN === "false" && env.WECOM_WIN_ALLOW_SEND === "true");
  }
  return env.WECOM_BRIDGE_DRY_RUN !== "false";
}
