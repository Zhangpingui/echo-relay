import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { AxContinuity } from "@echo-relay/shared";

export type AnchorState =
  | "ready"
  | "no_selection"
  | "ambiguous"
  | "no_composer"
  | "no_messages"
  | "not_at_bottom"
  | "draft"
  | "unverified";

export function anchorState(value: unknown): AnchorState | undefined {
  if (value === undefined) return undefined; // Prior helper. Native verification is still mandatory.
  if (typeof value !== "string") return "unverified";
  switch (value) {
    case "ready":
    case "no_selection":
    case "ambiguous":
    case "no_composer":
    case "no_messages":
    case "not_at_bottom":
    case "draft":
      return value;
    default:
      return "unverified";
  }
}

// An interruption is not an empty successful sidebar. Keep evidence independent
// of the ephemeral binding FK, and never store names, message text or previews here.
// All writes are part of the owning AxState transaction, including outbox commits.
export class AxRecovery {
  passiveVerifiedAt?: string;
  interruption = 0;
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ax2_recovery (
        binding TEXT PRIMARY KEY, hints INTEGER NOT NULL CHECK(hints>=0),
        since TEXT NOT NULL, reason TEXT NOT NULL, uncounted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS ax2_checkpoints (
        binding TEXT PRIMARY KEY, hints INTEGER NOT NULL CHECK(hints>=0),
        since TEXT NOT NULL, uncounted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS ax2_manual_triggers (
        binding TEXT PRIMARY KEY REFERENCES ax2_bindings(id) ON DELETE CASCADE ON UPDATE CASCADE,
        trigger TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ax2_passive_review (
        binding TEXT PRIMARY KEY REFERENCES ax2_bindings(id) ON DELETE CASCADE ON UPDATE CASCADE,
        event_message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ax2_review_proofs (
        binding TEXT PRIMARY KEY REFERENCES ax2_passive_review(binding) ON DELETE CASCADE ON UPDATE CASCADE,
        fingerprint TEXT NOT NULL
      );
    `);
    if (
      !db
        .prepare("PRAGMA table_info(ax2_recovery)")
        .all()
        .some((row) => row.name === "uncounted")
    ) {
      db.exec("ALTER TABLE ax2_recovery ADD COLUMN uncounted INTEGER NOT NULL DEFAULT 0");
    }
    // Pending reads and already reported gaps have independent lifetimes.
    // Acknowledging yesterday's gap must not authorize today's interrupted read.
    db.exec(`
      INSERT INTO ax2_checkpoints(binding,hints,since,uncounted)
        SELECT binding,hints,since,uncounted FROM ax2_recovery WHERE reason='pending'
        ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints),uncounted=MAX(uncounted,excluded.uncounted);
      DELETE FROM ax2_recovery WHERE reason='pending';
    `);
  }

  private value(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM runtime_meta WHERE key=?").get(key);
    return r?.value ? String(r.value) : null;
  }

  private put(key: string, value: string) {
    this.db
      .prepare("INSERT OR REPLACE INTO runtime_meta VALUES(?,?,?)")
      .run(key, value, new Date().toISOString());
  }

  get paused(): boolean {
    return !!this.value("capture_paused");
  }

  get offBottom(): boolean {
    return this.value("capture_anchor") === "not_at_bottom";
  }

  stale(): boolean {
    const stamp = this.db
      .prepare("SELECT updated_at FROM runtime_meta WHERE key='last_ax_poll_status'")
      .get();
    if (!stamp) return false;
    const age = Date.now() - Date.parse(String(stamp.updated_at));
    return !Number.isFinite(age) || age > 60_000 || age < -5000;
  }

  pause(reason: "minimized" | "unavailable") {
    const prior = this.value("capture_paused");
    if (reason !== "minimized") this.passiveVerifiedAt = undefined;
    if (!prior) {
      const since = new Date().toISOString();
      this.put("capture_since", since);
      this.suspendReplies(since);
    }
    if (prior !== reason) this.put("capture_paused", reason);
  }

  // A visible sidebar can coexist with an unobservable conversation end.
  // Keep delivery reservations and event IDs but invalidate old send proofs.
  suspendReplies(since = new Date().toISOString()) {
    this.interruption++;
    this.db.exec(`
        INSERT OR IGNORE INTO ax2_passive_review(binding,event_message)
        SELECT b.id,b.trigger FROM ax2_bindings b
        WHERE b.trigger<>'' AND b.tail<>'' AND NOT EXISTS (
          SELECT 1 FROM ax2_attempts a WHERE a.binding=b.id AND a.trigger=b.trigger AND a.reserved=1
        );
    `);
    // Keep a comparison hash only. The previous send token must be erased,
    // and a passive arrival with no earlier proof must not inherit one.
    const fingerprint = this.db.prepare("INSERT OR IGNORE INTO ax2_review_proofs VALUES(?,?)");
    const reviews = this.db.prepare(`
      SELECT b.id,b.tail FROM ax2_bindings b JOIN ax2_passive_review r
        ON r.binding=b.id AND r.event_message=b.trigger WHERE b.tail<>''
    `).all();
    for (const r of reviews)
      fingerprint.run(r.id, createHash("sha256").update(String(r.tail)).digest("hex"));
    this.db.exec(`
        UPDATE ax2_bindings SET trigger='',tail='' WHERE trigger<>'' OR tail<>'';
        DELETE FROM ax2_manual_triggers;
        UPDATE ax2_outbox SET payload=json_set(payload,'$.meta.wecom_recovered',json('true'));
      `);
    this.db
      .prepare(
        `INSERT INTO ax2_checkpoints(binding,hints,since)
        SELECT binding,pending,? FROM ax2_due WHERE 1
        ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints)`,
      )
      .run(since);
  }

  resume(anchor?: AnchorState) {
    this.passiveVerifiedAt = undefined;
    if (this.paused) this.db.exec("DELETE FROM runtime_meta WHERE key IN ('capture_paused','capture_since')");
    if (anchor !== undefined && anchor !== this.value("capture_anchor")) this.put("capture_anchor", anchor);
  }

  note(
    binding: string,
    count: number,
    reason: "pending" | "window_gap" | "context_changed" = "pending",
    uncounted = false,
  ) {
    const since = this.value("capture_since") ?? new Date().toISOString();
    if (reason === "pending") {
      this.db
        .prepare(
          `INSERT INTO ax2_checkpoints(binding,hints,since,uncounted) VALUES(?,?,?,?)
        ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints),uncounted=MAX(uncounted,excluded.uncounted)`,
        )
        .run(binding, Math.min(10_000, count), since, Number(uncounted));
      return;
    }
    this.db
      .prepare(
        `INSERT INTO ax2_recovery(binding,hints,since,reason,uncounted) VALUES(?,?,?,?,?)
      ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints),
      reason=excluded.reason`,
      )
      .run(binding, Math.min(10_000, count), since, reason, Number(uncounted));
  }

  uncounted(binding: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM ax2_checkpoints WHERE binding=? AND uncounted=1").get(binding);
  }
  pending(binding: string): number | null {
    const r = this.db.prepare("SELECT hints FROM ax2_checkpoints WHERE binding=?").get(binding);
    return r ? Number(r.hints) : null;
  }

  discard(binding: string) {
    this.db.prepare("DELETE FROM ax2_checkpoints WHERE binding=?").run(binding);
  }

  retire(binding: string) {
    const due = this.db.prepare("SELECT pending FROM ax2_due WHERE binding=?").get(binding);
    const hints = Math.max(this.pending(binding) ?? 0, Number(due?.pending ?? 0));
    if (hints > 0) this.note(binding, hints, "window_gap");
    this.discard(binding);
  }

  changeContext() {
    this.db
      .prepare(
        `INSERT INTO ax2_recovery(binding,hints,since,reason)
      SELECT binding,pending,?,'context_changed' FROM ax2_due WHERE pending>0
      ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints),reason='context_changed'`,
      )
      .run(new Date().toISOString());
    this.db.exec(`
      INSERT INTO ax2_recovery(binding,hints,since,reason)
        SELECT binding,hints,since,'context_changed' FROM ax2_checkpoints WHERE hints>0
        ON CONFLICT(binding) DO UPDATE SET hints=MAX(hints,excluded.hints),reason='context_changed';
      DELETE FROM ax2_checkpoints;
      UPDATE ax2_outbox SET payload=json_set(payload,'$.meta.wecom_recovered',json('true'));
    `);
  }

  verified(
    binding: string,
    manual: boolean,
    trigger: string,
    gap: boolean,
    partial: boolean,
    count: number,
    keepReview = false,
  ) {
    if (!keepReview) this.db.prepare("DELETE FROM ax2_passive_review WHERE binding=?").run(binding);
    if (!gap && !partial) this.put("capture_verified_at", new Date().toISOString());
    if (gap || (manual && partial)) this.note(binding, count, "window_gap");
    this.discard(binding);
    if (manual && trigger) {
      this.db.prepare("INSERT OR REPLACE INTO ax2_manual_triggers VALUES(?,?)").run(binding, trigger);
    } else {
      this.db.prepare("DELETE FROM ax2_manual_triggers WHERE binding=? AND trigger<>?").run(binding, trigger);
    }
  }

  passiveReview(binding: string): string | undefined {
    const row = this.db.prepare("SELECT event_message FROM ax2_passive_review WHERE binding=?").get(binding);
    return row ? String(row.event_message) : undefined;
  }

  reviewFingerprint(binding: string): string | undefined {
    const row = this.db.prepare("SELECT fingerprint FROM ax2_review_proofs WHERE binding=?").get(binding);
    return row ? String(row.fingerprint) : undefined;
  }

  manualOnly(binding: string, trigger: string) {
    return !!this.db
      .prepare("SELECT 1 FROM ax2_manual_triggers WHERE binding=? AND trigger=?")
      .get(binding, trigger);
  }

  private revision() {
    const rows = this.db
      .prepare(
        `SELECT binding,hints,since,reason FROM ax2_recovery
      WHERE reason<>'pending' ORDER BY binding`,
      )
      .all();
    if (!rows.length) return undefined;
    return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  }

  // Called under AxState's write transaction. Never acknowledge pending jobs.
  acknowledge(reviewId: string): boolean {
    if (!reviewId || reviewId !== this.revision()) return false;
    this.db.exec("DELETE FROM ax2_recovery WHERE reason<>'pending'");
    return true;
  }

  health(): AxContinuity {
    const r = this.db
      .prepare(
        `WITH work AS (
      SELECT binding FROM ax2_recovery UNION SELECT binding FROM ax2_due UNION SELECT binding FROM ax2_checkpoints
    ) SELECT
      SUM(MAX(COALESCE(g.hints,0),COALESCE(d.pending,0),COALESCE(c.hints,0))) AS hints,
      SUM(CASE WHEN g.reason IS NOT NULL AND g.reason<>'pending' THEN 1 ELSE 0 END) AS unresolved,
      SUM(CASE WHEN g.reason='context_changed' THEN 1 ELSE 0 END) AS changed,
      SUM(CASE WHEN (d.binding IS NOT NULL OR c.binding IS NOT NULL) AND
        COALESCE(b.observed,0)<>(SELECT tick FROM ax2_clock) THEN 1 ELSE 0 END) AS offscreen,
      SUM(CASE WHEN d.failures>0 THEN 1 ELSE 0 END) AS incomplete,
      COUNT(c.binding) AS pending,MIN(COALESCE(g.since,c.since)) AS since
      FROM work w LEFT JOIN ax2_recovery g ON g.binding=w.binding
      LEFT JOIN ax2_checkpoints c ON c.binding=w.binding
      LEFT JOIN ax2_due d ON d.binding=w.binding LEFT JOIN ax2_bindings b ON b.id=w.binding`,
      )
      .get()!;
    const paused = this.value("capture_paused");
    const anchor = this.value("capture_anchor");
    const visible = this.db
      .prepare("SELECT COUNT(*) AS n FROM ax2_bindings WHERE observed=(SELECT tick FROM ax2_clock)")
      .get()!;
    let phase: AxContinuity["phase"] = "watching",
      reason: AxContinuity["reason"] = "none";
    if (paused) {
      phase = "paused";
      reason = paused === "minimized" ? "minimized" : "unavailable";
    } else if (anchor && anchor !== "ready") {
      phase = "blocked";
      reason = anchor === "draft" ? "user_draft" : anchor === "not_at_bottom" ? "not_at_bottom" : "unverified_anchor";
    } else if (r.unresolved) {
      phase = "review";
      reason = r.changed ? "context_changed" : "window_gap";
    } else if (r.incomplete || r.offscreen || r.pending || r.hints) {
      phase = "recovering";
      reason = r.offscreen ? "offscreen" : r.incomplete ? "observation_incomplete" : "none";
    }
    return {
      phase,
      reason,
      visible: paused ? 0 : Number(visible.n),
      pendingHints: Number(r.hints ?? 0),
      offscreen: Number(r.offscreen ?? 0),
      unresolved: Number(r.unresolved ?? 0),
      ...(r.unresolved ? { reviewId: this.revision() } : {}),
      since: this.value("capture_since") ?? (r.since ? String(r.since) : null),
      lastVerifiedAt: this.value("capture_verified_at"),
      ...(paused === "minimized" && this.passiveVerifiedAt
        ? { passiveVerifiedAt: this.passiveVerifiedAt }
        : {}),
    };
  }
}
