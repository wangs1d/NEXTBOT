import { contentRevision, makeEvidence, type ClaimMetadata, type EvidenceSource } from "./claim-metadata.js";
import { matchProfileQuestionFields, profileFieldWritePattern } from "./profile-field-registry.js";
import { isProfileBoardField } from "../memory-primary/memory-boards.js";
import type { UnifiedExtraction, UnifiedFact, UnifiedProfileOp } from "./unified-extractor.js";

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
/**
 * 第三方归属（跟进闸门用）：朋友的面试 / 我妈的手术——有没有「我」都不能算用户自己的安排。
 * 中文常省略主语，所以这里不要求出现「我」，只排除明确归到别人身上的。
 */
const THIRD_PARTY_OWN = /(?:我|他|她|他们|她们)?(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|老婆|老公|媳妇|丈夫|妻子|女朋友|男朋友|儿子|女儿|孩子|娃|家人|室友|闺蜜|发小|客户|老板|弟弟|妹妹|哥哥|姐姐)/;
const THIRD_PERSON_START = /^(?:他|她|他们|她们|对方|别人|人家)/;

/** A genuine quote does not by itself establish the meaning of a paraphrase. */
function requiresQuoteOnly(quote: string): boolean {
  return NON_ASSERTION.test(quote) || UNCERTAIN_RELATION.test(quote) || PLANNED.test(quote) || PAST.test(quote) ||
    /不是|并非|不住|不叫|不喜欢|不在|没有|没在|别叫|不想|不爱|不喝|不吃/.test(quote) ||
    /我(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|老婆|老公|媳妇|丈夫|妻子|女朋友|男朋友|儿子|女儿|孩子|娃|家人|室友|闺蜜|发小|客户|老板)/.test(quote);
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

/**
 * 值比对前的「核心值」提取（只在锚定校验用，落库仍用原值）：
 * 1. 剥掉括号注释：「30岁（2026年）」→「30岁」；
 * 2. 只取首个分句：「不吃香菜，闻到味道就难受」→「不吃香菜」。
 *
 * 模型习惯给值补时间/解释，字面包含校验会把这类 op 整条丢掉（2026-12-19 live
 * 评估实测：画像操作命中率因此只有 26%）。截断后「值必须真的出现在原话里」
 * 这条硬约束不变，只是不再要求模型补的说明也逐字出现在原话。
 */
function coreClaimValue(value: string): string {
  const noParen = value.replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, " ").trim();
  const head = noParen.split(/[，,；;]/)[0]!.trim();
  return head || noParen || value.trim();
}

/**
 * 画像行「字段：值」前缀识别 + 自由 section 的默认字段补全（2026-12-20）。
 *
 * live 评估第二轮：模型仍会把偏好/沟通条目写成无前缀整句（「特别喜欢吃辣」
 * 「回答我简短点，先给结论」），而 factSupported 用整句当字段名去匹配关系
 * 词/整句字面，多分句时必然失败 → 合法偏好被静默丢进待确认。提示词已收紧为
 * 硬契约；这里再兜一层确定性容错：interest / communication / note 缺前缀时
 * 按 section 补默认字段（忌口/喜好/沟通偏好/备注）并补回行首，basic / location
 * 保持严格（档案字段必须有明确字段名）。
 */
const PROFILE_LINE_PREFIX_RE = /^([^：:，。；,.;]{1,12})[：:]\s*(.+)$/;
const AVERSION_LINE_RE = /^(?:我)?(?:不吃|不喝|吃不了|喝不了|忌口|对.{1,10}过敏|不能吃|不能喝)/;
const TABOO_LINE_RE = /^(?:以后)?(?:别|不要|不用|少|别提|别说|不想听)/;
const SECTION_DEFAULT_FIELD: Partial<Record<string, { label: string; alt?: { label: string; re: RegExp } }>> = {
  interest: { label: "喜好", alt: { label: "忌口", re: AVERSION_LINE_RE } },
  communication: { label: "沟通偏好", alt: { label: "禁忌话题", re: TABOO_LINE_RE } },
  note: { label: "备注" },
};

