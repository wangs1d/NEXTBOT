/**
 * 记忆中心站 · 节点生命周期状态机（确定性、零 LLM）
 *
 * 状态：active → soft_deleted（retired）→ hard_deleted
 *   - soft_deleted 节点不再参与召回（humanLike 过滤 stage !== active 的仅在部分路径；故同时写 metadata.retired）
 *   - hard_deleted 从图存储中物理移除，并给出 retiredIds 供 FTS/向量投影同步删除
 *
 * 夜间固定四步（顺序即优先级）：
 *   1. 噪声来源/角色清理：派生联想、演化日志、system 主题、assistant/tool 时间线过期
 *   2. 时间线 TTL 过期
 *   3. 同事实冲突覆盖（supersededBy）与语义指纹去重
 *   4. 每账号语义层配额淘汰（按重要性 + 新近度 + 被召回次数打分）
 * 已 soft_deleted 超过 purgeAfterDays 的节点 → hard_deleted。
 */
import { isRecallEligibleRole, resolveMemorySourceRole, type MemorySourceRole } from "../services/memory-source-role.js";
import { isDroppedMemorySource, isDroppedMemoryText } from "./admission.js";

export interface HubLifecycleNode {
  id: string;
  actorId: string;
  source: string;
  domainId?: string;
  summary: string;
  importance?: number;
  confidence?: number;
  accessCount?: number;
  createdAt?: string;
  updatedAt?: string;
  lastAccessedAt?: string;
  deletionStage?: string;
  metadata?: Record<string, unknown>;
}

export type HubLifecycleActionType =
  | "retire_banned"
  | "expire_timeline"
  | "supersede"
  | "archive_duplicate"
  | "archive_quota"
  | "hard_delete";

export interface HubLifecycleAction {
  nodeId: string;
  actorId: string;
  type: HubLifecycleActionType;
  reason: string;
  supersededBy?: string;
}

export interface HubLifecycleOptions {
  now?: number;
  /** 每账号语义层（long_term、user/system）上限 */
  maxSemanticPerActor?: number;
  /** soft_deleted 后多少天物理删除 */
  purgeAfterDays?: number;
}

export interface HubLifecyclePlan {
  actions: HubLifecycleAction[];
  stats: Record<HubLifecycleActionType | "keptActive", number>;
  retiredIds: string[];
  hardDeleteIds: string[];
}

const DEFAULTS = {
  maxSemanticPerActor: 600,
  purgeAfterDays: 7,
};

function stableSummaryKey(text: string): string {
  return text
    .replace(/^\[日志固化[^\]]*\]\s*/g, "")
    .replace(/[，。！？,.!?；;：:、\s"'“”‘’（）()【】\[\]《》<>-]/g, "")
    .toLowerCase()
    .slice(0, 80);
}

function recencyScore(node: HubLifecycleNode, now: number): number {
  const ts = Date.parse(String(node.lastAccessedAt || node.updatedAt || node.createdAt || ""));
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, (now - ts) / 86_400_000);
  return Math.exp(-ageDays / 30);
}

export function scoreHubNode(node: HubLifecycleNode, now: number): number {
  const importance = Number.isFinite(Number(node.importance)) ? Number(node.importance) : 0.5;
  const confidence = Number.isFinite(Number(node.confidence)) ? Number(node.confidence) : 0.5;
  const access = Math.min(5, Math.max(0, Number(node.accessCount ?? 0))) / 5;
  return importance * 0.45 + recencyScore(node, now) * 0.25 + access * 0.2 + confidence * 0.1;
}

function nodeRole(node: HubLifecycleNode): MemorySourceRole {
  const metaRole = node.metadata?.sourceRole;
  return resolveMemorySourceRole(
    typeof metaRole === "string" && metaRole !== "unknown" ? metaRole : undefined,
    node.summary,
    node.source,
  );
}

function isTimelineNode(node: HubLifecycleNode): boolean {
  return node.metadata?.memoryTier === "timeline";
}

function isPinned(node: HubLifecycleNode): boolean {
  return node.metadata?.pinned === true;
}

