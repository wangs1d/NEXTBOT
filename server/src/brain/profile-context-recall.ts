import { getMemoryComponents } from "../agentic-memory/index.js";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { embedTexts, embeddingEndpointIdentity } from "../services/openai-embedding-client.js";
import { rerankTexts } from "../agentic-memory/reranker.js";
import type { StructuredFact, StructuredFactStore } from "../agentic-memory/structured-fact-store.js";
import type { MemoryContextCandidate } from "../agent/memory-context-candidate.js";
import { deriveMemoryNeeds, profileFieldMatchesNeed } from "../agent/memory-needs.js";
import { profileFilesRevision } from "./profile-lines-meta.js";
import { peekMemorySuppressionStore } from "../agentic-memory/memory-suppression.js";

export interface ProfileRecallPacket {
  key: string;
  actorId: string;
  sessionId: string;
  query: string;
  revision: string;
  model: string;
  at: number;
  candidates: MemoryContextCandidate[];
}
const vectors = new Map<string, number[]>();
const TTL = 30_000;
const MAX_VECTORS = 2048;

/** Preserve field/time pairing per need, including mixed as-of/current questions. */
export function profileFactsForQuery(store: StructuredFactStore | null | undefined, actorId: string, query: string): StructuredFact[] {
  if (!store) return [];
  const all = store.getRecallFacts(actorId);
  const result = new Map<string, StructuredFact>();
  for (const part of deriveMemoryNeeds(query).queries) {
    const need = deriveMemoryNeeds(part);
    const pool = need.asOf ? store.getFactsAsOf(actorId, need.asOf).map((fact) => ({ ...fact, temporal: "past" as const }))
      : all.filter((fact) => fact.temporal === need.temporal);
    const available = new Set(pool.map((fact) => fact.field));
    const lexical = new Set(store.matchFactsInText(actorId, part).map((fact) => fact.field));
    const fields = new Set(pool.filter((fact) => lexical.has(fact.field) || profileFieldMatchesNeed(fact.field, part, available)).map((fact) => fact.field));
    for (const fact of pool) if (!fields.size || fields.has(fact.field)) result.set(fact.id, fact);
  }
  // The one deliberately resident field is independent of an as-of question.
  const address = store.getFact(actorId, "称呼");
  if (address) result.set(address.id, address);
  return [...result.values()];
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a?.length || a.length !== b?.length || a.some((v) => !Number.isFinite(v)) || b.some((v) => !Number.isFinite(v))) return -1;
  let dot = 0, left = 0, right = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; left += a[i]! ** 2; right += b[i]! ** 2; }
  return left > 0 && right > 0 ? dot / Math.sqrt(left * right) : -1;
}

function boundedSet<T>(cache: Map<string, T>, key: string, value: T, capacity: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > capacity) cache.delete(cache.keys().next().value!);
}

