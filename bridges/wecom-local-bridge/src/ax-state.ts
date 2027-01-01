import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AX_BUTTON_UNAVAILABLE, AX_PREWRITE_HOLD, type AxHealth, type BridgeMessageReceivedFrame } from "@echo-relay/shared";
import type { WeComSendResult } from "./index.js";
import { AxRecovery, type AnchorState } from "./ax-recovery.js";

export interface SidebarRow {
  name: string;
  hint: string;
  preview: string;
  unread: number;
  selected: boolean;
  dot?: boolean;
}

export interface AxBinding {
  id: string;
  name: string;
  hint: string;
  context: string;
  preview: string;
  unread: number;
  observed: number;
  dot: number;
  selected: number;
  window: string;
  seq: number;
  trigger: string;
  tail: string;
  sidebar_gap: "absent" | "verify" | null;
}

export interface ReadJob extends AxBinding {
  // Ephemeral scan evidence. The persisted preview column contains only its digest.
  sidebarPreview: string;
  ticket: number;
  pending: number;
  failures: number;
  recovery: boolean;
  uncounted: boolean;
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

export const prewriteHold = (): WeComSendResult => ({
  ...blocked(AX_PREWRITE_HOLD.code),
  errorMessage: AX_PREWRITE_HOLD.message,
});

/**
 * Only the diagnostic keys are shared with the old helper. Name-based
 * snapshots and fingerprints can never authorize an ax2 binding.
 */
export class AxState {
  readonly recovery: AxRecovery;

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
        selected INTEGER NOT NULL, dot INTEGER NOT NULL DEFAULT 0, window TEXT NOT NULL DEFAULT '[]', seq INTEGER NOT NULL DEFAULT 0,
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
    const columns = db.prepare("PRAGMA table_info(ax2_bindings)").all();
    if (!columns.some((row) => row.name === "dot")) {
      db.exec("ALTER TABLE ax2_bindings ADD COLUMN dot INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some((row) => row.name === "sidebar_gap")) {
      db.exec("ALTER TABLE ax2_bindings ADD COLUMN sidebar_gap TEXT");
    }
    this.recovery = new AxRecovery(db);
    // No process may resume an outstanding send just because it happened to
    // reopen the database inside the previous owner's 60 second poll lease.
    if (db.prepare("SELECT 1 FROM ax2_clock").get()) {
      this.transaction(() => this.recovery.pause("unavailable"));
    }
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
  private roster?: { ids: string; revision: string };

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
    const status = this.db
      .prepare("SELECT value FROM runtime_meta WHERE key='last_ax_poll_status'")
      .get()?.value;
    return typeof status === "string" && (status.startsWith("ok:") || status.startsWith("AX_AMBIGUOUS:"));
  }

  activeBindings(): Array<AxBinding & { selected: number }> {
    return this.db
      .prepare(
        `SELECT * FROM ax2_bindings
         WHERE observed = (SELECT tick FROM ax2_clock) AND sidebar_gap IS NULL
         ORDER BY selected DESC, name ASC`,
      )
      .all() as unknown as Array<AxBinding & { selected: number }>;
  }

  // This random revision lives for one observed set of binding IDs. Do not
  // derive it from contact data or refresh it on sorting, selection or unread.
  bindingRevision(): string | undefined {
    if (this.recovery.paused || !this.hasRecentSidebar()) return undefined;
    const ids = this.db
      .prepare("SELECT id FROM ax2_bindings WHERE observed=(SELECT tick FROM ax2_clock) AND sidebar_gap IS NULL ORDER BY id")
      .all().map((row) => row.id).join("\n");
    if (this.roster?.ids !== ids) this.roster = { ids, revision: randomUUID() };
    return this.roster.revision;
  }

  lastConflictCount(): number {
    const row = this.db.prepare("SELECT value FROM runtime_meta WHERE key='last_ax_poll_status'").get() as
      | { value?: string }
      | undefined;
    const val = String(row?.value ?? "");
    if (!val.startsWith("AX_AMBIGUOUS:")) return 0;
    const count = Number(val.slice("AX_AMBIGUOUS:".length));
    return Number.isSafeInteger(count) && count > 0 ? count : 0;
  }

  retire(id: string) {
    // Outbox and send reservations deliberately survive loss of identity.
    this.recovery.retire(id);
    this.db.prepare("DELETE FROM ax2_bindings WHERE id=?").run(id);
  }

