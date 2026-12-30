import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

it("TC-833 read-only receipt counts exclude old identities, other channels and private fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (since = "2026-01-01T00:00:00.000Z") =>
    JSON.parse(execFileSync(process.execPath, [
      fileURLToPath(new URL("../scripts/check-capture.mjs", import.meta.url)), since, dir,
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.throws(() => run("bad clock"));
  assert.throws(() => run());
  assert.deepEqual(readdirSync(dir), []);
  const state = new DatabaseSync(join(dir, "wecom_ax_state.db"));
  state.exec(
    "CREATE TABLE ax2_clock(tick INTEGER); INSERT INTO ax2_clock VALUES(15);" +
    "CREATE TABLE ax2_outbox(payload TEXT); INSERT INTO ax2_outbox VALUES('PRIVATE');" +
    "CREATE TABLE ax2_attempts(receipt TEXT); INSERT INTO ax2_attempts VALUES('PRIVATE');" +
    "CREATE TABLE ax2_due(pending INTEGER); INSERT INTO ax2_due VALUES(2);",
  );
  state.close();
  const app = new DatabaseSync(join(dir, "agent_relay.db"));
  app.exec(
    "CREATE TABLE contacts(id,channel_id,external_id);" +
    "INSERT INTO contacts VALUES(1,'wecom-local','ax2_PRIVATE'),(2,'wecom-local','old'),(3,'other','ax2_PRIVATE');" +
    "CREATE TABLE messages(contact_id,channel_id,external_msg_id,direction,ingested_at,content);",
  );
  const put = app.prepare("INSERT INTO messages VALUES(?,?,?,?,?, 'PRIVATE')");
  const after = "2026-01-01T00:00:01.000Z";
  for (const end of ["1", "1", "2"]) put.run(1,"wecom-local","axm_PRIVATE_"+end,"inbound",after);
  put.run(1,"wecom-local","axm_PRIVATE_3","outbound",after);
  put.run(1,"wecom-local","axm_PRIVATE_4","inbound","2025-12-31T23:59:59.000Z");
  put.run(2,"wecom-local","axm_PRIVATE_5","inbound",after);
  put.run(3,"other","axm_PRIVATE_6","inbound",after);
  put.run(1,"wecom-local","axm_SOMEONE_1","inbound",after);
  app.close();
  const summary = run();
  assert.deepEqual(summary, {
    inbound: 3, distinctInbound: 2, duplicates: 1, tick: 15, pendingUnread: 2,
    awaitingGatewayAck: 1, totalSendAttempts: 1,
  });
  assert.equal(run("2026-01-02T00:00:00.000Z").inbound, 0);
  assert.throws(() => run("bad clock"));
});
