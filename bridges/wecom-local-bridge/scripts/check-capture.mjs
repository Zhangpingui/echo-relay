// TC-833. A one-shot check of stored receipt counts. No AX or network access.
// Output is limited to aggregates, including when data is malformed or missing.
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function query(dir, file, sql, ...params) {
  const db = new DatabaseSync(join(dir, file), { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000");
    const row = db.prepare(sql).get(...params);
    if (!row || !Object.values(row).every((v) => Number.isSafeInteger(v) && v >= 0)) throw Error();
    return row;
  } finally {
    db.close();
  }
}

const [since, dir = join(homedir(), "Library/Application Support/io.echorelay.desktop"), ...rest] =
  process.argv.slice(2);
if (rest.length || !since || !Number.isFinite(Date.parse(since)) || new Date(since).toISOString() !== since) {
  console.error("请提供 UTC 起点 YYYY-MM-DDTHH:mm:ss.sssZ，可附桌面数据库目录。");
  process.exitCode = 2;
} else {
  try {
    // Ingestion time belongs to the gateway. It cannot prove when a remote
    // user sent a message. Queue and attempt counts are independent snapshots.
    const { inbound, distinctInbound } = query(
      dir, "agent_relay.db",
      "SELECT count(*) AS inbound, count(DISTINCT m.external_msg_id) AS distinctInbound " +
      "FROM messages m JOIN contacts c ON c.id=m.contact_id AND c.channel_id=m.channel_id " +
      "WHERE m.channel_id='wecom-local' AND m.direction='inbound' AND m.ingested_at>=? " +
      "AND c.external_id GLOB 'ax2_?*' " +
      "AND substr(m.external_msg_id,1,length(c.external_id)+1)='axm_'||substr(c.external_id,5)||'_' " +
      "AND substr(m.external_msg_id,length(c.external_id)+2) GLOB '[1-9]*' " +
      "AND substr(m.external_msg_id,length(c.external_id)+2) NOT GLOB '*[^0-9]*'",
      since,
    );
    const state = query(
      dir, "wecom_ax_state.db",
      "SELECT (SELECT tick FROM ax2_clock) AS tick, " +
      "(SELECT coalesce(sum(pending),0) FROM ax2_due) AS pendingUnread, " +
      "(SELECT count(*) FROM ax2_outbox) AS awaitingGatewayAck, " +
      "(SELECT count(*) FROM ax2_attempts) AS totalSendAttempts",
    );
    console.log(JSON.stringify({ inbound, distinctInbound, duplicates: inbound - distinctInbound, ...state }));
  } catch {
    console.error("无法读取两份完整的本机桥状态，未获得统计。");
    process.exitCode = 1;
  }
}