  // Passive samples do not advance the normal scan clock. Remember omissions
  // across restart, but never treat a missing/empty accessibility tree as a list.
  private noteMissingRows(rows: SidebarRow[], counts: Map<string, number>) {
    if (!rows.length) return;
    const previous = this.db.prepare(
      "SELECT id,lookup,name,hint,window,sidebar_gap FROM ax2_bindings WHERE observed=(SELECT tick FROM ax2_clock)",
    ).all();
    const known = new Map(previous.map((row) => [row.lookup, row]));
    // A minimized tree may expose only part of the original sidebar. In
    // that case a suspended approval can still be checked against its full
    // transcript. A single phrase (including repetitions) is not an anchor.
    const subset = rows.length < previous.length && rows.every((row) => {
      const old = known.get(nameKey(row.name));
      return old?.name === row.name && old.hint === row.hint && counts.get(nameKey(row.name)) === 1;
    });
    const mark = this.db.prepare("UPDATE ax2_bindings SET sidebar_gap=? WHERE id=?");
    for (const old of previous) {
      if (old.sidebar_gap === "absent" || counts.has(String(old.lookup))) continue;
      const verify = subset && this.recovery.passiveReview(String(old.id)) &&
        new Set(JSON.parse(String(old.window))).size > 1;
      const gap = verify ? "verify" : "absent";
      if (gap !== old.sidebar_gap) mark.run(gap, old.id);
    }
  }

  interrupt(reason: "minimized" | "unavailable", context?: string, rows: SidebarRow[] = []) {
    this.transaction(() => {
      this.recovery.pause(reason);
      this.diagnostic("last_ax_poll_status", "AX_SIDEBAR_UNAVAILABLE");
      if (!context) return;
      const clock = this.db.prepare("SELECT context,tick FROM ax2_clock").get();
      if (clock && clock.context !== context) {
        this.recovery.changeContext();
        this.db.exec("DELETE FROM ax2_bindings");
      }
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(nameKey(row.name), (counts.get(nameKey(row.name)) ?? 0) + 1);
      if (clock?.context === context) this.noteMissingRows(rows, counts);
      for (const row of rows) {
        const key = nameKey(row.name);
        const old = this.binding(row.name);
        const compatible =
          clock?.context === context &&
          old?.context === context &&
          old.observed === clock.tick &&
          counts.get(key) === 1 &&
          old.name === row.name &&
          old.hint === row.hint;
        if (!old || !compatible) {
          // Even a passive scan can disprove identity. A later single row
          // cannot undo a previously observed name collision or account change.
          if (old) this.retire(old.id);
          // Unattributed hints can raise a warning, never a read or a new binding.
          if (row.unread || row.dot)
            this.recovery.note(
              digest(JSON.stringify([context, key, row.hint])),
              row.unread || 1,
              clock?.context !== context ? "context_changed" : "window_gap",
            );
          continue;
        }
        const rise = Math.max(0, row.unread - old.unread);
        const dot = row.dot && !row.unread && !old.dot && !old.unread;
        if (!rise && !dot) continue;
        const due = this.db.prepare("SELECT pending FROM ax2_due WHERE binding=?").get(old.id);
        // The maximum observed count is a hint, not a stream of new arrivals.
        this.recovery.note(old.id, Number(due?.pending ?? 0) + (dot ? 1 : rise), "pending", dot);
      }
    });
  }

