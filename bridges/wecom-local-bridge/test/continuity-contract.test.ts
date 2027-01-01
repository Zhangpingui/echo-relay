import assert from "node:assert/strict";
import { it } from "node:test";
import { AxHealthSchema, BindWeComContactRequestSchema } from "@echo-relay/shared";

it("requires explicit acknowledgment before linking an old profile to a new session", () => {
  const target = { externalId: "ax2_new", displayName: "同事", rebindFromContactId: "old" };
  assert.equal(BindWeComContactRequestSchema.safeParse(target).success, false);
  assert.equal(BindWeComContactRequestSchema.safeParse({ ...target, confirmIdentity: false }).success, false);
  assert.equal(
    BindWeComContactRequestSchema.parse({ ...target, confirmIdentity: true }).rebindFromContactId,
    "old",
  );
});

it("heartbeat preserves only bounded anonymous observation diagnostics", () => {
  const continuity = {
    phase: "paused",
    reason: "minimized",
    pendingHints: 2,
    offscreen: 1,
    unresolved: 0,
    since: "2027-01-01T00:00:00.000Z",
    lastVerifiedAt: null,
    visible: 0,
  };
  const base = { status: "sidebar_unavailable", pendingReads: 2, pendingAck: 0 };
  assert.deepEqual(
    AxHealthSchema.parse({ ...base, continuity: { ...continuity, name: "private" } }).continuity,
    continuity,
  );
  assert.deepEqual(AxHealthSchema.parse(base), base);
  assert.equal(
    AxHealthSchema.safeParse({ ...base, continuity: { ...continuity, since: "plaintext" } }).success,
    false,
  );
});
