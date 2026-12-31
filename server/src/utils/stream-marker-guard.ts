/**
 * 流式输出标记防泄漏 guard（渲染管线 L2 的配套件）。
 *
 * 背景：L2 激活后，LLM 会在回复正文里输出展示形式标记
 * （[RENDER_HINT:xxx] / [AGENT_RESULT_CARD_START]{...}[END] / [RENDER_AS:xxx] /
 *  [DATA_BRIEF_START] / [VIDEO_MEDIA_START] / [CONTENT_SUMMARY_V2_START] 等）。
 * 这些标记在 assistant_done 的 finalText 里由前端确定性解析渲染，但流式阶段
 * delta 是原样推给用户打字机气泡的——标记/卡片 JSON 会以脏文本闪现在屏幕上。
 *
 * 跨模型容错（2026-12-22）：内测模型全部 BYOK 接入，模型写法千奇百怪
 * （全角括号/大小写/空格/连字符/markdown 包裹/<<< SPLIT >>> 变体）。每行裁决前
 * 先把展示协议标记归一成规范形，卡片块/NEXT_UP/分泡 token 再无差别扣下；
 * 行内卡片块（START…END 同行）整段丢弃，不只剥 token。
 *
 * 本 guard 挂在 chunk 出口（sendAssistantChunk）：
 *   - 独占一行的标记：扣下不发（finalText 里权威存在，done 时统一渲染）；
 *   - 卡片 JSON 块：从 CARD_START 行进入丢弃态，直到 CARD_END 行，整块丢弃；
 *   - 行内嵌的完整标记 token：就地剥离，剩余文本照发；
 *   - 分泡分隔符 <<<SPLIT>>>（含变体）绝不外泄；
 *   - 误伤保护：疑似半截标记的残段只扣留到断行/流结束，普通文本原样放行。
 *
 * 用法：
 *   const guard = createStreamMarkerGuard();
 *   chunk 出口：safe = guard.feed(chunk)   // 可能为空串
 *   流结束前：  rest = guard.flush()       // 放行误扣残段；标记一律丢弃
 */

import {
  partialRenderDeclarationTail,
  stripRenderDeclarations,
  stripRenderDeclarationsInline,
} from "./render-declaration.js";
import { canonicalizeDisplayMarkers, couldBecomeProtocolTagTail, displayMarkerTokenGlobalRe, stripUnknownProtocolTags } from "./protocol-markers.js";
import { collapseExtraBlankLinesOutsideFences } from "./text.js";
import {
  BUBBLE_SPLIT_LINE_RE,
  BUBBLE_SPLIT_TOKEN_GLOBAL_RE,
  couldBecomeBubbleSplitLine,
} from "../agent/delivery-form.js";

/** 完整规范标记 token（无论是否独占一行；形态声明由 render-declaration 统一剥离）。 */
const MARKER_TOKEN_RE = displayMarkerTokenGlobalRe();

/** 独占一行的全大写方括号标记（半角/全角括号都算；防御未来新增的服务端标记类型） */
const MARKER_LINE_RE = /^[ \t]*[\[【][A-Z0-9_ :\-]+[\]】][ \t]*$/;

/** 结构化产出标记 token：命中即意味着本轮 done 会携带卡片/媒体/渲染块。
 *  注意不含 NEXT_UP（只产 followups 字段，不改变正文渲染形态）与
 *  RENDER_HINT/RENDER_AS（文本形态声明，done 渲染与流式正文近似）。 */
const STRUCTURAL_MARKER_TOKEN_RE =
  /\[(?:AGENT_RESULT_CARD_(?:START|END)|AGENT_DIGEST_(?:START|END)|DATA_BRIEF_(?:START|END)|VIDEO_MEDIA_(?:START|END)|CONTENT_SUMMARY_V2_(?:START|END)|CHAT_MEDIA_(?:START|END)|IMAGE_RESULT_(?:START|END))\]/;

