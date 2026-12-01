/**
 * 检索语料旁路（2026-12-01）。
 *
 * 背景：工具 schema 的 `description` 一身二职——既是给模型看的提示，又是 BM25/embedding
 * 的召回语料。要做到"展示极简"，就不能同时拿它当语料，否则瘦身直接打穿召回。
 *
 * 做法：把「完整、面向检索的文本」挂在工具对象外（WeakMap），展示用 description 随便压：
 *   - `buildDeferredCatalog` 建索引时优先取旁路文本；
 *   - 没注册旁路的工具自动回落 description（行为不变）。
 *
 * 用 WeakMap 而不是给 tool 加字段：ChatCompletionTool 会被 JSON.stringify 发到 provider，
 * 多一个字段就多一份 payload，还可能被严格 schema 校验拒掉。
 */

const SEARCH_TEXT = new WeakMap<object, string>();

/** 注册检索文本（重复注册以最后一次为准；空串视作清除）。 */
export function registerToolSearchText(tool: object, text: string): void {
  if (!tool || typeof tool !== "object") return;
  const trimmed = text.trim();
  if (!trimmed) {
    SEARCH_TEXT.delete(tool);
    return;
  }
  SEARCH_TEXT.set(tool, trimmed);
}

/** 读取检索文本；未注册返回 undefined（调用方回落到 description）。 */
export function getRegisteredToolSearchText(tool: object): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  return SEARCH_TEXT.get(tool);
}
