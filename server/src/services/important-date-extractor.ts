/**
 * 重要日子（生日 / 纪念日）的规则抽取器（确定性、零 LLM）。
 *
 * 用途：
 *  1) 后台扫描（夜间巩固 / 画像与事实回扫）把用户曾说过、但当时没被 LLM 抽取的
 *     「我妈生日是 5 月 20 号」「结婚纪念日 10 月 1 日」补进重要日子库；
 *  2) 对话实时路径的兜底（统一抽取 LLM 已输出 importantDates 时以 LLM 结果为准）。
 *
 * 只做高置信的显式陈述抽取：必须出现「生日 / 纪念日」关键词且紧邻可解析日期，
 * 宁可漏抽也不猜。
 */
import type { ImportantDayType } from "./important-days-shared.js";

export type ImportantDateCalendar = "solar" | "lunar";

export interface ExtractedImportantDate {
  name: string;
  type: ImportantDayType;
  /** 已归一为 MM-DD */
  date: string;
  relationship?: string;
  evidenceQuote?: string;
  confidence: number;
  /** 日期历法：solar 公历（默认）/ lunar 农历（明示「农历/阴历」时才标记） */
  calendar?: ImportantDateCalendar;
  /** 纪念日起始年份（如「2020 年结婚」→ 2020） */
  sinceYear?: number;
}

/** 关系称谓 → 关系标签 */
const RELATIONSHIP_BY_NAME: Array<{ re: RegExp; label: string }> = [
  { re: /^(?:妈妈|妈|母亲|老妈)$/, label: "母亲" },
  { re: /^(?:爸爸|爸|父亲|老爸)$/, label: "父亲" },
  { re: /^(?:老婆|媳妇|妻子|太太|老婆子)$/, label: "配偶" },
  { re: /^(?:老公|丈夫|先生|男人)$/, label: "配偶" },
  { re: /^(?:女朋友|女友|对象|女朋友大人)$/, label: "恋爱对象" },
  { re: /^(?:男朋友|男友|对象)$/, label: "恋爱对象" },
  { re: /^(?:儿子|闺女|女儿|孩子|小孩)$/, label: "子女" },
  { re: /^(?:爷爷|奶奶|外公|外婆|姥爷|姥姥)$/, label: "祖辈" },
  { re: /^(?:哥哥|姐姐|弟弟|妹妹|哥|姐|弟|妹)$/, label: "兄弟姐妹" },
];

function relationshipOf(name: string): string | undefined {
  for (const item of RELATIONSHIP_BY_NAME) {
    if (item.re.test(name)) return item.label;
  }
  return undefined;
}

/**
 * 重要日子名称归一（唯一口径：规则抽取 / 统一抽取 LLM 产物 / 工具入参共用）：
 * 「我妈妈 / 我的妈妈 / 我妈」→「妈妈」，「我」本人保留为「我」。
 * 超过 20 字截断（仍为空返回 null）。
 */
export function normalizeImportantDateName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return null;
  // 「我生日…」= 用户本人生日：先去判本人，再剥离第一人称前缀（否则会被剥成空串丢掉）
  if (/^(?:我|本人|自己)$/.test(trimmed)) return "我";
  let name = trimmed.replace(/^[，,。.\s]+/, "").replace(/[的之]$/, "");
  name = name.replace(/^(?:我|俺|咱|我们|我的|我家|我们家|俺家|咱家)+/, "").trim();
  name = name.replace(/^(?:的|家的?)+/, "").trim();
  if (!name) return null;
  // 展示名归一：「我妈」→「妈妈」「我爸」→「爸爸」，卡片上读作「妈妈生日」而不是「妈生日」
  if (name === "妈" || name === "母亲" || name === "老妈") return "妈妈";
  if (name === "爸" || name === "父亲" || name === "老爸") return "爸爸";
  return name.slice(0, 20);
}

/** 重要日子类型推断（唯一口径：显式优先，其次按名称关键词，最后 custom） */
export function inferImportantDateType(name: string, explicit?: unknown): ImportantDayType {
  if (explicit === "birthday" || explicit === "anniversary" || explicit === "custom") return explicit;
  if (/生日/.test(name)) return "birthday";
  if (/纪念日|周年|忌日/.test(name)) return "anniversary";
  if (/^我$|我的生日/.test(name)) return "birthday";
  return "custom";
}

