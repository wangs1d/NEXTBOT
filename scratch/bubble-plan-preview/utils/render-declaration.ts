/**
 * 渲染形态声明（[RENDER_HINT:xxx] / [RENDER_AS:xxx]）的统一语法与剥离器
 * —— 单点事实源（2026-12-16 收敛）。
 *
 * 此前同一套声明语法在分段器、流式 guard、出口收口、纯文本编码、journal 卫生、
 * 记忆事件、线程落库、摘要服务里各写了一份正则，容错口径（写歪变体、行内/独占
 * 行、半截前缀）彼此漂移，改一处漏一处。现在所有地方统一引用本模块：
 *   - 语法：规范形 `[RENDER_HINT:xxx]`（必须闭合）+ 写歪变体 `[RENDER_HINT]:xxx]?`；
 *   - 流式半截：`partialRenderDeclarationTail` 判定尾部未写完的声明前缀（扣留待补齐）；
 *   - 剥离：`stripRenderDeclarations`（整行/行内，静态文本）与
 *           `stripRenderDeclarationsInline`（只剥 token，不整理行）；
 *   - 首行消费：`extractLeadingRenderHint`（聊天渲染路由取模型声明的形态）。
 */

export type RenderDeclKind = "HINT" | "AS";

export interface RenderDecl {
  kind: RenderDeclKind;
  value: string;
  raw: string;
}

/**
 * 流式严格语法：规范形必须带闭合 `]`（半截 `[RENDER_HINT:cha` 不能被误吞）；
 * 写歪形本身括号已在冒号前闭合，尾部 `]` 才可省。
 */
export const RENDER_DECL_TOKEN_SOURCE =
  "(?:\\[RENDER_(HINT|AS)\\s*[:：]\\s*([A-Za-z_]+)\\]|\\[RENDER_(HINT|AS)\\]\\s*[:：]\\s*([A-Za-z_]+)\\]?)";

/** 静态剥离语法：规范形尾部 `]` 也容错（出口/落库/卫生处理可容忍模型漏括号）。 */
const RENDER_DECL_STRIP_SOURCE =
  "(?:\\[RENDER_(HINT|AS)\\s*[:：]\\s*([A-Za-z_]+)\\]?|\\[RENDER_(HINT|AS)\\]\\s*[:：]\\s*([A-Za-z_]+)\\]?)";

const RENDER_DECL_STRIP_TEST_RE = new RegExp(RENDER_DECL_STRIP_SOURCE);
const RENDER_DECL_COMPLETE_TEST_RE = new RegExp(RENDER_DECL_TOKEN_SOURCE);

export function renderDeclFromMatch(m: RegExpMatchArray | RegExpExecArray): RenderDecl {
  const kind = (m[1] ?? m[3] ?? "HINT") as RenderDeclKind;
  const value = m[2] ?? m[4] ?? "";
  return { kind, value, raw: m[0] };
}

/** 文本中是否含任何声明 token（含写歪变体）。 */
export function hasRenderDeclaration(text: string): boolean {
  return !!text && text.includes("[RENDER_") && RENDER_DECL_STRIP_TEST_RE.test(text);
}

/** 把声明 token 从单行/多行文本里就地剥掉（不做行整理/去空行）。 */
export function stripRenderDeclarationsInline(
  text: string,
  kinds: readonly RenderDeclKind[] = ["HINT", "AS"],
): string {
  if (!text || !text.includes("[RENDER_")) return text ?? "";
  const allow = new Set(kinds);
  return text.replace(new RegExp(RENDER_DECL_STRIP_SOURCE, "gu"), (raw, k1, v1, k2, v2) => {
    const kind = (k1 ?? k2) as RenderDeclKind;
    const value = (v1 ?? v2) as string;
    return allow.has(kind) && value ? "" : raw;
  });
}

/**
 * 静态文本剥离（出口收口/落库/记忆卫生）：
 * 声明独占一行 → 整行删除；行内声明 → 就地剥离保留其余文本；
 * 其余布局保持（多余空行收成最多一空行并 trim，与既有出口口径一致）。
 */
export function stripRenderDeclarations(
  text: string,
  kinds: readonly RenderDeclKind[] = ["HINT", "AS"],
): string {
  const input = text ?? "";
  if (!input.includes("[RENDER_")) return input;
  const kept: string[] = [];
  for (const line of input.split("\n")) {
    const stripped = stripRenderDeclarationsInline(line, kinds);
    if (!stripped.trim() && line.trim()) continue;
    kept.push(stripped);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 消费文本开头的 [RENDER_HINT:xxx]（聊天渲染路由用；只认 HINT，不动 RENDER_AS）。
 * 兼容写歪变体 `[RENDER_HINT]:brief`；返回形态值与剥离后的正文。
 */
export function extractLeadingRenderHint(text: string): {
  rawHint: string | null;
  cleanText: string;
} {
  const re = new RegExp(
    "^\\s*(?:\\[RENDER_HINT\\s*[:：]\\s*([A-Za-z_]+)\\]|\\[RENDER_HINT\\]\\s*[:：]\\s*([A-Za-z_]+)\\]?)",
  );
  const m = re.exec(text);
  if (!m) return { rawHint: null, cleanText: text };
  const rawHint = m[1] ?? m[2] ?? null;
  return { rawHint, cleanText: text.slice(m[0].length).trim() };
}

/**
 * 尾部是否还有「尚未写完的形态声明前缀」（跨流式 delta）。返回该残段或空串。
 * 注意：完整 token 返回空串（不是残段）。
 */
export function partialRenderDeclarationTail(text: string): string {
  const idx = text.lastIndexOf("[");
  if (idx < 0) return "";
  const tail = text.slice(idx);
  if (RENDER_DECL_COMPLETE_TEST_RE.test(tail)) return "";
  const completeHeads = ["[RENDER_HINT:", "[RENDER_AS:", "[RENDER_HINT]:", "[RENDER_AS]:"];
  if (completeHeads.some((h) => h.startsWith(tail))) return tail;
  if (!tail.startsWith("[RENDER_")) return "";
  return /^\[RENDER_(?:H(?:I(?:N(?:T)?)?)?|A(?:S)?)?\]?\s*[:：]?\s*[A-Za-z_]*$/.test(tail)
    ? tail
    : "";
}
