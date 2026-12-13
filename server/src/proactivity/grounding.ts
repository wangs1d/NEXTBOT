// 主动开口的事实回执闸（2026-12-13）。
//
// 病根：pulse/briefing/SpeechHub 都是零工具节点，材料里没有的事实（尤其天气）
// 只能靠训练参数补；出口又只校验长度/格式。这里把「无回执不出话」做成确定性闸：
//   - 金额/日期/时刻/百分比/长数字 等高风险 token，必须能在本轮证据里找到；
//   - 事实型天气词（降温/下雨/气温…）必须有天气回执、用户原话或真实发现背书，
//     仅有「用户所在地：成都」不算——城市推不出天气；「加衣/多穿」是建议不是
//     事实，不单独要求回执（真实天气回执也不会写这些词）；
//   - 润色只允许改语气：新增的高风险 token/天气词一律拒绝，回退初稿或模板。
//
// 与 intel-draft 的关系：同一套高风险 token 词表由此单点导出，资讯草稿校验复用它。
// 这是「确定性快检」；语义级 claim 校验留给后续 LLM judge，不在本模块做。

/** 一条可供事实对照的证据。text 是证据原文/字段值，模型可见即可。 */
export type EvidenceItem = {
  id: string;
  kind:
    | "schedule"
    | "message"
    | "goal"
    | "finding"
    | "memory"
    | "user"
    | "presence"
    | "place"
    | "activity"
    | "mood"
    | "weather"
    | "tool"
    | "signal"
    | "context";
  text: string;
  observedAt?: number;
  /** 只作背景/语气参考，不能给具体事实背书（位置、心情、自己说过的话等）。 */
  contextOnly?: boolean;
};

export type GroundingResult =
  | { ok: true }
  | { ok: false; reason: string; violations: string[] };

/** 错一个就是事故的事实 token：必须能在证据里找到出处。 */
const HIGH_RISK_PATTERNS: RegExp[] = [
  /[¥￥$]\s?\d[\d,]*(?:\.\d+)?/g,
  /\d[\d,]*(?:\.\d+)?\s*(?:元|块钱?|万美元|美元|万元|欧元|日元)/g,
  /\b[A-Z]{1,3}\d{2,4}\b/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g,
  /\d{1,2}\s*[:：]\s*\d{2}/g,
  /\d{4,}[-—]?\d{0,}/g,
  /\d+(?:\.\d+)?\s*%/g,
  /\d+(?:\.\d+)?\s*(?:°c|°|℃|度)/gi,
];

/**
 * 天气类措辞（含建议/健康词）：润色守恒用，防止改写时凭空加天气判断。
 * 事实闸只用下面的 WEATHER_FACT_TERMS，避免真实回执不含「加衣」时误拦建议。
 */
const WEATHER_TERMS: readonly string[] = [
  "降温", "升温", "气温", "温度", "体感", "湿度",
  "降雨", "下雨", "雨水", "降雪", "下雪", "飘雪", "暴雨", "大雨", "小雨", "阵雨", "雷阵雨",
  "台风", "寒潮", "冷空气", "变冷", "转冷", "好冷", "太冷", "真冷", "冷了", "寒意",
  "加衣", "添衣", "多穿", "多套", "穿厚", "穿暖", "保暖", "外套", "羽绒服", "秋裤",
  "感冒", "风大", "刮风", "大风", "紫外线", "防晒", "阴天", "多云", "晴天",
];

/** 这些来源可以给天气词背书；location/画像/旧记忆故意不在列。 */
const WEATHER_EVIDENCE_KINDS = new Set<EvidenceItem["kind"]>([
  "weather", "user", "finding", "tool", "signal",
]);

const WEATHER_TERMS_RE = new RegExp(
  WEATHER_TERMS.slice().sort((a, b) => b.length - a.length).join("|"),
  "g",
);

export function normalizeForGrounding(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,，]/g, "");
}

export function extractHighRiskTokens(text: string): string[] {
  const out: string[] = [];
  for (const pattern of HIGH_RISK_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const token = normalizeForGrounding(match[0]);
      if (token) out.push(token);
    }
  }
  return out;
}

export function extractWeatherTerms(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(WEATHER_TERMS_RE)) {
    const term = normalizeForGrounding(match[0]);
    if (term) out.push(term);
  }
  return out;
}

