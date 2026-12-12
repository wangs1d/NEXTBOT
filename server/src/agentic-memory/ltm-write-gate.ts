/**
 * 长期记忆写入门（记忆架构 v3.1：纯清洗）
 *
 * 设计定调（2026-12-13 根修）：**门只做「清洗」，不做任何语义裁决**。
 * 准入判断权收归模型层——对话衍生候选由统一写入者（回声过滤 → LLM 裁决 →
 * supersession）承担，模型工具写入由模型显式调用承担。门不再是裁决点。
 *
 * v3.0 的教训（哥帅吗毒丸事故）：门里叠了一组硬规则黑名单（任务态/一次性
 * 提醒/协议残留/机器回声/逐字对话 + 长度底线），而下游每个存储又各私设
 * 门槛（认知图 length<6）。两层硬规则在边界区间互相打架——「哥帅吗？」
 * 被门放行却被图退回，bridge 把退回判成硬失败，生命周期账本每分钟重放、
 * 永不收敛。硬规则的本质缺陷：无法穷举边界、彼此冲突时无人仲裁。判断权
 * 应交还模型自身。
 *
 * 清洗职责（保留）：内部决策标记剥离、行首时间标签/方括号标记剥离、
 * 角色前缀剥离、空白折叠。清洗后为空才拒绝——那不是裁决，是没内容可存。
 */

/** 门裁决结果 */
export interface LtmGateVerdict {
  /** false = 清洗后无有效内容 */
  admit: boolean;
  /** 拒绝/放行的简短原因（诊断日志用） */
  reason: string;
  /** 清洗后的文本（标记剥离 + 空白折叠）；拒绝时为空串 */
  cleaned: string;
}

/** 内部决策标记：可剥离（剥离后若内容仍有效则放行清洗版） */
const INTERNAL_MARKER_RE =
  /\[(?:fast-path|decay|reject|remember|commitment_or_todo|temporary_context|small_talk|topic:[^\]]*)\]/g;

/**
 * 行首时间标签（仅清洗，不再据此拒绝）：`[11:15]` / `[2026-10-21T02:08:12.663Z]` /
 * `[2026/10/08 周四 22:07]` / `[10-21 11:15]`。
 */
const LEADING_TIME_LABEL_RE =
  /^\s*\[\s*(?:\d{1,2}[:：]\d{2}(?:[:：]\d{2})?|\d{4}[-/]\d{1,2}[-/]\d{1,2}[^\]]{0,16}|\d{1,2}[-/]\d{1,2}\s+\d{1,2}[:：]\d{2})\s*\]\s*/;

/**
 * 通用行首方括号标记（仅清洗）：`[客户端同步]` / `[topic:x]` 等。
 */
const LEADING_BRACKET_TOKEN_RE = /^\s*\[[^\]]{1,20}\]\s*/;

/** 逐字对话行前缀（仅清洗）：剥离 "用户: xxx" / "Agent: xxx" 的角色前缀 */
const VERBATIM_DIALOG_RE = /^\s*(?:用户|user|assistant|助手|Agent|AI|U|A)\s*[:：]\s*/i;

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stripDialogDecorations(text: string): string {
  let t = text;
  for (let i = 0; i < 4; i++) {
    const next = t.replace(LEADING_BRACKET_TOKEN_RE, "");
    if (next === t) break;
    t = next;
  }
  return t.trim();
}

/**
 * 长期记忆写入门主入口：清洗唯一，裁决归模型。
 * @param raw 候选文本（一行或一段）
 * @param _source 来源标签（调用方保留用于诊断定位；门主逻辑不依赖来源）
 */
export function gateLtmWrite(raw: string, _source = ""): LtmGateVerdict {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return { admit: false, reason: "empty", cleaned: "" };
  }

  // 第一步：剥离内部决策标记（KV 行自带 [fast-path][decay][topic:xxx] 等前缀）
  const stripped = normalizeWhitespace(trimmed.replace(INTERNAL_MARKER_RE, " "));
  const body0 = stripped || normalizeWhitespace(trimmed);
  if (!body0) {
    return { admit: false, reason: "marker_only", cleaned: "" };
  }

  // 第二步：剥行首时间标签与方括号装饰，再剥角色前缀（只清洗，不据此拒绝）
  const hadTimeLabel = LEADING_TIME_LABEL_RE.test(body0);
  const body = hadTimeLabel ? normalizeWhitespace(body0.replace(LEADING_TIME_LABEL_RE, "")) : body0;
  const decorated = stripDialogDecorations(body);
  const cleaned = decorated.replace(VERBATIM_DIALOG_RE, "").trim() || decorated;
  if (!cleaned) {
    return { admit: false, reason: "decorations_only", cleaned: "" };
  }

  return { admit: true, reason: "ok", cleaned };
}

/** 批量便捷判断：文本是否允许进长期记忆（不取清洗版时用） */
export function isLtmAdmitted(raw: string, _source = ""): boolean {
  return gateLtmWrite(raw, _source).admit;
}
