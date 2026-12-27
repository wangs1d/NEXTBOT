/**
 * 查询时间词解析（纯结构日期解析，不是召回相关性规则）。
 *
 * 只做一件事：把「2024年6月 / 去年 / 上个月 / 以前」解析成可比时间区间，
 * 供 as-of 查询与 query 结构提示使用；召回相关性仍由 memory-primary 的
 * 动态 BM25 + 向量 + Agent 精排负责。
 */

export type TemporalIntentKind = "year" | "month" | "range" | "recent" | "past_open";

export interface TemporalIntent {
  kind: TemporalIntentKind;
  /** 用户原话里的时间词（诊断/渲染用） */
  label: string;
  /** 区间起点 YYYY-MM-DD；past_open 时为 null */
  from: string | null;
  /** 区间终点 YYYY-MM-DD；past_open 时为 null */
  to: string | null;
}

const DAY = 86_400_000;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function iso(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function yearRange(y: number): { from: string; to: string } {
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

function monthRange(y: number, m: number): { from: string; to: string } {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(last)}` };
}

/** 时间词表：命中即返回（顺序即优先级，越具体越先匹配） */
export function extractTemporalIntent(
  text: string,
  now: Date,
  hints?: { birthYear?: number },
): TemporalIntent | null {
  const t = text?.trim();
  if (!t) return null;
  const y = now.getFullYear();
  const m = now.getMonth() + 1;

  // 人生阶段（P1-7）：需要生日才能推算，没有就不猜——"大学期间"没有出生年
  // 是解不出区间的，宁可不介入也不编一个 18-22 岁。
  const birthYear = hints?.birthYear;
  if (birthYear && birthYear >= 1900 && birthYear <= y - 10) {
    const stage = t.match(/小时候|童年|小学|初中|高中|大学/);
    if (stage) {
      const w = stage[0];
      const span =
        w === "小时候" || w === "童年"
          ? [0, 12]
          : w === "小学"
            ? [6, 12]
            : w === "初中"
              ? [12, 15]
              : w === "高中"
                ? [15, 18]
                : [18, 23];
      return {
        kind: "range",
        label: w,
        from: `${birthYear + span[0]}-01-01`,
        to: `${birthYear + span[1]}-12-31`,
      };
    }
  }

  // 显式年月：2024年6月 / 2024-06
  const ym = t.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/) ?? t.match(/(\d{4})[-/](\d{1,2})(?![-/\d])/);
  if (ym) {
    const yy = Number(ym[1]);
    const mm = Number(ym[2]);
    if (yy >= 1900 && yy <= 2200 && mm >= 1 && mm <= 12) {
      return { kind: "month", label: ym[0], ...monthRange(yy, mm) };
    }
  }

  // 显式区间：2021-2023
  const span = t.match(/(\d{4})\s*年?\s*[-~～到至]\s*(\d{4})\s*年?/);
  if (span) {
    const a = Number(span[1]);
    const b = Number(span[2]);
    if (a <= b) return { kind: "range", label: span[0], from: `${a}-01-01`, to: `${b}-12-31` };
  }

  // 显式年份：2024年
  const yr = t.match(/(\d{4})\s*年/);
  if (yr) {
    const yy = Number(yr[1]);
    if (yy >= 1900 && yy <= 2200) return { kind: "year", label: yr[0], ...yearRange(yy) };
  }

  // 相对年
  if (/前年/.test(t)) return { kind: "year", label: "前年", ...yearRange(y - 2) };
  if (/去年/.test(t)) return { kind: "year", label: "去年", ...yearRange(y - 1) };
  if (/今年|本年/.test(t)) return { kind: "year", label: "今年", ...yearRange(y) };

  // 相对月
  if (/(上个?月)/.test(t)) {
    const d = new Date(Date.UTC(y, m - 2, 1));
    return {
      kind: "month",
      label: "上个月",
      ...monthRange(d.getUTCFullYear(), d.getUTCMonth() + 1),
    };
  }
  if (/(这个月|本月)/.test(t)) return { kind: "month", label: "这个月", ...monthRange(y, m) };

  // 现在态（P0-2 补）："我现在住哪"是问当前——只有区间覆盖今天的条目才加分，
  // 旧区间（已失效）被自然降权。这是与"过去"对称的另一半。
  if (/(现在|目前|如今|当前)/.test(t)) {
    const day = iso(now);
    return { kind: "recent", label: "现在", from: day, to: day };
  }

  // 近 N 天 / 周
  const recent = t.match(/(前两天|这几天|最近|这两天|前几天|上周|上礼拜|这几天)/);
  if (recent) {
    const days = /上周|上礼拜/.test(recent[0]) ? 14 : 3;
    const from = new Date(now.getTime() - days * DAY);
    return { kind: "recent", label: recent[0], from: iso(from), to: iso(now) };
  }

  // 开放过去：以前/过去/曾经/小时候 —— 没有确定区间，只表达"偏过去"
  if (/(以前|过去|曾经|从前|小时候|当年)/.test(t)) {
    return { kind: "past_open", label: "以前", from: null, to: null };
  }

  return null;
}