/**
 * 事实型天气词（聊天出口用）：只收「此刻/明天的天气是什么」这类断言，
 * 不收加衣/多穿/感冒等建议与健康词——用户问感冒时不该被天气闸误伤。
 */
const WEATHER_FACT_TERMS: readonly string[] = [
  "降温", "升温", "气温", "温度", "体感", "湿度",
  "降雨", "下雨", "雨水", "降雪", "下雪", "飘雪", "暴雨", "大雨", "小雨", "阵雨", "雷阵雨",
  "台风", "寒潮", "冷空气", "变冷", "转冷", "好冷", "太冷", "真冷", "冷了", "寒意",
  "风大", "刮风", "大风", "紫外线", "阴天", "多云", "晴天",
];

const WEATHER_FACT_RE = new RegExp(
  WEATHER_FACT_TERMS.slice().sort((a, b) => b.length - a.length).join("|"),
  "g",
);

export function extractWeatherFacts(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(WEATHER_FACT_RE)) {
    const term = normalizeForGrounding(match[0]);
    if (term) out.push(term);
  }
  return out;
}

function usableEvidence(evidence: readonly EvidenceItem[]): EvidenceItem[] {
  return evidence.filter((item) => item.text.trim().length > 0 && !item.contextOnly);
}

function joinedText(items: readonly EvidenceItem[]): string {
  return normalizeForGrounding(items.map((item) => item.text).join("\n"));
}

function weatherBacked(term: string, items: readonly EvidenceItem[]): boolean {
  const normalized = normalizeForGrounding(term);
  return items.some(
    (item) => WEATHER_EVIDENCE_KINDS.has(item.kind) && normalizeForGrounding(item.text).includes(normalized),
  );
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** 正文里的高风险事实/天气词是否都有本轮证据背书。 */
export function checkGroundedText(
  text: string,
  evidence: readonly EvidenceItem[],
): GroundingResult {
  const body = text.trim();
  if (!body) return { ok: true };
  const items = usableEvidence(evidence);
  const source = joinedText(items);
  const violations: string[] = [];

  for (const token of unique(extractHighRiskTokens(body))) {
    if (!source.includes(token)) violations.push(token);
  }
  for (const term of unique(extractWeatherFacts(body))) {
    if (!weatherBacked(term, items)) violations.push(term);
  }

  return violations.length === 0
    ? { ok: true }
    : { ok: false, reason: "ungrounded_fact", violations };
}

/**
 * 聊天出口的窄版闸（2026-12-13）：只校验事实型天气断言，不碰金额/日程等
 * 用户本轮自己给出的数字。调用方应在本轮没有天气工具回执时使用。
 */
export function checkWeatherFacts(
  text: string,
  evidence: readonly EvidenceItem[],
): GroundingResult {
  const items = usableEvidence(evidence);
  const violations = unique(extractWeatherFacts(text)).filter(
    (term) => !weatherBacked(term, items),
  );
  return violations.length === 0
    ? { ok: true }
    : { ok: false, reason: "ungrounded_weather", violations };
}

/**
 * 润色守恒：只允许改语气，不允许引入初稿/证据里没有的高风险事实或天气判断。
 * 返回违规项，调用方应回退初稿/模板。
 */
export function checkToneOnlyRewrite(
  draft: string,
  rewritten: string,
  evidence: readonly EvidenceItem[],
): GroundingResult {
  const before = normalizeForGrounding(draft);
  const after = rewritten.trim();
  if (!after) return { ok: true };
  const items = usableEvidence(evidence);
  const source = joinedText(items);
  const violations: string[] = [];

  for (const token of unique(extractHighRiskTokens(after))) {
    if (!before.includes(token) && !source.includes(token)) violations.push(token);
  }
  for (const term of unique(extractWeatherTerms(after))) {
    const normalized = normalizeForGrounding(term);
    if (!before.includes(normalized) && !weatherBacked(normalized, items)) violations.push(term);
  }

  return violations.length === 0
    ? { ok: true }
    : { ok: false, reason: "rewrite_added_facts", violations };
}

/** 诊断/日志用的短描述：只列前几个 token，避免把整句话打进日志。 */
export function describeGroundingViolation(result: GroundingResult): string {
  if (result.ok) return "ok";
  return `${result.reason}:${result.violations.slice(0, 6).join(",")}`;
}