  scan(
    context: string,
    rows: SidebarRow[],
    limit: number,
    emitInitial: boolean,
    currentOnly: boolean,
    anchor?: AnchorState,
  ): ReadJob[] {
    return this.transaction(() => {
      const previous = this.db.prepare("SELECT context,tick FROM ax2_clock").get();
      const cold = previous?.context !== context;
      const tick = Number(previous?.tick ?? 0) + 1;
      const offBottom = anchor === "not_at_bottom";
      const wasOffBottom = this.recovery.offBottom;
      const resumed = this.recovery.paused || (wasOffBottom && !offBottom);
      if (offBottom && !wasOffBottom && !resumed) this.recovery.suspendReplies();
      if (cold) {
        if (previous) this.recovery.changeContext();
        this.db.exec("DELETE FROM ax2_bindings");
      }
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
        const preview = digest(row.preview);
        const reappeared = old && (
          old.observed !== tick - 1 || old.sidebar_gap === "absent" ||
          (old.sidebar_gap === "verify" &&
            (row.unread > 0 || row.dot || preview !== old.preview || !this.recovery.passiveReview(old.id)))
        );
        const changedIdentity =
          old && (candidates.length !== 1 || old.name !== row.name || old.hint !== row.hint);
        const unfinished =
          reappeared && old && !changedIdentity
            ? this.db.prepare("SELECT pending FROM ax2_due WHERE binding=?").get(old.id)
            : undefined;
        const previousUnread = old?.unread ?? 0;
        const previousId = old?.id;
        const watch = old && !changedIdentity ? this.recovery.pending(old.id) : null;
        const same = old && !reappeared && !changedIdentity;
        const wasPending =
          same && watch !== null
            ? Number(
                this.db.prepare("SELECT pending FROM ax2_due WHERE binding=?").get(old!.id)?.pending ?? 0,
              )
            : 0;
        const outstanding = Math.max(Number(unfinished?.pending ?? 0), watch ?? 0);
        const canCarryHint = reappeared && !changedIdentity && outstanding > 0 && row.unread >= outstanding;
        if (old && canCarryHint) {
          // Recheck only the *current* badge. No transcript or grant crosses a retired identity.
          this.recovery.discard(old.id);
          this.db.prepare("DELETE FROM ax2_due WHERE binding=?").run(old.id);
        }
        if (old && (changedIdentity || reappeared)) {
          // The badge may already be cleared by another client. A changed
          // preview across an observed omission still needs an owner check.
          if (old.sidebar_gap && !changedIdentity && !row.unread && !row.dot && preview !== old.preview)
            this.recovery.note(old.id, 0, "window_gap");
          this.retire(old.id);
          old = undefined;
        }
        if (candidates.length !== 1) {
          conflicts++;
          continue;
        }
        const id = old?.id ?? "ax2_" + randomUUID();
        const changed = !!old && old.preview !== preview;
        const dot = !!row.dot && !row.unread && !!old && !old.dot && !old.unread;
        this.db
          .prepare(
            `INSERT INTO ax2_bindings (id,lookup,name,hint,context,preview,unread,observed,selected,dot)
            VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            preview=excluded.preview,unread=excluded.unread,observed=excluded.observed,selected=excluded.selected,dot=excluded.dot`,
          )
          .run(
            id,
            lookup,
            row.name,
            row.hint,
            context,
            preview,
            row.unread,
            tick,
            Number(row.selected),
            Number(!!row.dot),
          );
        // Do not open existing unread conversations during ordinary cold startup.
        // A returning row cannot inherit the old window or any permission.
        // Still inspect a previously queued change using only current evidence.
        let increase =
          cold && !emitInitial
            ? 0
            : Math.min(row.unread, Math.max(0, row.unread - previousUnread) + (reappeared ? outstanding : 0));
        if (dot) increase = Math.max(increase, 1);
        if (same && watch !== null) {
          // A mobile client may already have cleared the badge by the time the
          // desktop can verify text. Require the original row and fresh evidence.
          if (old!.window !== "[]" || changed || row.unread)
            increase = Math.max(increase, watch - wasPending);
          else if (watch > wasPending) {
            this.recovery.note(id, watch, "window_gap");
            this.recovery.discard(id);
          }
        }
        const recovering =
          dot ||
          resumed ||
          old?.sidebar_gap === "verify" ||
          watch !== null ||
          !!unfinished ||
          !!reappeared ||
          (!!previousId && previousId !== id) ||
          (!!anchor && anchor !== "ready");
        // A returned row with no current unread evidence must not inherit
        // a retired row's empty retry. Keep genuine gaps in the review ledger.
        const newlySelected = row.selected && !old?.selected;
        const inspect =
          (row.selected && (limit > 0 || resumed)) ||
          increase > 0 ||
          changed ||
          (same && watch !== null && old!.window !== "[]");
        if (!inspect) {
          // A contacts-only scan can observe a manual selection first. Release
          // any existing backoff without enrolling a new read on its behalf.
          if (newlySelected && old) this.db.prepare("UPDATE ax2_due SET due=0 WHERE binding=?").run(id);
          continue;
        }
        if (recovering)
          this.recovery.note(
            id,
            Math.max(increase, same ? (watch ?? 0) : 0),
            "pending",
            dot || !!((resumed || offBottom) && changed && !increase && !wasPending && old?.window === "[]"),
          );
        // Only fresh evidence renews a failed background attempt. retry()
        // keeps its checkpoint, so success still requires manual review.
        const fresh = changed || increase > 0;
        this.db
          .prepare(
            `INSERT INTO ax2_due (binding,pending) VALUES (?,?)
          ON CONFLICT(binding) DO UPDATE SET pending=MIN(10000,ax2_due.pending+excluded.pending),
            failures=CASE WHEN ? THEN 0 ELSE ax2_due.failures END,
            due=CASE WHEN ? THEN 0 ELSE ax2_due.due END`,
          )
          .run(id, Math.min(10000, increase), Number(fresh), Number(resumed || fresh || newlySelected));
      }
      this.recovery.resume(anchor ?? (wasOffBottom ? "unverified" : undefined));
      this.diagnostic("last_ax_poll_status", conflicts ? "AX_AMBIGUOUS:" + conflicts : "ok:" + rows.length);
      // Keep observing badges and identity while the user reads history.
      // Neither the selected chat nor a background switch can prove its tail.
      if (offBottom) return [];
      // Park failed zero-count work before LIMIT so it cannot monopolize
      // window switches. A badge cleared on another client stays in d.pending.
      const jobs = this.db
        .prepare(
          `SELECT b.*,d.ticket,d.pending,d.failures FROM ax2_due d
        JOIN ax2_bindings b ON b.id=d.binding
        WHERE d.due<=? AND b.observed=? AND (?=0 OR b.selected=1)
          AND (b.selected=1 OR d.pending>0 OR d.failures=0)
        ORDER BY d.ticket LIMIT ?`,
        )
        .all(tick, tick, Number(currentOnly || (!!anchor && anchor !== "ready")), limit) as unknown as Omit<
        ReadJob,
        "sidebarPreview" | "recovery" | "uncounted"
      >[];
      return jobs.map((job) => ({
        ...job,
        recovery: job.failures > 0 || this.recovery.pending(job.id) !== null,
        uncounted: this.recovery.uncounted(job.id),
        sidebarPreview: grouped.get(nameKey(job.name))?.[0]?.preview ?? "",
      }));
    });
  }