/** 结构卡块：块内是 JSON，整块扣下不进流式正文 */
const CARD_START_LINE = "[AGENT_RESULT_CARD_START]";
const CARD_END_LINE = "[AGENT_RESULT_CARD_END]";
/** NEXT_UP 标记容错（2026-11-02 根修）：漏下划线、自造前缀（NOEXTUP）、全角括号
 *  一律按「方括号 token 内同时含 UP 与 START/END」识别。 */
const NEXT_UP_START_RE = /[\[【][^\]】\n]*UP[^\]】\n]*START[^\]】\n]*[\]】]/i;
const NEXT_UP_END_RE = /[\[【][^\]】\n]*UP[^\]】\n]*END[^\]】\n]*[\]】]/i;
/** 裸 END token（2026-11-12 真机事故）：模型会把 [NEXT_UP_END] 简写成 [END]
 *  （不含 UP）。只认全大写内容，避免误伤 [Weekend]/[append] 这类正文；排除
 *  结构化卡/媒体标记（AGENT_RESULT_CARD_END 等由各自的块剥离机制处理）。 */
const BARE_END_RE =
  /[【\[](?!AGENT_RESULT_CARD_|AGENT_DIGEST_|IMAGE_RESULT_|DATA_BRIEF_|VIDEO_MEDIA_|CHAT_MEDIA_|CONTENT_SUMMARY_V2_|RENDER_)[A-Z0-9_\- ]*END[A-Z0-9_\- ]*[】\]]/;
const BARE_END_GLOBAL_RE =
  /[【\[](?!AGENT_RESULT_CARD_|AGENT_DIGEST_|IMAGE_RESULT_|DATA_BRIEF_|VIDEO_MEDIA_|CHAT_MEDIA_|CONTENT_SUMMARY_V2_|RENDER_)[A-Z0-9_\- ]*END[A-Z0-9_\- ]*[】\]]/g;
const NEXT_UP_MARKER_TOKEN_RE =
  /[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】]/gi;

/** 已知标记起始段：残段命中其前缀才继续扣留（普通方括号文本不受影响；
 *  形态声明前缀统一由 partialRenderDeclarationTail 判定）。 */
const MARKER_HEADS = [
  "[AGENT_RESULT_CARD_",
  "[AGENT_DIGEST_",
  "[DATA_BRIEF_",
  "[VIDEO_MEDIA_",
  "[CONTENT_SUMMARY_V2_",
  "[CONTENT_SUMMARY_",
  "[CHAT_MEDIA_",
  "[IMAGE_RESULT_",
  "[NEXT_UP_",
  "[NEXTUP",
  "[NEXT ",
  "[NOEXT", "【NEXT", "【NOEXT",
  "[AGENT_", "[DATA_", "[VIDEO_", "[CONTENT_", "[CHAT_", "[IMAGE_", "[NEXT_",
];