function normalizeProfileLine(
  line: string,
  section: string,
): { field: string; line: string } {
  const trimmed = (line ?? "").trim();
  const prefixed = PROFILE_LINE_PREFIX_RE.exec(trimmed);
  if (prefixed) return { field: prefixed[1]!.trim(), line: trimmed };
  const fallback = SECTION_DEFAULT_FIELD[section];
  if (!fallback || !trimmed) return { field: trimmed.split(/[：:]/)[0]?.trim() ?? "", line: trimmed };
  const label = fallback.alt && fallback.alt.re.test(trimmed) ? fallback.alt.label : fallback.label;
  return { field: label, line: `${label}：${trimmed}` };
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
    // LLM 常写转述式 evidenceQuote（非原文子串）：wanted 匹配不到时回退按值 needle 找原句，
    // 否则 value 明明在原文里的事实会被静默降级为 needs_review。
    const quote = (wanted
      ? (sentences.find((sentence) => sentence.includes(wanted)) && wanted) ||
        (needle ? sentences.find((sentence) => needle && normalized(sentence).includes(normalized(needle))) : undefined)
      : sentences.find((sentence) => needle && normalized(sentence).includes(normalized(needle))));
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

/** 跟进事件里的时间/助动词噪声：「上午面试」→「面试」。 */
const FOLLOW_UP_NOISE = /(?:下?(?:周|星期|礼拜)[一二三四五六日天]?|今天|明天|后天|大后天|上午|下午|中午|晚上|早上|要|去|得|会|有|打算|准备|约了|安排了)/g;

/**
 * 先按原词找证据，找不到就把事件名里的时间/助动词去掉再找一次。
 * 中文会把修饰插在中间（「下周二上午要去面试」vs 事件「上午面试」），
 * 逐字匹配会把用户自己的安排判成无证据（2026-12-19 live 评估实测）。
 * 兜底只放宽「怎么找这句话」，找到后仍走同一套第三方归属与自述校验。
 */
function groundClaimWithFallback(
  claim: GroundableClaim,
  statement: string,
  sources: EvidenceSource[],
  noise: RegExp,
): ClaimMetadata {
  const direct = groundClaim(claim, statement, sources, statement);
  if (direct.verification === "grounded") return direct;
  const needle = statement.replace(noise, "").trim();
  if (needle.length < 2 || needle === statement) return direct;
  const relaxed = groundClaim({ ...claim, evidenceQuote: undefined }, statement, sources, needle);
  return relaxed.verification === "grounded" ? relaxed : direct;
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
  // 自述或明确无第三人称/第二人称主语的省略主语自述（中文常省「我」：「工作地点换到了深圳南山」）。
  // 助手建议句（建议你/你可以）、问句/第二人称（你/您）、他人主语（他/她/别人）一律不算用户自述。
  const hasSelfPronoun = /我|本人|叫我|称呼我|喊我|user\s*[:：]|用户\s*[:：]/i.test(quote);
  if (!hasSelfPronoun && (THIRD_PERSON_START.test(quote.trim()) || /^(?:他|她|你|您|助手|大家)|你|您|建议|推荐|为什么|吗[？?]?$/.test(quote))) return false;
  if (/我(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|老婆|老公|媳妇|丈夫|妻子|女朋友|男朋友|儿子|女儿|孩子|娃|家人|室友|闺蜜|发小|妹妹|弟弟|姐姐|哥哥|客户|老板)/.test(before) && !/而我|但我|至于我/.test(before)) return false;
  // 2026-12-20 live：关系人称落在「值」的开头时，before 只剩一个「我」，旧守卫漏放
  // （「备注：老公住在杭州，做程序员」被当成用户自己的备注自动提交）。分句级再拦：
  // 分句主语就是他人关系（我老公…/我朋友…/我家人…）→ 不是用户自述。
  if (/^(?:我|本人)?(?:的)?(?:朋友|同事|同学|妈妈|爸爸|母亲|父亲|老婆|老公|媳妇|丈夫|妻子|女朋友|男朋友|儿子|女儿|孩子|娃|家人|室友|闺蜜|发小|妹妹|弟弟|姐姐|哥哥|客户|老板)/.test(clause.trim()) && !/^(?:而我|但我|至于我)/.test(clause.trim())) return false;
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
  // 非字面表达（玩笑/粉丝式/比喻）优先于同证据同主题的字面事实：
  // 用户说「我老婆是刘浩存」时，模型即便同时抽出了 fact(老婆=刘浩存)，也只能保留
  // understanding(fandom)，绝不能再落成 配偶=刘浩存 的字段事实供常驻画像以最高权威注入
  //（2026-12-30 实机事故：旧迁移事实让 Agent 真以为用户老婆是刘浩存而拒绝角色玩笑）。
  const nonLiteralUnderstandings = understandings.filter((item) =>
    ["joke", "fandom", "figurative"].includes(item.kind),
  );
  const storedFacts = nonLiteralUnderstandings.length === 0 ? facts : facts.filter((fact) => {
    const factEvidenceIds = new Set((fact.metadata?.evidence ?? []).map((e) => e.id));
    const topicMatches = (topic: string): boolean => {
      const a = topic.replace(/^我的?/, "").trim();
      const b = fact.field.replace(/^我的?/, "").trim();
      return Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
    };
    return !nonLiteralUnderstandings.some((u) => {
      if (!topicMatches(u.topic)) return false;
      return (u.metadata?.evidence ?? []).some((e) => factEvidenceIds.has(e.id));
    });
  });

  const profileOps = extraction.profileOps?.flatMap((op) => {
    // DELETE 的 line 可能为空：只按 match 定位，不能做前缀补全。
    const resolved = op.op === "DELETE"
      ? { field: (op.line || "").split(/[：:]/)[0]?.trim() ?? "", line: op.line }
      : normalizeProfileLine(op.line, op.section);
    const effectiveOp = resolved.line === op.line ? op : { ...op, line: resolved.line };
    // 记忆板块写入准入（2026-12-31）：自动抽取的画像操作只收规范槽位/白名单字段；
    // DELETE 不受限（要允许删除旧自由谓词）。
    if (op.op !== "DELETE" && resolved.field && !isProfileBoardField(resolved.field)) return [];
    const rawValue = (effectiveOp.line || effectiveOp.match || "").replace(/^[^：:]+[：:]/, "");
    // 模型常给值补括号注释（「年龄：30岁（2026年）」）：字面比对前剥掉括号内容，
    // 否则「今年30岁」这种原话永远匹配不上，op 会被静默丢弃（2026-12-19 实测）。
    // 只剥括号，不改值本身；下面 factSupported 仍要求原话真的含这个值。
    const value = coreClaimValue(rawValue);
    const metadata = groundClaim(effectiveOp, effectiveOp.line, sources, value);
    // A quote is necessary; arbitrary rewrites still need semantic verification.
    if (metadata.verification !== "grounded") return [];
    // 删除/忘掉指令本身不是画像内容：「别记我住在哪了」不能被落成一条「备注：别记…」。
    if (op.op !== "DELETE" && /删掉|删除|忘掉|忘记|别记|不要记|清除/.test(metadata.evidence[0]!.quote)) return [];
    if (op.op !== "DELETE" && !factSupported({ field: resolved.field, value, temporal: "current" } as UnifiedFact, metadata)) {
      pending.push({ topic: (resolved.field || effectiveOp.line.split(/[：:]/)[0] || "").slice(0, 24), note: effectiveOp.line, kind: "other", metadata: { ...metadata, verification: "needs_review", epistemicStatus: "unverified" } });
      return [];
    }
    if (op.op === "DELETE" && !/删除|删掉|忘记|不再|不是|纠正|改成|别再/.test(metadata.evidence[0]!.quote)) return [];
    if (op.op !== "DELETE" && !normalized(metadata.evidence[0]!.quote).includes(normalized(value))) return [];
    return [{ ...effectiveOp, metadata }];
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
    const metadata = groundClaimWithFallback(item, item.event, sources, FOLLOW_UP_NOISE);
    const quote = metadata.evidence[0]?.quote ?? "";
    // 以前要求原话必须含「我」——中文常省略主语（「下周一有个面试」），
    // 这类用户自己的安排会被整条丢掉（2026-12-19 live 评估实测）。
    // 证据本来就取自 user 句子，这里只挡住明确的第三人称/第三方归属。
    return metadata.verification === "grounded" && !THIRD_PARTY_OWN.test(quote) && !THIRD_PERSON_START.test(quote.trim())
      ? [{ ...item, metadata }] : [];
  });
  const forget = extraction.forget.filter((field) => sources.some((source) => userSentences(source).some((quote) =>
    /忘掉|忘记|别记|不要记|删除|清除/.test(quote) && !NON_ASSERTION.test(quote) &&
    (quote.includes(field) || matchProfileQuestionFields(quote).includes(field) || field === "居住地" && /家在哪|住哪|住址/.test(quote)))));
  // 2026-12-20 live：用户明确「别记我住在哪了，删掉居住地」时，模型只填 forget:["居住地"]
  // 而漏了 DELETE 画像操作 → 结构化事实删了、画像投影行还留着。这里按 forget 字段确定性
  // 补一条 DELETE op（同一句里必须有删/忘指令），保证删除同步影响画像投影。
  const FORGET_SECTION_RULES: Array<[RegExp, UnifiedProfileOp["section"]]> = [
    [/居住地|城市|住址|位置|老家/, "location"],
    [/姓名|称呼|年龄|职业|公司|学历|技术栈|生日/, "basic"],
    [/喜好|忌口|爱好|习惯|兴趣|过敏/, "interest"],
    [/沟通|禁忌话题/, "communication"],
  ];
  const derivedForgetOps: UnifiedProfileOp[] = forget.flatMap((field) => {
    const name = String(field ?? "").trim();
    if (!name) return [];
    const already = (profileOps ?? []).some((op) => op.op === "DELETE" && `${op.line}${op.match ?? ""}`.includes(name));
    if (already) return [];
    const metadata = groundClaim({ evidenceQuote: undefined }, name, sources, name);
    if (metadata.verification !== "grounded") return [];
    const quote = metadata.evidence[0]?.quote ?? "";
    if (!/删除|删掉|忘记|忘掉|不再|别记|别再|清除|不要记/.test(quote)) return [];
    const section = FORGET_SECTION_RULES.find(([re]) => re.test(name))?.[1] ?? "note";
    return [{ op: "DELETE" as const, section, line: name, match: name, evidenceQuote: quote, metadata }];
  });
  const mergedProfileOps = derivedForgetOps.length > 0 ? [...(profileOps ?? []), ...derivedForgetOps] : profileOps;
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
    // 引文方向锚定（2027-01-01 事故修复）：裸引文形态保留用户原话里的指示代词
    // （「你就是我的老婆了」里的「你」=助手、「我」=用户）。写成中性的「用户原话」后，
    // 这条文本被沉淀为 episode/记忆并在日后召回时重新入 prompt，指示代词的锚点丢失
    // ——Agent 把「让助手当老婆」反向理解成「用户要被叫老婆」（2027-01-01 老婆事故）。
    // 统一写成「用户当时对助手说」，把引文的角色方向钉死在写入时。
    const text = claim ? `${label}${claim}（原话：“${quote}”）` : `${label}用户当时对助手说：“${quote}”`;
    return [{ text, ...(claim ? { claim } : {}), metadata: claim ? { ...metadata, epistemicStatus: "inferred" as const } : metadata }];
  });
  return { ...extraction, groundingApplied: true, facts: storedFacts, understandings: [...understandings, ...pending], profileOps: mergedProfileOps, corrections, referents, followUps, forget,
    memories: [...new Set(memoryEvidence.map((item) => item.text))], memoryEvidence };
}