  acknowledge(reviewId: string) {
    return this.transaction(() => this.recovery.acknowledge(reviewId));
  }

  passiveBinding(context: string, rows: SidebarRow[]): AxBinding | null {
    const selected = rows.filter((row) => row.selected);
    if (selected.length !== 1 || !this.recovery.paused) return null;
    const row = selected[0];
    const old = this.binding(row.name);
    if (
      !old?.selected ||
      old.sidebar_gap ||
      old.window === "[]" ||
      old.context !== context ||
      old.name !== row.name ||
      old.hint !== row.hint ||
      rows.filter((item) => nameKey(item.name) === nameKey(row.name)).length !== 1
    )
      return null;
    const tick = this.db.prepare("SELECT tick FROM ax2_clock WHERE context=?").get(context)?.tick;
    return tick === old.observed ? old : null;
  }

  // The passive path owns no tail token. It can append messages but never
  // enroll an identity or restore a send capability. Only a subsequent normal
  // verified read can make its last incoming message available for approval.
  commitPassive(
    old: AxBinding,
    row: SidebarRow,
    keys: string[],
    frames: BridgeMessageReceivedFrame[],
    lateBadge = false,
  ) {
    return this.transaction(() => {
      const same = this.passiveBinding(old.context, [row]);
      if (
        !same ||
        same.id !== old.id ||
        old.seq !== same.seq ||
        same.window !== old.window ||
        same.trigger ||
        same.tail ||
        frames.some((f) => f.contact.external_id !== old.id || f.meta.wecom_recovered !== true)
      )
        return [];
      this.recovery.passiveVerifiedAt = new Date().toISOString();
      const hints = this.recovery.pending(old.id) ?? 0;
      if (!frames.length) {
        // Body and badge often repaint one sample apart. Reconcile only a
        // single adjacent hint against the unchanged, just-captured message.
        // This never generates a frame, a tail token or an automatic grant.
        if (
          lateBadge &&
          hints === 1 &&
          old.unread === 0 &&
          !old.dot &&
          (row.unread === 1 || (!row.unread && row.dot)) &&
          keys.length >= 3 &&
          JSON.stringify(keys) === old.window &&
          this.recovery.passiveReview(old.id)
        ) {
          this.db
            .prepare("UPDATE ax2_bindings SET unread=?,dot=? WHERE id=?")
            .run(row.unread, Number(!!row.dot), old.id);
          this.recovery.discard(old.id);
          this.recovery.note(old.id, 0);
        }
        return [];
      }
      if (hints > frames.filter((f) => f.direction === "inbound").length) return [];
      const insert = this.db.prepare("INSERT INTO ax2_outbox(event_id,binding,payload) VALUES(?,?,?)");
      for (const frame of frames) insert.run(frame.event_id, old.id, JSON.stringify(frame));
      this.db
        .prepare("UPDATE ax2_bindings SET window=?,seq=seq+?,unread=?,dot=? WHERE id=?")
        .run(JSON.stringify(keys), frames.length, row.unread, Number(!!row.dot), old.id);
      this.db.prepare("DELETE FROM ax2_due WHERE binding=?").run(old.id);
      this.db.prepare("DELETE FROM ax2_passive_review WHERE binding=?").run(old.id);
      const last = frames.at(-1)!;
      if (last.direction === "inbound" && last.msg_type === "text") {
        this.db.prepare("INSERT INTO ax2_passive_review VALUES(?,?)").run(old.id, last.external_msg_id);
      }
      this.recovery.discard(old.id);
      this.recovery.note(old.id, 0);
      return frames;
    });
  }

