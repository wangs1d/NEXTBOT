/**
 * 回复信封（reply blocks）—— A 阶段协议层。
 *
 * 把 finalText 里的 [AGENT_RESULT_CARD_START/END] 标记**在服务端**确定性拆成
 * 结构化块序列，随 chat.assistant_done 的可选 `blocks` 字段下发：
 *
 *   blocks: [
 *     { type: "text", text: "好的，耳机已下单，预计周六送达。" },
 *     { type: "card", card: { title, items, footer, cardType, actions, ... } },
 *     { type: "media", groupTitle, sideA, sideB, cards: [ 媒体卡同构 ] },
 *     { type: "text", text: "需要调整吗？" }
 *   ]
 *
 * 设计要点：
 *   - **text 仍是唯一事实源**：blocks 是标记文本的确定性派生视图（同一份内容
 *     两种编码），不做双写、不会分叉。旧客户端忽略 blocks、照旧解析文本标记；
 *     新客户端优先 blocks，文本标记成为惰性备份——解析漂移与标记泄漏双消除。
 *   - **媒体块统一编入（v2，2026-09-18）**：blocks 原先只承载 text/card，照片走
 *     独立的 renderBlocks/mediaCards 字段——同一回复两套互不知情的版式视图，
 *     客户端按优先级取其一，必然丢另一份的内容（「带卡回复照片消失」的根源）。
 *     现在 media 块按既有交错锚定编入 blocks，一条序列承载全部版式语义。
 *     兼容性：v1 客户端对未知块类型静默跳过，其表现与升级前一致（带卡回复本就
 *     丢照片），无回归；renderBlocks/mediaCards 字段照常下发，供旧客户端与
 *     历史消息（blocks 不落盘）回退。
 *   - **降级判定**（返回 null → 不下发 blocks，前端走既有文本解析）：
 *     · 纯文本（无卡片标记且无媒体）——无增益，省字节；
 *     · 含 v1 未支持的标记（RENDER_AS / DATA_BRIEF / VIDEO / CHAT_MEDIA /
 *       CONTENT_SUMMARY_V2）——这些形态前端文本解析已正确工作，宁可不下发
 *       也不半拆；
 *     · 任一卡片 JSON 解析失败——整体降级，不 partially 下发。
 *   - 历史消息无需迁移：blocks 可从已存的 text 重新派生，客户端对历史消息
 *     走既有文本解析路径。
 *
 * 前端消费：message.replyBlocks（见 message_body_renderer.dart 的 blocks 分支）。
 */

import type { MediaCardItem, RenderBlock } from "./tool-result-processor.js";
import { stripRenderDeclarations } from "../utils/render-declaration.js";
import { canonicalizeDisplayMarkers, stripUnknownProtocolTags } from "../utils/protocol-markers.js";
import { collapseExtraBlankLinesOutsideFences } from "../utils/text.js";
import { stripBubbleSplitMarkers } from "../agent/delivery-form.js";

/** 文本块：一段普通正文（内联 markdown，前端按既有正文样式渲染） */
export interface ReplyTextBlock {
  type: "text";
  text: string;
}

/** 卡片块：card 即 AgentResultFormatter 的 AgentResultPayload（前端直接建卡） */
export interface ReplyCardBlock {
  type: "card";
  card: Record<string, unknown>;
}

/**
 * 媒体块（v2）：与 renderBlocks 的 media 块同构——一组照片/视频及其分组元数据。
 * groupTitle/sideA/sideB 缺省表示无维度的小簇照片（前端走轻量内联行渲染）。
 */
export interface ReplyMediaBlock {
  type: "media";
  groupTitle?: string;
  sideA?: string;
  sideB?: string;
  cards: MediaCardItem[];
}


export type ReplyBlock = ReplyTextBlock | ReplyCardBlock | ReplyMediaBlock;

const CARD_START = "[AGENT_RESULT_CARD_START]";
const CARD_END = "[AGENT_RESULT_CARD_END]";

/** v1 信封不支持的标记：命中任一 → 整体降级为文本解析 */
const UNSUPPORTED_MARKERS = [
  "[RENDER_AS:",
  "[DATA_BRIEF_START]",
  "[VIDEO_MEDIA_START]",
  "[CHAT_MEDIA_START]",
  "[CONTENT_SUMMARY_V2_START]",
  "[IMAGE_RESULT_START]",
];

