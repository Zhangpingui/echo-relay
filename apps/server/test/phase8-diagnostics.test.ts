import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it } from "node:test";
import WebSocket from "ws";
import { buildServer } from "../src/app.js";

it("TC-811 diagnostics never launch the legacy CLI and trust only sanitized current owner evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "er-diag-"));
  const cli = join(dir, "legacy-cli");
  writeFileSync(
    cli,
    '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(__filename+".used","1");console.log("AX权限: 已授权")',
    { mode: 0o700 },
  );
  const srv = await buildServer({
    seedDemoData: false,
    wecomArchiveDbPath: join(dir, "none"),
    wecomBinPath: cli,
    bridgeToken: "synthetic8",
  });
  const diag = async () =>
    (await srv.app.inject({ method: "GET", url: "/api/v1/channels/wecom-local/diagnostics" })).json();
  let ws: WebSocket | undefined;
  try {
    await srv.app.listen({ host: "127.0.0.1", port: 0 });
    const addr = srv.app.server.address();
    assert(addr && typeof addr !== "string");
    assert.equal((await diag()).axProbed, false);
    assert.equal(existsSync(cli + ".used"), false);
    const socket = new WebSocket("ws://127.0.0.1:" + addr.port + "/ws/bridge/wecom-local", {
      headers: { authorization: "Bearer synthetic8" },
    });
    ws = socket;
    await once(socket, "open");
    const transmit = async (frame: object) => {
      const res = once(socket, "message", { signal: AbortSignal.timeout(3000) });
      socket.send(JSON.stringify(frame));
      await res;
    };
    await transmit({
      type: "bridge.hello",
      protocol_version: "1.0",
      bridge_name: "wecom-local-ax-bridge",
      platform: "wecom",
      capabilities: {
        send_text: true,
        fetch_history: false,
        supports_disambiguation: true,
        ax_guard: true,
        dry_run: true,
      },
    });
    const beat = async (ownerMode: string) =>
      transmit({
        type: "bridge.heartbeat",
        ts: new Date().toISOString(),
        stats: {
          ax_health: {
            status: "observing",
            pendingReads: 0,
            pendingAck: 0,
            ownerMode,
            probe: { trusted: true, running: true, chat: "private" },
            token: "secret",
          },
        },
      });
    await beat("paired");
    const live = await diag();
    assert.equal(live.axProbed, true);
    assert.equal(live.axAuthorized, true);
    assert.equal(live.wecomRunning, true);
    assert.equal(live.axHealth.ownerMode, "paired");
    assert.doesNotMatch(JSON.stringify(live.axHealth), /private|secret/);
    await beat("conflict");
    assert.equal((await diag()).axProbed, false);
    await beat("unrecognized");
    assert.equal((await diag()).axHealth, null);
    const ended = once(socket, "close");
    socket.close();
    await ended;
    assert.equal((await diag()).axProbed, false);
    assert.equal(existsSync(cli + ".used"), false);
  } finally {
    ws?.terminate();
    await srv.app.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
