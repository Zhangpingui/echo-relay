"use client";

import React, { useState } from "react";
import { isWeComAxBinding, type BindWeComContactRequest, type Contact } from "@echo-relay/shared";
import type { WeComLiveChatItem, WeComLiveChatsResponse } from "@/lib/api";
import { contactBindingKind, REPLY_MODE_SHORT } from "@/lib/labels";

type Rule = Pick<Contact, "replyMode" | "autoWhitelist">;

function ruleLabel(rule: Rule) {
  return (
    REPLY_MODE_SHORT[rule.replyMode] +
    (rule.replyMode === "auto" ? (rule.autoWhitelist ? "（白名单）" : "（需人工确认）") : "")
  );
}

export function suggestedRuleLabel(
  contact: Contact,
  snapshot: WeComLiveChatsResponse | null,
  includeSaved = false,
) {
  const profile = snapshot?.profileIdByContactId?.[contact.id];
  const rule = profile && snapshot?.suggestedRulesByProfileId?.[profile];
  if (
    !includeSaved &&
    (!rule || (rule.replyMode === contact.replyMode && rule.autoWhitelist === contact.autoWhitelist))
  )
    return null;
  return `原规则为${ruleLabel(rule || contact)}，仅供参考`;
}

const nameKey = (name: string) => name.trim().normalize("NFC").toLowerCase();

export function weComPickerProfile(
  item: WeComLiveChatItem,
  snapshot: WeComLiveChatsResponse,
  contacts: Contact[],
) {
  const profile = item.boundContactId && snapshot.profileIdByContactId?.[item.boundContactId];
  if (profile)
    return snapshot.currentContactIdByProfileId?.[profile] === item.boundContactId ? "current" : "history";
  const namesake = contacts.some((row) => {
    const id = snapshot.profileIdByContactId?.[row.id];
    return (
      id &&
      snapshot.currentContactIdByProfileId?.[id] === row.id &&
      row.externalId !== item.externalId &&
      nameKey(row.displayName) === nameKey(item.displayName)
    );
  });
  return namesake ? "namesake" : null;
}

function rebindCandidate(contact: Contact, snapshot: WeComLiveChatsResponse) {
  if (contactBindingKind(contact, [], snapshot) !== "stale") return null;
  const matches = snapshot.chats.filter((chat) => nameKey(chat.displayName) === nameKey(contact.displayName));
  const candidate = matches[0];
  if (
    matches.length !== 1 ||
    candidate.displayName !== contact.displayName ||
    candidate.disambiguationHint !== contact.disambiguationHint ||
    candidate.chatType !== contact.chatType ||
    !isWeComAxBinding(contact.channelId, candidate.externalId) ||
    !snapshot.activeExternalIds?.includes(candidate.externalId) ||
    snapshot.chats.some(
      (chat) =>
        chat.externalId === contact.externalId ||
        (chat !== candidate && chat.externalId === candidate.externalId),
    )
  )
    return null;
  if (
    candidate.boundContactId &&
    (snapshot.profileIdByContactId[candidate.boundContactId] ||
      candidate.replyMode !== "draft" ||
      candidate.autoWhitelist)
  )
    return null;
  return candidate;
}

export function weComRebindKey(contact: Contact, candidate: WeComLiveChatItem) {
  return JSON.stringify([
    contact.id,
    contact.updatedAt,
    contact.externalId,
    candidate.externalId,
    candidate.boundContactId,
    candidate.displayName,
    candidate.disambiguationHint,
    candidate.chatType,
  ]);
}

export function weComRebindRequest(
  contact: Contact,
  snapshot: WeComLiveChatsResponse,
  confirmedPair: string | null,
  replyMode: "draft" | "auto" = "draft",
): BindWeComContactRequest | null {
  const target = rebindCandidate(contact, snapshot);
  if (!target || confirmedPair !== weComRebindKey(contact, target)) return null;
  return {
    externalId: target.externalId,
    displayName: target.displayName,
    disambiguationHint: target.disambiguationHint,
    replyMode,
    autoWhitelist: replyMode === "auto",
    rebindFromContactId: contact.id,
    confirmIdentity: true,
  };
}

function BindingIdentity({ title, chat }: { title: string; chat: Contact | WeComLiveChatItem }) {
  return (
    <div className="min-w-0 rounded-lg border border-black/[0.08] px-3 py-2.5">
      <div className="text-[11.5px] text-neutral-500">{title}</div>
      <div className="mt-1 break-words text-[13px] font-medium text-neutral-900">
        {chat.displayName} · {chat.chatType === "group" ? "群聊" : "私聊"}
      </div>
      <div className="break-words">{chat.disambiguationHint || "未显示部门"}</div>
      <div className="mt-1 break-all font-mono text-[11px] text-neutral-500">{chat.externalId}</div>
    </div>
  );
}

export function WeComRebindPanel({
  contact,
  snapshot,
  busy,
  onBind,
  onIndependent,
}: {
  contact: Contact;
  snapshot: WeComLiveChatsResponse;
  busy: boolean;
  onBind: (request: BindWeComContactRequest) => void;
  onIndependent: () => void;
}) {
  const target = rebindCandidate(contact, snapshot);
  // Invalidate consent if either side changes while the dialog is open.
  const [confirmedPair, setConfirmedPair] = useState<string | null>(null);
  const pair = target && weComRebindKey(contact, target);
  const confirmed = Boolean(pair && confirmedPair === pair);
  const bind = (mode: "draft" | "auto") => {
    const request = weComRebindRequest(contact, snapshot, confirmedPair, mode);
    if (request && !busy) onBind(request);
  };

  return (
    <div className="space-y-3 text-[12px] leading-5 text-neutral-600">
      <div className="grid gap-2 sm:grid-cols-2">
        <BindingIdentity title="原绑定" chat={contact} />
        {target ? (
          <BindingIdentity title="当前企微会话" chat={target} />
        ) : (
          <div className="rounded-lg border border-dashed border-amber-300 bg-amber-50 px-3 py-2.5 text-amber-900">
            暂无可唯一匹配的新会话。请在企微中打开目标会话，再刷新列表。
            姓名、部门或会话类型不同，或已有独立档案时，请单独绑定。
          </div>
        )}
      </div>
      <p>{suggestedRuleLabel(contact, snapshot, true)}。重新绑定保留档案，白名单和项目授权需重新设置。</p>
      {target && (
        <>
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
            同名、同部门也可能是不同对象。请在企微中核对联系人资料或群成员，确认无误再绑定。
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-neutral-900">
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-neutral-900"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => setConfirmedPair(e.currentTarget.checked ? pair : null)}
            />
            我已在企微核对，确认新旧会话是同一对象
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!confirmed || busy}
              onClick={() => bind("draft")}
              className="btn-primary py-1.5 text-[12px]"
            >
              仅绑定，默认拟草稿
            </button>
            <button
              type="button"
              disabled={!confirmed || busy}
              onClick={() => bind("auto")}
              className="btn-secondary py-1.5 text-[12px]"
            >
              重新加入白名单并开启自动托管
            </button>
          </div>
          <p className="text-[11.5px] text-neutral-500">
            只有符合条件的 L1 消息可在缓冲后自动回复。本机桥只读时不会代发。
          </p>
        </>
      )}
      <button type="button" className="btn-ghost py-1 text-[12px]" onClick={onIndependent} disabled={busy}>
        从列表独立绑定，不关联原档案
      </button>
    </div>
  );
}
