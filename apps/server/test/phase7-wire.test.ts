import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import WebSocket from "ws";
import { buildServer } from "../src/app.js";

async function next(ws: WebSocket) {
  const [data] = await once(ws, "message", { signal: AbortSignal.timeout(2000) });
  return JSON.parse(String(data));
}
async function exchange(ws: WebSocket, data: object) {
  const response = next(ws);
  ws.send(JSON.stringify(data));
  return response;
}
async function setup(guard: boolean, timeout = 1500, dryRun: boolean | null = false) {
  const srv = await buildServer({
    seedDemoData: false,
    debounceMs: 0,
    wecomBinPath: "/dev/null/missing-cli",
    wecomArchiveDbPath: "/dev/null/missing-archive",
    bridgeToken: "test-7",
    bridgeSendTimeoutMs: timeout,
  });
  await srv.app.listen({ host: "127.0.0.1", port: 0 });
  const address = srv.app.server.address();
  assert(address && typeof address !== "string");
  const open = async (channel: string) => {
    const ws = new WebSocket("ws://127.0.0.1:" + address.port + "/ws/bridge/" + channel, {
      headers: { authorization: "Bearer test-7" },
    });
    await once(ws, "open");
    const ack = await exchange(ws, {
      type: "bridge.hello",
      protocol_version: "1.0",
      bridge_name: "wecom-local-ax-bridge",
      platform: "wecom",
      capabilities: {
        send_text: true,
        fetch_history: false,
        supports_disambiguation: true,
        ...(guard ? { ax_guard: true } : {}),
        ...(dryRun === null ? {} : { dry_run: dryRun }),
      },
    });
    return { ws, ack };
  };
  const { ws, ack } = await open("wecom-local");
  const contact = srv.repo.upsertContact({
    channelId: "wecom-local",
    externalId: "ax2_fixture",
    displayName: "小甲",
    disambiguationHint: "研发",
  });
  const send = () =>
    srv.bridgeGateway.sendMessage({
      actionId: "act1",
      idempotencyKey: "act1",
      contact,
      channel: srv.repo.getChannelById("wecom-local")!,
      text: "【AI助手代回】 收到",
      mode: "human_approved",
      triggerExternalMsgId: "in1",
    });
  return {
    ws,
    ack,
    srv,
    send,
    open,
    close: async () => {
      ws.terminate();
      await srv.close();
    },
  };
}
function receipt(cmd: any) {
  return {
    type: "delivery.receipt",
    command_id: cmd.command_id,
    idempotency_key: cmd.idempotency_key,
    ok: true,
    external_sent_id: "local-id",
    error_code: null,
    error_message: null,
    delivery_state: "local_visible",
    request_digest: cmd.request_digest,
  };
}
it("TC-707 rejects legacy name-based AX ingest, never forwards a protected target to an old peer", async () => {
  const { ws, srv, send, close } = await setup(false, 150);
  try {
    const ack = await exchange(ws, {
      type: "message.received",
      event_id: "old",
      external_msg_id: "id1",
      direction: "inbound",
      contact: { display_name: "小乙", external_id: "小乙" },
      sender_name: "小乙",
      content: "你好",
      timestamp: new Date().toISOString(),
      meta: { source: "wecom_native_ax" },
    });
    assert.equal(ack.ok, false);
    assert.equal(srv.repo.getContactByExternalId("wecom-local", "小乙"), null);
    assert.equal((await send()).errorCode, "AX_GUARD_REQUIRED");
  } finally {
    await close();
  }
});
it("TC-712 only accepts the correct key, digest, channel and verified outcome for an active command", async () => {
  const { ws, ack, send, open, close } = await setup(true);
  try {
    const other = await open("other-bridge");
    try {
      const expected = next(ws);
      const result = send();
      const cmd = await expected;
      const good = receipt(cmd);
      assert.equal((await exchange(other.ws, good)).ok, false);
      assert.equal((await exchange(ws, { ...good, idempotency_key: "wrong" })).ok, false);
      assert.equal(ack.ax_guard, true);
      assert.equal(cmd.trigger_external_msg_id, "in1");
      assert.equal(typeof cmd.deadline_ms, "number");
      assert.match(cmd.request_digest, /^[a-f0-9]{64}$/);
      assert.equal((await exchange(ws, { ...good, request_digest: "0".repeat(64) })).ok, false);
      assert.equal((await exchange(ws, { ...good, delivery_state: "dry_run" })).ok, false);
      assert.equal((await exchange(ws, { ...good, external_sent_id: null })).ok, false);
      assert.equal((await exchange(ws, good)).ok, true);
      assert.equal((await result).externalSentId, "local-id");
      assert.equal((await exchange(ws, good)).ok, false);
    } finally {
      other.ws.terminate();
    }
  } finally {
    await close();
  }
});
it("TC-712 a timeout is an unknown outcome and late success is never acknowledged", async () => {
  const { ws, send, close } = await setup(true, 120);
  try {
    const expected = next(ws);
    const result = send();
    const cmd = await expected;
    assert.equal((await result).errorCode, "SEND_OUTCOME_UNKNOWN");
    assert.equal((await exchange(ws, receipt(cmd))).ok, false);
  } finally {
    await close();
  }
});
it("TC-712 replacing a socket cannot transfer a pending attempt to its successor", async () => {
  const { ws, send, open, close } = await setup(true);
  try {
    const expected = next(ws);
    const result = send();
    const cmd = await expected;
    const replacement = await open("wecom-local");
    try {
      assert.equal((await exchange(replacement.ws, receipt(cmd))).ok, false);
      assert.equal((await result).errorCode, "SEND_OUTCOME_UNKNOWN");
    } finally {
      replacement.ws.terminate();
    }
  } finally {
    await close();
  }
});

