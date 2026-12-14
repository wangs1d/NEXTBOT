/**
 * 交付形态（DeliveryForm）—— 气泡粒度的**唯一裁决依据**（2026-12-14 用户定稿）。
 *
 * 背景：气泡（绿泡）粒度此前由「句末边界」单点决定，叙事闲聊这样发是对的；
 * 但一旦正文是结构化文档（标题/表格/列表/代码块/引用组成的 Markdown），按句
 * 切泡会把表格撕裂、把「标题 + 其正文」拆成两条消息，结构就散了。反过来用
 * 场景特判（「旅游轮整泡」）又会在行情表、报告、攻略等下一批同类内容上重犯。
 *
 * 统一机制：**形态由内容自身的块级结构决定，不认业务场景**。
 *   - document：出现任意块级 Markdown 结构 → 整段作为一个交付单元（单泡）；
 *   - narrative：纯自然语言叙述 → 按句切成多个交付单元（多泡）。
 * 分段器（流式）与 done 出口（定稿）共用本裁决，两条通道粒度必然一致——
 * 不存在「流式分了泡、定稿又整段」的两套口径。
 */

export type DeliveryForm = "document" | "narrative";

/** ATX 标题行：行首 0-3 空格 + 1-6 个 # + 空格。 */
const ATX_HEADING_RE = /^ {0,3}#{1,6} {1}/u;
/** Markdown 表格行：行首（允许空白）竖线。 */
const TABLE_ROW_RE = /^[ \t]*\|/u;
/** 围栏行：``` 或 ~~~。 */
const FENCE_RE = /^[ \t]*(?:`{3,}|~{3,})/u;
/** 引用行：行首 >。 */
const BLOCKQUOTE_RE = /^[ \t]*>/u;
/** 列表项：- / * / + / 1. / 1)。 */
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/u;

/**
 * 单段正文的交付形态。只看**块级结构**（行级特征），不做语义/场景判断：
 *   - 标题 ≥1：文档必然有标题层级，出现即文档；
 *   - 表格行 ≥2：单行竖线可能只是正文里的管道符，≥2 才是真表格；
 *   - 围栏 ≥1：代码块是强结构信号；
 *   - 引用 ≥1：引用块是文档排版；
 *   - 列表项 ≥3：零散 1-2 条列举仍属口语，≥3 条是清单式结构化正文。
 * 命中任一 → document；全部未命中 → narrative。
 */
export function detectDeliveryForm(text: string): DeliveryForm {
  if (!text) return "narrative";
  let headings = 0;
  let tableRows = 0;
  let fences = 0;
  let quotes = 0;
  let listItems = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (FENCE_RE.test(line)) {
      fences += 1;
      continue;
    }
    if (ATX_HEADING_RE.test(line)) {
      headings += 1;
      continue;
    }
    if (TABLE_ROW_RE.test(line)) {
      tableRows += 1;
      continue;
    }
    if (BLOCKQUOTE_RE.test(line)) {
      quotes += 1;
      continue;
    }
    if (LIST_ITEM_RE.test(line)) listItems += 1;
  }
  if (headings >= 1 || fences >= 1 || quotes >= 1) return "document";
  if (tableRows >= 2) return "document";
  if (listItems >= 3) return "document";
  return "narrative";
}

/**
 * 流式增量形态裁决（分段器用）。
 *
 * 流式时内容还没收全，不能直接对全文判定——这里用「不可逆升级」语义：
 *   - decision 一旦为 document 就永远 document（结构一出现，后面只会更多）；
 *   - narrative 是**可暂定**的：缓冲里出现完整句但尚无结构时先按叙事发首泡
 *     （保 TTFT），后续 delta 若出现结构再升级为 document，已发内容并回同一泡。
 * `isSettled` 表示可以立即定型（已见结构，或已见完整句——闲聊通常首句就定型）。
 */
export class DeliveryFormTracker {
  private decided: DeliveryForm | null = null;

  /** 当前已判定形态（未判出时为 narrative 暂定口径）。 */
  get form(): DeliveryForm {
    return this.decided ?? "narrative";
  }

  get isDocument(): boolean {
    return this.decided === "document";
  }

  /**
   * 喂入当前全部累计文本，返回最新形态。
   * 见结构 → 立即锁定 document；否则若已出现句末边界/换行则暂定 narrative
   * （可被后续结构升级），纯未成句碎片保持未决。
   */
  feed(accumulated: string): DeliveryForm {
    if (this.decided === "document") return "document";
    const form = detectDeliveryForm(accumulated);
    if (form === "document") {
      this.decided = "document";
      return "document";
    }
    if (this.decided === null && /[。！？!?；;\n]/u.test(accumulated)) {
      this.decided = "narrative";
    }
    return this.form;
  }

  reset(): void {
    this.decided = null;
  }
}

/**
 * 定稿泡数组合成（2026-12-14 修正）：**只补写、不撤回**。
 *
 * 旧实现让文档型轮在 done 撤掉全部流式碎泡改单条，用户观感是「先分泡、末尾
 * 突然并成一条」。统一后的契约：
 *   - 叙述型定稿 → 原样沿用流式泡；
 *   - 文档型定稿 & 与已流文本一致 → 原样；
 *   - 文档型定稿是已流文本的延续 → 单泡就地扩写；多泡时把未流的尾巴补成一泡；
 *   - 文档型定稿是独立正文（工具回执，如 ai-search Markdown）→ **追加一个整泡**，
 *     流式过程话泡保留。
 */
export function composeDoneBubbles(input: {
  streamed: ReadonlyArray<{ id: string; text: string }>;
  finalText: string;
  /** 追加泡的 id（由调用方按轮次生成，需与流式泡 id 不冲突）。 */
  extraBubbleId: string;
}): Array<{ id: string; text: string }> {
  const streamed = input.streamed.map((b) => ({ ...b }));
  if (streamed.length === 0) return [];
  if (detectDeliveryForm(input.finalText) !== "document") return streamed;
  const norm = (s: string): string => s.replace(/\s+/gu, "");
  const joined = norm(streamed.map((b) => b.text).join(""));
  const finalNorm = norm(input.finalText);
  if (!finalNorm || finalNorm === joined) return streamed;
  if (finalNorm.startsWith(joined)) {
    if (streamed.length === 1) {
      streamed[0].text = input.finalText;
      return streamed;
    }
    let seen = 0;
    let cut = input.finalText.length;
    for (let i = 0; i < input.finalText.length; i++) {
      if (!/\s/u.test(input.finalText[i])) seen += 1;
      if (seen === joined.length) {
        cut = i + 1;
        break;
      }
    }
    const tail = input.finalText.slice(cut).trim();
    if (!tail) return streamed;
    return [...streamed, { id: input.extraBubbleId, text: tail }];
  }
  return [...streamed, { id: input.extraBubbleId, text: input.finalText }];
}
