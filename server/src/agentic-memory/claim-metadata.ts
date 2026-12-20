import { createHash } from "node:crypto";

/** Evidence refers to user input, never a generated summary or an index hit. */
export interface ClaimEvidence {
  id: string;
  sourceRef: string;
  sourceEventId: string;
  quote: string;
  start: number;
  end: number;
  observedAt?: string;
}

export interface ClaimMetadata {
  epistemicStatus: "self_reported" | "inferred" | "unverified";
  verification: "grounded" | "needs_review";
  evidence: ClaimEvidence[];
  scope?: string;
  usagePolicy?: "background" | "only_when_asked";
  changeKind?: "update" | "correction";
  /** 用户固定（Memory Center「固定」）：自动学习不得覆盖，只有用户本人可改写。 */
  pinned?: boolean;
  pinnedAt?: string;
  /** 用户「暂不使用」：软抑制，源证据保留。 */
  suppressed?: boolean;
  /** 用户本人确认（确认 / 改成）时的标记。 */
  userConfirmedAt?: string;
}

export interface EvidenceSource {
  id: string;
  text: string;
  sourceRef?: string;
  observedAt?: string;
  role?: string;
}

export const LEGACY_CLAIM_METADATA: ClaimMetadata = {
  epistemicStatus: "unverified", verification: "needs_review", evidence: [],
};

export function readClaimMetadata(raw: string | null | undefined): ClaimMetadata {
  try {
    const value = JSON.parse(raw ?? "null") as ClaimMetadata | null;
    if (value && Array.isArray(value.evidence) &&
        ["self_reported", "inferred", "unverified"].includes(value.epistemicStatus) &&
        ["grounded", "needs_review"].includes(value.verification)) return value;
  } catch { /* Legacy rows have no evidence; do not invent it. */ }
  return { ...LEGACY_CLAIM_METADATA, evidence: [] };
}

export function makeEvidence(source: EvidenceSource, quote: string): ClaimEvidence | null {
  if (source.role && source.role !== "user") return null;
  const start = source.text.indexOf(quote);
  if (start < 0 || quote.trim().length < 2) return null;
  return {
    id: createHash("sha256").update(`${source.id}\0${start}\0${quote}`).digest("hex").slice(0, 24),
    sourceRef: source.sourceRef ?? source.id,
    sourceEventId: source.id,
    quote, start, end: start + quote.length,
    ...(source.observedAt ? { observedAt: source.observedAt } : {}),
  };
}

/** Reprocessing the same message is not independent confirmation. */
export function mergeClaimMetadata(previous: ClaimMetadata, incoming?: ClaimMetadata): ClaimMetadata {
  if (!incoming) return previous;
  const evidence = new Map(previous.evidence.map((e) => [e.id, e]));
  for (const item of incoming.evidence) evidence.set(item.id, item);
  return { ...previous, ...incoming, evidence: [...evidence.values()] };
}

export function independentEvidenceCount(metadata: ClaimMetadata): number {
  return new Set(metadata.evidence.map((e) => e.sourceEventId)).size;
}

/** Exact source detachment, never fuzzy text erasure. A merged claim survives
 * only while independently supported. Do not silently widen a quoted scope
 * when its only supporting source is removed. */
export function detachClaimSources(
  claim: { sourceRef: string | null; metadata?: ClaimMetadata },
  sourceRefs: ReadonlySet<string>,
): { affected: boolean; remove: boolean; sourceRef: string | null; metadata: ClaimMetadata } {
  const metadata = claim.metadata ?? readClaimMetadata(null);
  const removed = metadata.evidence.filter((item) => sourceRefs.has(item.sourceRef));
  const evidence = metadata.evidence.filter((item) => !sourceRefs.has(item.sourceRef));
  const primaryRemoved = sourceRefs.has(claim.sourceRef ?? "");
  const affected = primaryRemoved || removed.length > 0;
  const quotedScope = metadata.scope?.startsWith("原话限定：") ? metadata.scope.slice("原话限定：".length) : null;
  const scopeLost = !!quotedScope && removed.some((item) => item.quote.startsWith(quotedScope)) &&
    !evidence.some((item) => item.quote.startsWith(quotedScope));
  const remove = affected && (scopeLost || (metadata.evidence.length > 0 ? evidence.length === 0 : primaryRemoved));
  return { affected, remove, sourceRef: primaryRemoved ? evidence[0]?.sourceRef ?? null : claim.sourceRef,
    metadata: { ...metadata, evidence } };
}

export function contentRevision(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}