it("TC-707 reserved native message IDs cannot be occupied by a generic bridge", async () => {
  const { ws, srv, close } = await setup(false);
  try {
    const ack = await exchange(ws, {
      type: "message.received",
      event_id: "legacy",
      external_msg_id: "axm_fixture_1",
      direction: "inbound",
      contact: { display_name: "小乙", external_id: "legacy" },
      sender_name: "小乙",
      content: "你好",
      timestamp: new Date().toISOString(),
      meta: {},
    });
    assert.equal(ack.ok, false);
    assert.equal(srv.repo.getMessageByExternalId("wecom-local", "axm_fixture_1"), null);
  } finally {
    await close();
  }
});

it("TC-707 an edited display name cannot turn legacy history into a generic live bridge target", async () => {
  const { ws, srv, close } = await setup(false, 100);
  try {
    let commands = 0;
    ws.on("message", (data) => {
      if (JSON.parse(String(data)).type === "message.send") commands++;
    });
    const old = srv.repo.upsertContact({
      channelId: "wecom-local",
      externalId: "旧名",
      displayName: "已改名",
    });
    srv.repo.createMessage({
      channelId: old.channelId,
      contactId: old.id,
      externalMsgId: "historical",
      direction: "inbound",
      senderName: "旧名",
      msgType: "text",
      content: "旧对话",
      rawMeta: { source: "wecom_native_ax" },
    });
    const result = await srv.bridgeGateway.sendMessage({
      actionId: "legacy",
      idempotencyKey: "legacy",
      contact: old,
      channel: srv.repo.getChannelById("wecom-local")!,
      text: "不应执行",
      mode: "human_approved",
      triggerExternalMsgId: "historical",
    });
    assert.equal(commands, 0);
    assert.equal(result.errorCode, "AX_GUARD_REQUIRED");
  } finally {
    await close();
  }
});

it("TC-713 connection health is positive evidence only, bounded to this socket and sanitized", async () => {
  const { ws, srv, open, close } = await setup(true);
  const health = () => srv.bridgeGateway.getAxHealth();
  const stats = { status: "read_pending", pendingReads: 3, pendingAck: 1 };
  const beat = (s: WebSocket, p: object) =>
    exchange(s, { type: "bridge.heartbeat", ts: new Date().toISOString(), stats: { ax_health: p } });
  try {
    assert.equal(health(), null);
    await beat(ws, { ...stats, tail_token: "secret", body: "synthetic" });
    assert.deepEqual(health(), stats);
    const diag = (
      await srv.app.inject({ method: "GET", url: "/api/v1/channels/wecom-local/diagnostics" })
    ).json();
    assert.equal(diag.axProbed, false);
    assert.equal(diag.bridgeOnline, true);
    assert.equal(diag.axGuardNegotiated, true);
    assert.equal(diag.axAuthorized, false);
    assert.deepEqual(diag.axHealth, stats);
    await beat(ws, { ...stats, status: "private" });
    assert.equal(health(), null);
    await beat(ws, { ...stats, pendingReads: -1 });
    assert.equal(health(), null);
    await beat(ws, stats);
    const replacement = await open("wecom-local");
    try {
      assert.equal(health(), null);
    } finally {
      replacement.ws.terminate();
    }
  } finally {
    await close();
  }
});

it("TC-713 missing dry-run capability cannot authorize a native send", async () => {
  const { send, close } = await setup(true, 150, null);
  try {
    assert.equal((await send()).errorCode, "AX_READ_ONLY");
  } finally {
    await close();
  }
});

it("TC-705 generic frames cannot repurpose a legacy contact even with no prior messages", async () => {
  const { ws, srv, close } = await setup(false);
  try {
    const history = srv.repo.upsertContact({
      channelId: "wecom-local",
      externalId: "小乙",
      displayName: "小乙",
      replyMode: "auto",
      autoWhitelist: true,
    });
    const data = {
      type: "message.received",
      event_id: "e-forged",
      external_msg_id: "m-forged",
      direction: "inbound",
      contact: { display_name: "被替换的姓名", external_id: "小乙" },
      sender_name: "新",
      content: "合成",
      timestamp: new Date().toISOString(),
      meta: { source: "generic" },
    };
    assert.equal((await exchange(ws, data)).ok, false);
    assert.deepEqual(srv.repo.getContactById(history.id), history);
  } finally {
    await close();
  }
});

it("TC-712 negative receipt descriptions cannot carry chat or secret text", async () => {
  const { ws, send, close } = await setup(true);
  try {
    const expected = next(ws);
    const result = send();
    const cmd = await expected;
    const rejected = {
      ...receipt(cmd),
      ok: false,
      delivery_state: "not_attempted",
      external_sent_id: null,
      error_code: "AX_CHECK_DRAFT",
      error_message: "secret text",
    };
    assert.equal((await exchange(ws, rejected)).ok, true);
    const denial = await result;
    assert.equal(denial.errorCode, "AX_CHECK_DRAFT");
    assert(!JSON.stringify(denial).includes("secret text"));
    assert.match(denial.errorMessage!, /草稿/);
  } finally {
    await close();
  }
});