  // Explicitly importing an existing visible tail is distinct from witnessing
  // a new arrival. Never turn a previous send, queue or read into a fresh ID.
  importSelected(binding: AxBinding, keys: string[], frame: BridgeMessageReceivedFrame, tail: string) {
    return this.transaction(() => {
      if (
        this.recovery.paused ||
        !tail ||
        !keys.length ||
        frame.meta.wecom_recovered !== true ||
        frame.contact.external_id !== binding.id ||
        frame.direction !== "inbound"
      )
        return false;
      const updated = this.db
        .prepare(
          `UPDATE ax2_bindings SET window=?,seq=1,trigger=?,tail=?
        WHERE id=? AND seq=0 AND selected=1 AND observed=? AND observed=(SELECT tick FROM ax2_clock)
        AND trigger='' AND tail='' AND NOT EXISTS(SELECT 1 FROM ax2_due WHERE binding=?)
        AND NOT EXISTS(SELECT 1 FROM ax2_outbox WHERE binding=?)`,
        )
        .run(
          JSON.stringify(keys),
          frame.external_msg_id,
          tail,
          binding.id,
          binding.observed,
          binding.id,
          binding.id,
        );
      if (!updated.changes) return false;
      this.db
        .prepare("INSERT INTO ax2_outbox (event_id,binding,payload) VALUES (?,?,?)")
        .run(frame.event_id, binding.id, JSON.stringify(frame));
      this.recovery.verified(binding.id, true, frame.external_msg_id, false, false, 0);
      return true;
    });
  }

  stillDue(job: ReadJob) {
    return (
      !this.recovery.paused &&
      !!this.db
        .prepare(
          `SELECT 1 FROM ax2_due d JOIN ax2_bindings b ON d.binding=b.id
      WHERE d.ticket=? AND b.id=? AND b.observed=? AND b.observed=(SELECT tick FROM ax2_clock)`,
        )
        .get(job.ticket, job.id, job.observed)
    );
  }