/**
 * 剥模型输出的 [RENDER_HINT:xxx] 声明（根源收口，2026-09-17）。
 *
 * RENDER_HINT 是「模型→服务器」的展示形态信号：服务器在 processAssistantText
 * 消费它做渲染路由后，它就不该再存在于任何下发文本里——客户端没有它的
 * 消费者，残留只会被当字面文本漏到用户屏幕（历史教训：任务面/HTTP 重答等
 * 不走 processAssistantText 的路径曾经漏出）。渲染令牌（RENDER_AS 等）由
 * 服务器权威注入，此处不动。
 */
export function stripRenderHintDeclarations(text: string): string {
  // 统一走 utils/render-declaration（只剥 HINT，权威 RENDER_AS 不经此函数）
  return stripRenderDeclarations(text ?? "", ["HINT"]);
}

/**
 * 卡片版式归一化：总览卡置首、行程卡置尾、正文居中（2026-09-17 用户需求）。
 * 同时作为回复文本的出口收口之一：先剥 RENDER_HINT 声明，再重排卡片。
 *
 * 回复含卡片时的版式固定为：
 *   [模型总览卡（Day 概览/要点等，首位）] → [正文散文（原顺序）] → [travel_itinerary 行程卡（尾部）] → [travel_brief 简报卡]
 *
 * 行为：
 *   - 剥全部 [RENDER_HINT:xxx] 声明（独占行整行删、行内就地剥）；
 *   - 非行程卡稳定提到最前（首位总览卡），散文按原顺序居中，
 *     行程卡稳定放在最后（尾部独立规划卡）；
 *   - 卡块 JSON 解析失败或标记残缺时不重组（原样返回声明剥离后的文本，
 *     交由既有降级路径）；
 *   - 无卡片块时仅返回声明剥离后的文本（零额外开销）。
 */
export function normalizeReplyCardLayout(text: string): string {
  const source = stripRenderHintDeclarations(canonicalizeDisplayMarkers(text ?? ""));
  if (!source.includes(CARD_START)) return source;

  const proseSegments: string[] = [];
  const genericCards: string[] = [];
  const reminderCards: string[] = [];
  const travelCards: string[] = [];
  const hotelSelectCards: string[] = [];
  const briefCards: string[] = [];
  let cursor = 0;
  while (true) {
    const start = source.indexOf(CARD_START, cursor);
    if (start === -1) break;
    const end = source.indexOf(CARD_END, start + CARD_START.length);
    if (end === -1) return source; // 残缺标记：不重组

    const before = source.slice(cursor, start).trim();
    if (before) proseSegments.push(before);
    const rawBlock = source.slice(start, end + CARD_END.length);
    const rawJson = source.slice(start + CARD_START.length, end).trim();
    let card: unknown;
    try {
      card = JSON.parse(rawJson);
    } catch {
      return source; // JSON 不可解析：不重组
    }
    if (!card || typeof card !== "object" || Array.isArray(card)) return source;
    if ((card as Record<string, unknown>).cardType === "travel_itinerary") {
      travelCards.push(rawBlock);
    } else if ((card as Record<string, unknown>).cardType === "travel_hotel_select") {
      // 住宿选择卡紧跟行程卡（用户定稿顺序：行程 → 选酒店），
      // 落到 genericCards 会被提到正文前，变成先出卡再说话。
      hotelSelectCards.push(rawBlock);
    } else if ((card as Record<string, unknown>).cardType === "reminder_confirm") {
      // 提醒确认卡是「对话说完之后的凭据」（2026-11-07 定稿）：走 genericCards
      // 会被提到正文前，变成先出卡再说话，与参考图和用户拍板相反。
      reminderCards.push(rawBlock);
    } else if ((card as Record<string, unknown>).cardKind === "travel_brief") {
      // 简报卡跟行程卡同区（尾部）：它说的就是这张行程，提到正文前会读不通
      briefCards.push(rawBlock);
    } else {
      genericCards.push(rawBlock);
    }
    cursor = end + CARD_END.length;
  }
  const tail = source.slice(cursor).trim();
  if (tail) proseSegments.push(tail);
  if (genericCards.length + reminderCards.length + travelCards.length + hotelSelectCards.length + briefCards.length === 0) {
    return source;
  }

  return [
    ...genericCards,
    ...proseSegments,
    ...reminderCards,
    ...travelCards,
    ...hotelSelectCards,
    ...briefCards,
  ]
    .join("\n\n")
    .trim();
}

