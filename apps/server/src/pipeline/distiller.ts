import { createHash } from "node:crypto";
import type {
  Contact,
  LearningSuggestion,
  Memory,
  RelationTag,
  StyleFeedback,
  TonePreset,
} from "@echo-relay/shared";
import type { EchoRelayRepository } from "../db/repository.js";
import { HttpStatusError } from "./orchestrator.js";

const DISTILLABLE_TONES = new Set<TonePreset>(["polite", "concise", "formal"]);

const TONE_LABELS: Record<string, string> = {
  polite: "委婉礼貌 (polite)",
  concise: "简洁直接 (concise)",
  formal: "专业正式 (formal)",
};

function normalizePatternText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\r\n]+/g, " ")
    .replace(/[。！!？?，,；;.~～]+$/g, "")
    .trim();
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export interface AnalyzeStyleFeedbackResult {
  createdCount: number;
  suggestions: LearningSuggestion[];
}

/**
 * Scans `style_feedback` records to distill recurring tone preferences and repeated
 * manual corrections/instructions into actionable `learning_suggestions` (FR-21.1, TC-204).
 * Deduplicated by stable `fingerprint` so dismissed/accepted suggestions are never recreated (TC-206).
 */
export function analyzeStyleFeedback(repo: EchoRelayRepository): AnalyzeStyleFeedbackResult {
  const feedbackList = repo.listStyleFeedback({ limit: 300 });
  let createdCount = 0;

  // ── 1. Per-contact tone preset distillation (>= 2 occurrences of polite|concise|formal) ──
  const byContactTone = new Map<string, StyleFeedback[]>();
  const byRelationTone = new Map<string, StyleFeedback[]>();

  for (const fb of feedbackList) {
    const tag = fb.polishTag.trim().toLowerCase() as TonePreset;
    if (!DISTILLABLE_TONES.has(tag)) continue;

    const contactKey = `${fb.contactId}::${tag}`;
    const cList = byContactTone.get(contactKey) ?? [];
    cList.push(fb);
    byContactTone.set(contactKey, cList);

    if (repo.getContactById(fb.contactId)?.channelId === "wecom-local") continue;
    const relKey = `${fb.relationTag}::${tag}`;
    const rList = byRelationTone.get(relKey) ?? [];
    rList.push(fb);
    byRelationTone.set(relKey, rList);
  }

  const coveredRelationTones = new Set<string>();

  for (const [key, items] of byContactTone.entries()) {
    if (items.length < 2) continue;
    const [contactId, tone] = key.split("::") as [string, TonePreset];
    const contact = repo.getContactById(contactId);
    const channel = contact ? repo.getChannelById(contact.channelId) : null;
    const relationTag = contact?.relationTag ?? items[0].relationTag;
    const contactName = contact?.displayName ?? contactId;
    const scope = channel ? `contact:${contactId}` : "global";
    const fingerprint = `tone_contact:${contactId}:${tone}`;

    coveredRelationTones.add(`${relationTag}::${tone}`);

    const { created } = repo.upsertPendingLearningSuggestion({
      fingerprint,
      suggestionType: "tone_preset",
      contactId,
      relationTag,
      scope,
      title: `将「${contactName}」默认语气调整为${TONE_LABELS[tone] ?? tone}`,
      content: `您在与「${contactName}」（关系：${relationTag}）的最近 ${items.length} 次审批中反复采用了「${TONE_LABELS[tone] ?? tone}」润色，建议一键更新该联系人的默认语气预设。`,
      proposedTone: tone,
      evidenceCount: items.length,
      evidenceActionIds: items.map((i) => i.actionId),
    });
    if (created) createdCount += 1;
  }

  // Fallback relation-level tone suggestion when multiple contacts of the same relation share >= 2 tags
  for (const [key, items] of byRelationTone.entries()) {
    if (items.length < 2 || coveredRelationTones.has(key)) continue;
    const [relationTag, tone] = key.split("::") as [RelationTag, TonePreset];
    const distinctContacts = new Set(items.map((i) => i.contactId));
    if (distinctContacts.size < 2) continue;

    const firstContact = repo.getContactById(items[0].contactId);
    const firstChannel = firstContact ? repo.getChannelById(firstContact.channelId) : null;
    const scope = firstChannel ? `domain:${firstChannel.privacyDomain}` : "global";
    const fingerprint = `tone_relation:${scope}:${relationTag}:${tone}`;

    const { created } = repo.upsertPendingLearningSuggestion({
      fingerprint,
      suggestionType: "tone_preset",
      contactId: null,
      relationTag,
      scope,
      title: `将「${relationTag}」关系默认沟通风格沉淀为${TONE_LABELS[tone] ?? tone}`,
      content: `您在对「${relationTag}」类联系人的 ${items.length} 次审批中反复采用了「${TONE_LABELS[tone] ?? tone}」润色风格，建议沉淀为关系风格记忆。`,
      proposedTone: tone,
      evidenceCount: items.length,
      evidenceActionIds: items.map((i) => i.actionId),
    });
    if (created) createdCount += 1;
  }

  // ── 2. Repeated manual user instructions (>= 2 occurrences -> memory_rule) ──
  const byInstruction = new Map<string, { raw: string; scope: string; items: StyleFeedback[] }>();

  for (const fb of feedbackList) {
    const normInstr = normalizePatternText(fb.userInstruction);
    if (normInstr.length < 4) continue;

    const contact = repo.getContactById(fb.contactId);
    const channel = contact ? repo.getChannelById(contact.channelId) : null;
    const scope =
      contact?.channelId === "wecom-local"
        ? `contact:${contact.id}`
        : channel
          ? `domain:${channel.privacyDomain}`
          : "global";
    const key = `${scope}::${normInstr}`;

    const bucket = byInstruction.get(key) ?? { raw: fb.userInstruction.trim(), scope, items: [] };
    bucket.items.push(fb);
    byInstruction.set(key, bucket);
  }

  for (const [key, bucket] of byInstruction.entries()) {
    if (bucket.items.length < 2) continue;
    const fingerprint = `memory_rule:${shortHash(key)}`;
    const sampleFinal = bucket.items[0].humanFinalText.trim().slice(0, 120);
    const firstItem = bucket.items[0];
    const sameContact = bucket.items.every((i) => i.contactId === firstItem.contactId);

    const { created } = repo.upsertPendingLearningSuggestion({
      fingerprint,
      suggestionType: "memory_rule",
      contactId: sameContact ? firstItem.contactId : null,
      relationTag: firstItem.relationTag,
      scope: bucket.scope,
      title: `规则建议：${bucket.raw.slice(0, 28)}`,
      content: `您在 ${bucket.items.length} 次审批修改中重复提出指令「${bucket.raw}」。参考历史定稿：「${sampleFinal}」。`,
      proposedTone: null,
      evidenceCount: bucket.items.length,
      evidenceActionIds: bucket.items.map((i) => i.actionId),
    });
    if (created) createdCount += 1;
  }

  // ── 3. Repeated edited human final replies (>= 2 occurrences -> faq_template) ──
  const byFinalTemplate = new Map<string, { raw: string; scope: string; items: StyleFeedback[] }>();

  for (const fb of feedbackList) {
    if (fb.editDistanceRatio <= 0.1) continue;
    const normFinal = normalizePatternText(fb.humanFinalText);
    if (normFinal.length < 8) continue;

    const contact = repo.getContactById(fb.contactId);
    const channel = contact ? repo.getChannelById(contact.channelId) : null;
    const scope =
      contact?.channelId === "wecom-local"
        ? `contact:${contact.id}`
        : channel
          ? `domain:${channel.privacyDomain}`
          : "global";
    const key = `${scope}::${normFinal}`;

    const bucket = byFinalTemplate.get(key) ?? {
      raw: fb.humanFinalText.trim(),
      scope,
      items: [],
    };
    bucket.items.push(fb);
    byFinalTemplate.set(key, bucket);
  }

  for (const [key, bucket] of byFinalTemplate.entries()) {
    if (bucket.items.length < 2) continue;
    const fingerprint = `faq_template:${shortHash(key)}`;
    const firstItem = bucket.items[0];
    const sameContact = bucket.items.every((i) => i.contactId === firstItem.contactId);

    const { created } = repo.upsertPendingLearningSuggestion({
      fingerprint,
      suggestionType: "faq_template",
      contactId: sameContact ? firstItem.contactId : null,
      relationTag: firstItem.relationTag,
      scope: bucket.scope,
      title: `常用回复模板：${bucket.raw.slice(0, 26)}`,
      content: `面对类似来信（如「${firstItem.incomingText.slice(0, 40)}」），您连续 ${bucket.items.length} 次手动定稿为：「${bucket.raw}」。`,
      proposedTone: null,
      evidenceCount: bucket.items.length,
      evidenceActionIds: bucket.items.map((i) => i.actionId),
    });
    if (created) createdCount += 1;
  }

  return {
    createdCount,
    suggestions: repo.listLearningSuggestions(),
  };
}

