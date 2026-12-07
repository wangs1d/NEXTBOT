/**
 * kernel/math —— 纯数值工具的唯一实现。
 *
 * 立项依据（2026-12-07 架构收敛审计）：收敛前 `function clamp(` 在 server/src 内
 * 散落 17 份、`function clamp01(` 散落 20 份，签名一致但实现体分三派：
 *   ① 普通 Math.min/Math.max ② 带 Number.isFinite 兜底 ③ 夹带取整/自定义哨兵值。
 * 同一语义多份实现的风险不是"代码丑"，而是改一处漏十处——NaN 语义不一致会在
 * 上游静默改变数值（例如概率/权重被裁成 NaN 后一路传到评分）。
 *
 * 收敛策略：只保留两种**已证明等价**的语义，其余（返回自定义哨兵的）原样留在
 * 业务文件里，禁止机械替换。
 *
 * 红线：业务目录（services/ proactivity/ brain/ body/ tools/ routes/ 等）不得再
 * 定义 clamp / clamp01 系列，一律从这里导入（ESLint no-restricted-syntax 门禁）。
 */

/**
 * 区间裁剪。等价于 Math.min(max, Math.max(min, value))。
 * NaN 输入返回 NaN（保留向上传播，调用方需自行决定是否接受）。
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 带非法值兜底的裁剪：NaN / Infinity 返回 min。
 * 历史上有 5 份 clamp 自带此分支，替换时按原语义走这里。
 */
export function clampFinite(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * 裁到 [0, 1]。用于概率、权重、评分等归一化数值。
 * NaN 输入返回 NaN——需要兜底请用 clamp01Finite。
 */
export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** 裁到 [0, 1]，NaN / Infinity 返回 0。 */
export function clamp01Finite(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
