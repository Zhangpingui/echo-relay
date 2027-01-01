import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AxHealth, BridgeMessageReceivedFrame } from "@echo-relay/shared";
import type { WeComSendResult } from "./index.js";

export interface SidebarRow {
  name: string;
  hint: string;
  preview: string;
  unread: number;
  selected: boolean;
}

export interface AxBinding {
  id: string;
  name: string;
  hint: string;
  context: string;
  preview: string;
  unread: number;
  observed: number;
  window: string;
  seq: number;
  trigger: string;
  tail: string;
}

export interface ReadJob extends AxBinding {
  // Ephemeral scan evidence. The persisted preview column contains only its digest.
  sidebarPreview: string;
  ticket: number;
  pending: number;
  selected: number;
  failures: number;
}

interface Intent {
  key: string;
  digest: string;
  binding: string;
  trigger: string;
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const nameKey = (name: string) => name.trim().normalize("NFC").toLowerCase();
export const unknown = (): WeComSendResult => ({
  ok: false,
  deliveryState: "unknown",
  externalSentId: null,
  errorCode: "SEND_OUTCOME_UNKNOWN",
  errorMessage: "发送结果待核对，请先查看企业微信原会话。助手不会再次发送。",
});
export const blocked = (errorCode = "AX_RECHECK_FAILED"): WeComSendResult => ({
  ok: false,
  deliveryState: "not_attempted",
  externalSentId: null,
  errorCode,
  errorMessage:
    errorCode === "AX_CHECK_DRAFT"
      ? "已停止操作，请在企微查看输入框中的草稿。"
      : "来信、身份或用户操作状态无法复核，未执行发送。",
});

/**
 * Only the diagnostic keys are shared with the old helper. Name-based
 * snapshots and fingerprints can never authorize an ax2 binding.
 */
export class AxState {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA busy_timeout = 1500;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS runtime_meta (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ax2_clock (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1), context TEXT NOT NULL, tick INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ax2_bindings (
        id TEXT PRIMARY KEY, lookup TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hint TEXT NOT NULL,
        context TEXT NOT NULL, preview TEXT NOT NULL, unread INTEGER NOT NULL, observed INTEGER NOT NULL,
        selected INTEGER NOT NULL, window TEXT NOT NULL DEFAULT '[]', seq INTEGER NOT NULL DEFAULT 0,
        trigger TEXT NOT NULL DEFAULT '', tail TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS ax2_due (
        ticket INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL UNIQUE REFERENCES ax2_bindings(id) ON DELETE CASCADE,
        pending INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS ax2_outbox (
        position INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, binding TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ax2_outbox_binding ON ax2_outbox(binding);
      CREATE TABLE IF NOT EXISTS ax2_attempts (
        key TEXT PRIMARY KEY, digest TEXT NOT NULL, binding TEXT NOT NULL, trigger TEXT NOT NULL,
        reserved INTEGER NOT NULL DEFAULT 1, receipt TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ax2_sent_once ON ax2_attempts(binding,trigger) WHERE reserved=1;
    `);
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private lastPollAt = 0;

  getAxHealth(): AxHealth {
    const row = this.db
      .prepare(
        `SELECT
      (SELECT value FROM runtime_meta WHERE key='last_ax_poll_status') AS poll,
      (SELECT value FROM runtime_meta WHERE key='last_ax_read_status') AS lastRead,
      (SELECT COUNT(*) FROM ax2_due) AS waiting,
      (SELECT COUNT(*) FROM ax2_due WHERE failures>0) AS incomplete,
      (SELECT COUNT(*) FROM ax2_outbox) AS unconfirmed`,
      )
      .get()!;
    const status: AxHealth["status"] =
      !this.lastPollAt || Date.now() - this.lastPollAt > 60_000
        ? "waiting"
        : row.poll === "AX_SIDEBAR_UNAVAILABLE"
          ? "sidebar_unavailable"
          : String(row.poll).startsWith("AX_AMBIGUOUS:")
            ? "identity_conflict"
            : row.incomplete || row.lastRead === "AX_PARTIAL_TAIL"
              ? "observation_incomplete"
              : row.lastRead === "AX_WINDOW_GAP"
                ? "gap"
                : row.waiting
                  ? "read_pending"
                  : "observing";
    return { status, pendingReads: Number(row.waiting), pendingAck: Number(row.unconfirmed) };
  }

  diagnostic(key: string, value: string) {
    if (key === "last_ax_poll_status") this.lastPollAt = Date.now();
    this.db
      .prepare(`INSERT OR REPLACE INTO runtime_meta (key,value,updated_at) VALUES (?,?,?)`)
      .run(key, value, new Date().toISOString());
  }

  binding(name: string): AxBinding | undefined {
    return this.db.prepare("SELECT * FROM ax2_bindings WHERE lookup=?").get(nameKey(name)) as
      | AxBinding
      | undefined;
  }

  hasRecentSidebar(): boolean {
    // The clock survives restarts and failed scans. Only this process's last
    // successful poll can substantiate a cached list of visible contacts.
    if (!this.lastPollAt || Date.now() - this.lastPollAt > 60_000) return false;
    const status = this.db.prepare("SELECT value FROM runtime_meta WHERE key='last_ax_poll_status'").get()?.value;
    return typeof status === "string" && (status.startsWith("ok:") || status.startsWith("AX_AMBIGUOUS:"));
  }

  activeBindings(): Array<AxBinding & { selected: number }> {
    return this.db
      .prepare(
        `SELECT * FROM ax2_bindings
         WHERE observed = (SELECT tick FROM ax2_clock)
         ORDER BY selected DESC, name ASC`,
      )
      .all() as unknown as Array<AxBinding & { selected: number }>;
  }

  lastConflictCount(): number {
    const row = this.db
      .prepare("SELECT value FROM runtime_meta WHERE key='last_ax_poll_status'")
      .get() as { value?: string } | undefined;
    const val = String(row?.value ?? "");
    if (!val.startsWith("AX_AMBIGUOUS:")) return 0;
    const count = Number(val.slice("AX_AMBIGUOUS:".length));
    return Number.isSafeInteger(count) && count > 0 ? count : 0;
  }

  retire(id: string) {
    // Outbox and send reservations deliberately survive loss of identity.
    this.db.prepare("DELETE FROM ax2_bindings WHERE id=?").run(id);
  }

  scan(
    context: string,
    rows: SidebarRow[],
    limit: number,
    emitInitial: boolean,
    currentOnly: boolean,
  ): ReadJob[] {
    return this.transaction(() => {
      const previous = this.db.prepare("SELECT context,tick FROM ax2_clock").get();
      const cold = previous?.context !== context;
      const tick = Number(previous?.tick ?? 0) + 1;
      if (cold) this.db.exec("DELETE FROM ax2_bindings");
      this.db.prepare("INSERT OR REPLACE INTO ax2_clock VALUES (1,?,?)").run(context, tick);
      const grouped = new Map<string, SidebarRow[]>();
      for (const row of rows) {
        const key = nameKey(row.name);
        const peers = grouped.get(key);
        if (peers) peers.push(row);
        else grouped.set(key, [row]);
      }
      let conflicts = 0;
      for (const [lookup, candidates] of grouped) {
        const row = candidates[0];
        let old = this.binding(row.name);
        const reappeared = old && old.observed !== tick - 1;
        const changedIdentity =
          old && (candidates.length !== 1 || old.name !== row.name || old.hint !== row.hint);
        const unfinished =
          reappeared && old && !changedIdentity
            ? this.db.prepare("SELECT pending FROM ax2_due WHERE binding=?").get(old.id)
            : undefined;
        const previousUnread = old?.unread ?? 0;
        if (old && (changedIdentity || reappeared)) {
          this.retire(old.id);
          old = undefined;
        }
        if (candidates.length !== 1) {
          conflicts++;
          continue;
        }
        const id = old?.id ?? "ax2_" + randomUUID();
        const preview = digest(row.preview);
        const changed = !!old && old.preview !== preview;
        this.db
          .prepare(
            `INSERT INTO ax2_bindings (id,lookup,name,hint,context,preview,unread,observed,selected)
            VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            preview=excluded.preview,unread=excluded.unread,observed=excluded.observed,selected=excluded.selected`,
          )
          .run(id, lookup, row.name, row.hint, context, preview, row.unread, tick, Number(row.selected));
        // Do not open existing unread conversations during ordinary cold startup.
        // A returning row cannot inherit the old window or any permission.
        // Still inspect a previously queued change using only current evidence.
        const increase =
          cold && !emitInitial
            ? 0
            : Math.min(
                row.unread,
                Math.max(0, row.unread - previousUnread) + Number(unfinished?.pending ?? 0),
              );
        if (!row.selected && !increase && !changed && !unfinished) continue;
        this.db
          .prepare(
            `INSERT INTO ax2_due (binding,pending) VALUES (?,?)
          ON CONFLICT(binding) DO UPDATE SET pending=MIN(10000,ax2_due.pending+excluded.pending)`,
          )
          .run(id, increase);
      }
      this.diagnostic("last_ax_poll_status", conflicts ? "AX_AMBIGUOUS:" + conflicts : "ok:" + rows.length);
      const jobs = this.db
        .prepare(
          `SELECT b.*,d.ticket,d.pending,d.failures FROM ax2_due d
        JOIN ax2_bindings b ON b.id=d.binding
        WHERE d.due<=? AND b.observed=? AND (?=0 OR b.selected=1) ORDER BY d.ticket LIMIT ?`,
        )
        .all(tick, tick, Number(currentOnly), limit) as unknown as Omit<ReadJob, "sidebarPreview">[];
      return jobs.map((job) => ({
        ...job,
        sidebarPreview: grouped.get(nameKey(job.name))?.[0]?.preview ?? "",
      }));
    });
  }

  private stillDue(job: ReadJob) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM ax2_due d JOIN ax2_bindings b ON d.binding=b.id
      WHERE d.ticket=? AND b.id=? AND b.observed=? AND b.observed=(SELECT tick FROM ax2_clock)`,
      )
      .get(job.ticket, job.id, job.observed);
  }

  retry(job: ReadJob) {
    this.transaction(() => {
      if (!this.stillDue(job)) return;
      this.db.prepare("DELETE FROM ax2_due WHERE ticket=?").run(job.ticket);
      this.db
        .prepare("INSERT INTO ax2_due(binding,pending,failures,due) VALUES (?,?,?,?)")
        .run(job.id, job.pending, job.failures + 1, job.observed + Math.min(32, 2 ** job.failures));
      this.diagnostic("last_ax_read_status", "AX_OBSERVATION_INCOMPLETE");
    });
  }

  commitRead(
    job: ReadJob,
    keys: string[],
    frames: BridgeMessageReceivedFrame[],
    trigger: string,
    tail: string,
    gap: boolean,
    partial = false,
  ) {
    return this.transaction(() => {
      if (!this.stillDue(job)) return [];
      const insert = this.db.prepare("INSERT INTO ax2_outbox (event_id,binding,payload) VALUES (?,?,?)");
      for (const f of frames) insert.run(f.event_id, job.id, JSON.stringify(f));
      this.db
        .prepare("UPDATE ax2_bindings SET window=?, seq=seq+?, trigger=?, tail=? WHERE id=?")
        .run(JSON.stringify(keys), frames.length, trigger, tail, job.id);
      this.db.prepare("DELETE FROM ax2_due WHERE ticket=?").run(job.ticket);
      if (gap && !frames.length) {
        // A disjoint window may belong to somebody else under the same
        // visible label. Keep its new baseline but retire all old authority.
        this.db
          .prepare("UPDATE ax2_bindings SET id=?,seq=0,trigger='',tail='' WHERE id=?")
          .run("ax2_" + randomUUID(), job.id);
      }
      this.diagnostic("last_ax_read_status", gap ? "AX_WINDOW_GAP" : partial ? "AX_PARTIAL_TAIL" : "ok");
      return frames;
    });
  }

  pendingInbound(): BridgeMessageReceivedFrame[] {
    return this.db
      .prepare("SELECT payload FROM ax2_outbox ORDER BY position")
      .all()
      .map((r) => JSON.parse(String(r.payload)) as BridgeMessageReceivedFrame);
  }

  confirmInbound(eventId: string) {
    this.db.prepare("DELETE FROM ax2_outbox WHERE event_id=?").run(eventId);
  }

  eligible(intent: Intent): AxBinding | undefined {
    return this.db
      .prepare(
        `SELECT * FROM ax2_bindings b WHERE b.id=? AND b.trigger=? AND b.tail<>''
      AND b.observed=(SELECT tick FROM ax2_clock)
      AND NOT EXISTS(SELECT 1 FROM ax2_due WHERE binding=b.id)
      AND NOT EXISTS(SELECT 1 FROM ax2_outbox WHERE binding=b.id)`,
      )
      .get(intent.binding, intent.trigger) as AxBinding | undefined;
  }

  replay(intent: Intent): WeComSendResult | undefined {
    const same = this.db.prepare("SELECT digest,receipt FROM ax2_attempts WHERE key=?").get(intent.key);
    if (same) {
      if (intent.digest !== same.digest) return blocked("AX_INTENT_CONFLICT");
      return same.receipt ? (JSON.parse(String(same.receipt)) as WeComSendResult) : unknown();
    }
    const attempted = this.db
      .prepare("SELECT receipt FROM ax2_attempts WHERE binding=? AND trigger=? AND reserved=1")
      .get(intent.binding, intent.trigger);
    if (attempted) {
      if (!attempted.receipt || JSON.parse(String(attempted.receipt)).deliveryState === "unknown")
        return unknown();
      return blocked("AX_ALREADY_ATTEMPTED");
    }
  }

  reserve(intent: Intent, tail: string): WeComSendResult | undefined {
    return this.transaction(() => {
      const existing = this.replay(intent);
      if (existing) return existing;
      if (this.eligible(intent)?.tail !== tail) return blocked();
      this.db
        .prepare("INSERT INTO ax2_attempts(key,digest,binding,trigger) VALUES (?,?,?,?)")
        .run(intent.key, intent.digest, intent.binding, intent.trigger);
    });
  }

  finish(intent: Intent, receipt: WeComSendResult) {
    // A missing receipt (crash) is an irrevocable unknown. Only an explicit
    // pre-trigger refusal allows a fresh manual decision for the same message.
    this.db
      .prepare("UPDATE ax2_attempts SET receipt=?,reserved=? WHERE key=? AND receipt IS NULL")
      .run(JSON.stringify(receipt), Number(receipt.deliveryState !== "not_attempted"), intent.key);
  }
}
