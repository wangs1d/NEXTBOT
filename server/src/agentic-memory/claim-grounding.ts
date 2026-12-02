import { contentRevision, makeEvidence, type ClaimMetadata, type EvidenceSource } from "./claim-metadata.js";
import { matchProfileQuestionFields, profileFieldWritePattern } from "./profile-field-registry.js";
import type { UnifiedExtraction, UnifiedFact } from "./unified-extractor.js";

export interface GroundableClaim {
  evidenceQuote?: string;
  metadata?: ClaimMetadata;
  scope?: string;
  changeKind?: "update" | "correction";
}

const NON_ASSERTION = /[？?]|如果|假如|假设|假装|扮演|例如|比如|也许|可能|听说|据说|助手[:：]|Assistant[:：]/i;
const UNCERTAIN_RELATION = /粉丝|开玩笑|比喻|偶像|明星|幻想/;
const PLANNED = /打算|计划|准备搬|将要|下个?月|明年|以后要|想搬|要搬/;
const PAST = /以前|曾经|过去|原来|小时候|搬走|不再/;

/** A genuine quote does not by itself establish the meaning of a paraphrase. */
function requiresQuoteOnly(quote: string): boolean {
  return NON_ASSERTION.test(quote) || UNCERTAIN_RELATION.test(quote) || PLANNED.test(quote) || PAST.test(quote) ||
    /不是|并非|不住|不叫|不喜欢|不在|没有|没在|别叫|不想|不爱|不喝|不吃/.test(quote) ||
    /我(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|妹妹|弟弟|姐姐|哥哥|客户|老板)/.test(quote);
}

/** 最长公共子串长度（claim 锚定校验用；串很短，O(n·m) 可接受）。 */
function longestCommonSubstringLength(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1]! + 1;
        if (cur[j]! > best) best = cur[j]!;
      }
    }
    prev = cur;
  }
  return best;
}

const CLAIM_MIN_CHARS = 6;
const CLAIM_MIN_ANCHOR = 2;

/**
 * 归一 claim 的锚定校验（2026-12-01）。
 *
 * 先拦截否定、第三方、历史、计划等高风险语境，再要求共同实词锚点。
 * 这只是保守的漂移检查，不是语义蕴含证明；通过的改写仍属于模型归纳，
 * 不得因附带真实引文而升级为用户明确自述。
 */
