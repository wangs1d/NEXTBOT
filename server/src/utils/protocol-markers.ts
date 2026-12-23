/**
 * 展示协议标记的「跨模型容错」单点事实源（2026-12-22）。
 *
 * 内测阶段模型以 BYOK（用户自接 API）方式接入，不同厂商/不同参数规模的中文模型
 * 对同一份协议提示词会写出不同变体：
 *   - 全角括号/冒号：`【RENDER_HINT：chat】`、`【AGENT_RESULT_CARD_START】`
 *   - 大小写漂移：`[render_hint:chat]`、`[agent_result_card_start]`
 *   - 隔写/连字符：`[RENDER-HINT:chat]`、`[NEXT UP START]`、`[NEXTUP_START]`
 *   - markdown 包装：`**[RENDER_HINT:chat]**`、``` `<<<SPLIT>>>` ```
 * 各下游（流式 guard / 分段器 / 信封 / 落库 / 记忆卫生）原本各自写死规范形字面量，
 * 换模型就会漏一种变体 → 协议标记或卡片 JSON 原样透到用户屏幕。
 *
 * 本模块只做「把已知协议 token 的写法归一成规范形」这一件事：
 *   - 正文文字一律不动（只有命中的协议 token 被改写）；
 *   - 规范形与原实现逐字节一致，老路径零行为变化；
 *   - 归一后交给原有正则消费，不在各处再抄一份变体表。
 */

/** 结构化产出标记家族（START/END 成对出现，块内是 JSON 或建议文本）。 */
const DISPLAY_FAMILY_SOURCE =
  "(AGENT[\\s_-]*RESULT[\\s_-]*CARD|AGENT[\\s_-]*DIGEST|DATA[\\s_-]*BRIEF|VIDEO[\\s_-]*MEDIA|CONTENT[\\s_-]*SUMMARY(?:[\\s_-]*V2)?|CHAT[\\s_-]*MEDIA|IMAGE[\\s_-]*RESULT|NEXT[\\s_-]*UP|NEXTUP)";

/** `[NEXT_UP_START]` / `【next_up_end】` / `[AGENT RESULT CARD START]` … */
const DISPLAY_MARKER_VARIANT_SOURCE = `[\\[【]\\s*${DISPLAY_FAMILY_SOURCE}\\s*[_-]?\\s*(START|END)\\s*[\\]】]`;

const DISPLAY_MARKER_VARIANT_RE = new RegExp(DISPLAY_MARKER_VARIANT_SOURCE, "gi");

function canonicalFamily(raw: string): string {
  const key = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (key.startsWith("AGENTRESULTCARD")) return "AGENT_RESULT_CARD";
  if (key.startsWith("AGENTDIGEST")) return "AGENT_DIGEST";
  if (key.startsWith("DATABRIEF")) return "DATA_BRIEF";
  if (key.startsWith("VIDEOMEDIA")) return "VIDEO_MEDIA";
  if (key.startsWith("CONTENTSUMMARY")) return "CONTENT_SUMMARY_V2";
  if (key.startsWith("CHATMEDIA")) return "CHAT_MEDIA";
  if (key.startsWith("IMAGERESULT")) return "IMAGE_RESULT";
  if (key.startsWith("NEXTUP")) return "NEXT_UP";
  return key;
}

/**
 * 把展示类协议标记的任意常见写法归一成规范形：
 *   `[AGENT_RESULT_CARD_START]` / `[NEXT_UP_END]` / `[DATA_BRIEF_START]` …
 * 非协议正文完全不动。
 */
