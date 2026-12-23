/**
 * 记忆中心站 · 写入准入（第一性原理闸门）
 *
 * 规则不看“像不像记忆”，看两个问题：这句话是谁说的？它是关于用户本人的，
 * 还是关于某一轮任务过程的？
 *   - 语义层（long_term）：用户本人的稳定事实/偏好/关系/承诺，是唯一允许进入
 *     Mem0/向量/FTS 长期语义投影的内容；
 *   - 时间线（timeline）：用户的一次性事件/任务过程、助手/工具发言、旧版未标角色
 *     文本，保留为短期情景，带 TTL，到期由中心站生命周期回收；
 *   - 丢弃（drop）：联想元评论、夜间演化日志、系统主题词、路由/日志固化助手行等
 *     派生噪声，从候选生成阶段就不得写入。
 *
 * 纯函数、无 IO，供 NarrativeMemoryFacade / MemoryConsolidationService / 夜间任务共用。
 */
import {
  classifyMemorySourceRole,
  resolveMemorySourceRole,
  type MemorySourceRole,
} from "../services/memory-source-role.js";

export type MemoryDestination = "semantic" | "timeline" | "drop";
export type MemoryTier = "long_term" | "timeline";

export interface MemoryAdmissionInput {
  text: string;
  source?: string;
  sourceRole?: string | null;
  highSignal?: boolean;
}

export interface MemoryAdmissionDecision {
  destination: MemoryDestination;
  tier: MemoryTier | null;
  reason: string;
  /** 时间线条目存活天数（语义层不设 TTL） */
  ttlDays?: number;
  /** ISO 过期时刻（仅 timeline） */
  expiresAt?: string;
}

/** 时间线保留期（天）：助手/工具发言与一次性事件到期由中心站统一回收 */
export const HUB_TIMELINE_TTL_DAYS = 14;
/** 助手/工具类时间线保留期（天）：更短，只做最近上下文参照 */
export const HUB_TRANSCRIPT_TTL_DAYS = 7;

/** 永久不得进入任何长期载体的派生/元来源（前缀匹配） */
const DROPPED_SOURCE_PREFIXES = [
  "write_association",
  "association",
  "evolution:observe",
  "system:knowledge_promotion",
  "memory:dream",
  "dream:",
];

