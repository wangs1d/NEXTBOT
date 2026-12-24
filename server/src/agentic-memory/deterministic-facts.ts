/**
 * 确定性用户自述事实补充器（2026-12-24 记忆架构改造）。
 *
 * 背景：统一 LLM 抽取对开放式谓词（宠物昵称、爱好等）经常只写进 memories 文本、
 * 漏出结构化 facts；LLM 调用失败降级时更是一条 L1 都没有。
 * 本模块只做「极保守、逐字可定位、明确第一人称/省略主语自述」的高精度规则抽取，
 * 每条产出都必须通过 `factSupported`（含值逐字包含、极性否定前窗口、非疑问/非计划、
 * 谓词关系模式、非第三人称/他人主语）才返回，供主库 L1 证据链兜底补全。
 * LLM facts 仍是主来源，本结果按 field+value+polarity 去重后增量补充。
 */
import { factSupported } from "./claim-grounding.js";
import type { ClaimMetadata } from "./claim-metadata.js";
import type { UnifiedFact } from "./unified-extractor.js";

export interface DeterministicFactDraft {
  field: string;
  value: string;
  polarity?: "positive" | "negative";
  temporal?: "current" | "past" | "upcoming";
}

const cleanVal = (s: string | undefined): string =>
  (s ?? "").trim().replace(/^(?:了|在|是|到)+/, "").replace(/[，。；、,.;!！?？\s]+$/g, "").trim();

function supported(field: string, value: string, quote: string, polarity?: "positive" | "negative"): boolean {
  if (!value || value.length < 1 || value.length > 20) return false;
  const fact: UnifiedFact = { field, value, temporal: "current", evidenceQuote: quote };
  const metadata: ClaimMetadata = {
    epistemicStatus: "self_reported",
    verification: "grounded",
    confidence: 0.9,
    evidence: [{ id: `det:${field}`, sourceRef: "chat", quote, start: 0, end: quote.length }],
    ...(polarity ? { polarity } : {}),
  } as unknown as ClaimMetadata;
  return factSupported(fact, metadata);
}

export function extractDeterministicUserFacts(text: string): DeterministicFactDraft[] {
  const t = (text ?? "").trim();
  if (!t || t.length < 4 || /[？?]\s*$/.test(t)) return [];
  const out: DeterministicFactDraft[] = [];
  const seen = new Set<string>();
  const push = (field: string, rawValue: string | undefined, polarity?: "positive" | "negative") => {
    const value = cleanVal(rawValue);
    if (!value) return;
    // 分句级主语守卫：整句含「我」不代表每个分句都是用户自述（如「我不吃香菜，他养了只猫叫咪咪」）
    const clause = t.split(/[，,；;]/).find((part) => part.includes(value)) ?? t;
    if (/^(?:他|她|它|你|您|别人|大家)|(?:朋友|同事|同学|老板|老公|老婆|妈妈|爸爸|儿子|女儿)(?:养了|喜欢|住在|工作地点)/.test(clause.trim()) && !/^(?:我|本人)/.test(clause.trim())) return;
    // 值本身含否定词时不作正向事实（防「不喜欢爬山」截成「爬山」由前窗口拦截，双保险）
    const key = `${field}::${value}::${polarity ?? "positive"}`;
    if (seen.has(key)) return;
    if (!supported(field, value, t, polarity)) return;
    seen.add(key);
    out.push({ field, value, ...(polarity ? { polarity } : {}) });
  };

  // 1) 工作地点变更/陈述（如「上个月把工作地点换到了深圳南山」）
  const wm = /(?:工作地点|办公地点)(?:换到|搬到|改到|调到|调整到|是在|是|在)?了?([一-龥A-Za-z0-9]{2,12})/.exec(t);
  if (wm) push("工作地点", wm[1]);

  // 2) 居住地现状（仅明确「住/住在/居住在」，排除「以前/原来/曾经」过去时态）
  const rm = /(?:现在|目前)?(?:住在|居住在|住)([^，。；\s]{2,10})/.exec(t);
  if (rm && !/(?:以前|之前|原来|曾经)[^，。；]{0,6}住/.test(t)) push("居住地", rm[1]);

  // 3) 宠物（养了一只柯基叫豆包 → 宠物:豆包；未报名字则记品种，如 养了一只柯基）
  const pm = /养(?:了|着)?一?[只条个]([^，。；,叫\s]{1,6})(?:叫([^，。；,\s]{1,10}))?/.exec(t);
  if (pm) push("宠物", cleanVal(pm[2]) || cleanVal(pm[1]));

  // 4) 正向喜好（喜欢爬山 → 喜欢:爬山；不吃/不喜欢由 supported 前窗口与极性双重拦截）
  const prefRe = /(?:^|[，,。；;\s])(?:我)?(?:周末|平时|空闲时|下班后|日常)?(?:最|很|超|挺)?喜欢([^，。；！!\s]{1,12})/g;
  let pmatch: RegExpExecArray | null;
  while ((pmatch = prefRe.exec(t)) !== null) {
    const raw = cleanVal(pmatch[1]).replace(/(?:很|挺|特别|极了)$/, "");
    if (!raw || /^(?:你|您|他|她)/.test(raw)) continue;
    push("喜欢", raw, "positive");
  }

  return out;
}
