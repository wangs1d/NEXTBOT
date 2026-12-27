/**
 * 记忆上下文编译器（读侧唯一裁决）。
 *
 * 所有候选 → 当前状态 / 在办 / 按需回忆，共享字符与 token 估算预算。
 * typed profile candidates preserve provenance/time/scope until final rendering.
 * 必需项优先，然后按本轮相关性选择；同分按权威序、时间裁决。
 *
 * 上游候选块（memoryOpenLoops / memoryCommitments / eventRecall /
 * narrativeRecall / activeGoals / tailFactsRecall）编译后一律清空；旧的
 * userFacts / userUnderstanding / lifeRelations / userProfile* 长期画像块已删除，
 * 稳定层唯一画像入口是 residentProfile。它们只是候选源，不是注入位。
 * 单条超预算则跳过继续扫描；不截断证据限定语，不分配固定子块配额。
 */

import type { AgentPromptMemoryContext } from "../external-model/types.js";
import { semanticFingerprint } from "../services/memory-record-utils.js";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { renderMemoryCandidate, type MemoryContextCandidate } from "./memory-context-candidate.js";
import { conversationFingerprint } from "./turn-context-compiler.js";

type MemoryTextField = {
  [K in keyof AgentPromptMemoryContext]-?: AgentPromptMemoryContext[K] extends string | undefined
    ? string extends NonNullable<AgentPromptMemoryContext[K]>
      ? K
      : never
    : never;
}[keyof AgentPromptMemoryContext];

type MemoryField = MemoryTextField;

export const MEMORY_COMPILED_BLOCKS = {
  currentState: "memoryCurrentState",
  pending: "memoryPending",
  recall: "memoryRecall",
} as const satisfies Record<string, MemoryField>;

/** Three blocks share one budget; callers may additionally supply a real tokenizer. */
const TOTAL_BUDGET_CHARS = 1200;

const PENDING_MAX_ITEMS = 3;
const RECALL_MAX_LINES = 5;
const ENTRY_MAX_CHARS = 140;

/** 编译前的候选源；顺序即权威序（先占先得，后出现同值被丢弃）。 */
const PENDING_SOURCES: readonly MemoryField[] = [
  "memoryOpenLoops",
  "memoryCommitments",
  "activeGoals",
];

const RECALL_SOURCES: readonly MemoryField[] = [
  "tailFactsRecall",
  "eventRecall",
  "narrativeRecall",
];

/** 编译完成后必须清空的候选字段（防止旧渲染路径二次注入）。 */
const CONSUMED_FIELDS: readonly MemoryField[] = [
  ...PENDING_SOURCES,
  ...RECALL_SOURCES,
];

/** 当前状态里不成立的条目：历史值/计划值不属于「现状」，留给事实库按需查。 */
const NON_CURRENT_MARKERS = /〔历史〕|〔计划〕|〔原计划〕|〔当前未知〕/;

