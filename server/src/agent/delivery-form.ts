/**
 * 交付形态（DeliveryForm）—— 气泡粒度的**唯一裁决依据**（2026-12-14 用户定稿）。
 *
 * 背景：气泡（绿泡）粒度此前由「句末边界」单点决定，叙事闲聊这样发是对的；
 * 但一旦正文是结构化文档（标题/表格/列表/代码块/引用组成的 Markdown），按句
 * 切泡会把表格撕裂、把「标题 + 其正文」拆成两条消息，结构就散了。反过来用
 * 场景特判（「旅游轮整泡」）又会在行情表、报告、攻略等下一批同类内容上重犯。
 *
 * 统一机制：**形态由内容自身的块级结构决定，不认业务场景**。
 *   - document：模型声明了结构化形态，或正文出现块级结构 → 整段作为一个交付
 *     单元（单泡）；
 *   - narrative：纯自然语言叙述 → 按句切成多个交付单元（多泡）。
 * 分段器（流式）与 done 出口（定稿）共用本裁决，两条通道粒度必然一致——
 * 不存在「流式分了泡、定稿又整段」的两套口径。
 *
 * 2026-12-16 根修（结构识别盲区）：
 *   1. 模型自声明 [RENDER_HINT:structured|brief] / [RENDER_AS:structured|brief]
 *      是第一性信号——形态判断权交给生成方，标记在首 token 就到，整轮从一开始
 *      锁定单泡，不依赖正则去猜正文格式；
 *   2. 结构特征与客户端渲染器对齐：补上 •·→ 等列表符号、1、/（1）/一、 等中文
 *      编号、水平线、加粗独行/emoji 开头短标题行、「标题：」短节标题——这些
 *      在客户端本来就被渲染成结构化文档，此前服务端判 narrative 导致按节切开。
 */

export type DeliveryForm = "document" | "narrative";

/** 模型自声明的结构化形态（规范形 + 写歪变体，与 stream-marker-guard 同口径）。 */
const RENDER_FORM_DECL_RE =
  /\[RENDER_(?:HINT|AS)\]\s*[:：]\s*(?:structured|brief)(?![A-Za-z_])|\[RENDER_(?:HINT|AS):(?:structured|brief)\]/u;
/** ATX 标题行：行首 0-3 空格 + 1-6 个 # + 空白。 */
const ATX_HEADING_RE = /^ {0,3}#{1,6}[ \t]+\S/u;
/** 加粗独行标题（**标题** / __标题__）：整行只有一个加粗跨度，无句末标点。 */
const BOLD_TITLE_RE = /^[ \t]*(?:\*\*|__)[^*_\n]+(?:\*\*|__)[ \t]*$/u;
/** emoji 开头的短标题行（📰 最新一届 / 🔍 会场上的动态），不含句末标点。 */
const EMOJI_TITLE_RE = /^[ \t]*\p{Extended_Pictographic}/u;
/** 短节标题行：「标题：」形式（客户端 _isCompactSectionHeader 同口径）。 */
const SECTION_TITLE_RE = /^[ \t]*\S[^\n]{0,40}[：:][ \t]*$/u;
/** 句末/收束标点：标题行不应带这些。 */
const TITLE_BAD_TAIL_RE = /[。！？!?；;，,、]/u;
/** Markdown 表格行：行首（允许空白）竖线。 */
const TABLE_ROW_RE = /^[ \t]*\|/u;
/** 围栏行：``` 或 ~~~。 */
const FENCE_RE = /^[ \t]*(?:`{3,}|~{3,})/u;
/** 引用行：行首 >。 */
const BLOCKQUOTE_RE = /^[ \t]*>/u;
/** 水平线：--- / *** / ___。 */
const HORIZONTAL_RULE_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/u;
/** 列表项：- / * / + / • / · / → / 1. / 1) / 1、 / （1） / 一、。 */
const LIST_ITEM_RE =
  /^[ \t]*(?:[-*+•·→▸‣⁃◦▪▫][ \t]+\S|\d+[.)、．][ \t]*\S|[（(]\d+[)）][ \t]*\S|[一二三四五六七八九十]+[、.．)）][ \t]*\S)/u;

/**
 * 结构标题行判定（与客户端渲染器的标题/节标题口径对齐）：
 * ATX 标题、加粗独行标题、emoji 开头短标题、「标题：」短节标题。
 * 分段器用它保证「标题行之后不切泡」——标题与它的正文/列表必须同泡。
 */
export function isStructuralTitleLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (ATX_HEADING_RE.test(line) || BOLD_TITLE_RE.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return false;
  if (TITLE_BAD_TAIL_RE.test(trimmed) || trimmed.length > 40) return false;
  const emojiTitle = EMOJI_TITLE_RE.test(line) && /[\p{L}\p{N}]/u.test(trimmed);
  return emojiTitle || SECTION_TITLE_RE.test(line);
}

/**
 * 单段正文的交付形态。优先认模型自声明；否则只看**块级结构**（行级特征），
 * 不做业务语义判断：
 *   - 自声明 structured/brief → 文档（模型已经明说这是结构化正文）；
 *   - ATX/加粗标题 ≥1：文档必然有标题层级，出现即文档；
 *   - 表格行 ≥2：单行竖线可能只是正文里的管道符，≥2 才是真表格；
 *   - 围栏/引用/水平线 ≥1：强结构信号；
 *   - 列表项 ≥3：零散 1-2 条列举仍属口语，≥3 条是清单式结构化正文；
 *   - 节标题（emoji 短标题 / 短「标题：」）≥1 且带列表项，或 ≥2 个节标题：
 *     多节带条的资讯/盘点正文也算文档（不要求凑够 3 条列表）。
 * 命中任一 → document；全部未命中 → narrative。
 */
export function detectDeliveryForm(text: string): DeliveryForm {
  if (!text) return "narrative";
  if (RENDER_FORM_DECL_RE.test(text)) return "document";
  let headings = 0;
  let tableRows = 0;
  let fences = 0;
  let quotes = 0;
  let hRules = 0;
  let listItems = 0;
  let sectionTitles = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (FENCE_RE.test(line)) {
      fences += 1;
      continue;
    }
    if (ATX_HEADING_RE.test(line)) {
      headings += 1;
      continue;
    }
    if (HORIZONTAL_RULE_RE.test(line)) {
      hRules += 1;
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
    if (LIST_ITEM_RE.test(line)) {
      listItems += 1;
      continue;
    }
    // 段标题类行：加粗独行直接按标题计；emoji 短行 / 「标题：」短行只要不带
    // 句末标点就视为节标题（闲聊里带标点的整句不会命中）。
    if (BOLD_TITLE_RE.test(line)) {
      headings += 1;
      continue;
    }
    if (!TITLE_BAD_TAIL_RE.test(trimmed) && trimmed.length <= 40) {
      const emojiTitle = EMOJI_TITLE_RE.test(line) && /[\p{L}\p{N}]/u.test(trimmed);
      const colonTitle = SECTION_TITLE_RE.test(line);
      if (emojiTitle || colonTitle) sectionTitles += 1;
    }
  }
  if (headings >= 1 || fences >= 1 || quotes >= 1 || hRules >= 1) return "document";
  if (tableRows >= 2) return "document";
  if (listItems >= 3) return "document";
  if (sectionTitles >= 2) return "document";
  if (sectionTitles >= 1 && listItems >= 1) return "document";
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