export function planHubLifecycle(
  nodes: HubLifecycleNode[],
  opts: HubLifecycleOptions = {},
): HubLifecyclePlan {
  const now = opts.now ?? Date.now();
  const maxSemanticPerActor = opts.maxSemanticPerActor ?? DEFAULTS.maxSemanticPerActor;
  const purgeAfterDays = opts.purgeAfterDays ?? DEFAULTS.purgeAfterDays;
  const nowIso = new Date(now).toISOString();

  const actions: HubLifecycleAction[] = [];
  const stats: HubLifecyclePlan["stats"] = {
    retire_banned: 0,
    expire_timeline: 0,
    supersede: 0,
    archive_duplicate: 0,
    archive_quota: 0,
    hard_delete: 0,
    keptActive: 0,
  };
  const retired = new Map<string, HubLifecycleAction>();
  const retire = (action: HubLifecycleAction) => {
    if (retired.has(action.nodeId)) return;
    retired.set(action.nodeId, action);
    actions.push(action);
    stats[action.type] += 1;
  };

  // 0) soft_deleted 到期物理删除：按退役原因分层保留（2026-12-23 修复）——
  //    supersede 历史保留 365 天（可回溯「以前住哪/换过什么」），重复归档 120 天，
  //    配额淘汰 45 天，其余（时间线过期/噪声）走 purgeAfterDays（默认 7 天）。
  const purgeTtlDaysFor = (node: HubLifecycleNode): number => {
    const reason = String(node.metadata?.retiredReason ?? "");
    if (/^same_fact_field/.test(reason)) return 365;
    if (reason === "duplicate_summary") return 120;
    if (/^actor_semantic_quota/.test(reason)) return 45;
    return purgeAfterDays;
  };
  for (const node of nodes) {
    if (node.deletionStage === "hard_deleted") continue;
    if (node.deletionStage === "soft_deleted") {
      const retiredAt = Date.parse(String(node.metadata?.retiredAt ?? node.lastAccessedAt ?? ""));
      if (Number.isFinite(retiredAt) && now - retiredAt >= purgeTtlDaysFor(node) * 86_400_000) {
        const action: HubLifecycleAction = {
          nodeId: node.id,
          actorId: node.actorId,
          type: "hard_delete",
          reason: "soft_deleted_purge_ttl",
        };
        actions.push(action);
        stats.hard_delete += 1;
      }
    }
  }

  const active = nodes.filter(
    (n) => (n.deletionStage ?? "active") === "active" && !retired.has(n.id),
  );

  // 1) 噪声来源/正文清理；不可召回角色（assistant/tool/mixed/unknown）不再一步退役：
  //    2026-12-23 修复——它们按短期时间线 TTL 到期（助手/工具 7 天、其余 14 天），
  //    否则与「时间线带 TTL 由生命周期回收」自相矛盾；只有派生/元噪声直接退役。
  const eligible: HubLifecycleNode[] = [];
  for (const node of active) {
    if (isPinned(node)) {
      eligible.push(node);
      continue;
    }
    if (isDroppedMemorySource(node.source) || isDroppedMemoryText(node.summary)) {
      retire({ nodeId: node.id, actorId: node.actorId, type: "retire_banned", reason: "noise_or_meta_source" });
      continue;
    }
    eligible.push(node);
  }

  /** 时间线 TTL 截止时刻：优先 metadata.expiresAt；缺省按创建时间起算（助手/工具 7 天，其余 14 天） */
  const timelineDeadline = (node: HubLifecycleNode, role: MemorySourceRole): number => {
    const expiresAt = Date.parse(String(node.metadata?.expiresAt ?? ""));
    if (Number.isFinite(expiresAt)) return expiresAt;
    const created = Date.parse(String(node.createdAt ?? node.updatedAt ?? ""));
    if (!Number.isFinite(created)) return NaN;
    const days = role === "assistant" || role === "tool" || role === "mixed" ? 7 : 14;
    return created + days * 86_400_000;
  };

  // 2) 时间线 TTL 过期（含 role 不可召回的短期发言：到期 expire_timeline）
  const live: HubLifecycleNode[] = [];
  for (const node of eligible) {
    if (isPinned(node)) {
      live.push(node);
      continue;
    }
    const role = nodeRole(node);
    if (!isRecallEligibleRole(role) || isTimelineNode(node)) {
      const deadline = timelineDeadline(node, role);
      if (Number.isFinite(deadline) && deadline <= now) {
        retire({ nodeId: node.id, actorId: node.actorId, type: "expire_timeline", reason: "timeline_ttl" });
        continue;
      }
      // 不可召回角色永不参与语义层去重/配额/覆盖，只作为未过期时间线保留
      live.push(node);
      continue;
    }
    live.push(node);
  }

  // 语义层候选：仅 user/system 且非时间线节点（时间线不参与 supersede/去重/配额）
  const semanticLive = live.filter((n) => isRecallEligibleRole(nodeRole(n)) && !isTimelineNode(n));

  // 3a) 同事实冲突覆盖：按单个字段分组（factFields 可含多个字段，2026-12-23 修复：
  //     旧实现按整串分组，多字段节点永远凑不进同一组导致 supersede=0）。
  //     一个节点只有在它涉及的每个字段上都不是最新者时才被 supersede。
  const factFieldsOf = (node: HubLifecycleNode): string[] =>
    String(node.metadata?.factFields ?? "")
      .split(/[,，|;；\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  const fieldGroups = new Map<string, HubLifecycleNode[]>();
  for (const node of semanticLive) {
    for (const field of factFieldsOf(node)) {
      const key = `${node.actorId}|${field}`;
      const arr = fieldGroups.get(key) ?? [];
      arr.push(node);
      fieldGroups.set(key, arr);
    }
  }
  const superseded = new Set<string>();
  const winnerOf = new Map<string, string>();
  const loserOf = new Map<string, string>();
  for (const group of fieldGroups.values()) {
    if (group.length === 0) continue;
    const sorted = [...group].sort((a, b) => {
      const at = Date.parse(String(b.updatedAt ?? b.createdAt ?? "")) || 0;
      const bt = Date.parse(String(a.updatedAt ?? a.createdAt ?? "")) || 0;
      return at - bt || scoreHubNode(b, now) - scoreHubNode(a, now);
    });
    const winner = sorted[0]!;
    // 即使某字段只有这一个节点，它也是该字段的「最新者」，不得因别的字段被整条 supersede
    winnerOf.set(winner.id, winner.id);
    if (group.length < 2) continue;
    for (const loser of sorted.slice(1)) {
      if (isPinned(loser)) continue;
      loserOf.set(loser.id, winner.id);
    }
  }
  for (const [loserId, winnerId] of loserOf) {
    // 只要该节点在任一其它字段上仍是最新（或置顶），就不整条 supersede
    if (winnerOf.has(loserId)) continue;
    const loser = semanticLive.find((n) => n.id === loserId);
    if (!loser) continue;
    superseded.add(loserId);
    retire({
      nodeId: loserId,
      actorId: loser.actorId,
      type: "supersede",
      reason: "same_fact_field_newer_wins",
      supersededBy: winnerId,
    });
  }

  // 3b) 语义指纹/规范化去重（保留分数更高者）——只对非时间线语义节点
  const deduped: HubLifecycleNode[] = [];
  const byKey = new Map<string, HubLifecycleNode>();
  for (const node of semanticLive) {
    if (superseded.has(node.id)) continue;
    const key = `${node.actorId}|${stableSummaryKey(node.summary)}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, node);
      deduped.push(node);
      continue;
    }
    const prevScore = scoreHubNode(prev, now);
    const nextScore = scoreHubNode(node, now);
    const [keep, drop] = nextScore > prevScore ? [node, prev] : [prev, node];
    if (!isPinned(drop)) {
      byKey.set(key, keep);
      const idx = deduped.findIndex((n) => n.id === drop.id);
      if (idx >= 0) deduped.splice(idx, 1, keep);
      retire({
        nodeId: drop.id,
        actorId: drop.actorId,
        type: "archive_duplicate",
        reason: "duplicate_summary",
        supersededBy: keep.id,
      });
    }
  }

  // 4) 每账号语义配额
  const byActor = new Map<string, HubLifecycleNode[]>();
  for (const node of deduped) {
    if (isTimelineNode(node)) continue;
    const arr = byActor.get(node.actorId) ?? [];
    arr.push(node);
    byActor.set(node.actorId, arr);
  }
  const keptActive: HubLifecycleNode[] = [];
  const keptById = new Set<string>();
  for (const [actorId, arr] of byActor) {
    const sorted = [...arr].sort((a, b) => scoreHubNode(b, now) - scoreHubNode(a, now));
    // 置顶节点不占淘汰名额
    const pinned = sorted.filter((n) => isPinned(n));
    const normal = sorted.filter((n) => !isPinned(n));
    const quota = Math.max(0, maxSemanticPerActor - pinned.length);
    for (const n of pinned.concat(normal.slice(0, quota))) {
      keptById.add(n.id);
      keptActive.push(n);
    }
    for (const overflow of normal.slice(quota)) {
      retire({
        nodeId: overflow.id,
        actorId,
        type: "archive_quota",
        reason: `actor_semantic_quota_${maxSemanticPerActor}`,
      });
    }
  }
  // 时间线未过期的保留（含 assistant/tool 短期发言）；语义节点已在配额环节处理
  for (const node of live) {
    if (superseded.has(node.id)) continue;
    const isSemantic = isRecallEligibleRole(nodeRole(node)) && !isTimelineNode(node);
    if (isSemantic) continue;
    keptById.add(node.id);
    keptActive.push(node);
  }
  stats.keptActive = keptById.size;

  return {
    actions,
    stats,
    retiredIds: actions.filter((a) => a.type !== "hard_delete").map((a) => a.nodeId),
    hardDeleteIds: actions.filter((a) => a.type === "hard_delete").map((a) => a.nodeId),
  };
}

/** 应用计划到节点集合（返回被修改节点数、计划本身） */
export function applyHubLifecyclePlan(
  nodes: Record<string, HubLifecycleNode>,
  plan: HubLifecyclePlan,
  now: number = Date.now(),
): { mutated: number; nowIso: string } {
  const nowIso = new Date(now).toISOString();
  let mutated = 0;
  for (const action of plan.actions) {
    const node = nodes[action.nodeId];
    if (!node) continue;
    if (action.type === "hard_delete") {
      delete nodes[action.nodeId];
      mutated += 1;
      continue;
    }
    node.deletionStage = "soft_deleted";
    node.metadata = {
      ...(node.metadata ?? {}),
      retiredAt: nowIso,
      retiredReason: action.reason,
      ...(action.supersededBy ? { supersededBy: action.supersededBy, supersededAt: nowIso } : {}),
    };
    mutated += 1;
  }
  return { mutated, nowIso };
}