/**
 * 把带卡片标记的回复文本拆成结构化块序列（v2 统一序列）。
 * 返回 null 表示本轮不下发 blocks（前端回退文本解析），见文件头降级判定。
 *
 * @param finalText 归一化后的回复正文（卡片标记嵌在文本里）
 * @param mediaSegments 可选；同一 finalText 构建出的「文字+媒体」交错序列
 *   （即 renderBlocks，其 text 段里仍嵌着卡片标记）。传入时以它为基底：
 *   media 段原样编入，text 段再析出卡片——一条序列同时承载 文字/卡片/照片
 *   的版式语义，客户端不再需要跨字段拼接（「带卡回复照片消失」的根治）。
 *   缺省时退化为 v1 纯 text/card 拆分（无媒体回复，行为不变）。
 */
export function buildReplyBlocks(
  finalText: string,
  mediaSegments?: RenderBlock[],
): ReplyBlock[] | null {
  const text = canonicalizeDisplayMarkers(finalText ?? "");

  // v2：媒体在场 → 以交错序列为基底层析卡片标记
  if (mediaSegments && mediaSegments.length > 0) {
    const blocks: ReplyBlock[] = [];
    for (const seg of mediaSegments) {
      if (seg.type === "media") {
        blocks.push({
          type: "media",
          ...(seg.groupTitle ? { groupTitle: seg.groupTitle } : {}),
          ...(seg.sideA ? { sideA: seg.sideA } : {}),
          ...(seg.sideB ? { sideB: seg.sideB } : {}),
          cards: seg.cards,
        });
        continue;
      }
      // text 段：扫卡片标记；残缺标记/坏 JSON → 整体降级（与 v1 同口径）
      const scanned = scanCardSegments(canonicalizeDisplayMarkers(seg.text));
      if (scanned === null) return null;
      blocks.push(...scanned);
    }
    return blocks.length > 0 ? blocks : null;
  }

  // v1：无媒体的纯 text/card 拆分
  if (!text.includes(CARD_START)) return null;
  const blocks = scanCardSegments(text);
  return blocks && blocks.length > 0 ? blocks : null;
}

/**
 * 把一段文本按卡片标记切成 text/card 块序列。
 * 含 v1 未支持的标记（RENDER_AS/DATA_BRIEF/…）或卡片 JSON 不可解析时返回
 * null——调用方整体降级，绝不 partially 下发。
 */
function scanCardSegments(text: string): ReplyBlock[] | null {
  if (UNSUPPORTED_MARKERS.some((m) => text.includes(m))) return null;

  const blocks: ReplyBlock[] = [];
  let cursor = 0;
  while (true) {
    const start = text.indexOf(CARD_START, cursor);
    if (start === -1) break;
    const end = text.indexOf(CARD_END, start + CARD_START.length);
    if (end === -1) return null; // 残缺标记 → 整体降级

    const before = text.slice(cursor, start).trim();
    if (before) blocks.push({ type: "text", text: before });

    const rawJson = text.slice(start + CARD_START.length, end).trim();
    let card: unknown;
    try {
      card = JSON.parse(rawJson);
    } catch {
      return null; // 卡片 JSON 不可解析 → 整体降级，不 partially 下发
    }
    if (!card || typeof card !== "object" || Array.isArray(card)) return null;
    blocks.push({ type: "card", card: card as Record<string, unknown> });

    cursor = end + CARD_END.length;
  }

  const tail = text.slice(cursor).trim();
  if (tail) blocks.push({ type: "text", text: tail });

  return blocks;
}

/**
 * 从 finalText 提取「接下来你可以」接续建议块（NEXT_UP 协议，见
 * render-protocol-prompt.ts 第三节），并把标记块从正文剥离。
 *
 * done 载荷以 followups 字段独立下发、不落历史文本（时机性内容：对话推进后
 * 旧建议即失效，落历史反成噪音）；纯文本渠道拿到的正文也已无此块。
 *
 * 规则：块内逐行一条，剥掉行首列表符；1-3 条、每条 >40 字丢弃；无配对 END
 * 时按同样规则打捞 START 之后的内容（宁可给建议也不让原始标记漏进正文）。
 */