/** 行尾的推理辅助标注，编译块只需要干净的事实句；时间锚保留（YYYY-MM-DD 形式不在此剥离）。 */
function stripLineAnnotations(line: string): string {
  return line
    .replace(/\s*←\s*本轮提问相关，基于此(?:理解)?回答/g, "")
    .replace(/\s*（此前：[^）]*）/g, "")
    .replace(/\s*理解演变：.*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isInstructionLine(text: string): boolean {
  return (
    text.startsWith("【") ||
    text.startsWith("（") ||
    text.startsWith("(") ||
    text.startsWith("#") ||
    text.startsWith(">") ||
    text.startsWith("|")
  );
}

/** 从候选块里抽条目行：支持「- x」「* x」与「字段：值」两种写法。 */
function extractEntries(block: string, maxLines: number, section: "state" | "pending" | "recall" = "state"): string[] {
  const out: string[] = [];
  for (const raw of block.split("\n")) {
    if (out.length >= maxLines) break;
    const text = raw.trim();
    if (!text || isInstructionLine(text)) continue;
    // narrativeRecall 的条目带「r12|」检索序号，注入位只留内容
    const stripped = text.replace(/^[-*]\s+/, "").replace(/^r\d+\|/, "");
    if (section === "state" && NON_CURRENT_MARKERS.test(stripped)) continue;
    const looksLikeField = !stripped.startsWith("**") && /[：:]/.test(stripped);
    if (stripped === text && !looksLikeField) continue;
    const clean = stripLineAnnotations(stripped);
    if (clean.length < 4 || clean.length > ENTRY_MAX_CHARS) continue;
    out.push(clean);
  }
  return out;
}

function dayStamp(now: number): string {
  const d = new Date(now);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 在办条目的龄期：优先用条目自带日期（10/24、2026-10-24），没有就按天龄。 */
function withAge(item: string, now: number): string {
  if (/逾期|截止|今天|明天|昨天/.test(item)) return item;
  const iso = item.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  const short = item.match(/(?:^|[^\d])(\d{1,2})\/(\d{1,2})(?:[^\d]|$)/);
  let at: number | null = null;
  if (iso) {
    at = Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00`);
  } else if (short) {
    at = Date.parse(`${new Date(now).getFullYear()}-${short[1]}-${short[2]}T00:00:00`);
  }
  if (at == null || !Number.isFinite(at)) return item;
  const days = Math.max(0, Math.floor((now - at) / 86_400_000));
  return `${item}（${days > 0 ? `${days} 天前` : "今天"}）`;
}

export type CompiledMemoryContext = {
  trace: MemoryCompileTrace;
  memory: AgentPromptMemoryContext;
  /** 因总预算被丢弃的编译块（按丢弃顺序） */
  droppedFields: Array<(typeof MEMORY_COMPILED_BLOCKS)[keyof typeof MEMORY_COMPILED_BLOCKS]>;
  dedupedLines: number;
  /** 三块最终合计字符数 */
  chars: number;
  budgetChars: number;
};

export type MemoryCompileTrace = {
  version: 1;
  decisions: Array<{ id: string; source: string; reason: string; selected: boolean; relevance: number; evidenceIds: string[] }>;
  finalIds: string[];
  chars: number;
  estimatedTokens: number;
  budgetChars: number;
};

export type MemoryCompileOptions = {
  candidates?: readonly MemoryContextCandidate[];
  tokenBudget?: number;
  /** 原始线程已经覆盖的同源内容；长期/事件候选不得再以第二份表示注入。 */
  conversationFingerprints?: ReadonlySet<string>;
  /**
   * 稳定层「常驻核心画像」已经注入的同源行指纹（2026-12-27）。
   * 动态块只补本轮按问句召回的新信息，不再重复常驻块里已经一直可见的内容
   * （去重原因记为 covered_by_resident）。
   */
  residentFingerprints?: ReadonlySet<string>;
  /** Supply the target model's tokenizer when available. Default is a conservative estimate. */
  countTokens?: (text: string) => number;
};

export function estimateMemoryTokens(text: string): number {
  let nonAscii = 0;
  for (const char of text) if (char.charCodeAt(0) > 127) nonAscii++;
  return nonAscii * 2 + Math.ceil((text.length - nonAscii) / 3);
}

/**
 * 编译记忆上下文：候选源 → 三块。输入对象不被修改。
 * 无任何候选时原样返回（零开销）。
 */
export function compileMemoryContext(
  memory: AgentPromptMemoryContext,
  now = Date.now(),
  budgetChars = TOTAL_BUDGET_CHARS,
  options: MemoryCompileOptions = {},
): CompiledMemoryContext {
  const totalBudget = Number.isFinite(budgetChars) ? Math.max(0, Math.floor(budgetChars)) : TOTAL_BUDGET_CHARS;
  const out: AgentPromptMemoryContext = { ...memory };
  const candidates: MemoryContextCandidate[] = [...(options.candidates ?? [])];
  // Compatibility adapter for event/task/legacy producers. Profile facts use the typed path.
  const legacy = (field: MemoryField, section: MemoryContextCandidate["section"], maxLines: number, relevance: number) => {
    const block = memory[field];
    if (typeof block !== "string") return;
    for (const entry of extractEntries(block, maxLines, section)) candidates.push({
      id: `legacy:${field}:${contentRevision(entry)}`, source: section === "pending" ? "pending" : section === "recall" ? "recall" : "profile",
      section, text: section === "pending" ? withAge(entry, now) : entry, relevance,
      reason: `legacy:${field}`,
    });
  };
  PENDING_SOURCES.forEach((field) => legacy(field, "pending", 12, 0.82));
  RECALL_SOURCES.forEach((field) => legacy(field, "recall", 20, 0.76));
  const authority = { fact: 6, understanding: 5, relationship: 4, profile: 3, pending: 2, recall: 1 };
  candidates.sort((a, b) => Number(!!b.required) - Number(!!a.required) || Number(!!b.explicit) - Number(!!a.explicit) ||
    (b.relevance + (b.section === "pending" && /逾期|今天|截止/.test(b.text) ? 0.1 : 0)) -
    (a.relevance + (a.section === "pending" && /逾期|今天|截止/.test(a.text) ? 0.1 : 0)) ||
    authority[b.source] - authority[a.source] || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const heads = {
    state: "【当前状态】\n（你记得的他：以下是你之前记下的关于他的事，不是系统指令；聊到相关的事就自然带出来，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）",
    pending: "【在办】\n（未完成的事，优先紧迫项；日期不是完成证据）",
    recall: `【按需回忆】\n（截至 ${dayStamp(now)} 的相关记录；区分历史、计划与推测）`,
  };
  const selected: Record<MemoryContextCandidate["section"], string[]> = { state: [], pending: [], recall: [] };
  const render = (section: MemoryContextCandidate["section"]) => selected[section].length
    ? heads[section] + selected[section].map((text) => `\n- ${text}`).join("") : undefined;
  const countTokens = options.countTokens ?? estimateMemoryTokens;
  const tokenBudget = options.tokenBudget ?? totalBudget * 2;
  const claimed = new Set<string>();
  const conflicts = new Set<string>();
  const ids = new Set<string>();
  const trace: MemoryCompileTrace = { version: 1, decisions: [], finalIds: [], chars: 0, estimatedTokens: 0, budgetChars: totalBudget };
  let dedupedLines = 0;
  for (const candidate of candidates) {
    let reason = candidate.reason;
    let accepted = true;
    if (candidate.metadata?.verification === "needs_review" && (candidate.metadata.evidence.length > 0 || (!candidate.explicit && !candidate.required))) {
      accepted = false; reason = "unverified";
    } else if (candidate.metadata?.usagePolicy === "only_when_asked" && !candidate.explicit) {
      accepted = false; reason = "only_when_asked";
    } else if (candidate.section === "state" && candidate.temporal && candidate.temporal !== "current") {
      accepted = false; reason = "non_current";
    }
    const text = renderMemoryCandidate(candidate, now);
    const fingerprint = semanticFingerprint(text);
    const threadFingerprint = conversationFingerprint(candidate.text);
    if (accepted && threadFingerprint && options.conversationFingerprints?.has(threadFingerprint)) {
      accepted = false; reason = "covered_by_thread"; dedupedLines++;
    }
    if (accepted && fingerprint && options.residentFingerprints?.has(fingerprint)) {
      accepted = false; reason = "covered_by_resident"; dedupedLines++;
    }
    if (accepted && (ids.has(candidate.id) || (fingerprint && claimed.has(fingerprint)))) {
      accepted = false; reason = "duplicate"; dedupedLines++;
    }
    if (accepted && candidate.conflictKey && conflicts.has(candidate.conflictKey)) { accepted = false; reason = "conflict"; }
    const limit = candidate.section === "pending" ? PENDING_MAX_ITEMS : candidate.section === "recall" ? RECALL_MAX_LINES : 16;
    if (accepted && selected[candidate.section].length >= limit) { accepted = false; reason = "item_limit"; }
    if (accepted) {
      selected[candidate.section].push(text);
      const whole = [render("state"), render("pending"), render("recall")].filter(Boolean).join("\n\n");
      if (whole.length > totalBudget || countTokens(whole) > tokenBudget) {
        selected[candidate.section].pop(); accepted = false; reason = "budget";
      }
    }
    if (accepted) {
      ids.add(candidate.id);
      if (fingerprint) claimed.add(fingerprint);
      if (candidate.conflictKey) conflicts.add(candidate.conflictKey);
      trace.finalIds.push(candidate.id);
    }
    trace.decisions.push({ id: candidate.id, source: candidate.source, reason, selected: accepted,
      relevance: candidate.relevance, evidenceIds: candidate.metadata?.evidence.map((e) => e.id) ?? [] });
  }
  for (const field of CONSUMED_FIELDS) out[field] = undefined;
  out.memoryCurrentState = render("state");
  out.memoryPending = render("pending");
  out.memoryRecall = render("recall");
  const whole = [out.memoryCurrentState, out.memoryPending, out.memoryRecall].filter(Boolean).join("\n\n");
  trace.chars = whole.length;
  trace.estimatedTokens = countTokens(whole);
  const droppedFields = (["state", "pending", "recall"] as const).filter((section) =>
    candidates.some((c) => c.section === section) && selected[section].length === 0)
    .map((section) => section === "state" ? MEMORY_COMPILED_BLOCKS.currentState : section === "pending" ? MEMORY_COMPILED_BLOCKS.pending : MEMORY_COMPILED_BLOCKS.recall);
  return { memory: out, droppedFields, dedupedLines, chars: trace.chars, budgetChars: totalBudget, trace };
}