export function pickAnchoredClaim(claim: string | undefined, quote: string): string {
  const c = (claim ?? "").trim();
  if (c.length < CLAIM_MIN_CHARS || c.length > 120) return "";
  if (requiresQuoteOnly(quote)) return "";
  if (/^(?:我|你|助手|agent)/i.test(c)) return "";
  const norm = (s: string) => s.toLowerCase().replace(/[\s，。；：、,.;:！!？?「」“”"'（）()]/g, "");
  if (longestCommonSubstringLength(norm(c), norm(quote)) < CLAIM_MIN_ANCHOR) return "";
  return c;
}

function normalized(text: string): string {
  return text.toLowerCase().replace(/[\s，。；：、,.;:！!「」“”"']/g, "");
}

function userSentences(source: EvidenceSource): string[] {
  if (source.role && source.role !== "user") return [];
  // Mixed transcripts must have explicit speaker boundaries. Assistant lines never count.
  let userTurn = true;
  const lines = source.text.split(/\n/).filter((line) => {
    if (/^\s*(?:\[[^\]]+\]\s*)?(?:助手|assistant|A)\s*[:：]/i.test(line)) userTurn = false;
    else if (/^\s*(?:\[[^\]]+\]\s*)?(?:用户|user|U)\s*[:：]/i.test(line)) userTurn = true;
    return userTurn;
  });
  return lines.flatMap((line) => line.match(/[^。！？!?\n]+[。！？!?]?/g) ?? []);
}

export function groundClaim(
  claim: GroundableClaim, statement: string, sources: EvidenceSource[], needle?: string,
): ClaimMetadata {
  const wanted = claim.evidenceQuote?.trim();
  let found: ReturnType<typeof makeEvidence> = null;
  for (const source of sources) {
    const sentences = userSentences(source);
    const quote = wanted
      ? sentences.find((sentence) => sentence.includes(wanted)) && wanted
      : sentences.find((sentence) => needle && normalized(sentence).includes(normalized(needle)));
    // Store the surrounding sentence, not a cherry-picked fragment omitting “不/计划”.
    if (quote) found = makeEvidence(source, sentences.find((sentence) => sentence.includes(quote)) ?? quote);
    if (found) break;
  }
  const explicit = !!found && !NON_ASSERTION.test(found.quote);
  return {
    epistemicStatus: explicit ? "self_reported" : "unverified",
    verification: explicit ? "grounded" : "needs_review",
    evidence: found ? [found] : [],
    ...(claim.scope?.trim() ? { scope: claim.scope.trim().slice(0, 160) } : found && /的时候|场景|工作时|写代码时|聊天时|正式邮件/.test(found.quote) ? { scope: `原话限定：${found.quote.slice(0, 120)}` } : {}),
    changeKind: claim.changeKind === "correction" ? "correction" : "update",
    usagePolicy: "background",
  };
}

/** Conservative check. Ambiguous paraphrases require review, not silent promotion. */
export function factSupported(fact: UnifiedFact, metadata: ClaimMetadata): boolean {
  const quote = metadata.evidence[0]?.quote ?? "";
  if (metadata.verification !== "grounded" || !normalized(quote).includes(normalized(fact.value))) return false;
  if (NON_ASSERTION.test(quote) || UNCERTAIN_RELATION.test(quote)) return false;
  const before = quote.slice(0, quote.indexOf(fact.value));
  if (/(?:不是|不住|不叫|不喜欢|不在|并非|没有|没在|别叫|不)[^，,；;。]{0,12}$/.test(before)) return false;
  const clause = quote.split(/[，,；;]/).find((part) => part.includes(fact.value)) ?? quote;
  if (fact.temporal === "current" && (PLANNED.test(clause) || (PAST.test(clause) && !/现在|目前|如今/.test(clause)))) return false;
  // 关系动词/句式集中在 profile-field-registry（单一判据源）：这里只判断
  // 「这句话是否用户本人对该字段的自述」，不维护第二张表。
  if (!profileFieldWritePattern(fact.field).test(clause)) return false;
  if (!fact.temporal) return false;
  // A third party's name/address must not become the user's identity.
  if (!/我|本人|叫我|称呼我|喊我|user\s*[:：]|用户\s*[:：]/i.test(quote)) return false;
  if (/我(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|妹妹|弟弟|姐姐|哥哥|客户|老板)/.test(before) && !/而我|但我|至于我/.test(before)) return false;
  return true;
}
/** Ground each product independently: narrative rejection must not swallow corrections. */
export function groundUnifiedExtraction(
  extraction: UnifiedExtraction, text: string,
  options?: { sourceRef?: string; sourceEventId?: string; sources?: EvidenceSource[] },
): UnifiedExtraction {
  const sources = (options?.sources ?? [{
    id: options?.sourceEventId ?? `text:${contentRevision(text)}`,
    sourceRef: options?.sourceRef ?? "conversation", text, role: "user",
  }]).filter((source) => !source.role || source.role === "user").flatMap((source) => {
    // A batch may be truncated before reaching this source. Unseen text is not evidence.
    const start = text.indexOf(source.text.slice(0, Math.min(24, source.text.length)));
    if (start < 0) return [];
    return [{ ...source, text: source.text.slice(0, Math.min(source.text.length, text.length - start)) }];
  });
  const pending = [] as UnifiedExtraction["understandings"];
  const facts = extraction.facts.flatMap((fact) => {
    const metadata = groundClaim(fact, `${fact.field}：${fact.value}`, sources, fact.value);
    if (factSupported(fact, metadata)) {
      if (!metadata.scope) return [{ ...fact, metadata }];
      pending.push({ topic: fact.field, note: `${fact.field}：${fact.value}`, kind: "preference", confidence: fact.confidence, metadata });
      return [];
    }
    // Keep grounded-but-ambiguous evidence for inspection/confirmation, never inject it as fact.
    if (metadata.evidence.length) pending.push({
      topic: fact.field, note: `${fact.field}：${fact.value}`, kind: "other",
      confidence: fact.confidence,
      metadata: { ...metadata, epistemicStatus: "unverified", verification: "needs_review" },
    });
    return [];
  });
  const understandings = extraction.understandings.flatMap((item) => {
    const metadata = groundClaim(item, item.note, sources, item.topic);
    if (!metadata.evidence.length) return [];
    // A normalized interpretation is not verbatim self-report, even if its quote is real.
    if (["joke", "fandom", "figurative", "other"].includes(item.kind) ||
      normalized(item.note).replace(/^用户/, "我") !== normalized(metadata.evidence[0]!.quote)) metadata.epistemicStatus = "inferred";
    if (item.kind === "other") metadata.verification = "needs_review";
    if (["literal", "preference", "correction"].includes(item.kind) &&
      (requiresQuoteOnly(metadata.evidence[0]!.quote) || pending.some((claim) => claim.metadata?.verification === "needs_review" &&
        claim.metadata.evidence.some((evidence) => evidence.id === metadata.evidence[0]!.id)))) metadata.verification = "needs_review";
    // 2026-12-01 修正：原实现把 literal/preference/correction 的 note **整体替换**成
    // `用户原话：“…”`，理解档案的归一语义（「agent 对这句话的理解」）被消解，且
    // 同义复述因引文逐字不同而 note 不同 → applyUnderstanding 判为「理解修订」，
    // 演变链里堆满同一句话的不同说法。
    //
    // 现在：保留模型的归一理解句（理解档案的价值所在），原话降为附注仅作溯源；
    // 注超过入档长度上限（200 字）时不附注——证据本来就在 metadata.evidence 里。
    const quote = metadata.evidence[0]!.quote;
    let note = item.note;
    if (["literal", "preference", "correction"].includes(item.kind)) {
      const annotated = `${item.note}（原话：“${quote}”）`;
      if (annotated.length <= 200) note = annotated;
    }
    // An interpretation is not a literal fact, even with an authentic quotation.
    return [{ ...item, note, metadata }];
  });
  const profileOps = extraction.profileOps?.flatMap((op) => {
    const value = (op.line || op.match || "").replace(/^[^：:]+[：:]/, "");
    const metadata = groundClaim(op, op.line, sources, value);
    // A quote is necessary; arbitrary rewrites still need semantic verification.
    if (metadata.verification !== "grounded") return [];
    if (op.op !== "DELETE" && !factSupported({ field: op.line.split(/[：:]/)[0]!, value, temporal: "current" } as UnifiedFact, metadata)) {
      pending.push({ topic: op.line.split(/[：:]/)[0]!.slice(0, 24), note: op.line, kind: "other", metadata: { ...metadata, verification: "needs_review", epistemicStatus: "unverified" } });
      return [];
    }
    if (op.op === "DELETE" && !/删除|删掉|忘记|不再|不是|纠正|改成|别再/.test(metadata.evidence[0]!.quote)) return [];
    if (op.op !== "DELETE" && !normalized(metadata.evidence[0]!.quote).includes(normalized(value))) return [];
    return [{ ...op, metadata }];
  });
  const corrections = extraction.corrections.flatMap((item) => {
    const metadata = groundClaim(item, item.newClaim, sources, item.newClaim);
    return metadata.verification === "grounded" && /不对|记错|搞错|纠正|不是|改成|改到|其实/.test(metadata.evidence[0]!.quote)
      ? [{ ...item, metadata }] : [];
  });
  const referents = extraction.referents.flatMap((item) => {
    const metadata = groundClaim(item, item.name, sources, item.name);
    const quote = metadata.evidence[0]?.quote ?? "";
    return metadata.verification === "grounded" && quote.includes(item.role) && quote.includes(item.name) && /我/.test(quote)
      && !/(?:不是|并非)[^，,；;。]{0,12}$/.test(quote.slice(0, quote.indexOf(item.name)))
      ? [{ ...item, metadata: { ...metadata, usagePolicy: "only_when_asked" as const } }] : [];
  });
  const followUps = extraction.followUps?.flatMap((item) => {
    const metadata = groundClaim(item, item.event, sources, item.event);
    const quote = metadata.evidence[0]?.quote ?? "";
    return metadata.verification === "grounded" && /我/.test(quote) && !/我(?:的)?(?:朋友|同事|同学|客户|老板)/.test(quote)
      ? [{ ...item, metadata }] : [];
  });
  const forget = extraction.forget.filter((field) => sources.some((source) => userSentences(source).some((quote) =>
    /忘掉|忘记|别记|不要记|删除|清除/.test(quote) && !NON_ASSERTION.test(quote) &&
    (quote.includes(field) || matchProfileQuestionFields(quote).includes(field) || field === "居住地" && /家在哪|住哪|住址/.test(quote)))));
  const anchors = [
    ...extraction.facts.map((item) => ({ text: item.value, metadata: groundClaim(item, item.value, sources, item.value) })),
    ...understandings.map((item) => ({ text: item.topic, metadata: item.metadata! })),
  ];
  const memoryEvidence = extraction.memories.flatMap((memory) => {
    const requested = extraction.memoryEvidence?.find((item) => item.text === memory);
    let metadata = groundClaim(requested ?? {}, memory, sources, memory);
    if (!metadata.evidence.length) metadata = anchors.find((item) => item.text.length >= 2 && memory.includes(item.text) && item.metadata.evidence.length)?.metadata ?? metadata;
    if (!metadata.evidence.length) return [];
    // Never let rejected canonical claims re-enter as free-text assertions. Store the
    // actual sentence, including negation/hypothetical/time, as a quotation instead.
    const quote = metadata.evidence[0]!.quote;
    if (forget.length && /忘掉|忘记|别记|不要记|删除|清除/.test(quote)) return [];
    const interpretation = understandings.find((item) => item.metadata?.evidence[0]?.id === metadata.evidence[0]?.id);
    const label = interpretation && ["joke", "fandom", "figurative"].includes(interpretation.kind) ? "〔玩笑/粉丝式/比喻，非真实关系〕" : "";
    // 归一 claim 优先（agent 直接可读的事实句），原话保留在同一条里做溯源；
    // claim 未通过锚定校验时回退到纯引用形态——不牺牲可验证性换取通顺。
    const rejectedEvidence = pending.some((item) => item.metadata?.verification === "needs_review" &&
      item.metadata.evidence.some((evidence) => evidence.id === metadata.evidence[0]!.id));
    const claim = rejectedEvidence ? "" : pickAnchoredClaim(requested?.claim, quote);
    const text = claim ? `${label}${claim}（原话：“${quote}”）` : `${label}用户原话：“${quote}”`;
    return [{ text, ...(claim ? { claim } : {}), metadata: claim ? { ...metadata, epistemicStatus: "inferred" as const } : metadata }];
  });
  return { ...extraction, groundingApplied: true, facts, understandings: [...understandings, ...pending], profileOps, corrections, referents, followUps, forget,
    memories: [...new Set(memoryEvidence.map((item) => item.text))], memoryEvidence };
}