/**
 * NEXT_UP 标记容错（2026-10-24 / 2026-11-02 真机实证）：
 * - 模型会把 `[NEXT_UP_START]` 写成 `[NEXT_UPSTART]`（漏下划线）；
 * - 也会自造前缀写成 `[NOEXTUP_END]`（真机截图：错标被当成第三条建议渲染）；
 * - 中文模型偶尔用全角括号 `【NEXT_UP_START】`。
 * 因此不再枚举字面写法，统一按「方括号 token 内同时含 UP 与 START/END」识别，
 * 括号半角/全角、下划线/空格一律可缺省。
 */
const NEXT_UP_START_RE = /[\[【][^\]】\n]*UP[^\]】\n]*START[^\]】\n]*[\]】]/i;
const NEXT_UP_END_RE = /[\[【][^\]】\n]*UP[^\]】\n]*END[^\]】\n]*[\]】]/i;
const NEXT_UP_TOKEN_RE = /[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】]/i;
const NEXT_UP_TOKEN_GLOBAL_RE = /[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】]/gi;
const NEXT_UP_BLOCK_GLOBAL_RE =
  /[\[【][^\]】\n]*UP[^\]】\n]*START[^\]】\n]*[\]】][\s\S]*?(?:[\[【][^\]】\n]*UP[^\]】\n]*END[^\]】\n]*[\]】]|[【\[](?!AGENT_RESULT_CARD_|IMAGE_RESULT_|DATA_BRIEF_|VIDEO_MEDIA_|CHAT_MEDIA_|CONTENT_SUMMARY_V2_|RENDER_)[A-Z0-9_\- ]*END[A-Z0-9_\- ]*[】\]]|$)/gi;
/**
 * 裸 END token（2026-11-12 真机事故）：模型会把 NEXT_UP 块的结束标记简写成
 * `[END]`（token 不含 UP → 旧 NEXT_UP_END_RE 不认 → 整块走「无 END」分支，
 * `[END]` 行不含 UP 也不被建议过滤器排除 → 被当成一条建议渲染成胶囊）。
 * 终止符/过滤器都加裸 token 分支；只认全大写内容，避免误伤 [Weekend]/[append]；
 * 并排除结构化卡/媒体标记（AGENT_RESULT_CARD_END 等也全大写含 END，但由各自的
 * 块剥离机制处理，裸规则绝不能碰——否则卡片块剥残只剩裸 JSON）。
 */
const BARE_END_EXCLUDE_LOOKAHEAD =
  "(?![\\]】]|AGENT_RESULT_CARD_|IMAGE_RESULT_|DATA_BRIEF_|VIDEO_MEDIA_|CHAT_MEDIA_|CONTENT_SUMMARY_V2_|RENDER_)";
const BARE_END_TOKEN_RE = new RegExp(
  `[【\\[]${BARE_END_EXCLUDE_LOOKAHEAD}[A-Z0-9_\\- ]*END[A-Z0-9_\\- ]*[】\\]]`,
);
const BARE_END_TOKEN_GLOBAL_RE = new RegExp(
  `[【\\[]${BARE_END_EXCLUDE_LOOKAHEAD}[A-Z0-9_\\- ]*END[A-Z0-9_\\- ]*[】\\]]`,
  "g",
);
/** 整行只有裸协议 token（[END]/[START]/[STOP]/[FIN]）：永远不该被捞成建议条目
 *  （[1]/[NOTE] 等不含这些词的 token 不受影响；结构化标记同上排除）。 */
const BARE_PROTOCOL_TOKEN_LINE_RE = new RegExp(
  `^[ \\t]*[【\\[]${BARE_END_EXCLUDE_LOOKAHEAD}[A-Z0-9_\\- ]*(?:END|START|STOP|FIN)[A-Z0-9_\\- ]*[】\\]][ \\t]*$`,
);
/** 整行只有 NEXT_UP 协议 token：永远不该被捞成建议条目（不误删 [1]/[NOTE] 等正文）。 */
const PROTOCOL_TOKEN_LINE_RE =
  /^[ \t]*[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】][ \t]*$/i;