/** 从 text[start] === "{" 找配对右括号（跳过字符串字面量）；无配对返回 -1。 */
function scanBraceEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** 尾部残段是否"可能正在变成标记"：只有最后一个 [ 尚未闭合、且前缀命中已知标记时才扣留。
 *  已闭合的完整标记 token（如 "[RENDER_HINT:brief] 后接正文"）交给 judgeLine 就地剥离，不扣留。 */
function tailCouldBecomeMarker(text: string): boolean {
  const idx = Math.max(text.lastIndexOf("["), text.lastIndexOf("【"));
  if (idx === -1) return false;
  // 形态声明（含 [RENDER_HINT] 等待冒号/写歪变体）统一口径
  if (partialRenderDeclarationTail(text)) return true;
  // 模型自造协议标签（[REMEDY] 等）：行首未闭合方括号残段先扣住，闭合后统一裁决
  if (couldBecomeProtocolTagTail(text)) return true;
  const tail = text.slice(idx).replace(/^【/, "[");
  if (tail.includes("]") || tail.includes("】")) return false;
  const upper = tail.toUpperCase();
  return MARKER_HEADS.some((h) => h.startsWith(upper) || upper.startsWith(h));
}

export interface StreamMarkerGuard {
  /** 喂入一段 delta，返回当前可以安全推给用户的部分（可能为空串） */
  feed(chunk: string): string;
  /** 流结束：放行被误扣的普通残段；标记/卡片块内容一律丢弃 */
  flush(): string;
  /** 流式期间是否见过结构化产出标记（卡片/媒体/数据简报等）。
   *  命中即意味着本轮 done 会携带结构化渲染——「会出卡片的轮次不流式」
   *  用此信号在 chunk 出口撤回已流正文并转静默。 */
  readonly sawStructuredBlock: boolean;
}

export function createStreamMarkerGuard(): StreamMarkerGuard {
  let pending = ""; // 尚未裁决的尾部残段（未断行，或疑似半截标记）
  let inCardBlock = false; // 已见 CARD_START，丢弃直到 CARD_END
  let inNextUpBlock = false; // 已见 NEXT_UP_START，丢弃直到 NEXT_UP_END（接续建议由 done 载荷承载）
  let sawStructured = false; // 流式期间见过结构化产出标记（done 将携带卡片/渲染块）

  /* ── 裸卡片 JSON 流式过滤（跨模型兜底，2026-12-22） ──
   * 有些模型不写 [AGENT_RESULT_CARD_START]/[END]，直接把卡片 JSON 吐进正文。
   * 定稿 preClean 会把它升格成规范卡片块，但流式阶段如果不扣，JSON 会先在
   * 气泡里刷一遍屏。这里按「对象顶层键属于卡片 schema」严格判定，命中整段
   * 扣下（多行/跨 chunk 也扣），证伪原样放行。 */
  const BARE_CARD_KEYS = [
    "cardtype",
    "title",
    "items",
    "avatar",
    "avatarstyle",
    "footer",
    "actions",
    "speak",
    "cardid",
  ];
  let cardBuf = "";
  const classifyCardStart = (probe: string): "hold" | "reject" => {
    if (!probe) return "hold";
    if (probe[0] !== '"') return "reject";
    const close = probe.indexOf('"', 1);
    if (close < 0) {
      const partial = probe.slice(1);
      if (!/^[A-Za-z_]*$/.test(partial)) return "reject";
      return BARE_CARD_KEYS.some((k) => k.startsWith(partial.toLowerCase())) ? "hold" : "reject";
    }
    const key = probe.slice(1, close).toLowerCase();
    return BARE_CARD_KEYS.includes(key) ? "hold" : "reject";
  };
  const isBareCardObject = (obj: unknown): boolean => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    const rec = obj as Record<string, unknown>;
    if (
      typeof rec.cardType !== "string" ||
      !rec.cardType.trim() ||
      typeof rec.title !== "string" ||
      !Array.isArray(rec.items) ||
      rec.items.length === 0
    ) {
      return false;
    }
    return Object.keys(rec).every((k) => BARE_CARD_KEYS.includes(k.toLowerCase()));
  };
  const filterBareCard = (delta: string, final: boolean): string => {
    cardBuf += delta;
    let out = "";
    while (cardBuf.length > 0) {
      const start = cardBuf.indexOf("{");
      if (start < 0) {
        out += cardBuf;
        cardBuf = "";
        break;
      }
      if (start > 0) {
        out += cardBuf.slice(0, start);
        cardBuf = cardBuf.slice(start);
        continue;
      }
      const probe = cardBuf.slice(1).trimStart();
      if (classifyCardStart(probe) === "reject") {
        out += "{";
        cardBuf = cardBuf.slice(1);
        continue;
      }
      const end = scanBraceEnd(cardBuf, 0);
      if (end < 0) {
        if (final) {
          const p = probe.toLowerCase();
          if (p.includes('"cardtype"') || p.includes('"items"')) {
            cardBuf = ""; // 截断的疑似卡片 JSON：整段丢弃
          } else {
            out += cardBuf;
            cardBuf = "";
          }
        }
        break;
      }
      const candidate = cardBuf.slice(0, end);
      let parsed: unknown;
      let ok = true;
      try {
        parsed = JSON.parse(candidate);
      } catch {
        ok = false;
      }
      if (ok && isBareCardObject(parsed)) {
        sawStructured = true;
        cardBuf = cardBuf.slice(end); // 整块扣下（定稿会以卡片形态渲染）
        continue;
      }
      out += candidate;
      cardBuf = cardBuf.slice(end);
    }
    return out;
  };

  const cleanInline = (part: string): string =>
    stripRenderDeclarationsInline(
      part
        .replace(MARKER_TOKEN_RE, "")
        .replace(NEXT_UP_MARKER_TOKEN_RE, "")
        .replace(BARE_END_GLOBAL_RE, "")
        .replace(BUBBLE_SPLIT_TOKEN_GLOBAL_RE, ""),
    );

  /** 裁决一行完整文本；返回 null 表示整行丢弃，否则返回可发文本（无换行符） */
  const judgeLine = (rawLine: string): string | null => {
    // 跨模型变体归一（全角/小写/连字符）：只改协议 token，正文逐字不变
    const line = canonicalizeDisplayMarkers(rawLine);
    if (inCardBlock) {
      const endIdx = line.indexOf(CARD_END_LINE);
      if (endIdx === -1) return null;
      inCardBlock = false;
      return judgeLine(line.slice(endIdx + CARD_END_LINE.length));
    }
    // 卡片块：整行 START（常见）或行内 START…END（模型写歪成一行）
    const cardStartIdx = line.indexOf(CARD_START_LINE);
    if (cardStartIdx !== -1) {
      sawStructured = true;
      const endIdx = line.indexOf(CARD_END_LINE, cardStartIdx + CARD_START_LINE.length);
      if (endIdx !== -1) {
        const merged =
          cleanInline(line.slice(0, cardStartIdx)) +
          cleanInline(line.slice(endIdx + CARD_END_LINE.length));
        const trimmed = merged.trim();
        return trimmed && !/^[`*_~\s]+$/.test(trimmed) ? merged : null;
      }
      inCardBlock = true;
      const before = cleanInline(line.slice(0, cardStartIdx)).trim();
      return before && !/^[`*_~\s]+$/.test(before) ? before : null;
    }
    // NEXT_UP 标记不再要求独占一行：模型实测会把 [NEXT_UP_START] 直接跟在正文
    // 句号后（违反「单独一行」协议），旧逻辑整行匹配不上 → 不进丢弃态，块内
    // 建议行原样流给用户，而 done 的 finalText 已被服务端正则剥干净——屏幕上
    // 留下「正文 + 建议拼接」的泄漏文本（2026-09-22 睡前提醒泄漏事故）。
    // 现按 token 在行内的实际位置裁决：丢弃态中整行扣下直到行内嵌 END（END 后
    // 的正文照发，与 extraction 的 replace 语义一致）；非丢弃态遇行内嵌 START，
    // START 前的正文照发并进入丢弃态；单行完整块（START…END 同行）取块外两段。
    const startMatch = NEXT_UP_START_RE.exec(line);
    // 终止符：标准 UP-END 或裸 `[END]`，取行内先出现的（2026-11-12 真机事故）
    const endUp = NEXT_UP_END_RE.exec(line);
    const endBare = BARE_END_RE.exec(line);
    const endMatch =
      endUp && endBare ? (endBare.index < endUp.index ? endBare : endUp) : (endUp ?? endBare);
    const startIdx = startMatch ? startMatch.index : -1;
    const endIdx = endMatch ? endMatch.index : -1;
    if (inNextUpBlock) {
      if (endIdx === -1) return null;
      inNextUpBlock = false;
      const after = cleanInline(line.slice(endIdx + endMatch![0].length));
      return after.trim() ? after : null;
    }
    if (startIdx !== -1) {
      const before = cleanInline(line.slice(0, startIdx));
      if (endIdx > startIdx) {
        const after = cleanInline(line.slice(endIdx + endMatch![0].length));
        const merged = `${before}${after}`;
        return merged.trim() ? merged : null;
      }
      inNextUpBlock = true;
      return before.trim() ? before : null;
    }
    const stripped = stripUnknownProtocolTags(cleanInline(line));
    if (stripped !== line) {
      if (STRUCTURAL_MARKER_TOKEN_RE.test(line)) sawStructured = true;
      // 行内嵌标记/未知协议标签被剥离：剩余纯空白/纯装饰整行丢弃，否则发剩余文本
      const trimmed = stripped.trim();
      return trimmed && !/^[`*_~\s]+$/.test(trimmed) ? stripped : null;
    }
    if (BUBBLE_SPLIT_LINE_RE.test(line)) return null;
    if (MARKER_LINE_RE.test(line)) return null;
    return line;
  };

  const process = (text: string, isFinal: boolean): string => {
    let out = "";
    let rest = text;
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl === -1) break;
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      const judged = judgeLine(line);
      if (judged !== null) out += judged + "\n";
    }
    if (rest === "") {
      pending = "";
      return out;
    }
    if (tailCouldBecomeMarker(rest) || couldBecomeBubbleSplitLine(rest)) {
      if (!isFinal) {
        // 残段可能是半截标记/分隔符：整段扣留，等下一段 delta 补全后裁决
        pending = rest;
        return out;
      }
      // 流结束仍是半截标记/分隔符：宁可不发，也不能让协议残片透出
      pending = "";
      return out;
    }
    const judged = judgeLine(rest);
    pending = "";
    if (judged !== null) out += judged;
    return out;
  };

  return {
    feed(chunk: string): string {
      if (!chunk) return "";
      const filtered = filterBareCard(chunk, false);
      return filtered ? process(pending + filtered, false) : "";
    },
    flush(): string {
      const filtered = filterBareCard("", true);
      const out = process(pending + filtered, true);
      pending = "";
      inCardBlock = false; // 未闭合的卡片块：残缺 JSON 不可透出
      inNextUpBlock = false; // 未闭合的接续建议块同样到流尾为止
      return out;
    },
    get sawStructuredBlock(): boolean {
      return sawStructured;
    },
  };
}

/**
 * 出口纯文本化：把模型写进正文的全部展示协议内容剥成纯散文。
 * 轮面收口的兜底补漏（done seal 的「持有残段」计算）用它保证补漏文本
 * 永不携带标记/帧——与 createStreamMarkerGuard 同一册正则，不另立名单。
 * 覆盖：卡片块（含未闭合残块）、NEXT_UP 块、分泡分隔符、标记 token、独占行标记、
 * RENDER 声明变体、裸 END token。
 */
const CARD_BLOCK_STRIP_RE =
  /\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]/g;

export function stripDisplayProtocol(text: string): string {
  const original = text ?? "";
  let out = canonicalizeDisplayMarkers(original);
  out = out.replace(CARD_BLOCK_STRIP_RE, "");
  // 未闭合的卡片残块：从 START 起整段丢弃（与 guard.flush 的丢弃语义一致）
  const startIdx = out.indexOf(CARD_START_LINE);
  if (startIdx !== -1) out = out.slice(0, startIdx);
  // NEXT_UP 块：从 START 到 END / 裸 END / 文本末尾（块内建议行不透出）
  out = out.replace(
    new RegExp(
      `${NEXT_UP_START_RE.source}[\\s\\S]*?(?:${NEXT_UP_END_RE.source}|${BARE_END_RE.source}|$)`,
      "gi",
    ),
    "",
  );
  out = out
    .replace(MARKER_TOKEN_RE, "")
    .replace(NEXT_UP_MARKER_TOKEN_RE, "")
    .replace(BARE_END_GLOBAL_RE, "");
  out = stripRenderDeclarations(out, ["HINT", "AS"]);
  // 分泡分隔符：独占行整行删，行内 token 也剥掉
  out = out
    .split("\n")
    .filter((line) => !BUBBLE_SPLIT_LINE_RE.test(line))
    .join("\n")
    .replace(BUBBLE_SPLIT_TOKEN_GLOBAL_RE, "");
  out = out
    .split("\n")
    .filter((line) => !MARKER_LINE_RE.test(line))
    .join("\n");
  out = stripUnknownProtocolTags(out);
  if (out === original) return out;
  return collapseExtraBlankLinesOutsideFences(out).trim();
}