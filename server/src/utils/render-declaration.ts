/**
 * 渲染形态声明（[RENDER_HINT:xxx] / [RENDER_AS:xxx]）的统一语法与剥离器
 * —— 单点事实源（2026-12-16 收敛；2026-12-22 跨模型变体加固）。
 *
 * 此前同一套声明语法在分段器、流式 guard、出口收口、纯文本编码、journal 卫生、
 * 记忆事件、线程落库、摘要服务里各写了一份正则，容错口径（写歪变体、行内/独占
 * 行、半截前缀）彼此漂移，改一处漏一处。现在所有地方统一引用本模块：
 *   - 语法：规范形 `[RENDER_HINT:xxx]` + 写歪变体 `[RENDER_HINT]:xxx]?`；
 *     跨模型变体（全角括号/冒号、小写、连字符/空格分隔、markdown 包裹）由
 *     `canonicalizeRenderDeclarations` 先归一成规范形——不同模型写法再野也走同一条路；
 *   - 流式半截：`partialRenderDeclarationTail` 判定尾部未写完的声明前缀（扣留待补齐）；
 *   - 剥离：`stripRenderDeclarations`（整行/行内，静态文本）与
 *           `stripRenderDeclarationsInline`（只剥 token，不整理行）；
 *   - 首行消费：`extractLeadingRenderHint`（聊天渲染路由取模型声明的形态）。
 */

import { collapseExtraBlankLinesOutsideFences } from "./text.js";

export type RenderDeclKind = "HINT" | "AS";

export interface RenderDecl {
  kind: RenderDeclKind;
  value: string;
  raw: string;
}

/**
 * 跨模型变体语法：`[`/`【` + RENDER + 可选分隔符 + HINT|AS + `]`? + `:`/`：` + 值 + `]`?
 * 例：`[RENDER_HINT:chat]`、`【RENDER_HINT：chat】`、`[render_hint:chat]`、
 *     `[RENDER-HINT: chat]`、`[RENDER_HINT]:brief`。
 * 闭合括号在「归一」时可选（静态剥离容忍漏括号）；流式完整判定见下方 TOKEN_SOURCE。
 */
const RENDER_DECL_VARIANT_SOURCE =
  "[\\[【]\\s*RENDER[\\s_-]*(HINT|AS)\\s*(?:[\\]】]\\s*[:：]|[:：]\\s*)([A-Za-z_]+)(?:[ \\t]*[\\]】])?";

/**
 * 流式严格语法：规范形必须带闭合 `]`（半截 `[RENDER_HINT:cha` 不能被误吞）；
 * 写歪形本身括号已在冒号前闭合，尾部 `]` 才可省。
 */
export const RENDER_DECL_TOKEN_SOURCE =
  "[\\[【]\\s*RENDER[\\s_-]*(HINT|AS)\\s*(?:[\\]】]\\s*[:：]|[:：]\\s*)([A-Za-z_]+)[ \\t]*[\\]】]";

const RENDER_DECL_VARIANT_TEST_RE = new RegExp(RENDER_DECL_VARIANT_SOURCE, "i");
const RENDER_DECL_COMPLETE_TEST_RE = new RegExp(RENDER_DECL_TOKEN_SOURCE, "i");

export function renderDeclFromMatch(m: RegExpMatchArray | RegExpExecArray): RenderDecl {
  const kind = ((m[1] ?? "HINT").toUpperCase() === "AS" ? "AS" : "HINT") as RenderDeclKind;
  const value = (m[2] ?? "").toLowerCase();
  return { kind, value, raw: m[0] };
}

/**
 * 把声明 token 的跨模型变体归一成规范形 `[RENDER_KIND:value]`。
 * 只改写命中声明的 token，其余正文逐字保留。
 */
export function canonicalizeRenderDeclarations(text: string): string {
  const input = text ?? "";
  if (!input || !/RENDER/i.test(input)) return input;
  return input.replace(
    new RegExp(RENDER_DECL_VARIANT_SOURCE, "gi"),
    (_raw, kind: string, value: string) =>
      `[RENDER_${kind.toUpperCase()}:${value.toLowerCase()}]`,
  );
}

/** 文本中是否含任何声明 token（含写歪变体/跨模型变体/漏闭合括号）。 */
export function hasRenderDeclaration(text: string): boolean {
  return !!text && /RENDER/i.test(text) && RENDER_DECL_VARIANT_TEST_RE.test(text);
}