/** 剥掉正文里的孤立/错写协议 token 与纯 token 行（含 END 后残留的尾巴）。 */
function stripProtocolTokenLines(text: string): string {
  const lines = text.split("\n");
  const kept = lines.filter(
    (line) =>
      !PROTOCOL_TOKEN_LINE_RE.test(line) && !BARE_PROTOCOL_TOKEN_LINE_RE.test(line),
  );
  const linesChanged = kept.length !== lines.length;
  const joined = kept.join("\n");
  const withoutTokens = joined
    .replace(NEXT_UP_TOKEN_GLOBAL_RE, "")
    .replace(BARE_END_TOKEN_GLOBAL_RE, "");
  if (!linesChanged && withoutTokens === joined) return text;
  return collapseExtraBlankLinesOutsideFences(withoutTokens).trim();
}

/**
 * 块外复读兜底（2026-09-22）：模型偶尔会把建议在正文里再写一遍——跟在正文
 * 句号后、无标记、常无分隔拼接。只剥正文**末尾**与建议条目（或其无分隔拼接）
 * 完全一致的行，正文与 chips 不出现双份；正文中间的普通句子不受影响。
 */
function stripTrailingFollowupEcho(text: string, followups: string[]): string {
  const lines = text.split("\n");
  const echoes = new Set(followups);
  echoes.add(followups.join(""));
  let dropped = false;
  while (lines.length > 0) {
    const raw = lines[lines.length - 1].trim();
    if (!raw) {
      lines.pop();
      continue;
    }
    const item = raw.replace(/^[-*•\d.、\s]+/, "").trim();
    if (echoes.has(item)) {
      lines.pop();
      dropped = true;
      continue;
    }
    break;
  }
  // 建议簇上方若还挂着协议标题行（「接下来你可以：」），一并剥掉
  if (dropped && lines.length > 0) {
    const label = lines[lines.length - 1].replace(/^[-*•\d.、\s]+/, "").trim();
    if (label === "接下来你可以" || label === "接下来你可以：" || label === "接下来你可以:") {
      lines.pop();
    }
  }
  return lines.join("\n");
}

/** 裸 JSON 接续建议（模型漏写 [NEXT_UP_START]/[END]、直接吐 {"next_up":[…]}`） */
function extractJsonNextUp(
  text: string,
): { text: string; followups: string[] } | null {
  const re = /\{\s*"(?:next_up|nextUp|followups|suggestions)"\s*:\s*\[([\s\S]*?)\]\s*\}/i;
  const m = re.exec(text);
  if (!m) return null;
  const after = text.slice(m.index + m[0].length).trim();
  if (after) return null; // 只认挂在末尾的建议块
  try {
    const raw: unknown = JSON.parse(`[${m[1] ?? ""}]`);
    if (!Array.isArray(raw)) return null;
    const followups = raw
      .filter((x): x is string => typeof x === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 40)
      .slice(0, 3);
    if (followups.length === 0) return null;
    const remaining = text.slice(0, m.index).trim();
    return { text: remaining, followups };
  } catch {
    return null;
  }
}

export function extractNextUpSuggestions(
  text: string,
): { text: string; followups: string[] } {
  // 跨模型变体归一（全角/小写/隔写）后统一走原有识别
  text = canonicalizeDisplayMarkers(text ?? "");
  if (!text) {
    return { text, followups: <string[]>[] };
  }
  const start = NEXT_UP_START_RE.exec(text);
  if (!start) {
    // 无 START：先兜底裸 JSON 建议块，再清理错写/孤立的 END（`[NOEXTUP_END]` 曾原样透出）。
    const jsonNext = extractJsonNextUp(text);
    if (jsonNext) return jsonNext;
    return { text: stripProtocolTokenLines(text), followups: <string[]>[] };
  }
  const startIndex = start.index;
  const tail = text.slice(startIndex + start[0].length);
  // 块终止符：标准 UP-END token 或裸 `[END]`，取两者中先出现的
  // （模型实测会把 [NEXT_UP_END] 简写成 [END]，2026-11-12 真机事故）。
  const endUp = NEXT_UP_END_RE.exec(tail);
  const endBare = BARE_END_TOKEN_RE.exec(tail);
  const end =
    endUp && endBare ? (endBare.index < endUp.index ? endBare : endUp) : (endUp ?? endBare);
  // 配对 END 时保留 END 之后的正文（与流式 guard 的语义一致）；残缺块则截到流尾。
  const rawBlock = end ? tail.slice(0, end.index) : tail;
  let out: string;
  if (end) {
    const before = text.slice(0, startIndex).replace(/[ \t]+$/, "");
    const after = tail.slice(end.index + end[0].length).replace(/^[ \t]+/, "");
    // 块通常独占一行：两侧都带换行时并成一个，避免正文出现空行。
    out =
      before.endsWith("\n") && after.startsWith("\n")
        ? before + after.slice(1)
        : before + after;
  } else {
    out = text.slice(0, startIndex);
  }
  // 错写的 END（如 `[NOEXTUP_END]`）曾被切行后当成第 3 条建议：纯 token 行与
  // 含协议 token 的行一律排除，只保留真正的用户口吻任务句。裸 `[END]`（2026-11-12
  // 真机事故）同样排除：行内嵌的裸 token 剥掉、整行只剩裸 token 的丢弃。
  const followups = rawBlock
    .split("\n")
    .map((line) =>
      line
        .replace(/^[-*•\d.、\s]+/, "")
        .replace(BARE_END_TOKEN_GLOBAL_RE, "")
        .trim(),
    )
    .filter(
      (line) =>
        line.length > 0 &&
        line.length <= 40 &&
        !PROTOCOL_TOKEN_LINE_RE.test(line) &&
        !BARE_PROTOCOL_TOKEN_LINE_RE.test(line) &&
        !NEXT_UP_TOKEN_RE.test(line),
    )
    .slice(0, 3);
  out = stripProtocolTokenLines(out);
  if (followups.length > 0) {
    out = stripTrailingFollowupEcho(out, followups);
  }
  return {
    text: collapseExtraBlankLinesOutsideFences(out).trim(),
    followups,
  };
}

