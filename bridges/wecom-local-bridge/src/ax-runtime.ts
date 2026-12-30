import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { acquireOwner } from "./ax-owner.js";
import { hashBytes, present, readProfile } from "./ax-profile.js";
import { serveObservations } from "./ax-ipc.js";
import {
  defaultWeComAxBinPath,
  NativeAxWeComTransport,
  type NativeAxWeComTransportOptions,
} from "./native-ax-transport.js";

function inspectHelper(path: string, injected: boolean) {
  const file = statSync(path, { throwIfNoEntry: false, bigint: true });
  if (injected) return file;
  if (!file) throw new Error("AX_HELPER_MISSING");
  if (!file.isFile() || file.size === 0n) throw new Error("AX_HELPER_NOT_EXECUTABLE");
  try {
    accessSync(path, process.platform === "win32" ? constants.R_OK : constants.X_OK);
  } catch {
    throw new Error("AX_HELPER_NOT_EXECUTABLE");
  }
  return file;
}

/** Acquire before opening the server WebSocket, including on a dry run. */
export async function openAxRuntime(options: NativeAxWeComTransportOptions, home = homedir()) {
  const owner = acquireOwner(home);
  let closing = false;
  let transport: NativeAxWeComTransport | undefined;
  try {
    const initial = readProfile(home);
    const captureOnly = present(owner.captureOnly);
    const axBinPath = options.axBinPath ?? process.env.WECOM_AX_BIN ?? defaultWeComAxBinPath();
    const binary = inspectHelper(axBinPath, Boolean(options.execRunner));
    if (
      initial.mode === "paired" &&
      binary?.isFile() &&
      binary.size <= 1024n * 1024n &&
      hashBytes(readFileSync(axBinPath)) === initial.pair.bin.after
    )
      throw new Error("AX_PROXY_LOOP");
    const inspectMode = () => {
      if (closing || !owner.active || initial.mode === "conflict") return "conflict";
      if (captureOnly !== present(owner.captureOnly)) return "conflict";
      const file = inspectHelper(axBinPath, Boolean(options.execRunner));
      if (file?.dev !== binary?.dev || file?.ino !== binary?.ino || file?.mtimeNs !== binary?.mtimeNs) {
        return "conflict";
      }
      const live = readProfile(home);
      if (initial.mode === "standalone" && live.mode === "standalone") return "standalone";
      if (
        initial.mode === "paired" &&
        live.mode === "paired" &&
        initial.pair.token === live.pair.token &&
        initial.pair.root === live.pair.root
      )
        return "paired";
      return "conflict";
    };
    // Re-establish trust only on a fresh startup. A transient replacement
    // must not silently resume a previously authorized operation.
    let paused = false;
    const ownerMode = (): "conflict" | "standalone" | "paired" => {
      if (!paused) {
        try {
          const mode = inspectMode();
          if (mode !== "conflict") return mode;
        } catch {
          // A missing permission or symlink loop is also a conflict.
        }
      }
      paused = true;
      return "conflict";
    };
    const ax = new NativeAxWeComTransport({ ...options, axBinPath, ownerMode, captureOnly });
    transport = ax;
    const ipc =
      initial.mode === "paired"
        ? await serveObservations(owner, initial.pair.token, (request, current) =>
            ax.observe(request, current),
          )
        : undefined;
    let stopping: Promise<void> | undefined;
    return {
      transport: ax,
      close() {
        return (stopping ??= (async () => {
          closing = true;
          try {
            await ipc?.close();
            await ax.drain();
            ax.close();
          } finally {
            owner.close();
          }
        })());
      },
    };
  } catch (error) {
    transport?.close();
    owner.close();
    throw error;
  }
}
