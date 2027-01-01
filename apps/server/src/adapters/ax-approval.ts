import { AX_BUTTON_UNAVAILABLE, AX_PREWRITE_HOLD } from "@echo-relay/shared";

// Only these guarded refusals can release an AX claim for a new human decision.
// The socket must also attest not_attempted for the exact request.
export const axApprovalHolds: ReadonlyMap<string, { message: string; manualOnly: boolean }> = new Map([
  [AX_BUTTON_UNAVAILABLE.code, { message: AX_BUTTON_UNAVAILABLE.message, manualOnly: false }],
  [AX_PREWRITE_HOLD.code, { message: AX_PREWRITE_HOLD.message, manualOnly: false }],
  ["AX_APPROVAL_WAITING", {
    message: "请在企微打开该会话并停在最新来信，待核对后重新确认。审批已保留，未发送。",
    manualOnly: true,
  }],
  ["AX_APPROVAL_BUSY", {
    message: "当前无法确认键鼠空闲。审批已保留，未发送。请重新确认，并保持键鼠静止约两秒。",
    manualOnly: true,
  }],
]);