/**
 * 纯文本渠道编码器（能力协商的 plain 端）。
 *
 * 根因修正：此前微信桥等纯文本渠道走"整条链路 plainTextMode 禁卡"，与富文本
 * 渠道是两套处理逻辑（chat-turn-runner 双重处理）。现在统一为一条富管线出卡，
 * 纯文本渠道在出口处降级序列化：
 *   - [RENDER_HINT:xxx] / [RENDER_AS:xxx] 标记行 → 剥掉；
 *   - [AGENT_RESULT_CARD_START]{json}[END] → 还原为「标题 + 条目 + 脚注」纯文本；
 *   - [IMAGE_RESULT_START]{json}[END] → 还原为「· 描述」逐行文本（照片 URL 不透出）；
 *   - DATA_BRIEF / VIDEO / CHAT_MEDIA / CONTENT_SUMMARY 块 → 尽量取可读字段，
 *     解析失败整块丢弃（绝不透出原始 JSON）。
 */
export function stripMarkersToPlainText(text: string): string {
  let out = canonicalizeDisplayMarkers(text ?? "");

  // 1. 卡片块 → 可读纯文本
  const cardRe =
    /\[AGENT_RESULT_CARD_START\]([\s\S]*?)\[AGENT_RESULT_CARD_END\]/g;
  out = out.replace(cardRe, (_m, rawJson: string) => cardToPlainText(String(rawJson)));

  // 1.5 识图照片卡 → 只留每张的描述行（URL 对纯文本端无意义）
  const photoRe = /\[IMAGE_RESULT_START\]([\s\S]*?)\[IMAGE_RESULT_END\]/g;
  out = out.replace(photoRe, (_m, rawJson: string) => {
    try {
      const parsed = JSON.parse(String(rawJson).trim()) as { items?: unknown };
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      const lines: string[] = [];
      for (const it of items) {
        const cap = it && typeof it === "object" ? (it as Record<string, unknown>).caption : "";
        if (typeof cap === "string" && cap.trim()) lines.push(`· ${cap.trim()}`);
      }
      return lines.join("\n");
    } catch {
      return "";
    }
  });

  // 2. 其他 JSON 块（data_brief/video/summary/chat_media）→ 可读字段或丢弃
  const blockRe = /\[(?:DATA_BRIEF_START|VIDEO_MEDIA_START|CHAT_MEDIA_START|CONTENT_SUMMARY_V2_START)\]([\s\S]*?)\[(?:DATA_BRIEF_END|VIDEO_MEDIA_END|CHAT_MEDIA_END|CONTENT_SUMMARY_V2_END)\]/g;
  out = out.replace(blockRe, (_m, rawJson: string) => blockToPlainText(String(rawJson)));

  // 2.5 接续建议块 → 纯文本渠道直接丢弃（点不了，透出反成噪音）
  out = out.replace(NEXT_UP_BLOCK_GLOBAL_RE, "");

  // 3. 形态声明剥离（统一口径：整行/行内、规范形/写歪变体） + 残留孤立结构标记
  out = stripRenderDeclarations(out, ["HINT", "AS"]);
  out = out.replace(
    /\[(?:AGENT_RESULT_CARD_START|AGENT_RESULT_CARD_END|DATA_BRIEF_START|DATA_BRIEF_END|VIDEO_MEDIA_START|VIDEO_MEDIA_END|CHAT_MEDIA_START|CHAT_MEDIA_END|CONTENT_SUMMARY_V2_START|CONTENT_SUMMARY_V2_END|IMAGE_RESULT_START|IMAGE_RESULT_END)\]/g,
    "",
  );
  out = out.replace(NEXT_UP_TOKEN_GLOBAL_RE, "");
  out = stripBubbleSplitMarkers(out);

  return collapseExtraBlankLinesOutsideFences(out).trim();
}

