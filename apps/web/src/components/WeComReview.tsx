"use client";

import React, { useRef, useState } from "react";
import {
  WeComReviewRequestSchema,
  type AxContinuity,
  type Contact,
  type WeComReviewRequest,
} from "@echo-relay/shared";
import { ApiError, reviewWeCom, type WeComLiveChatsResponse } from "@/lib/api";
import { contactBindingKind } from "@/lib/labels";

interface ReviewTarget {
  key: string;
  request: WeComReviewRequest;
  label: string;
  explanation: string;
  confirmation: string;
}

// The pre-bind list cannot report history for a contact that did not exist.
export function needsIntakeRefresh(list: WeComLiveChatsResponse | null, externalId: string) {
  return Boolean(
    list?.ok &&
      list.bridgeOnline &&
      list.chats.some(
        (row) =>
          row.externalId === externalId &&
          row.selected &&
          row.chatType === "direct" &&
          !row.boundContactId &&
          row.hasMessages === undefined,
      ),
  );
}

export function latestReviewTarget(
  list: WeComLiveChatsResponse | null,
  contacts: Contact[],
  revision: number | null,
): ReviewTarget | null {
  if (!list || !revision || list.axHealth?.continuity?.phase === "blocked") return null;
  const selected = list.chats.filter((item) => item.selected);
  const row = selected[0];
  if (
    selected.length !== 1 ||
    !row.boundContactId ||
    row.chatType !== "direct" ||
    row.unreadCount !== 0 ||
    row.hasMessages !== false
  )
    return null;
  const contact = contacts.find((c) => c.id === row.boundContactId);
  const profile = list.profileIdByContactId?.[row.boundContactId];
  if (
    !contact ||
    contact.externalId !== row.externalId ||
    !profile ||
    list.currentContactIdByProfileId?.[profile] !== contact.id ||
    contactBindingKind(contact, [], list) !== "bound"
  )
    return null;
  const normalize = (name: string) => name.trim().normalize("NFC").toLowerCase();
  if (
    list.chats.some(
      (chat) =>
        chat !== row &&
        (chat.externalId === row.externalId || normalize(chat.displayName) === normalize(row.displayName)),
    )
  )
    return null;
  const parsed = WeComReviewRequestSchema.safeParse({ kind: "latest", externalId: row.externalId });
  if (!parsed.success) return null;
  return {
    key: JSON.stringify([
      revision,
      profile,
      contact.id,
      contact.updatedAt,
      row.externalId,
      row.displayName,
      row.disambiguationHint,
    ]),
    request: parsed.data,
    label: "补入最新来信",
    confirmation: "确认补入",
    explanation: `当前私聊「${row.displayName} · ${row.disambiguationHint || "未显示部门"}」。仅补入最后一条文字来信，交由收件箱人工审批，不会自动回复。`,
  };
}

export function alertReviewTarget(state: AxContinuity): ReviewTarget | null {
  if (!state.unresolved) return null;
  const parsed = WeComReviewRequestSchema.safeParse({ kind: "acknowledge", reviewId: state.reviewId });
  if (!parsed.success) return null;
  return {
    key: JSON.stringify([state.reviewId, state.unresolved]),
    request: parsed.data,
    label: "已在企微核对",
    confirmation: "确认取消提醒",
    explanation: `仅取消当前 ${state.unresolved} 个会话的历史缺口提醒。不删除记录，不补读消息，不发送回复。`,
  };
}

export async function submitReview(target: ReviewTarget, confirmedKey: string | null) {
  if (target.key !== confirmedKey) throw new Error("页面已刷新，请重新核对。");
  const intake = target.request.kind === "latest";
  try {
    const response = await reviewWeCom(target.request);
    if (response?.ok === true)
      return intake
        ? "已加入采集队列，请等候收件箱审批。不会自动回复。"
        : "已取消本次历史缺口提醒，统计将在下次刷新时更新。";
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) throw err;
  }
  throw new Error(
    intake ? "未确认采集结果，请先核对收件箱，避免重复补入。" : "未确认处理结果，请先刷新诊断。",
  );
}

// Remount on list refresh, a different selected contact or a new alert
// revision. A late response may only update the component that issued it.
export function WeComReviewAction({ target }: { target: ReviewTarget }) {
  return <ReviewConfirmation key={target.key} target={target} />;
}

function ReviewConfirmation({ target }: { target: ReviewTarget }) {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [result, setResult] = useState<{ error: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  const confirm = async () => {
    if (submitted.current || !confirmation) return;
    submitted.current = true;
    setBusy(true);
    try {
      setResult({ error: false, text: await submitReview(target, confirmation) });
    } catch (err) {
      setResult({ error: true, text: err instanceof Error ? err.message : "结果未知，请刷新后核对。" });
    }
  };
  if (result)
    return (
      <p
        role={result.error ? "alert" : "status"}
        className={`w-full text-[12px] ${result.error ? "text-amber-900" : "text-neutral-700"}`}
      >
        {result.text}
      </p>
    );
  return (
    <div className="flex w-full flex-wrap items-center gap-2 text-[12px] leading-5">
      <span className="min-w-[180px] flex-1 break-words">{target.explanation}</span>
      {confirmation ? (
        <>
          <button
            type="button"
            className="btn-ghost py-1 text-[12px]"
            disabled={busy}
            onClick={() => setConfirmation(null)}
          >
            取消
          </button>
          <button
            type="button"
            className="btn-primary py-1 text-[12px]"
            disabled={busy}
            onClick={() => void confirm()}
          >
            {busy ? "正在核对…" : target.confirmation}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn-secondary py-1 text-[12px]"
          onClick={() => setConfirmation(target.key)}
        >
          {target.label}
        </button>
      )}
    </div>
  );
}