  retry(job: ReadJob) {
    this.transaction(() => {
      if (!this.stillDue(job)) return;
      this.recovery.note(job.id, job.pending);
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
      // Only the selected, double-read suspended trigger can re-establish
      // the previous identity. Neither a partial redraw nor a new row may
      // publish frames under the old authorization.
      if (job.sidebar_gap && (!job.selected || gap || partial || frames.length || !trigger ||
          trigger !== this.recovery.passiveReview(job.id))) {
        gap = true;
        frames = [];
        trigger = tail = "";
      }
      const insert = this.db.prepare("INSERT INTO ax2_outbox (event_id,binding,payload) VALUES (?,?,?)");
      for (const f of frames) insert.run(f.event_id, job.id, JSON.stringify(f));
      this.db
        .prepare("UPDATE ax2_bindings SET window=?, seq=seq+?, trigger=?, tail=?, sidebar_gap=NULL WHERE id=?")
        .run(JSON.stringify(keys), frames.length, trigger, tail, job.id);
      this.db.prepare("DELETE FROM ax2_due WHERE ticket=?").run(job.ticket);
      // A background sample may observe changes, but cannot renew an old
      // approval. Wait for the person to select that conversation again.
      this.recovery.verified(
        job.id,
        job.recovery,
        trigger,
        gap,
        partial,
        job.pending,
        !job.selected && !gap && !frames.length && !trigger,
      );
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

  eligible(intent: Pick<Intent, "binding" | "trigger">): AxBinding | undefined {
    return this.db
      .prepare(
        `SELECT * FROM ax2_bindings b WHERE b.id=? AND b.trigger=? AND b.tail<>''
      AND b.observed=(SELECT tick FROM ax2_clock) AND b.sidebar_gap IS NULL
      AND NOT EXISTS(SELECT 1 FROM ax2_due WHERE binding=b.id)
      AND NOT EXISTS(SELECT 1 FROM ax2_outbox WHERE binding=b.id)`,
      )
      .get(intent.binding, intent.trigger) as AxBinding | undefined;
  }

  // A pending read is not usable for dispatch. It can only explain why
  // an otherwise matching review has to wait for a fresh proof.
  waitingForRead(binding: string, trigger: string, name: string, hint: string): boolean {
    // The scan and per-chat reads take separate turns on the owner lock.
    // Even a normal read with zero failures can still be queued here.
    return !!this.db.prepare(`
      SELECT 1 FROM ax2_bindings b
      WHERE b.id=? AND b.trigger=? AND b.name=? AND b.hint=? AND b.tail<>''
      AND b.observed=(SELECT tick FROM ax2_clock) AND b.sidebar_gap IS NULL
      AND (EXISTS(SELECT 1 FROM ax2_due WHERE binding=b.id)
        OR EXISTS(SELECT 1 FROM ax2_outbox WHERE binding=b.id))
    `).get(binding, trigger, name, hint);
  }

  canApprove(binding: string, trigger: string): boolean {
    return (
      !!this.eligible({ binding, trigger }) &&
      !this.db
        .prepare("SELECT 1 FROM ax2_attempts WHERE binding=? AND trigger=? AND reserved=1")
        .get(binding, trigger)
    );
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

  // The original command must remain a refusal even after the window returns.
  // Also prevent another countdown from reclaiming this exact incoming message.
  holdBeforeReservation(
    intent: Intent,
    reason?: typeof AX_BUTTON_UNAVAILABLE.code | "AX_APPROVAL_BUSY" | "AX_APPROVAL_WAITING",
  ): WeComSendResult {
    return this.transaction(() => {
      const existing = this.replay(intent);
      if (existing) return existing;
      const receipt = !reason ? prewriteHold() : reason === AX_BUTTON_UNAVAILABLE.code
        ? { ...blocked(reason), errorMessage: AX_BUTTON_UNAVAILABLE.message }
        : blocked(reason);
      this.db.prepare(
        "INSERT INTO ax2_attempts(key,digest,binding,trigger,receipt,reserved) VALUES (?,?,?,?,?,0)",
      ).run(intent.key, intent.digest, intent.binding, intent.trigger, JSON.stringify(receipt));
      this.requireManualReview(intent);
      return receipt;
    });
  }

  private requireManualReview(intent: Intent) {
    // During recovery a passive review may already have replaced the trigger.
    // Never overwrite another message's review or grant a new send proof.
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ax2_manual_triggers(binding,trigger)
         SELECT id,trigger FROM ax2_bindings WHERE id=? AND trigger=? AND trigger<>''`,
      )
      .run(intent.binding, intent.trigger);
  }

  finish(intent: Intent, receipt: WeComSendResult) {
    // A missing receipt (crash) is an irrevocable unknown. Once the composer
    // may contain the draft, keep the trigger locked even if press never ran.
    this.transaction(() => {
      const locked = receipt.deliveryState !== "not_attempted" || receipt.errorCode === "AX_CHECK_DRAFT";
      const row = this.db
        .prepare("UPDATE ax2_attempts SET receipt=?,reserved=? WHERE key=? AND receipt IS NULL")
        .run(JSON.stringify(receipt), Number(locked), intent.key);
      if (!row.changes) throw new Error("AX_RESERVATION_MISSING");
      if (!locked && receipt.errorCode === AX_PREWRITE_HOLD.code) this.requireManualReview(intent);
    });
  }
}
