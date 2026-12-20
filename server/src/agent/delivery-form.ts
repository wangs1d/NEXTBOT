/**
 * 交付形态（DeliveryForm）—— 气泡粒度的**唯一裁决**（2026-12-16 底层重定稿）。
 *
 * 根因：流式阶段先按句/换行切泡、再靠内容正则探测「像不像 Markdown」来拦截分泡，
 * 是漏一补一的缝补路线——任何没被正则覆盖的排版（• 列表、加粗标题、emoji 节标题、
 * 中文编号……）都会把结构化正文切成多个泡，而且流式先发出后无法撤回。
 *
 * 底层契约：**默认整泡，分泡必须由生成方显式声明授权；声明是块级、可切换的**。
 *   - 生成方（模型）在每段内容开头声明该段形态：
 *       [RENDER_HINT:chat]       → 这一段是闲聊：按句/换行拆成多个气泡；
 *       [RENDER_HINT:structured] → 这一段是结构化/Markdown：整段单泡，绝不拆。
 *     （[RENDER_HINT:brief] 是遗留别名，按 structured 同款整泡处理；2026-12-18 起
 *      提示词只教二选一 chat/structured，不再产出 brief。）
 *   - 声明作用于「直到下一个声明为止」的内容——同一条回复可以混排：
 *       chat 段（分泡）→ structured 段（整泡）→ chat 段（分泡）……
 *     不需要枚举任何内容形态；哪段该整泡、哪段该分泡由模型按段声明。
 *   - 连续的 document 声明（structured/brief）合并进同一个文档泡；只有
 *     chat 声明才会结束当前文档块，之后新的 document 声明再开新文档泡。
 *   - 未知声明、以及**没有声明就出现的正文**一律按 document 处理
 *     （失败安全方向：宁可整泡，绝不碎片化结构化内容）。
 *   - 流式裁决不让任何内容正则参与 chat/document 判断；chat 路径内部的
 *     表格/围栏/列表/标题闭合保护只保证单个泡内结构不被拦腰切断。
 */

import {
  RENDER_DECL_TOKEN_SOURCE,
  partialRenderDeclarationTail,
  renderDeclFromMatch,
} from "../utils/render-declaration.js";

export type DeliveryForm = "document" | "chat";

function formOfDeclValue(value: string): DeliveryForm {
  return value.toLowerCase() === "chat" ? "chat" : "document";
}

export type DeliveryEvent =
  | { kind: "text"; text: string }
  | { kind: "form"; form: DeliveryForm };

/**
 * 把一段流式文本解析成**有序事件流**：正文片段与形态声明交替，顺序严格保留。
 * 声明独占一行时整行移除；行内声明就地切开；末尾半截声明留在 pendingTail。
 * 声明语法/半截判定统一来自 utils/render-declaration（与 guard/出口同源）。
 */
export function parseDeliveryEvents(text: string): {
  events: DeliveryEvent[];
  pendingTail: string;
} {
  const pendingTail = partialRenderDeclarationTail(text);
  const core = pendingTail ? text.slice(0, text.length - pendingTail.length) : text;
  const events: DeliveryEvent[] = [];
  let buf = "";
  const flushText = (): void => {
    if (buf) {
      events.push({ kind: "text", text: buf });
      buf = "";
    }
  };
  const lines = core.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    const re = new RegExp(RENDER_DECL_TOKEN_SOURCE, "gu");
    const matches = Array.from(line.matchAll(re));
    if (matches.length === 0) {
      buf += line + (li < lines.length - 1 ? "\n" : "");
      continue;
    }
    if (line.replace(re, "").trim() === "") {
      // 声明独占一行：把该行之前累积的正文先输出，再依序输出声明
      flushText();
      for (const m of matches) {
        events.push({
          kind: "form",
          form: formOfDeclValue(renderDeclFromMatch(m).value),
        });
      }
      continue;
    }
    let pos = 0;
    for (const m of matches) {
      buf += line.slice(pos, m.index ?? 0);
      flushText();
      events.push({
        kind: "form",
        form: formOfDeclValue(renderDeclFromMatch(m).value),
      });
      pos = (m.index ?? 0) + m[0].length;
    }
    buf += line.slice(pos);
    if (li < lines.length - 1) buf += "\n";
  }
  flushText();
  return { events, pendingTail };
}

/**
 * 流式交付形态状态机（块级可切换）：
 *   null（未声明）→ chat（分泡段）| document（整泡段）。
 * 每次 applyDeclaration 只影响后续内容；document 块由 chat 声明结束。
 */
export class DeliveryFormTracker {
  private state: DeliveryForm | null = null;
  private docSeq = 0;

  /** 已确定的当前段形态（null = 尚未出现声明/未触发失败安全）。 */
  get decided(): DeliveryForm | null {
    return this.state;
  }

  /** 当前生效形态（未决定时按失败安全的 document 看待）。 */
  get form(): DeliveryForm {
    return this.state ?? "document";
  }

  get isDocument(): boolean {
    return this.form === "document";
  }

  /** 文档块序号：切换进入新的 document 块时递增（用于开新文档泡）。 */
  get documentBlockSeq(): number {
    return this.docSeq;
  }

  applyDeclaration(form: DeliveryForm): void {
    if (form === "document") {
      // 连续 document 声明（structured/brief）不切新块，整篇仍一个文档泡
      if (this.state !== "document") {
        this.state = "document";
        this.docSeq += 1;
      }
      return;
    }
    this.state = "chat";
  }

  /** 没有声明就出现正文：失败安全锁定整泡（永不分泡）。 */
  lockUndocumented(): void {
    if (this.state === null) {
      this.state = "document";
      this.docSeq += 1;
    }
  }

  reset(): void {
    this.state = null;
    this.docSeq = 0;
  }
}

// ── 终稿兜底分类（只用于 done 收口，不参与流式分泡裁决）──

/** 模型自声明的结构化形态（规范形 + 写歪变体）。 */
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
 * 结构标题行判定（只用于 chat 路径的结构闭合保护：标题与正文同泡）。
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
 * 终稿文本的形态分类（**仅用于 done 收口**：判断 finalText 是否作为独立文档正文
 * 追加一个整泡；绝不参与流式分泡裁决——流式只认模型声明）。
 */
export function detectDeliveryForm(text: string): DeliveryForm {
  if (!text) return "chat";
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
  return "chat";
}

/**
 * 定稿泡数组合成：**只补写、不撤回**（done 出口用，不参与流式分泡）。
 *   - 叙述型定稿 → 原样沿用流式泡；
 *   - 文档型定稿 & 与已流文本一致 → 原样；
 *   - 文档型定稿是已流文本的延续 → 单泡就地扩写；多泡时把未流的尾巴补成一泡；
 *   - 文档型定稿是独立正文（工具回执，如 ai-search Markdown）→ 追加一个整泡。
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
