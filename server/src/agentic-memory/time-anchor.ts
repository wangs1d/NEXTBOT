/**
 * 时间锚（读侧统一口径）：所有记忆/画像/理解注入前都要带「什么时候记的、距今多久」。
 *
 * 背景：画像里常有几个月前甚至半年前的信息，如果只给裸事实句，模型会把
 * 「当时说过的话」误当成「最近发生的事」。时间锚同时给出绝对日期与相对年龄，
 * 超过阈值的旧记录显式标注「可能已变化」，让模型按时间而非语气判断新鲜度。
 */

const DAY_MS = 86_400_000;

function toMs(value: string | number | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 绝对日期 YYYY-MM-DD（用户本地时区）。 */
export function calendarDate(at: string | number | Date | null | undefined): string {
  const ms = toMs(at);
  if (ms == null) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 相对年龄：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前。 */
export function relativeAgeLabel(at: string | number | Date | null | undefined, now = Date.now()): string {
  const ms = toMs(at);
  if (ms == null) return "";
  const diff = now - ms;
  if (diff <= 0) return "刚刚";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(diff / DAY_MS);
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.max(1, Math.floor(days / 30))} 个月前`;
  return `${Math.max(1, Math.floor(days / 365))} 年前`;
}

export function ageInDays(at: string | number | Date | null | undefined, now = Date.now()): number {
  const ms = toMs(at);
  if (ms == null) return -1;
  return Math.max(0, Math.floor((now - ms) / DAY_MS));
}

export function isStaleRecord(
  at: string | number | Date | null | undefined,
  now = Date.now(),
  opts: FreshnessOptions = {},
): boolean {
  const tier = freshnessTier(at, now, opts);
  return tier === "cold" || tier === "archive";
}

/**
 * 生命周期不再用一套固定天数（90/180 天）一刀切：
 * 每个条目按「领域半衰期 × 复现稳定性」连续衰减，分值 0.5^(年龄/有效半衰期)。
 *   - 身份类（称呼/生日/姓名）：不衰减；
 *   - 居住/职业等档案：半衰期 90 天；
 *   - 偏好/口味（喜欢/讨厌）：半衰期 30 天；
 *   - 活跃习惯（健身/运动/学习/早起/游戏等）：半衰期 3 天；
 *   - 备注：半衰期 45 天。
 * 每次再次被用户确认（seenCount 增加）有效半衰期自动延长，最高约 3 倍；
 * 再次提到同时刷新 lastConfirmedAt，分值立即回到「热」。
 * 这样「这周健身、下周不健身」的活跃项会很快自然降温，不需要等 90 天。
 */
export type FreshnessDomain = "identity" | "profile" | "preference" | "activity" | "note";
export type FreshnessTier = "hot" | "warm" | "cold" | "archive" | "unknown";

const DOMAIN_HALF_LIFE_DAYS: Record<FreshnessDomain, number> = {
  identity: Number.POSITIVE_INFINITY,
  profile: 90,
  preference: 30,
  activity: 3,
  note: 45,
};

const TIER_THRESHOLDS: Array<{ tier: Exclude<FreshnessTier, "unknown">; min: number }> = [
  { tier: "hot", min: 0.5 },
  { tier: "warm", min: 0.25 },
  { tier: "cold", min: 0.0625 },
  { tier: "archive", min: 0 },
];

const IDENTITY_FIELD_RE = /^(?:称呼|姓名|名字|昵称|小名|生日|出生日期|年龄|性别|家乡|籍贯|民族|星座|血型)\s*[：:]/;
const ACTIVITY_RE = /(?:健身|健身房|锻炼|运动|跑步|慢跑|夜跑|游泳|瑜伽|骑行|爬山|徒步|打球|篮球|足球|羽毛球|网球|乒乓球|减肥|减脂|增肌|早起|早睡|熬夜|戒|打卡|节食|断糖|备考|背单词|练琴|学英语|学画画|学编程|学习计划|阅读计划)/;
const PREFERENCE_RE = /(?:喜欢|偏爱|偏好|讨厌|爱吃|爱喝|口味|爱好|兴趣|追剧|综艺|电影|音乐|咖啡|茶饮|宠物|猫|狗|游戏)/;
const PROFILE_RE = /(?:居住地|住在|城市|所在地|职业|工作|公司|单位|学校|专业|学历|职位|岗位|行业|收入|家庭|家人|关系|感情|对象|老婆|老公|男朋友|女朋友|结婚|孩子)/;

/** 按文本内容推断生命周期领域（先看身份字段，再看活跃习惯，再看偏好/档案）。 */
export function inferFreshnessDomain(text: string, section?: string): FreshnessDomain {
  const t = (text ?? "").trim();
  if (IDENTITY_FIELD_RE.test(t)) return "identity";
  if (ACTIVITY_RE.test(t)) return "activity";
  if (PREFERENCE_RE.test(t)) return "preference";
  if (PROFILE_RE.test(t) || section === "basic" || section === "location") return "profile";
  return "note";
}

export interface FreshnessOptions {
  domain?: FreshnessDomain;
  /** 累计被用户确认/再次提到的次数（≥1）；复现越多有效半衰期越长。 */
  seenCount?: number;
  /** 首次记录时间：结合复现次数推算用户真实提及节奏，自动拉长/校准半衰期。 */
  firstSeenAt?: string | number | Date | null;
}

/** 基础半衰期 × 复现稳定性（仅按次数）；身份类为 Infinity。 */
export function effectiveHalfLifeDays(opts: FreshnessOptions = {}): number {
  const domain = opts.domain ?? "note";
  const base = DOMAIN_HALF_LIFE_DAYS[domain];
  if (!Number.isFinite(base)) return Number.POSITIVE_INFINITY;
  const repeats = Math.max(0, Math.min((opts.seenCount ?? 1) - 1, 6));
  return base * (1 + 0.35 * repeats);
}

/** 结合首次记录时间与最近确认时间推算个性化半衰期（观察到的提及节奏优先）。 */
function adaptiveHalfLifeDays(opts: FreshnessOptions, lastMs: number): number {
  const baseHalf = effectiveHalfLifeDays(opts);
  if (!Number.isFinite(baseHalf)) return baseHalf;
  const firstMs = toMs(opts.firstSeenAt);
  const seen = opts.seenCount ?? 1;
  if (firstMs == null || seen < 2 || lastMs <= firstMs) return baseHalf;
  const avgIntervalDays = (lastMs - firstMs) / DAY_MS / (seen - 1);
  if (!Number.isFinite(avgIntervalDays) || avgIntervalDays <= 0) return baseHalf;
  // 用户长期保持的提及节奏（如每周健身一次）代表它仍在持续：半衰期至少覆盖 1.5 个节奏周期；
  // 上限为基础半衰期的 8 倍，避免一条很久前高频出现但已断掉的习惯永久保鲜。
  const baseDomain = DOMAIN_HALF_LIFE_DAYS[opts.domain ?? "note"];
  const cadenceHalf = avgIntervalDays * 1.5;
  return Math.min(Math.max(baseHalf, cadenceHalf), baseDomain * 8);
}

/** 连续新鲜度分值（0-1）：1 = 刚确认，0.5 = 过了一个有效半衰期；无法解析返回 null。 */
export function freshnessScore(
  at: string | number | Date | null | undefined,
  now = Date.now(),
  opts: FreshnessOptions = {},
): number | null {
  const ms = toMs(at);
  if (ms == null) return null;
  const halfLife = adaptiveHalfLifeDays(opts, ms);
  if (!Number.isFinite(halfLife)) return 1;
  const ageDays = Math.max(0, (now - ms) / DAY_MS);
  return Math.pow(0.5, ageDays / halfLife);
}

/** 按动态分值分档：hot(≥0.5) / warm(≥0.25) / cold(≥0.0625) / archive(<0.0625)。 */
export function freshnessTier(
  at: string | number | Date | null | undefined,
  now = Date.now(),
  opts: FreshnessOptions = {},
): FreshnessTier {
  const score = freshnessScore(at, now, opts);
  if (score == null) return "unknown";
  for (const { tier, min } of TIER_THRESHOLDS) {
    if (score >= min) return tier;
  }
  return "archive";
}

export type TimeAnchor = {
  /** 绝对日期 YYYY-MM-DD */
  date: string;
  /** 相对年龄（约 N 个月前） */
  relative: string;
  ageDays: number;
  stale: boolean;
  /** 完整标注文本：2026-10-02（约 2 个月前） */
  text: string;
};

/** 生成结构化时间锚；时间无效时返回 null。 */
export function buildTimeAnchor(at: string | number | Date | null | undefined, now = Date.now()): TimeAnchor | null {
  const ms = toMs(at);
  if (ms == null) return null;
  const date = calendarDate(ms);
  const relative = relativeAgeLabel(ms, now);
  const ageDays = ageInDays(ms, now);
  return {
    date,
    relative,
    ageDays,
    stale: isStaleRecord(ms, now),
    text: relative === "刚刚" ? `${date}（刚刚）` : `${date}（约${relative}）`,
  };
}

/** 记录时间锚：`记录于 2026-10-02（约 2 个月前）`；无效返回空串。 */
export function recordTimeAnchorLabel(at: string | number | Date | null | undefined, now = Date.now()): string {
  const anchor = buildTimeAnchor(at, now);
  if (!anchor) return "";
  return `记录于 ${anchor.date}（${anchor.relative === "刚刚" ? "刚刚" : `约${anchor.relative}`}）`;
}

/** 旧记录提示：按动态衰减后的分层给出不同强度提示（opts 可传领域与复现次数）。 */
export function staleRecordHint(
  at: string | number | Date | null | undefined,
  now = Date.now(),
  opts: FreshnessOptions = {},
): string {
  const anchor = buildTimeAnchor(at, now);
  if (!anchor) return "";
  const tier = freshnessTier(at, now, opts);
  if (tier === "archive") {
    return `很久未确认（约${anchor.relative}），可能已失效；除非用户最近提起，不要当作现状`;
  }
  if (tier === "cold") {
    return `较早记录（约${anchor.relative}），可能已变化`;
  }
  return "";
}