/** 正文形态即噪声的派生/元评论（防止旧 source 记录再次入库） */
const DROPPED_TEXT_PATTERNS: RegExp[] = [
  /^\s*主题_[^：:]+[：:]/,
  /^\s*活跃目标[：:]/,
  /^\s*用户问[：:].*[（(]路由[：:]/,
  /^\s*\[日志固化[^\]]*[·・]\s*(?:助手|Agent|commit)\]\s*/i,
  /^\s*\[Agent\s*(?:承诺|结论)\]/i,
  /^\s*\{\s*"line"\s*:\s*"EvolutionLoop/i,
  /^\s*当前(?:查询|操作).*(?:记忆\d|重复触发|同一委派)/,
  // 2026-12-23：对话时间线模板句（「[对话时间线] 开始第一次对话」）不属于任何用户事实
  /^\s*\[?\s*对话时间线\s*\]?/,
  /开始第一次对话/,
];

/** 用户问句 / 委派包装 / 元指令（2026-12-23 准入修复）：不是关于用户本人的稳定陈述，不得进语义层 */
const USER_QUESTION_OR_DELEGATION_RE =
  /[?？]|(?:吗|呢|么)\s*$|(?:什么|哪[里儿个]?|怎么|为什么|多少|几个|几点|谁|何时|是否|能不能|可不可以)|^(?:请问|问一下|帮我|帮忙|麻烦|你能不能|可以帮|能否|请帮|查一下|搜一下|查查|搜搜)|(?:帮我|帮忙)(?:查|搜|看|写|找|做|弄|改|算|生成|整理|总结)|^(?:当前查询|用户问|这次任务|本轮任务)/;

/** 用户第一人称陈述/指令（高信号须同时满足陈述形态才进语义层，避免「好的/在吗」被抬成事实） */
const DECLARATIVE_USER_STATEMENT_RE =
  /我(?:叫|是|在|住|来自|今年|的|喜欢|不喜欢|讨厌|爱吃|爱喝|平时|通常|一般|每天|每周|习惯|过敏|忌口|养了|有|会|打算|计划|以前|老家|生日)|我家|叫我|记住|以后别|别再/;

/** 问句/委派类短时时间线保留期（天）：只做最近上下文参照 */
export const HUB_QUESTION_TTL_DAYS = 3;

/** 用户稳定事实/偏好线索（用于区分语义层与一次性事件） */
const STABLE_USER_FACT_RE =
  /(喜欢|不喜欢|讨厌|爱吃|爱吃|偏好|习惯|过敏|忌口|生日|纪念日|名字|姓名|叫我|称呼|住在|家在|老家|工作|职业|上班|公司|学校|专业|老婆|老公|孩子|女儿|儿子|爸|妈|家人|养了|宠物|猫|狗|每周|每天|通常|一般|约好|约定|答应|承诺|记住|以后|别再|不要忘)/;

export function isDroppedMemorySource(source: string | undefined): boolean {
  const s = (source ?? "").trim().toLowerCase();
  if (!s) return false;
  return DROPPED_SOURCE_PREFIXES.some((p) => s === p || s.startsWith(p));
}

export function isDroppedMemoryText(text: string): boolean {
  const t = (text ?? "").trim();
  if (!t) return true;
  return DROPPED_TEXT_PATTERNS.some((re) => re.test(t));
}

export function decideMemoryAdmission(
  input: MemoryAdmissionInput,
  now: number = Date.now(),
): MemoryAdmissionDecision {
  const text = (input.text ?? "").trim();
  if (!text) return { destination: "drop", tier: null, reason: "empty" };
  const source = (input.source ?? "").trim();

  if (isDroppedMemorySource(source)) {
    return { destination: "drop", tier: null, reason: "derived_or_meta_source" };
  }
  if (isDroppedMemoryText(text)) {
    return { destination: "drop", tier: null, reason: "noise_or_meta_text" };
  }

  // 显式非 unknown 优先；否则文本分类；再否则通道兜底（与召回白名单同一套规则）
  const explicit = classifyMemorySourceRole(text);
  const role: MemorySourceRole = resolveMemorySourceRole(
    input.sourceRole && input.sourceRole !== "unknown" ? input.sourceRole : explicit,
    text,
    source,
  );

  if (role === "assistant" || role === "tool" || role === "mixed" || role === "unknown") {
    const ttlDays = HUB_TRANSCRIPT_TTL_DAYS;
    return {
      destination: "timeline",
      tier: "timeline",
      reason: `role_${role}_timeline`,
      ttlDays,
      expiresAt: new Date(now + ttlDays * 86_400_000).toISOString(),
    };
  }

  // system 来源同样只做短期参照（主题词/系统派生），不进语义长期层
  if (role === "system") {
    const ttlDays = HUB_TIMELINE_TTL_DAYS;
    return {
      destination: "timeline",
      tier: "timeline",
      reason: "system_derived_timeline",
      ttlDays,
      expiresAt: new Date(now + ttlDays * 86_400_000).toISOString(),
    };
  }

  // role === "user"：先剔除问句/委派包装（2026-12-23 修复：这类句子从来不是事实），
  // 再按「稳定事实线索 或（高信号 且 第一人称陈述）」进语义层——highSignal 不再单独直通。
  if (USER_QUESTION_OR_DELEGATION_RE.test(text)) {
    return {
      destination: "timeline",
      tier: "timeline",
      reason: "user_question_or_delegation_timeline",
      ttlDays: HUB_QUESTION_TTL_DAYS,
      expiresAt: new Date(now + HUB_QUESTION_TTL_DAYS * 86_400_000).toISOString(),
    };
  }
  const stableFact = STABLE_USER_FACT_RE.test(text);
  const declarative = DECLARATIVE_USER_STATEMENT_RE.test(text);
  if (stableFact || (input.highSignal === true && declarative)) {
    return { destination: "semantic", tier: "long_term", reason: "user_stable_fact" };
  }
  const ttlDays = HUB_TIMELINE_TTL_DAYS;
  return {
    destination: "timeline",
    tier: "timeline",
    reason: "user_episodic_timeline",
    ttlDays,
    expiresAt: new Date(now + ttlDays * 86_400_000).toISOString(),
  };
}

/** 把准入结果转成写入 metadata 字段（供认知图/Mem0 透传，生命周期据此回收） */
export function admissionMetadata(decision: MemoryAdmissionDecision): Record<string, unknown> {
  if (decision.destination === "drop") return { hubDropped: true, hubReason: decision.reason };
  return {
    memoryTier: decision.tier,
    hubReason: decision.reason,
    ...(decision.expiresAt ? { expiresAt: decision.expiresAt } : {}),
  };
}