/**
 * 展示参数旁路（2026-12-02 P1-3）。
 *
 * 复合工具的 `spec.properties` 是全 action 共享的（calendar 60+、finance 38 个参数），
 * 其中只有一部分被某个 action 的 required 引用；其余长尾可选参数的**描述文本**
 * 是纯上下文税（参数名+类型+枚举已足够让模型正确填参，缺省值由服务端兜底）。
 *
 * 与 `search-text-registry` 同构：buildSchema 时把「展示用参数表」挂在 WeakMap 上，
 * 出站瘦身（schema-slimmer）优先取它；**原始 schema 不动**——检索语料与既有测试
 * 都按原文工作，瘦身的只有出站副本。
 */
const DISPLAY_PARAMETERS = new WeakMap<object, Record<string, unknown>>();

export function registerDisplayParameters(tool: object, parameters: unknown): void {
  if (!tool || typeof tool !== "object") return;
  if (parameters && typeof parameters === "object") {
    DISPLAY_PARAMETERS.set(tool, parameters as Record<string, unknown>);
  } else {
    DISPLAY_PARAMETERS.delete(tool);
  }
}

export function getRegisteredDisplayParameters(tool: object): Record<string, unknown> | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  return DISPLAY_PARAMETERS.get(tool);
}
