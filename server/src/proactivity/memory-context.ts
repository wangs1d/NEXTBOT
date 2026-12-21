import { getMemoryComponents } from "../agentic-memory/index.js";
import { peekMemorySuppressionStore } from "../agentic-memory/memory-suppression.js";
import { factCandidate, understandingCandidate, renderMemoryCandidate, type MemoryContextCandidate } from "../agent/memory-context-candidate.js";
import { admitProfileCandidate, profileRecallRevision } from "../brain/profile-context-recall.js";
import { sensitiveMemoryAllowed } from "../agent/memory-needs.js";
import type { ProactiveProposal } from "./pipeline-types.js";

export { profileRecallRevision as proactiveMemoryRevision };

/** Purpose is background, never user-query: lexical matches cannot grant consent. */
export function admitProactiveMemory(candidate: MemoryContextCandidate): boolean {
  return candidate.temporal !== "past" && candidate.temporal !== "upcoming" &&
    candidate.metadata?.usagePolicy !== "only_when_asked" &&
    candidate.metadata?.verification === "grounded" &&
    candidate.metadata.evidence.length > 0 &&
    candidate.metadata.epistemicStatus !== "unverified" &&
    sensitiveMemoryAllowed("", `${candidate.field ?? ""} ${candidate.text}`, "") &&
    !(candidate.kind && ["joke", "fandom", "figurative"].includes(candidate.kind));
}

export function readProactiveMemories(actorId: string, factText: string): Array<{ id: string; text: string; updatedAt?: string }> {
  const components = getMemoryComponents();
  const pool: MemoryContextCandidate[] = [];
  for (const fact of components.factStore?.getActiveFacts(actorId) ?? []) {
    if (fact.validTo && fact.validTo < new Date().toISOString().slice(0, 10)) continue;
    if (!sensitiveMemoryAllowed(fact.category, fact.field, "")) continue;
    const candidate = factCandidate(fact, fact.field === "称呼" ? 1 : 0.7, "proactive_background", false);
    if (fact.field === "称呼" || factText.includes(fact.field) || /identity|comms|preference/.test(fact.category)) pool.push(candidate);
  }
  for (const note of components.understandingStore?.getActiveUnderstandings(actorId) ?? []) {
    if (factText.includes(note.topic)) pool.push(understandingCandidate(note, 0.6, "proactive_background", false));
  }
  const result: Array<{ id: string; text: string; updatedAt?: string }> = [];
  let chars = 0;
  for (const c of pool.filter((item) => admitProactiveMemory(item) && admitProfileCandidate(actorId, item))
    .sort((a, b) => b.relevance - a.relevance)) {
    const text = renderMemoryCandidate(c);
    if (chars + text.length > 1200) continue;
    result.push({ id: c.id, text, updatedAt: c.updatedAt });
    chars += text.length;
    if (result.length === 8) break;
  }
  return result;
}

/**
 * 想法建议（每周一条）的长期记忆输入：只读通过主动准入闸的画像事实与理解笔记。
 * 不带检索关键词——想法本来就要从「这个人是谁、最近状态」里找由头；
 * 称谓事实（称呼）不参与，避免占掉窗口。
 */
export function readIdeaMemories(actorId: string): string[] {
  const components = getMemoryComponents();
  const pool: MemoryContextCandidate[] = [];
  for (const fact of components.factStore?.getActiveFacts(actorId) ?? []) {
    if (fact.validTo && fact.validTo < new Date().toISOString().slice(0, 10)) continue;
    if (fact.field === "称呼") continue;
    if (!sensitiveMemoryAllowed(fact.category, fact.field, "")) continue;
    pool.push(factCandidate(fact, fact.temporal === "current" ? 0.8 : 0.6, "ideas_background", false));
  }
  for (const note of components.understandingStore?.getActiveUnderstandings(actorId) ?? []) {
    pool.push(understandingCandidate(note, 0.6, "ideas_background", false));
  }
  const result: string[] = [];
  let chars = 0;
  for (const c of pool.filter((item) => admitProactiveMemory(item) && admitProfileCandidate(actorId, item))
    .sort((a, b) => b.relevance - a.relevance)) {
    const text = renderMemoryCandidate(c);
    if (chars + text.length > 1200) continue;
    result.push(text);
    chars += text.length;
    if (result.length === 8) break;
  }
  return result;
}

/** Also governs raw discovery/proposal admission; forgotten source text cannot bypass memory reads. */
export function isProactiveEvidenceAllowed(p: Pick<ProactiveProposal, "actorId" | "title" | "summary" | "evidence" | "createdAt" | "originAt" | "subject" | "detail" | "sourceRefs">): boolean {
  const suppression = peekMemorySuppressionStore();
  if (!suppression) return true;
  const text = [p.title, p.summary, p.subject, ...p.evidence, ...Object.values(p.detail ?? {})].join(" ");
  if (suppression.isForgotten(p.actorId, text) || suppression.isBeforeActorClear(p.actorId, new Date(p.originAt ?? p.createdAt).toISOString())) return false;
  if ([...suppression.suppressedFields(p.actorId)].some((field) => text.includes(field)) || suppression.textKeys(p.actorId).some((key) => text.includes(key))) return false;
  return !(p.sourceRefs ?? []).some((ref) => suppression.isIdentityForgotten(p.actorId, "source", ref));
}