/** 把声明 token 从单行/多行文本里就地剥掉（不做行整理/去空行）。 */
export function stripRenderDeclarationsInline(
  text: string,
  kinds: readonly RenderDeclKind[] = ["HINT", "AS"],
): string {
  const input = text ?? "";
  if (!input || !/RENDER/i.test(input)) return input;
  const canon = canonicalizeRenderDeclarations(input);
  if (!canon.includes("[RENDER_")) return canon;
  const allow = new Set<string>(kinds);
  return canon.replace(
    new RegExp(`(?:${RENDER_DECL_VARIANT_SOURCE})`, "gi"),
    (raw, kind: string, value: string) =>
      allow.has(kind.toUpperCase()) && value ? "" : raw,
  );
}

/**
 * 静态文本剥离（出口收口/落库/记忆卫生）：
 * 声明独占一行 → 整行删除；行内声明 → 就地剥离保留其余文本；
 * markdown 装饰包裹（`**[RENDER_HINT:chat]**` / `` `<<<...>>>` ``）剥完只剩
 * `*`/`` ` ``/`_`/`~` 的残行整行删除；声明被单独包进空代码围栏时连围栏一起收掉。
 * 其余布局保持（多余空行收成最多一空行并 trim，与既有出口口径一致）。
 */
export function stripRenderDeclarations(
  text: string,
  kinds: readonly RenderDeclKind[] = ["HINT", "AS"],
): string {
  const input = text ?? "";
  if (!input || !/RENDER/i.test(input)) return input;
  let removedDeclarationLine = false;
  const kept: string[] = [];
  for (const line of input.split("\n")) {
    const hadDecl = RENDER_DECL_VARIANT_TEST_RE.test(line);
    const stripped = stripRenderDeclarationsInline(line, kinds);
    if (!stripped.trim() && line.trim()) {
      removedDeclarationLine = true;
      continue;
    }
    const residual = stripped.trim();
    if (hadDecl && residual && /^[`*_~\s]+$/.test(residual)) {
      removedDeclarationLine = true;
      continue;
    }
    kept.push(stripped);
  }
  let out = kept.join("\n");
  // 文本里含 "render" 字样但没有任何形态声明（如代码/英文讲解）时不得改写正文：
  // 旧实现无条件收空行 + trim，会把代码块空行和首尾空白一起吞掉。
  if (out === input) return input;
  if (removedDeclarationLine) {
    // 声明被模型单独包进 ``` / ~~~ 围栏（无其他内容）：空围栏一并收掉
    out = out.replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[ \t]*\2[ \t]*(?=\n|$)/g, "$1");
  }
  return collapseExtraBlankLinesOutsideFences(out).trim();
}

/**
 * 消费文本开头的 [RENDER_HINT:xxx]（聊天渲染路由用；只认 HINT，不动 RENDER_AS）。
 * 兼容跨模型变体（全角/小写/写歪）；返回形态值与剥离后的正文。
 */
export function extractLeadingRenderHint(text: string): {
  rawHint: string | null;
  cleanText: string;
} {
  const canon = canonicalizeRenderDeclarations(text ?? "");
  const re = /^\s*\[RENDER_HINT:([A-Za-z_]+)\]/;
  const m = re.exec(canon);
  if (!m) return { rawHint: null, cleanText: text ?? "" };
  const rawHint = m[1] ?? null;
  return { rawHint, cleanText: canon.slice(m[0].length).trim() };
}

/**
 * 尾部是否还有「尚未写完的形态声明前缀」（跨流式 delta）。返回该残段或空串。
 * 注意：完整 token 返回空串（不是残段）。兼容 `【` 全角括号 / 小写 / 连字符写法。
 */
export function partialRenderDeclarationTail(text: string): string {
  const asciiIdx = text.lastIndexOf("[");
  const wideIdx = text.lastIndexOf("【");
  const idx = Math.max(asciiIdx, wideIdx);
  if (idx < 0) return "";
  const tail = text.slice(idx);
  if (tail.length > 64) return "";
  if (RENDER_DECL_COMPLETE_TEST_RE.test(tail)) return "";
  const norm = tail
    .replace(/^【/, "[")
    .replace(/：/g, ":")
    .toUpperCase();
  // 已闭合头等冒号/值：`[RENDER_HINT]`、`[RENDER_HINT]:`、`[RENDER_HINT:cha`
  if (/^\[\s*RENDER[\s_-]*(?:HINT|AS)\s*\]?\s*:?\s*[A-Z_]*$/.test(norm)) return tail;
  // 还没长成完整关键字：`[R`、`[RENDER_`、`[RENDER_HI`
  if (/^\[\s*R(?:E(?:N(?:D(?:E(?:R)?)?)?)?)?[\s_-]*$/.test(norm)) return tail;
  if (/^\[\s*RENDER[\s_-]*(?:H(?:I(?:N(?:T)?)?)?|A(?:S)?)?\s*\]?\s*:?\s*[A-Z_]*$/.test(norm)) {
    return tail;
  }
  return "";
}