export function canonicalizeDisplayMarkers(text: string): string {
  if (!text || !/[\[【]/.test(text)) return text ?? "";
  return text.replace(
    DISPLAY_MARKER_VARIANT_RE,
    (_raw, family: string, edge: string) => `[${canonicalFamily(family)}_${edge.toUpperCase()}]`,
  );
}

/**
 * 该方括号内名称是否为「展示协议标记」而非工具调用。
 * 工具调用解析器（方括号 kv/JSON / 流式守卫）必须放行这些名字——它们由
 * stream-marker-guard / reply-envelope 消费，不是要执行的工具。
 */
export function isDisplayProtocolMarkerName(name: string): boolean {
  if (!name) return false;
  const key = name.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^(?:AGENTRESULTCARD|AGENTDIGEST|DATABRIEF|VIDEOMEDIA|CONTENTSUMMARY|CHATMEDIA|IMAGERESULT|NEXTUP)(?:START|END)$/.test(
    key,
  );
}

/** 规范形结构化标记 token（全局替换用，每次返回新实例避免 lastIndex 串扰）。 */
export function displayMarkerTokenGlobalRe(): RegExp {
  return new RegExp(
    "\\[(?:AGENT_RESULT_CARD_(?:START|END)|AGENT_DIGEST_(?:START|END)|DATA_BRIEF_(?:START|END)|VIDEO_MEDIA_(?:START|END)|CONTENT_SUMMARY_V2_(?:START|END)|CHAT_MEDIA_(?:START|END)|IMAGE_RESULT_(?:START|END)|NEXT_UP_(?:START|END))\\]",
    "g",
  );
}

/* ------------------------------------------------------------------ *
 * 模型自造协议标签的统一兜底（2026-12-22 [REMEDY] 泄漏事故根修）
 * ------------------------------------------------------------------ *
 * 前一轮把「已知协议标记的跨模型变体」收进了 protocol-markers，但模型在
 * 记忆/历史里看到 [RENDER_HINT:chat] 这类方括号大写标签后，会在没有对应
 * 真协议的场景（如定日程提醒轮）自造新标签：[REMEDY] 定了，明天零点提醒你睡觉。
 * 白名单永远追不上模型自造词，所以这里按「形态」统一兜底：
 *   - 行首（可带 markdown 装饰）的 ASCII 大写/小写单词式方括号标签；
 *   - 不是已知展示协议家族、不是常见正文标签（[warning]/[FAQ] 等）；
 *   - 不是 markdown 链接标签、后面不是 ASCII 字母数字。
 * 只剥标签本体（含随后的冒号/空白），正文逐字保留；整行只剩标签则整行丢弃。
 */
const BODY_BRACKET_TAG_ALLOWLIST = new Set([
  "WARNING", "WARN", "NOTE", "NOTICE", "TIP", "TIPS", "INFO", "FAQ", "TODO", "FIXME",
  "IMPORTANT", "CAUTION", "EXAMPLE", "QUOTE", "SOURCE", "REF", "REFERENCE", "APPENDIX",
  "URL", "URI", "API", "SDK", "CLI", "GUI", "JSON", "XML", "HTML", "CSS", "SQL", "UUID",
  "HTTP", "HTTPS", "PDF", "PNG", "JPG", "JPEG", "GIF", "WEBP", "MP3", "MP4", "HDR", "RGB",
  "RGBA", "CPU", "GPU", "RAM", "SSD", "USB", "APP", "ID", "OK", "NO", "YES", "README",
  "LICENSE", "CHORUS", "VERSE", "INTRO", "OUTRO", "BRIDGE", "AI", "ML", "LLM", "USD",
  "CNY", "RMB", "CEO", "CTO", "GDP", "CPI", "FPS", "LOD", "PBR", "SSS", "GI", "UE", "GLB",
  "GLTF", "FBX", "USDZ", "YAML", "TOML", "TS", "JS", "TSX", "RAG", "TTS", "ASR", "OCR",
]);

/**
 * 是否为「模型自造的协议/控制标签名」。
 * 混写大小写（如 [Weekend]）与中文/数字标签（[1]/[附录A]）一律放过，避免误伤正文。
 */
export function isUnknownProtocolTagName(name: string, opts?: { inline?: boolean }): boolean {
  const trimmed = (name ?? "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]{1,31}$/.test(trimmed)) return false;
  // 带数字的技术版本词（[UE5]/[V2]/[PBR2]）放过；带下划线/连字符的数字协议词（[REMIND_1]）仍当协议标签
  if (/\d/.test(trimmed) && !/[_-]/.test(trimmed) && /^[A-Za-z]{1,3}\d+$/.test(trimmed)) return false;
  // 行内兜底只认纯字母/下划线词，避免误杀 [UE5]/[V2] 这类技术版本号
  if (opts?.inline && !/^[A-Za-z][A-Za-z_]{2,31}$/.test(trimmed)) return false;
  if (trimmed !== trimmed.toUpperCase() && trimmed !== trimmed.toLowerCase()) return false;
  const key = trimmed.toUpperCase();
  // 全大写形态需要至少两个字母；单字母 [A]、[X] 多半是正文编号
  if (key.replace(/[^A-Z]/g, "").length < 2) return false;
  if (isDisplayProtocolMarkerName(trimmed)) return false;
  if (BODY_BRACKET_TAG_ALLOWLIST.has(key)) return false;
  // 已知形态声明由 render-declaration 消费；裸 END 由 NEXT_UP 剥离器消费
  if (key === "END" || key.startsWith("RENDER")) return false;
  return true;
}

/** 行首协议标签：可带 markdown 粗斜体/行内代码装饰与括号内冒号载荷（[REMEDY: {...}]），
 *  剥到标签后的冒号/空白为止；合法 [RENDER_HINT/AS] 先由专门规则跳过保留。 */
const LEADING_PROTOCOL_TAG_RE =
  /^([ \t]*(?:[*_`~]{1,3}[ \t]*)?)[\[【]([A-Za-z][A-Za-z0-9_-]{1,31})(?:[ \t]*[:：][^\]】\n]{0,200})?[\]】](?:[ \t]*[*_`~]{1,3})?(?:[ \t]*[:：])?[ \t]*/;

/** 行首的合法形态声明（保留，由 render-declaration 专门消费；剥完它继续看后面的自造标签）。 */
const LEADING_RENDER_DECL_RE =
  /^[ \t]*(?:[*_`~]{1,3}[ \t]*)?[\[【]\s*RENDER[\s_-]*(?:HINT|AS)\s*(?:[\]】]\s*[:：]|[:：]\s*)[A-Za-z_]+[ \t]*[\]】]?[ \t]*/i;

/** 行内自造协议标签：前面是空白/冒号/括号分隔，后面是空白/CJK/标点/行尾（不是 markdown 链接）。 */
const INLINE_PROTOCOL_TAG_RE =
  /([ \t:：(（|｜])[\[【]([A-Za-z][A-Za-z_]{2,31})[\]】](?=[ \t\r\n,，。.!！?？:：、]|$|[\u4e00-\u9fff])/g;

/**
 * 剥离行首模型自造协议标签（如 `[REMEDY] 定了…` → `定了…`），并兜底清除行内孤立的
 * 大写/小写方括号协议标签（如 `Agent: [REMEDY] 定了…`、cleanup 后的 carryForward）。
 * 正文中间的普通方括号引用、markdown 链接、白名单正文标签不动。返回剥离后的文本
 * （对齐现有 strip 类函数，不再额外 trim）。
 */
export function stripUnknownProtocolTags(text: string): string {
  const input = text ?? "";
  if (!input || !/[\[【]/.test(input)) return input;
  let changed = false;
  const kept: string[] = [];
  for (const originalLine of input.split("\n")) {
    let line = originalLine;
    let preservedPrefix = "";
    let lineChanged = false;
    for (let guard = 0; guard < 6; guard += 1) {
      const knownRender = LEADING_RENDER_DECL_RE.exec(line);
      if (knownRender) {
        preservedPrefix += knownRender[0];
        line = line.slice(knownRender[0].length);
        continue;
      }
      const m = LEADING_PROTOCOL_TAG_RE.exec(line);
      if (!m) break;
      const after = line.slice(m[0].length);
      // markdown 链接 [LABEL](url) 或紧跟 ASCII 字母数字的普通内容不当协议标签
      if (after.startsWith("(") || /^[A-Za-z0-9_]/.test(after)) break;
      if (!isUnknownProtocolTagName(m[2] ?? "")) break;
      changed = true;
      lineChanged = true;
      line = after;
      if (!line.trim()) break;
    }
    let merged = lineChanged ? preservedPrefix + line : originalLine;
    // 行内兜底（只对纯字母协议词；白名单/技术版本号不动）
    const inlineNext = merged.replace(INLINE_PROTOCOL_TAG_RE, (full, lead: string, name: string) => {
      if (!isUnknownProtocolTagName(name, { inline: true })) return full;
      changed = true;
      lineChanged = true;
      return lead;
    });
    merged = inlineNext;
    if (lineChanged) {
      if (!merged.trim() && originalLine.trim()) continue;
      kept.push(merged);
    } else {
      kept.push(originalLine);
    }
  }
  return changed ? kept.join("\n") : input;
}

/**
 * 流式尾部是否可能是「还没写完的自造协议标签」：
 * 行首出现未闭合 `[`/`【`，后面目前只有 ASCII 字母数字/下划线/连字符/空格。
 * 命中时流式 guard 应扣住残段等闭合后再裁决，避免 `[REMEDY` 先流到气泡里。
 */
export function couldBecomeProtocolTagTail(text: string): boolean {
  if (!text || !/[\[【]/.test(text)) return false;
  const idx = Math.max(text.lastIndexOf("["), text.lastIndexOf("【"));
  if (idx < 0) return false;
  const lineStart = text.lastIndexOf("\n", idx - 1) + 1;
  const prefix = text.slice(lineStart, idx);
  if (!/^[ \t]*(?:[*_`~]{1,3}[ \t]*)?$/.test(prefix)) return false;
  const tail = text.slice(idx + 1);
  if (tail.length > 40) return false;
  if (/[\]】\n]/.test(tail)) return false;
  return /^[A-Za-z0-9_\- ]*$/.test(tail);
}