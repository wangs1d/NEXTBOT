/**
 * 记忆中心站前后对比审计（真实数据，可复现）：
 * 读 server/data/human-memory.sqlite 的 active 节点快照：
 *   1. 准入模拟：按 decideMemoryAdmission 统计这些存量若从写入端收口，各自会落 semantic / timeline / drop；
 *   2. 生命周期模拟：按 planHubLifecycle(now) 统计夜间维护后 keptActive 与各类退役动作。
 * 只读，不修改原库。
 *
 * 用法：cd server && ..\node_modules\.bin\tsx.cmd scripts/audit-memory-hub.ts
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { decideMemoryAdmission } from "../src/memory-hub/admission.js";
import { planHubLifecycle, type HubLifecycleNode } from "../src/memory-hub/hub-lifecycle.js";
import {
  isRecallEligibleRole,
  normalizeMemorySourceRole,
  resolveMemorySourceRole,
} from "../src/services/memory-source-role.js";

const dbPath = process.env.MEMORY_SQLITE_PATH ?? join(process.cwd(), "data", "human-memory.sqlite");
const now = process.env.HUB_AUDIT_NOW ? Date.parse(process.env.HUB_AUDIT_NOW) : Date.now();
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("SELECT json FROM hm_nodes").all() as Array<{ json: string }>;
const activeRaw = rows
  .map((r) => {
    try {
      return JSON.parse(r.json) as Record<string, unknown>;
    } catch {
      return null;
    }
  })
  .filter((n): n is Record<string, unknown> => n !== null)
  .filter((n) => String(n.deletionStage ?? "active") === "active");

const beforeBySource: Record<string, number> = {};
const roleBefore: Record<string, number> = {};
const admission: Record<string, number> = { semantic: 0, timeline: 0, drop: 0 };
const lifecycleNodes: HubLifecycleNode[] = [];

for (const n of activeRaw) {
  const meta = (n.metadata ?? {}) as Record<string, unknown>;
  const source = String(n.source ?? "");
  beforeBySource[source] = (beforeBySource[source] ?? 0) + 1;
  const pinnedRole = normalizeMemorySourceRole(meta.sourceRole);
  const role = resolveMemorySourceRole(
    pinnedRole && pinnedRole !== "unknown" ? pinnedRole : undefined,
    String(n.summary ?? ""),
    source,
  );
  roleBefore[role] = (roleBefore[role] ?? 0) + 1;

  const decision = decideMemoryAdmission(
    { text: String(n.summary ?? ""), source, sourceRole: role, highSignal: meta.highSignal === true },
    now,
  );
  admission[decision.destination] = (admission[decision.destination] ?? 0) + 1;

  const createdAt = String(n.createdAt ?? n.timestamp ?? n.updatedAt ?? "");
  lifecycleNodes.push({
    id: String(n.id ?? ""),
    actorId: String(n.actorId ?? "?"),
    source,
    domainId: String(n.domainId ?? ""),
    summary: String(n.summary ?? ""),
    importance: Number(n.importance ?? 0.5),
    confidence: Number(n.confidence ?? 0.5),
    accessCount: Number(n.accessCount ?? 0),
    createdAt: createdAt || undefined,
    updatedAt: String(n.updatedAt ?? createdAt ?? "") || undefined,
    lastAccessedAt: String(n.lastAccessedAt ?? "") || undefined,
    deletionStage: "active",
    // 存量迁移：只按准入分层补 memoryTier；过期时间沿用节点自身创建时间（不重置 TTL）
    metadata: {
      ...meta,
      sourceRole: role,
      ...(decision.tier ? { memoryTier: decision.tier } : {}),
      ...(decision.expiresAt ? { expiresAt: new Date(Date.parse(createdAt || String(now)) + (decision.ttlDays ?? 14) * 86_400_000).toISOString() } : {}),
    },
  });
}

const plan = planHubLifecycle(lifecycleNodes, { now });
const keptIds = new Set<string>();
const retiredSet = new Set(plan.retiredIds.concat(plan.hardDeleteIds));
for (const n of lifecycleNodes) if (!retiredSet.has(n.id)) keptIds.add(n.id);
const keptRoles: Record<string, number> = {};
const keptSources: Record<string, number> = {};
const keptTier: Record<string, number> = {};
for (const n of lifecycleNodes) {
  if (!keptIds.has(n.id)) continue;
  const role = String(n.metadata?.sourceRole ?? "unknown");
  keptRoles[role] = (keptRoles[role] ?? 0) + 1;
  keptSources[n.source] = (keptSources[n.source] ?? 0) + 1;
  const tier = String(n.metadata?.memoryTier ?? "long_term");
  keptTier[tier] = (keptTier[tier] ?? 0) + 1;
}

const pct = (a: number, b: number) => `${((a / Math.max(1, b)) * 100).toFixed(1)}%`;
const fmt = (o: Record<string, number>) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}(${pct(v, Object.values(o).reduce((s, x) => s + x, 0))})`)
    .join("  ");

console.log(`db=${dbPath} now=${new Date(now).toISOString()}`);
console.log(`【优化前】active 节点=${activeRaw.length}`);
console.log(`  角色分布: ${fmt(roleBefore)}`);
console.log(`  Top来源: ${fmt(Object.fromEntries(Object.entries(beforeBySource).sort((a, b) => b[1] - a[1]).slice(0, 7)))}`);
console.log(`  可召回白名单(user|system)=${Object.entries(roleBefore).filter(([r]) => isRecallEligibleRole(r as never)).reduce((s, [, v]) => s + v, 0)}`);
console.log(`【准入模拟】若存量经过中心站准入: ${fmt(admission)}`);
console.log(`【生命周期模拟】退役动作: ${JSON.stringify(plan.stats)}`);
console.log(`  保留 active=${keptIds.size} (${pct(keptIds.size, activeRaw.length)})；tier=${fmt(keptTier)}`);
console.log(`  保留角色分布: ${fmt(keptRoles)}`);
console.log(`  保留来源: ${fmt(Object.fromEntries(Object.entries(keptSources).sort((a, b) => b[1] - a[1]).slice(0, 7)))}`);
const removedNoise = plan.stats.retire_banned + plan.stats.expire_timeline + plan.stats.supersede + plan.stats.archive_duplicate + plan.stats.archive_quota + plan.stats.hard_delete;
console.log(`  本次退役/清理合计=${removedNoise} 条（${pct(removedNoise, activeRaw.length)}）`);
db.close();