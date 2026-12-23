/**
 * 旧记忆 → 独立事实主库（memory-primary）迁移 CLI（2026-12-23）。
 *
 * 迁移源（只读打开，不改旧库）：
 *   - data/agentic_memory/agentic-memory.db 的 structured_facts / life_episodes
 *   - data/human-memory.sqlite 的 hm_nodes（仅严格第一人称事实闸门抽取）
 * 目标：AGENT_MEMORY_PRIMARY_DB（缺省 data/agentic_memory/memory-primary.db）
 *
 * 用法（在 server 目录下）：
 *   npx tsx scripts/migrate-memory-primary.ts            # 真实写入（空库幂等）
 *   npx tsx scripts/migrate-memory-primary.ts --dry-run  # 只统计不写
 *   npx tsx scripts/migrate-memory-primary.ts --force    # 已有数据也继续导（幂等去重）
 *   npx tsx scripts/migrate-memory-primary.ts --report memory-primary-migration-report.json
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadServerEnv } from "../src/config/load-server-env.js";
import { getAgenticMemoryDir } from "../src/agentic-memory/env.js";
import {
  createMemoryPrimaryService,
  migrateLegacyMemory,
  resolvePrimaryMemoryDbPath,
} from "../src/memory-primary/index.js";

loadServerEnv();

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");
const reportIdx = args.indexOf("--report");
const reportPath = reportIdx >= 0 ? args[reportIdx + 1] : null;

const legacyAgenticDbPath =
  process.env.AGENT_AGENTIC_MEMORY_DB?.trim() || join(getAgenticMemoryDir(), "agentic-memory.db");
const legacyHumanDbPath =
  process.env.AGENT_HUMAN_MEMORY_DB?.trim() || join(process.env.AGENT_DATA_DIR?.trim() || join(process.cwd(), "data"), "human-memory.sqlite");
const primaryDbPath = resolvePrimaryMemoryDbPath();

console.log(`[migrate-memory-primary] source(agentic)=${legacyAgenticDbPath}`);
console.log(`[migrate-memory-primary] source(human)=${legacyHumanDbPath}`);
console.log(`[migrate-memory-primary] target=${dryRun ? "(dry-run) " : ""}${primaryDbPath}`);

const service = createMemoryPrimaryService(primaryDbPath, { embed: async () => null });
const before = service.getStats();
if (!dryRun && !force && before.factsActive + before.factsSuperseded + before.episodesActive > 0) {
  console.log(
    `[migrate-memory-primary] 目标库已有数据（active=${before.factsActive}, superseded=${before.factsSuperseded}, episodes=${before.episodesActive}），` +
      "跳过迁移（如需继续幂等导入请加 --force）",
  );
  service.store.close();
  process.exit(0);
}

const report = migrateLegacyMemory(service, {
  legacyAgenticDbPath,
  legacyHumanDbPath,
  dryRun,
});
const after = service.getStats();
console.log(JSON.stringify(report, null, 2));
console.log(
  `[migrate-memory-primary] 完成：facts(active=${after.factsActive}, superseded=${after.factsSuperseded}, forgotten=${after.factsForgotten}) ` +
    `episodes=${after.episodesActive} (expired=${after.episodesExpired}) actors=${after.actors}`,
);
if (reportPath) {
  writeFileSync(reportPath, JSON.stringify({ report, statsBefore: before, statsAfter: after }, null, 2), "utf8");
  console.log(`[migrate-memory-primary] 报告已写入 ${reportPath}`);
}
service.store.close();