/** Hybrid coarse recall, optional existing cross-encoder, then threshold + per-need coverage. */
export async function rankProfileCandidates(
  pool: MemoryContextCandidate[], query: string,
  options: { embed?: (texts: string[]) => Promise<number[][] | null>; model?: string; minScore?: number; topK?: number; rerank?: typeof rerankTexts } = {},
): Promise<MemoryContextCandidate[]> {
  const needs = deriveMemoryNeeds(query);
  if (!needs.queries.length || !pool.length) return [];
  const model = options.model ?? "local-profile";
  const availableFields = new Set(pool.flatMap((item) => item.field ? [item.field] : []));
  const texts = pool.map((item) => `${item.text}${item.metadata?.scope ? `；适用场景：${item.metadata.scope}` : ""}`);
  const keys = texts.map((text) => `${model}:${contentRevision(text)}`);
  const missing = keys.map((key, index) => ({ key, index })).filter(({ key }) => !vectors.has(key));
  const embed = options.embed ?? embedTexts;
  const embedded = await embed([...needs.queries, ...missing.map(({ index }) => texts[index]!)]).catch(() => null);
  const valid = embedded?.length === needs.queries.length + missing.length;
  if (valid) missing.forEach(({ key }, index) => {
    const vector = embedded![needs.queries.length + index];
    if (vector?.length && vector.every(Number.isFinite)) boundedSet(vectors, key, vector, MAX_VECTORS);
  });
  const scored = pool.map((candidate, index) => {
    const direct = !!candidate.explicit || !!candidate.field && profileFieldMatchesNeed(candidate.field, query, availableFields);
    const scores = needs.queries.map((_, q) => valid ? cosineSimilarity(embedded![q]!, vectors.get(keys[index]!) ?? []) : -1);
    const semantic = Math.max(-1, ...scores);
    const bestNeed = scores.indexOf(semantic);
    return { ...candidate, explicit: direct, relevance: direct ? 0.99 : semantic,
      reason: direct ? "lexical_or_task_field" : `semantic:need-${bestNeed}`, bestNeed, scores };
  }).filter((candidate) => candidate.required || candidate.explicit || candidate.relevance >= (options.minScore ?? 0.58));
  scored.sort((a, b) => b.relevance - a.relevance);
  const coarse = scored.slice(0, 24);
  if (coarse.length > 1) {
    const reranked = await (options.rerank ?? rerankTexts)(query, coarse.map((candidate) => candidate.text));
    if (reranked) for (const candidate of coarse) {
      const score = reranked.find((score) => coarse[score.index] === candidate)?.relevance ?? 0;
      if (!candidate.explicit && !candidate.required) candidate.relevance = score;
    }
  }
  const eligible = coarse.filter((candidate) => candidate.required || candidate.explicit || candidate.relevance >= (options.minScore ?? 0.58))
    .sort((a, b) => Number(!!b.required) - Number(!!a.required) || b.relevance - a.relevance);
  const topK = options.topK ?? 6;
  // Seed one high-confidence candidate per decomposed need; never fill unrelated slots.
  const selected = new Map<string, MemoryContextCandidate>();
  for (const item of eligible.filter((item) => item.required || item.explicit)) if (selected.size < topK) selected.set(item.id, item);
  for (let need = 0; need < needs.queries.length; need++) {
    // Already covered by a directly linked field: semantic background is unnecessary.
    if ([...selected.values()].some((item) => item.explicit && item.field && profileFieldMatchesNeed(item.field, needs.queries[need]!, availableFields))) continue;
    const ranked = eligible.filter((item) => !item.required).sort((a, b) => b.scores[need]! - a.scores[need]!);
    const best = ranked[0];
    const margin = best && ranked[1] ? best.scores[need]! - ranked[1].scores[need]! : 1;
    if (best && best.scores[need]! >= (options.minScore ?? 0.58) && margin >= 0.035 && selected.size < topK) selected.set(best.id, best);
  }
  return [...selected.values()].slice(0, topK);
}

export function profileRecallRevision(actorId: string): string {
  const components = getMemoryComponents();
  return contentRevision([components.factStore?.getRevision(actorId), components.understandingStore?.getRevision(actorId),
    profileFilesRevision(actorId), peekMemorySuppressionStore()?.getRevision(actorId)]);
}

/** 缓存版本号同时覆盖主库变更：主库写/忘后 30s 旧 packet 立即失效。 */
function combinedProfileRecallRevision(actorId: string): string {
  const primary = getMemoryComponents().primary;
  if (!primary) return profileRecallRevision(actorId);
  let pRev = "";
  try { pRev = primary.revision(actorId); } catch { /* ignore */ }
  // 主库存在时画像/记忆只认主库 + 抑制表，不再把旧 factStore/understandingStore/文件版本掺进缓存版本。
  return contentRevision([pRev, peekMemorySuppressionStore()?.getRevision(actorId)]);
}

/** Identifies the vector space; a packet must not survive an embedding/config change. */
export function profileEmbeddingRevision(): string {
  const endpoint = embeddingEndpointIdentity();
  return contentRevision([endpoint?.baseUrl ?? "none", endpoint?.model ?? "unavailable",
    process.env.AGENT_MEMORY_EMBEDDING_REVISION ?? "1"]);
}

/** Recheck at compilation too: cache validity is not a substitute for admission. */
export function admitProfileCandidate(actorId: string, candidate: MemoryContextCandidate): boolean {
  const suppression = peekMemorySuppressionStore();
  if (!suppression) return true;
  if (suppression.isForgotten(actorId, candidate.text) || candidate.field && suppression.isFieldForgotten(actorId, candidate.field)) return false;
  if (suppression.isBeforeActorClear(actorId, candidate.updatedAt)) return false;
  const soft = candidate.field && suppression.suppressedFields(actorId).has(candidate.field) || suppression.textKeys(actorId).some((key) => candidate.text.includes(key));
  return !soft || !!candidate.explicit;
}

export function validProfileRecallPacket(packet: ProfileRecallPacket | undefined, actorId: string, query: string, sessionId = ""): boolean {
  return !!packet && packet.actorId === actorId && packet.sessionId === sessionId && packet.query === query.trim() &&
    Date.now() - packet.at >= 0 && Date.now() - packet.at < TTL && packet.revision === combinedProfileRecallRevision(actorId) &&
    packet.model === profileEmbeddingRevision();
}

export function resetProfileContextRecallForTest(): void { vectors.clear(); }
