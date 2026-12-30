import assert from "node:assert/strict";
import { it } from "node:test";
import type { Contact, PendingAction } from "@echo-relay/shared";
import * as labels from "../src/lib/labels";

const old = {
  channelId: "wecom-local",
  externalId: "小甲",
  displayName: "小甲",
  createdAt: "2025-01-01",
} as Contact;
const earlier = { ...old, externalId: "ax2_old", createdAt: "2025-02-01" };
const latest = { ...old, externalId: "ax2_new", createdAt: "2025-03-01" };

it("TC-705 separates historical, current AX and independent bridge IDs in Contacts", () => {
  const peers = [latest, old, earlier];
  assert.equal(labels.contactBindingKind(old, peers), "history");
  assert.equal(labels.contactBindingKind(earlier, peers), "history");
  assert.equal(labels.contactBindingKind(latest, peers), "bound");
  assert.equal(labels.contactBindingKind({ ...old, externalId: "stable" }, peers), null);
  assert.equal(labels.contactBindingKind({ ...old, channelId: "other" }, peers), null);
});

it("TC-711 unknown and local confirmation use distinct labels and never make failed actions editable", () => {
  const failed = {
    channelId: "wecom-local",
    status: "failed",
    contact: latest,
    policyHits: [],
  } as unknown as PendingAction;
  assert.equal(labels.actionOutcomeLabel(failed), "发送失败");
  const unknown = {
    ...failed,
    policyHits: [{ code: "SEND_OUTCOME_UNKNOWN" as const, severity: "L3" as const, reason: "待核对" }],
  };
  assert.equal(labels.actionOutcomeLabel(unknown), "发送结果待核对");
  assert(!labels.isActiveAction(unknown.status));
  assert.equal(labels.actionOutcomeLabel({ ...failed, status: "approved" }), "企微本机已显示");
  assert.equal(labels.actionOutcomeLabel({ ...failed, status: "auto_sent" }), "企微本机已显示");
  assert.equal(
    labels.actionOutcomeLabel({ ...failed, status: "approved", channelId: "other", contact: undefined }),
    "已确认发送",
  );
});

it("TC-713 transport does not imply AX permission or send authorization", () => {
  const baseline = {
    bridgeOnline: true,
    bridgeDryRun: false,
    axAuthorized: false,
    axProbed: false,
    axGuardNegotiated: true,
    axHealth: null,
  };
  assert.deepEqual(labels.axDiagnosticLabels(baseline), {
    connection: "已连接",
    permission: "未探明",
    observation: "暂无近期报告",
    mode: "逐条复核，自动回复另需授权",
  });
  assert.equal(labels.axDiagnosticLabels({ ...baseline, axProbed: true }).permission, "未授权");
  assert.equal(labels.axDiagnosticLabels({ ...baseline, bridgeDryRun: true }).mode, "只读试运行");
  assert.equal(labels.axDiagnosticLabels({ ...baseline, axGuardNegotiated: false }).mode, "未协商本机复核");
  assert.equal(
    labels.axDiagnosticLabels({
      ...baseline,
      axHealth: { status: "identity_conflict", pendingReads: 1, pendingAck: 0 },
    }).observation,
    "同名会话已暂停",
  );
});