export interface AcceptSuggestionResult {
  ok: true;
  suggestion: LearningSuggestion;
  appliedMemory?: Memory;
  updatedContact?: Contact;
}

export function acceptLearningSuggestion(
  repo: EchoRelayRepository,
  suggestionId: string,
): AcceptSuggestionResult {
  const existing = repo.getLearningSuggestionById(suggestionId);
  if (!existing) {
    throw new HttpStatusError(404, `Learning suggestion '${suggestionId}' not found`);
  }

  const transitioned = repo.transitionLearningSuggestionStatus(
    suggestionId,
    "pending",
    "accepted",
  );
  if (!transitioned) {
    throw new HttpStatusError(
      409,
      `Learning suggestion '${suggestionId}' cannot be accepted in status '${existing.status}'`,
    );
  }

  let appliedMemory: Memory | undefined;
  let updatedContact: Contact | undefined;

  if (
    transitioned.suggestionType === "tone_preset" &&
    transitioned.contactId &&
    transitioned.proposedTone
  ) {
    const updated = repo.updateContact(transitioned.contactId, {
      tonePreset: transitioned.proposedTone,
    });
    if (updated) {
      updatedContact = updated;
    }
  } else {
    const memoryType =
      transitioned.suggestionType === "memory_rule"
        ? "rule"
        : transitioned.suggestionType === "faq_template"
          ? "faq"
          : "persona";
    const owner = transitioned.contactId ? repo.getContactById(transitioned.contactId) : null;
    appliedMemory = repo.createMemory({
      memoryType,
      scope: owner?.channelId === "wecom-local" ? `contact:${owner.id}` : transitioned.scope || "global",
      title: transitioned.title,
      content: transitioned.content,
      priority: 80,
      enabled: true,
      expiresAt: null,
    });
  }

  repo.createAuditLog({
    eventType: "learning_suggestion_accepted",
    detail: {
      suggestionId: transitioned.id,
      fingerprint: transitioned.fingerprint,
      suggestionType: transitioned.suggestionType,
      appliedMemoryId: appliedMemory?.id ?? null,
      updatedContactId: updatedContact?.id ?? null,
      proposedTone: transitioned.proposedTone,
    },
  });

  return {
    ok: true,
    suggestion: transitioned,
    appliedMemory,
    updatedContact,
  };
}

export function dismissLearningSuggestion(
  repo: EchoRelayRepository,
  suggestionId: string,
): { ok: true; suggestion: LearningSuggestion } {
  const existing = repo.getLearningSuggestionById(suggestionId);
  if (!existing) {
    throw new HttpStatusError(404, `Learning suggestion '${suggestionId}' not found`);
  }

  const transitioned = repo.transitionLearningSuggestionStatus(
    suggestionId,
    "pending",
    "dismissed",
  );
  if (!transitioned) {
    throw new HttpStatusError(
      409,
      `Learning suggestion '${suggestionId}' cannot be dismissed in status '${existing.status}'`,
    );
  }

  repo.createAuditLog({
    eventType: "learning_suggestion_dismissed",
    detail: {
      suggestionId: transitioned.id,
      fingerprint: transitioned.fingerprint,
      suggestionType: transitioned.suggestionType,
    },
  });

  return {
    ok: true,
    suggestion: transitioned,
  };
}
