import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import type { AxOwner } from "./ax-owner.js";
import { requirePrivate } from "./ax-owner.js";
import { isObservation, rejected, type Observation } from "./ax-observe.js";

export type Observer = (request: Observation, current: () => boolean) => Promise<Record<string, unknown>>;

const maxClients = 16,
  maxBytes = 8192,
  maxMs = 20000;
const listeners = new WeakSet<AxOwner>();
const tokenFormat = /^[a-f0-9]{64}$/;

function decode(line: Buffer, secret: Buffer) {
  try {
    const frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
    const now = Date.now();
    if (
      !frame ||
      frame.v !== 1 ||
      Object.keys(frame).length !== 4 ||
      typeof frame.token !== "string" ||
      !tokenFormat.test(frame.token) ||
      !timingSafeEqual(Buffer.from(frame.token, "hex"), secret) ||
      !Number.isSafeInteger(frame.deadline) ||
      frame.deadline <= now ||
      frame.deadline > now + maxMs ||
      !isObservation(frame.request)
    )
      return null;
    return { request: frame.request as Observation, deadline: frame.deadline as number };
  } catch {
    return null;
  }
}

/** Authenticated, one read per connection. No native paths, argv or write API. */
export async function serveObservations(owner: AxOwner, token: string, observe: Observer) {
  if (process.platform === "win32") throw new Error("AX_UNSUPPORTED_PLATFORM");
  if (listeners.has(owner)) throw new Error("AX_OWNER_BUSY");
  if (!owner.active || !tokenFormat.test(token)) throw new Error("AX_OWNER_INVALID");
  if (Buffer.byteLength(owner.socket) > 102) throw new Error("AX_SOCKET_PATH_TOO_LONG");
  const secret = Buffer.from(token, "hex");
  requirePrivate(owner.dir, "directory");
  if (lstatSync(owner.socket, { throwIfNoEntry: false })) {
    // Only the lease holder can remove the previous generation's socket.
    requirePrivate(owner.socket, "socket");
    unlinkSync(owner.socket);
  }
  // One socket generation per owner, including while it drains.
  listeners.add(owner);
  const clients = new Set<Socket>();
  const draining = new Set<Socket>();
  const pending = new Set<Promise<void>>();
  let closing = false;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (closing || clients.size >= maxClients || pending.size >= maxClients) {
      // Linux resets a Unix socket closed with unread input. Drain without
      // parsing or scheduling anything so the client can read AX_BUSY.
      if (closing || draining.size >= maxClients) {
        socket.destroy();
        return;
      }
      draining.add(socket);
      const deadline = setTimeout(() => socket.destroy(), 500);
      socket.once("close", () => {
        clearTimeout(deadline);
        draining.delete(socket);
      });
      socket.resume();
      socket.end(JSON.stringify(rejected("AX_BUSY")) + "\n");
      return;
    }
    clients.add(socket);
    let finished = false;
    let input = Buffer.alloc(0);
    let timer = setTimeout(() => socket.destroy(), maxMs);
    socket.once("close", () => {
      clearTimeout(timer);
      clients.delete(socket);
    });
    const answer = (result: Record<string, unknown>) => {
      const data = JSON.stringify(result);
      if (!socket.destroyed && !socket.writableEnded)
        socket.end(
          (Buffer.byteLength(data) > 4 * 1024 * 1024 ? JSON.stringify(rejected("AX_TOO_LARGE")) : data) +
            "\n",
        );
    };
    socket.on("data", (chunk: Buffer) => {
      if (finished) {
        socket.destroy();
        return;
      }
      if (chunk.length + input.length > maxBytes) {
        finished = true;
        answer(rejected("AX_INVALID_REQUEST"));
        return;
      }
      input = Buffer.concat([input, chunk]);
      const end = input.indexOf(10);
      if (end === -1) return;
      finished = true;
      const frame = end === input.length - 1 ? decode(input.subarray(0, end), secret) : null;
      if (!frame) {
        answer(rejected("AX_INVALID_REQUEST"));
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => socket.destroy(), Math.max(1, frame.deadline - Date.now()));
      const current = () =>
        owner.active && !closing && !socket.destroyed && !socket.readableEnded && Date.now() < frame.deadline;
      const work = Promise.resolve()
        .then(async () => {
          if (!current()) return;
          const result = await observe(frame.request, current);
          if (current()) answer(result);
        })
        .catch(() => answer(rejected("AX_UNAVAILABLE")));
      pending.add(work);
      void work.finally(() => pending.delete(work));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(owner.socket, () => {
      server.off("error", reject);
      try {
        chmodSync(owner.socket, 0o600);
        requirePrivate(owner.socket, "socket");
        resolve();
      } catch (e) {
        server.close();
        reject(e);
      }
    });
  });
  let stopping: Promise<void> | undefined;
  return {
    close() {
      return (stopping ??= (async () => {
        closing = true;
        const done = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const client of clients) client.destroy();
        for (const client of draining) client.destroy();
        await Promise.all([done, ...pending]);
      })());
    },
  };
}