/** 卡片 JSON → 「标题 / 条目 / 脚注」纯文本；解析失败返回空串（整块丢弃） */
function cardToPlainText(rawJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const obj = parsed as Record<string, unknown>;
  const lines: string[] = [];
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  if (title) lines.push(title);
  if (Array.isArray(obj.items)) {
    for (const it of obj.items) {
      if (typeof it === "string" && it.trim()) {
        lines.push(`· ${it.trim()}`);
        continue;
      }
      if (!it || typeof it !== "object") continue;
      const text = (it as Record<string, unknown>).text;
      if (typeof text === "string" && text.trim()) lines.push(`· ${text.trim()}`);
    }
  }
  const footer = typeof obj.footer === "string" ? obj.footer.trim() : "";
  if (footer) lines.push(footer);
  return lines.join("\n");
}

/** 其他结构化块 → 尽量取 title/text/notes 可读字段；解析失败丢弃 */
function blockToPlainText(rawJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["title", "summary", "content", "text"] as const) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) parts.push(v.trim());
  }
  if (Array.isArray(obj.notes)) {
    for (const n of obj.notes) {
      if (typeof n === "string" && n.trim()) parts.push(n.trim());
    }
  }
  return parts.join("\n");
}

/**
 * 非聊天直出出口的确定性收口（2026-09-28）。
 *
 * 简报润色、主动外呼话术等绕过聊天管线（processAssistantText / stream guard）
 * 的 LLM 出口，必须在出口处自带协议标记剥离——不能只靠「ephemeralTurn 不注入
 * 协议」的单点防御（2026-09-24 晨报 [RENDER_HINT:brief] 泄漏教训）；主动外呼
 * 更是 ephemeralTurn:false、协议有注入，输出此前零剥离。
 *
 * 剥离内容（与聊天面同口径）：
 *  - [RENDER_HINT:xxx] / [RENDER_AS:xxx] 声明；
 *  - [NEXT_UP_*] 建议块（含残缺块；直出通道没有 chips 载体，剥掉不转建议）；
 *  - [AGENT_RESULT_CARD_*] / [IMAGE_RESULT_*] / [DATA_BRIEF_*] / [VIDEO_MEDIA_*] /
 *    [CHAT_MEDIA_*] / [CONTENT_SUMMARY_V2_*] 结构化块整块丢弃（直出通道没有
 *    渲染者，残 JSON 只会漏到用户屏幕）。
 */
export function stripProtocolMarkersForDirectOut(text: string): string {
  let out = stripRenderDeclarations(canonicalizeDisplayMarkers(text ?? ""), ["HINT", "AS"]);
  out = extractNextUpSuggestions(out).text;
  for (const name of [
    "AGENT_RESULT_CARD",
    "AGENT_DIGEST",
    "IMAGE_RESULT",
    "DATA_BRIEF",
    "VIDEO_MEDIA",
    "CHAT_MEDIA",
    "CONTENT_SUMMARY_V2",
  ] as const) {
    out = out
      .replace(new RegExp(`\\[${name}_START\\][\\s\\S]*?\\[${name}_END\\]`, "g"), "")
      .replace(new RegExp(`\\[${name}_(?:START|END)\\]`, "g"), "");
  }
  out = stripBubbleSplitMarkers(out);
  out = stripUnknownProtocolTags(out);
  return collapseExtraBlankLinesOutsideFences(out).trim();
}
