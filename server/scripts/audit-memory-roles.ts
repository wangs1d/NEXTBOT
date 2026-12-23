/**
 * 记忆角色分布审计（优化前后对比用）：
 * 读 server/data/human-memory.sqlite 的节点快照，统计 active 节点的
 * metadata.sourceRole 分布，并按新的 resolveMemorySourceRole 规则模拟迁移结果。
 *
 * 用法：cd server && ..\node_modules\.bin\tsx.cmd scripts/audit-memory-roles.ts
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  isRecallEligibleRole,
  normalizeMemorySourceRole,
  resolveMemorySourceRole,
} from "../src/services/memory-source-role.js";

const dbPath = process.env.MEMORY_SQLITE_PATH ?? join(process.cwd(), "data", "human-memory.sqlite");
const db = new DatabaseSync(dbPath, { readOnly: true });
const tables = db
  .prepare(`SELECT name FROM sqlite_master WHERE type='table'`)
  .all() as Array<{ name: string }>;
const nodeTable = tables.find((t) => /node/i.test(t.name));
if (!nodeTable) {
  console.log("未找到节点表:", tables.map((t) => t.name).join(", "));
  process.exit(0);
}
const cols = (db.prepare(`PRAGMA table_info(${nodeTable.name})`).all() as Array<{ name: string }>).map(
  (c) => c.name,
);
const rows = db.prepare(`SELECT * FROM ${nodeTable.name}`).all() as Array<Record<string, unknown>>;

const before: Record<string, number> = {};
const after: Record<string, number> = {};
let active = 0;
let eligibleBefore = 0;
let eligibleAfter = 0;
for (const row of rows) {
  let node: Record<string, unknown> = row;
  if (typeof row.json === "string") {
    try {
      node = JSON.parse(row.json) as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  const stage = String(node.deletionStage ?? row.deletionStage ?? "active");
  if (stage !== "active") continue;
  active += 1;
  const meta = (node.metadata ?? {}) as Record<string, unknown>;
  const rawRole = normalizeMemorySourceRole(meta.sourceRole) ?? "unknown";
  before[rawRole] = (before[rawRole] ?? 0) + 1;
  if (isRecallEligibleRole(rawRole)) eligibleBefore += 1;

  const resolved =
    meta.derived === true
      ? "system"
      : resolveMemorySourceRole(
          rawRole === "unknown" ? undefined : rawRole,
          String(node.summary ?? ""),
          String(node.source ?? ""),
        );
  after[resolved] = (after[resolved] ?? 0) + 1;
  if (isRecallEligibleRole(resolved)) eligibleAfter += 1;
}

const pct = (n: number, d: number) => (d === 0 ? "0.0%" : `${((n / d) * 100).toFixed(1)}%`);
const fmt = (dist: Record<string, number>) =>
  Object.entries(dist)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}(${pct(v, active)})`)
    .join("  ");

console.log(`db=${dbPath} table=${nodeTable.name} cols=${cols.join(",")}`);
console.log(`active 节点=${active}`);
console.log(`优化前: ${fmt(before)}`);
console.log(`  可召回白名单(user|system)=${eligibleBefore}(${pct(eligibleBefore, active)})`);
console.log(`迁移后: ${fmt(after)}`);
console.log(`  可召回白名单(user|system)=${eligibleAfter}(${pct(eligibleAfter, active)})`);
db.close();