/**
 * 画像元问题（profile introspection）候选层（2026-12-31）。
 *
 * "你对我的了解 / 你觉得我是个什么样的人"是概览型查询：用户不是在问某个具体
 * 事实，而是要求 Agent 把对用户的全部认知摆出来。top-k 相关性检索对这类
 * query 天然失效——抽象元 query 与任何单条事实（"住在哪里""不吃香菜"）的
 * BM25/向量相似度都低，隐式召回 gate（implicit 0.5）之后全军 below_threshold，
 * 最终注入 0 行，Agent 只能拿短上下文含糊敷衍（实测复现，见
 * scripts/eval-profile-introspection.mts）。
 *
 * 正确做法与 ChatGPT memory（get_user_memory）/ Letta（core memory 直读）一致：
 * 概览查询不走检索，直接读画像全量投影视图（queryProfileView tag=all）。
 *
 * 判定是确定性的交互模式匹配（不是语义猜测）：用户明确要求"摆出你对他的认知"
 * 是一种固定交互形态，与 recall-cue 的确定性线索同性质。命中即视为用户显式
 * 画像请求（explicit），敏感类（health/finance）仍不进概览——隐私纪律优先，
 * 用户直提敏感词才可见（sensitiveMemoryAllowed 在编译侧与工具侧各有一道）。
 */

import type { MemoryContextCandidate } from "./memory-context-candidate.js";
import { sensitiveMemoryAllowed } from "./memory-needs.js";
import { queryProfileView } from "../memory-primary/profile-view.js";
import type { MemoryPrimaryService } from "../memory-primary/service.js";

const PROFILE_INTROSPECTION_RE =
  /(你(对|对于)?我(?:的|)?(?:了解|认识|印象|记忆|资料|画像|情况|评价|看法)|你(?:了解|懂|知道|记得)(?:我|关于我)|你对我了解|我(?:在|于)?你(?:心里|眼里|眼中)|说说(?:你觉)?得?我|我是个什么样的人|你觉得我(?:是)?(?:个)?(?:怎么样|什么样)|介绍一下我|说说我这个人|what do you know about me|how well do you know me)/i;

export function isProfileIntrospectionQuery(text: string): boolean {
  const q = (text ?? "").replace(/\s+/g, " ").trim();
  return q.length >= 4 && PROFILE_INTROSPECTION_RE.test(q);
}

/** 画像元问题 → 全量画像事实候选（state/recall 分段由 temporal 决定；零检索）。 */
export function collectProfileIntrospectionCandidates(
  primary: MemoryPrimaryService,
  actorId: string,
  query: string,
): MemoryContextCandidate[] {
  if (!primary || !isProfileIntrospectionQuery(query)) return [];
  const { facts } = queryProfileView(primary, actorId);
  return facts
    .filter((f) => f.temporal !== "past" && !f.sensitive)
    // 敏感字段双保险：f.sensitive 只按 finance/health tag 判，过敏史等健康词表
    // 字段可能漏网——概览注入前再过一次 sensitiveMemoryAllowed（用户原话直提才可见）。
    .filter((f) => sensitiveMemoryAllowed(f.tag, `${f.predicate} ${f.value}`, query))
    .map((f) => ({
      id: f.id,
      source: "fact" as const,
      section: (f.temporal === "current" ? "state" : "recall") as "state" | "recall",
      text: `${f.predicate}：${f.value}`,
      field: f.predicate,
      ...(f.temporal === "current"
        ? {}
        : { temporal: f.temporal as "past" | "upcoming" }),
      confidence: f.confidence,
      relevance: 0.96,
      reason: "profile_introspection",
      explicit: true,
      updatedAt: f.updatedAt,
    }));
}