/** 从日期串计算 MM-DD；非法日期（2 月 30 日等）返回 null */
export function normalizeImportantDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  let month = 0;
  let day = 0;
  let m = text.match(/^(?:\d{4}\s*[-/.年]\s*)?(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?$/);
  if (!m) {
    // 纯 "5-20" / "05-20" 已在上面命中；再兜 "5月20"（无日号）
    m = text.match(/^(\d{1,2})\s*月\s*(\d{1,2})$/);
  }
  if (!m) return null;
  month = Number(m[1]);
  day = Number(m[2]);
  if (!Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(2000, month - 1, day)); // 2000 为闰年，允许 2/29
  if (probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return null;
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 日期候选（中文/数字写法），m.index 指向整个日期串起点 */
const DATE_TOKEN_RE =
  /(?:(?:\d{4}\s*[年./-]\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]?)|(?:(?:\d{4}[-/])?\d{1,2}[-/]\d{1,2}(?:\s*[日号])?)/g;

const BIRTHDAY_TAIL_RE = /([\u4e00-\u9fa5A-Za-z0-9·]{1,10})的?生日(?:是|在|为|于|:：)?\s*$/;
const ANNIVERSARY_TAIL_RE =
  /(?:([\u4e00-\u9fa5A-Za-z0-9·]{1,10})的?)?(结婚|订婚|恋爱|相恋|相识|相知|入职|毕业|毕业周年|周年|搬家|乔迁)?\s*(纪念日|周年纪念日)(?:是|在|为|于|:：)?\s*$/;

function anniversaryName(prefixMatch: RegExpMatchArray): string {
  const modifier = (prefixMatch[2] ?? "").trim();
  const head = (prefixMatch[1] ?? "").trim();
  if (modifier) return `${modifier}纪念日`;
  if (/纪念日$/.test(head)) {
    // 「我们的结婚纪念日」→ 去掉「我们的/我的/我和」前缀
    const cleaned = head.replace(/^(?:我们|我和|我的|我|咱)+的?/, "").trim();
    return cleaned || head;
  }
  const cleaned = head.replace(/^(?:我们|我和|我的|我)+的?/, "").trim();
  if (cleaned && !/^(?:和|跟)$/.test(cleaned)) return `${cleaned}纪念日`;
  return "纪念日";
}

/**
 * 从一段用户原话 / 记忆文本中抽取显式的重要日子陈述。
 * 例："我妈生日是5月20号，别忘了" → [{name:"妈妈", type:"birthday", date:"05-20", relationship:"母亲"}]
 */
export function extractImportantDatesFromText(text: string): ExtractedImportantDate[] {
  const input = (text ?? "").trim();
  if (!input || input.length < 6) return [];
  if (!/生日|纪念日/.test(input)) return [];
  const out: ExtractedImportantDate[] = [];
  const seen = new Set<string>();
  DATE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATE_TOKEN_RE.exec(input)) !== null) {
    const dateToken = match[0];
    const date = normalizeImportantDate(dateToken);
    if (!date) continue;
    const start = match.index;
    const rawPrefix = input.slice(Math.max(0, start - 24), start);
    // 历法识别：日期前明示「农历/阴历/旧历」才记为 lunar，避免把农历日期静默当公历排提醒
    const isLunar = /(?:农历|阴历|旧历)\s*$/.test(rawPrefix);
    // 关键词与日期之间允许夹口语修饰：「是每年5月20号」「在农历5月20日」「是阳历…」
    // 匹配前先把紧贴日期的频率/历法修饰剥掉，关键词→日期的连接词判定保持单一。
    const prefix = rawPrefix
      .replace(/(?:每年|每一年|农历|阴历|阳历|公历|新历|旧历)\s*$/, "")
      .replace(/\s+$/, "");
    // 关键词必须紧邻日期（中间只允许「是/在/为/于/：/空格」）
    const bMatch = prefix.match(BIRTHDAY_TAIL_RE);
    const aMatch = !bMatch ? prefix.match(ANNIVERSARY_TAIL_RE) : null;
    if (!bMatch && !aMatch) continue;
    let item: ExtractedImportantDate | null = null;
    if (bMatch) {
      const name = normalizeImportantDateName(bMatch[1] ?? "");
      if (!name || name.length > 8) continue;
      item = {
        name,
        type: "birthday",
        date,
        ...(relationshipOf(name) ? { relationship: relationshipOf(name) } : {}),
        evidenceQuote: input.slice(Math.max(0, start - 24), Math.min(input.length, start + dateToken.length + 2)),
        confidence: 0.8,
        ...(isLunar ? { calendar: "lunar" as const } : {}),
      };
    } else if (aMatch) {
      const name = anniversaryName(aMatch);
      if (!name || name.length > 12) continue;
      // 「自/从 2020 年结婚…」「2020年结婚纪念日」→ 记起始年，用于「第 N 周年」文案
      const sinceMatch =
        rawPrefix.match(/(?:19|20)\d{2}(?=\s*年\s*(?:结婚|领证|登记|在一起|相识|相爱|恋爱))/) ??
        input.match(/((?:19|20)\d{2})\s*年\s*(?:结婚|领证|登记|在一起|相识|相爱|恋爱)/);
      const sinceYear = sinceMatch ? Number(sinceMatch[1] ?? sinceMatch[0].slice(0, 4)) : undefined;
      item = {
        name,
        type: "anniversary",
        date,
        ...(/(?:结婚|订婚|恋爱|相恋|相识)/.test(name) ? { relationship: "伴侣" } : {}),
        evidenceQuote: input.slice(Math.max(0, start - 24), Math.min(input.length, start + dateToken.length + 2)),
        confidence: 0.78,
        ...(isLunar ? { calendar: "lunar" as const } : {}),
        ...(sinceYear && sinceYear >= 1900 && sinceYear <= 2100 ? { sinceYear } : {}),
      };
    }
    if (!item) continue;
    const key = `${item.type}|${item.name}|${item.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 5) break;
  }
  return out;
}