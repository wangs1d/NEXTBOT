/**
 * 服务器侧召回质量闸门（2026-12-31）。
 *
 * 在 ECS 上运行（deploy-ecs.ps1 部署终验后自动调用；也可手动执行）：
 *   cd /opt/nextbot/server && node scripts/eval-recall-quality.server.mjs
 *
 * 与本地词法基准（eval-recall-quality.mts）互补：这里跑**真实账号的真实记忆库**
 * （只读副本）+ 生产默认语义向量路（AGENT_EMBEDDING_* / 远端 bge-m3）——本地
 * 离线测不了的「生日→6月18」词面失配正是靠这一层把关。
 *
 * 用例自适应数据：只断言账号里真实存在的事实（缺哪类就跳过哪类），
 * 不种夹具、不写库。退出码：recall@1 低于阈值或负例串台 → 1（部署失败）。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadServerEnv } from "../dist/config/load-server-env.js";
import Database from "better-sqlite3";
import { createMemoryPrimaryService, resolvePrimaryMemoryDbPath } from "../dist/memory-primary/index.js";
import { unifiedRecall } from "../dist/agent/unified-recall.js";
import { collectProfileIntrospectionCandidates } from "../dist/agent/profile-introspection.js";

loadServerEnv();

const MIN_RECALL1 = Number(
  process.argv.includes("--min-recall1") ? process.argv[process.argv.indexOf("--min-recall1") + 1] : 0.75,
);

// ── 真实主库 → 只读副本（评测绝不写线上库） ──
const sourcePath = resolvePrimaryMemoryDbPath();
const src = new Database(sourcePath, { readonly: true });
const tmpDir = mkdtempSync(join(tmpdir(), "nb-recall-gate-"));
const tmpDb = join(tmpDir, "memory-copy.sqlite3");
await src.backup(tmpDb);
src.close();
// 不传 embed 覆盖 → 生产默认 embedTexts（远端 bge-m3），语义路与线上一致。
const primary = createMemoryPrimaryService(tmpDb);

const db = new Database(tmpDb, { readonly: true });
const actorRow = db
  .prepare(
    "SELECT actor_id, COUNT(*) n FROM memory_facts WHERE status='active' GROUP BY actor_id ORDER BY n DESC LIMIT 1",
  )
  .get();
db.close();
if (!actorRow || actorRow.n < 5) {
  console.log("[gate] 无足够画像数据的账号，跳过评测（exit 0）");
  process.exit(0);
}
const ACTOR = actorRow.actor_id;
console.log(`[gate] actor=${ACTOR} active facts=${actorRow.n} min-recall1=${MIN_RECALL1}`);

const facts = primary.listFacts(ACTOR, { status: "active", limit: 500 });
const factValueOf = (predicate) => {
  const f = facts.find((x) => x.predicate === predicate && x.temporal !== "past");
  return f ? String(f.value) : null;
};

// 自适应用例：只跑账号里真实存在的字段
const PROBES = [
  { name: "生日", query: "我的生日你记得吗" },
  { name: "居住地", query: "我住在哪里？" },
  { name: "年龄", query: "你觉得我几岁" },
  { name: "姓名", query: "你还记得我的名字吗" },
  { name: "称呼", query: "你平时怎么称呼我？" },
];
const NEGATIVES = ["明天北京天气怎么样", "帮我写一份周报"];

let posTotal = 0;
let hitsAt1 = 0;
let violations = 0;

const deps = { primary, gateway: null, persistence: null, recallIndex: null, windowText: "" };

for (const probe of PROBES) {
  const expected = factValueOf(probe.name);
  if (!expected) continue;
  posTotal += 1;
  const r = await unifiedRecall({ actorId: ACTOR, query: probe.query, scene: "prompt", deps });
  const rank = r.hits.findIndex(
    (h) => (h.text ?? "").includes(expected) || (h.snippet ?? "").includes(expected),
  );
  const intro = collectProfileIntrospectionCandidates(primary, ACTOR, probe.query);
  const introHit = intro.some((c) => (c.text ?? "").includes(expected));
  if (rank === 0 || (rank === -1 && introHit)) hitsAt1 += 1;
  console.log(
    `[${probe.name}] 期望「${expected}」 命中=${rank >= 0 ? `rank${rank + 1}` : introHit ? "概览" : "未命中"}` +
      (r.hits.length
        ? `\n    top: ${r.hits.slice(0, 2).map((h) => `${h.relevance.toFixed(2)}:${(h.text ?? "").slice(0, 36)}`).join("  ||  ")}`
        : ""),
  );
}

for (const q of NEGATIVES) {
  const r = await unifiedRecall({ actorId: ACTOR, query: q, scene: "prompt", deps });
  const intro = collectProfileIntrospectionCandidates(primary, ACTOR, q);
  const injected = r.candidates.length + intro.length;
  if (injected > 0) {
    violations += 1;
    console.log(`[负例] "${q}" 违规注入 ${injected} 条（应为 0）`);
  } else {
    console.log(`[负例] "${q}" OK（0 注入）`);
  }
}

const recall1 = posTotal > 0 ? hitsAt1 / posTotal : 1;
console.log(`\n[gate] 汇总：用例=${posTotal} recall@1=${(recall1 * 100).toFixed(0)}% 负例违规=${violations}`);
if (posTotal > 0 && (recall1 < MIN_RECALL1 || violations > 0)) {
  console.error(`[gate] FAILED：recall@1 ${recall1.toFixed(2)} < ${MIN_RECALL1} 或负例违规 ${violations} > 0`);
  process.exit(1);
}
console.log("[gate] PASSED");
