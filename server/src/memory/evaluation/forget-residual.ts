/**
 * 遗忘残留检查（第五阶段评估项：删除后各投影的残留率）。
 *
 * 「忘掉」不是一个删除动作，而是一组投影的收敛：结构化事实、画像行、
 * 理解档案、事件/长期记忆、召回索引都要看不到目标。历史审计可以保留，
 * 但面向用户与 Prompt 的可读投影必须清零。
 *
 * 本模块只做**读侧核对**：调用方把各投影的当前可读文本传进来，返回残留项
 * 与残留率。它不删除、不猜测、不做模糊文本擦除——匹配不到的残留会出现在
 * 报告里，由人决定是补删除还是补投影。
 */

export type ResidualProjectionKind = "fact" | "line" | "understanding" | "memory" | "event";

export interface ResidualProjection {
  kind: ResidualProjectionKind;
  id: string;
  /** 当前可读文本（事实行/画像行/理解 note/记忆文本…） */
  text: string;
  /** 附加字段（事实的 field、画像行的 section 等），参与匹配 */
  extra?: string;
}

export interface ForgetTarget {
  /** 字段级遗忘（如 居住地） */
  field?: string;
  /** 具体值（如 杭州） */
  value?: string;
  /** 额外关键词（用户原话里的称呼/地点） */
  keywords?: string[];
}

export interface ForgetResidualItem extends ResidualProjection {
  matched: string;
}

export interface ForgetResidualReport {
  scanned: number;
  residual: number;
  /** residual / scanned；无投影时为 null（不是 0，避免「没扫到」冒充「干净」） */
  residualRate: number | null;
  byKind: Record<ResidualProjectionKind, { scanned: number; residual: number }>;
  items: ForgetResidualItem[];
}

function normalize(text: string): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[\s，。；：、,.;:！!？?「」“”"'（）()【】\[\]~～·<>《》=]/g, "")
    .trim();
}

function targetNeedles(target: ForgetTarget): string[] {
  const needles = [
    ...(target.field ? [target.field] : []),
    ...(target.value ? [target.value] : []),
    ...(target.keywords ?? []),
  ]
    .map((item) => normalize(item))
    .filter((item) => item.length >= 2);
  return [...new Set(needles)];
}

function haystack(projection: ResidualProjection): string {
  return normalize(`${projection.extra ?? ""} ${projection.text}`);
}

/** 单条投影是否仍能看到遗忘目标。 */
export function matchForgetResidual(
  projection: ResidualProjection,
  target: ForgetTarget,
): string | null {
  const needles = targetNeedles(target);
  if (needles.length === 0) return null;
  const text = haystack(projection);
  return needles.find((needle) => text.includes(needle)) ?? null;
}

/** 汇总各投影的残留；返回逐项原因与按类型统计的残留率。 */
export function auditForgetResiduals(
  projections: readonly ResidualProjection[],
  target: ForgetTarget,
): ForgetResidualReport {
  const byKind = {
    fact: { scanned: 0, residual: 0 },
    line: { scanned: 0, residual: 0 },
    understanding: { scanned: 0, residual: 0 },
    memory: { scanned: 0, residual: 0 },
    event: { scanned: 0, residual: 0 },
  } satisfies Record<ResidualProjectionKind, { scanned: number; residual: number }>;
  const items: ForgetResidualItem[] = [];
  for (const projection of projections) {
    byKind[projection.kind].scanned += 1;
    const matched = matchForgetResidual(projection, target);
    if (!matched) continue;
    byKind[projection.kind].residual += 1;
    items.push({ ...projection, matched });
  }
  return {
    scanned: projections.length,
    residual: items.length,
    residualRate: projections.length > 0 ? items.length / projections.length : null,
    byKind,
    items,
  };
}