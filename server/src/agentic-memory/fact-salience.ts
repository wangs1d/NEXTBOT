/**
 * 事实重要性打分（Fact Salience，2026-12-02）。
 *
 * 问题：renderForPrompt 此前按「最近更新」排序后硬截断前 20 条
 * （structured-fact-store.ts:1514）。事实超过 20 条后，靠后的字段**静默消失**
 * ——模型既不知道它存在，也不知道自己不知道。用户画像于是变成「记得越多、
 * 答得越差」：新学会一个偏好，就可能挤掉「我叫什么」。
 *
 * 对策：把「哪些事实该进 prompt」从**插入顺序**改成**重要性**，并让截断可见：
 *
 *   重要性 = 字段权重（身份字段恒高） × 确认度 × 新鲜度
 *
 * 三项都取自库里已有信号，不引入新存储：
 *   - 身份字段（称呼/姓名/居住地…）：模型答错代价最高，恒给高底线分；
 *   - confirmCount / confidence：被反复确认过的事更该记得（复用已有 P1-6 升权）；
 *   - updatedAt 新鲜度：长期没被提及的猜测逐步让位（半衰期 90 天，
 *     与 user-profile-facts 的 DECAY_DAYS 同口径）。
 *
 * 纯函数，无 IO——打分规则可被单测完全覆盖。
 */

/** 参与打分的结构化事实最小外观 */
export interface SalienceFactLike {
  field: string;
  value: string;
  updatedAt: string;
  confidence?: number | null;
  confirmCount?: number | null;
}

/**
 * 身份字段的底线权重。这些字段答错是「不认识用户」，比偏好记岔更严重，
 * 因此无论多久没提都保留较高优先级（但不豁免截断——极端情况下仍按序让位）。
 */
const IDENTITY_FIELD_BASE: Readonly<Record<string, number>> = {
  姓名: 1.0,
  称呼: 1.0,
  年龄: 0.85,
  居住地: 0.9,
  职业: 0.85,
  公司: 0.75,
  生日: 0.8,
  学历: 0.7,
  技术栈: 0.65,
};

/** 非身份字段的起步权重（靠确认度与新鲜度拉开差距） */
const DEFAULT_FIELD_BASE = 0.45;

/** 新鲜度半衰期（天）：与 user-profile-facts 的 DECAY_DAYS 同口径 */
const FRESHNESS_HALF_LIFE_DAYS = 90;

/**
 * 兜底新鲜度下限：太老的当前值不等于失效（搬家前的旧家仍可能是当前值）。
 *
 * 取 0.6 而非更低的 0.35：新鲜度只是三者之一，衰减到太低会让「700 天前的
 * 称呼」输给「昨天随手说的一个偏好」——身份字段答错是「不认识用户」，
 * 比偏好记岔严重得多。0.6 保证身份权重（1.0）在极老时仍压过普通字段（0.45）。
 */
const FRESHNESS_FLOOR = 0.6;

function freshnessOf(updatedAt: string, nowMs: number): number {
  const ts = Date.parse(updatedAt);
  if (!Number.isFinite(ts)) return FRESHNESS_FLOOR;
  const days = Math.max(0, (nowMs - ts) / 86_400_000);
  const half = Math.pow(0.5, days / FRESHNESS_HALF_LIFE_DAYS);
  return Math.max(FRESHNESS_FLOOR, half);
}

function confirmationOf(fact: SalienceFactLike): number {
  // 确认次数：1 次 = 0.5 起步，3 次及以上视为已稳固（与 CONFIRM_LIFT_AT 对齐）
  const confirms = Math.max(1, fact.confirmCount ?? 1);
  const byCount = Math.min(1, 0.5 + (confirms - 1) * 0.25);
  // 置信度：缺省按中性 0.6，避免「没打过分」被判成不重要
  const conf = typeof fact.confidence === "number" && Number.isFinite(fact.confidence)
    ? Math.max(0, Math.min(1, fact.confidence))
    : 0.6;
  // 两者取几何均：任一维度很低都会拉低总分（宁可用确认度兜住低置信）
  return Math.sqrt(byCount * conf);
}

/** 单条事实的重要性分数（越大越该进 prompt；相对值，无绝对含义） */
export function factSalience(fact: SalienceFactLike, now: number = Date.now()): number {
  const base = IDENTITY_FIELD_BASE[fact.field] ?? DEFAULT_FIELD_BASE;
  return base * confirmationOf(fact) * freshnessOf(fact.updatedAt, now);
}

/**
 * 按重要性排序（稳定：同分回退到 updatedAt 新的在前，保证输出可预测）。
 * 不修改入参。
 */
export function rankFactsBySalience<T extends SalienceFactLike>(
  facts: readonly T[],
  now: number = Date.now(),
): T[] {
  return [...facts]
    .map((f) => ({ f, score: factSalience(f, now) }))
    .sort((a, b) => b.score - a.score || (b.f.updatedAt ?? "").localeCompare(a.f.updatedAt ?? ""))
    .map((x) => x.f);
}

/**
 * 截断提示行：让模型知道「还有 N 条没展示」，而不是以为自己全知道。
 *
 * 以「- 」开头是为了通过 compiler 的 isInstructionLine 过滤（与其它数据行同规则）。
 * 刻意不列出字段名——被截掉的往往是低频偏好，列出名字反而诱导模型编造其值。
 */
export function renderElidedNotice(elided: number): string | null {
  if (elided <= 0) return null;
  return `- 〔另有 ${elided} 条档案事实本轮未展示；用户问起具体某项时可以当场查询，不要凭印象编造〕`;
}
