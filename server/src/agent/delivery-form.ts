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
  canonicalizeRenderDeclarations,
  partialRenderDeclarationTail,
  renderDeclFromMatch,
} from "../utils/render-declaration.js";

export type DeliveryForm = "document" | "chat";

function formOfDeclValue(value: string): DeliveryForm {
  return value.toLowerCase() === "chat" ? "chat" : "document";
}

/** 分泡协议分隔行（v2 · 消息即气泡）：模型在相邻两条消息之间单独一行写它；
 *  服务端流式切条与定稿/历史剥离共用同一口径。
 *  跨模型容错（2026-12-22）：不同模型会写 `<<< SPLIT >>>`、`<<<split>>>`、
 *  全角 `＜＜＜SPLIT＞＞＞`、markdown 包裹的 `` `<<<SPLIT>>>` `` / `**<<<SPLIT>>>**`
 *  ——统一按「三角括号 + SPLIT + 三角括号」识别，装饰符与内部空白忽略。 */
export const BUBBLE_SPLIT_TOKEN = "<<<SPLIT>>>";
const BUBBLE_SPLIT_CORE_SOURCE = "(?:<|＜|﹤|《){3}[ \\t]*SPLIT[ \\t]*(?:>|＞|﹥|》){3}";
export const BUBBLE_SPLIT_LINE_RE = new RegExp(
  "^[ \\t]*(?:[`*_~]{0,3}[ \\t]*)?" +
    BUBBLE_SPLIT_CORE_SOURCE +
    "(?:[ \\t]*[`*_~]{0,3})?[ \\t]*$",
  "iu",
);
export const BUBBLE_SPLIT_TOKEN_GLOBAL_RE = new RegExp(BUBBLE_SPLIT_CORE_SOURCE, "giu");

/** 流式半截判断：当前未断行的尾巴是否仍可能长成分隔行（含全角/空白/装饰写法）。 */
export function couldBecomeBubbleSplitLine(tail: string): boolean {
  const norm = tail
    .replace(/^[ \t`*_~]+/u, "")
    .replace(/[＜﹤]/g, "<")
    .replace(/[＞﹥]/g, ">")
    .replace(/[ \t`*_~]/g, "")
    .toUpperCase();
  if (!norm || norm[0] !== "<") return false;
  return BUBBLE_SPLIT_TOKEN.startsWith(norm);
}

/** 从定稿/历史/语音用的完整正文里剥掉分隔符（标记本身不是内容，绝不能外泄）。
 *  独占一行的任意写法整行删除；违反协议写在行内的 token 也一并剥掉（宁可正文
 *  少个分隔符，也不让协议词透到用户屏幕）。 */
export function stripBubbleSplitMarkers(text: string): string {
  if (!text || !/SPLIT/iu.test(text) || !/[<＜﹤]/.test(text)) return text;
  const kept = text.split("\n").filter((line) => !BUBBLE_SPLIT_LINE_RE.test(line));
  let out = kept.join("\n");
  out = out.replace(BUBBLE_SPLIT_TOKEN_GLOBAL_RE, "");
  // token 被剥后只剩 markdown 装饰的行（`**` 等）整行删掉
  return out
    .split("\n")
    .filter((line) => !(line.trim() && /^[`*_~\s]+$/.test(line.trim())))
    .join("\n");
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
  const rawCore = pendingTail ? text.slice(0, text.length - pendingTail.length) : text;
  // 跨模型变体（全角/小写/连字符）先归一成规范形，下方只认规范形
  const core = canonicalizeRenderDeclarations(rawCore);
  const events: DeliveryEvent[] = [];
  let buf = "";
  const flushText = (): void => {
    if (buf) {
      events.push({ kind: "text", text: buf });
      buf = "";
    }
  };
  const declOnly = (line: string): boolean => {
    const re = new RegExp(RENDER_DECL_TOKEN_SOURCE, "gi");
    const matches = Array.from(line.matchAll(re));
    if (matches.length === 0) return false;
    const residual = line.replace(re, "").trim();
    return residual === "" || /^[`*_~\s]+$/.test(residual);
  };
  const fenceOpen = (line: string): boolean => /^[ \t]*(`{3,}|~{3,})/.test(line);
  const fenceClose = (line: string): boolean => /^[ \t]*(?:`{3,}[ \t]*|~{3,}[ \t]*)$/.test(line);
  const lines = core.split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    // 声明被模型单独包进空代码围栏（```json\n[RENDER_HINT:chat]\n```）：连围栏一起吞
    if (
      fenceOpen(line) &&
      li + 2 < lines.length &&
      declOnly(lines[li + 1] ?? "") &&
      fenceClose(lines[li + 2] ?? "")
    ) {
      flushText();
      for (const m of (lines[li + 1] ?? "").matchAll(new RegExp(RENDER_DECL_TOKEN_SOURCE, "gi"))) {
        events.push({ kind: "form", form: formOfDeclValue(renderDeclFromMatch(m).value) });
      }
      li += 2;
      continue;
    }
    const re = new RegExp(RENDER_DECL_TOKEN_SOURCE, "gi");
    const matches = Array.from(line.matchAll(re));
    if (matches.length === 0) {
      buf += line + (li < lines.length - 1 ? "\n" : "");
      continue;
    }
    const residual = line.replace(re, "").trim();
    if (residual === "" || /^[`*_~\s]+$/.test(residual)) {
      // 声明独占一行（或仅被 markdown 装饰包裹）：把该行之前累积的正文先输出，再依序输出声明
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
  if (RENDER_FORM_DECL_RE.test(canonicalizeRenderDeclarations(text))) return "document";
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
  // 定稿是已流文本的「删改版」（2026-12-29 圣诞树重复气泡事故根修）：出口
  // 后处理（如天气回执闸、媒体回显过滤）从已流出的正文里删掉了句子，导致
  // finalText 既非相等也非前缀延续；旧逻辑会把整份定稿当成独立正文再追加
  // 一泡，用户就收到「完整回复 + 重复的一段」。这里按字符子序列对齐把删改
  // 就地回写到原流式泡上（不新增、不重复），仅当完全对不上时才回退追加。
  const isSubsequence = (needle: string, haystack: string): boolean => {
    let i = 0;
    for (let j = 0; j < haystack.length && i < needle.length; j++) {
      if (haystack[j] === needle[i]) i += 1;
    }
    return i === needle.length;
  };
  if (isSubsequence(finalNorm, joined)) {
    const finalChars = Array.from(input.finalText);
    let fi = 0;
    const reconciled: Array<{ id: string; text: string }> = [];
    for (const bubble of streamed) {
      let kept = "";
      for (const ch of bubble.text) {
        if (/\s/u.test(ch)) {
          kept += ch;
          continue;
        }
        while (fi < finalChars.length && /\s/u.test(finalChars[fi])) fi += 1;
        if (fi < finalChars.length && finalChars[fi] === ch) {
          kept += ch;
          fi += 1;
        }
      }
      const text = kept.replace(/[ \t]+$/gm, "").trim();
      if (text) reconciled.push({ ...bubble, text });
    }
    if (reconciled.length > 0 && norm(reconciled.map((b) => b.text).join("")) === finalNorm) {
      return reconciled;
    }
  }
  return [...streamed, { id: input.extraBubbleId, text: input.finalText }];
}
