/**
 * 评测/压测 actor 残留清理（离线维护脚本）
 *
 * 问题：生产记忆库里混入了 profile-battery-*、persona-e2e-*、probe-*、perf-load-*、
 * eval-acc-*、user-a、u 等评测身份。实测 agentic-memory.db 中 user-a 有 340 条
 * commitments、u 有 170 条，structured_facts 里 profile-battery-* 占了一半以上行。
 * 这些行会污染画像统计、承诺面板与遗忘审计，也会让"库越大越慢"被误判为架构问题。
 *
 * 默认 dry-run：只列出会被清理的 actor 与各表行数。加 --apply 才会执行物理擦除
 * （走 memory-erasure 的离线擦除：写 clear barrier、secure_delete、VACUUM）。
 *
 * 重要：--apply 必须在服务停止后执行（DB 需要 EXCLUSIVE 锁）；建议先备份
 * agentic_memory/agentic-memory.db。KV 会话条目会同步摘除。
 *
 * 用法（server 目录）：
 *   npx tsx scripts/purge-eval-actors.ts
 *   npx tsx scripts/purge-eval-actors.ts --apply
 *   npx tsx scripts/purge-eval-actors.ts --actor=user-a --actor=u --apply
 */
import Database from "better-sqlite3";
import { readFile, readdir } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { getDataDir } from "../src/config/data-dir.js";
import { eraseActorRowsOnline, eraseActorSqlite, inventorySqliteErasure } from "../src/agentic-memory/memory-erasure.js";
import { isEvalActorId, purgeEvalActors } from "../src/agentic-memory/eval-actor-purge.js";
import { writeJsonAtomic } from "../src/storage/atomic-json.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const explicit = args.filter((a) => a.startsWith("--actor=")).map((a) => a.slice("--actor=".length));
const dataDir = args.find((a) => a.startsWith("--dir="))?.slice("--dir=".length) || getDataDir();
const dbPath = join(dataDir, "agentic_memory", "agentic-memory.db");
const kvPath = join(dataDir, "agent-memory-sync.json");

/** 只在明确是测试/评测身份时命中；宁漏不误删真实用户。 */
// 身份判定收敛到 src/agentic-memory/eval-actor-purge.ts（与夜间自动清除共用同一份白名单）。
const isEvalActor = isEvalActorId;

function collectActors(db: Database): Map<string, number> {
  const actors = new Map<string, number>();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const table of tables) {
    // clear barrier 是擦除后的墓碑（必须保留、阻止旧任务回写），不是残留数据；
    // 把它算进来会把已擦除的 actor 全部重新报一遍。
    if (table.name === "memory_actor_clear_barriers") continue;
    const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(table.name).replace(/"/g, '"')})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "actor_id")) continue;
    const rows = db.prepare(`SELECT actor_id AS id, COUNT(*) AS n FROM "${table.name}" GROUP BY actor_id`).all() as Array<{ id: string; n: number }>;
    for (const row of rows) {
      if (typeof row.id !== "string") continue;
      actors.set(row.id, (actors.get(row.id) ?? 0) + row.n);
    }
  }
  return actors;
}

async function main() {
  if (!existsSync(dbPath)) {
    console.error(`[purge] 找不到记忆库：${dbPath}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[purge] 记忆库：${dbPath}`);
  console.log(`[purge] 模式：${apply ? "APPLY（物理擦除）" : "DRY-RUN（只报告）"}`);

  const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });
  const counts = collectActors(db);
  const selected = [...counts.entries()]
    .filter(([id]) => (explicit.length ? explicit.includes(id) : isEvalActorId(id)))
    .sort((a, b) => b[1] - a[1]);

  let kvSessions: string[] = [];
  try {
    const kv = JSON.parse(await readFile(kvPath, "utf8")) as { sessions?: Record<string, unknown> };
    kvSessions = Object.keys(kv.sessions ?? {});
  } catch {
    /* 无 KV 文件 → 跳过 */
  }
  const kvHits = kvSessions.filter((id) => (explicit.length ? explicit.includes(id) : isEvalActorId(id)));

  if (selected.length === 0) {
    // 库里没有命中也要清文件（测试残留可能只剩 user-facts / user_profiles / KV）
    const fileSummary = await purgeEvalActors({ dataDir });
    console.log(
      `[purge] 库内无命中；文件清理: user-facts=${fileSummary.userFactFiles} profiles=${fileSummary.profileDirs}` +
        (fileSummary.errors.length ? ` errors=[${fileSummary.errors.join("; ")}]` : ""),
    );
    db.close();
    return;
  }

  console.log(`[purge] 命中 ${selected.length} 个 actor：`);
  const sizeBefore = statSync(dbPath).size;
  for (const [id, n] of selected) {
    const inv = inventorySqliteErasure(db, id).filter((r) => r.rows > 0);
    const detail = inv.map((r) => `${r.table}=${r.rows}${r.erasable ? "" : "(不可擦/需人工)"}`).join(", ") || "无行";
    console.log(`   - ${id}: ${n} 行 | ${detail}`);
  }
  console.log(`[purge] KV 会话命中 ${kvHits.length} 个：${kvHits.slice(0, 10).join(", ")}${kvHits.length > 10 ? " …" : ""}`);

  if (!apply) {
    console.log("[purge] dry-run 结束。确认后：停服务 → 备份 DB → 加 --apply 执行。");
    db.close();
    return;
  }

  let erased = 0;
  const hot = args.includes("--hot");
  for (const [id] of selected) {
    try {
      const result = hot ? eraseActorRowsOnline(db, id) : eraseActorSqlite(db, id);
      erased += 1;
      console.log(`[purge] 已擦除 ${id}：${result.removed} 行${hot ? "（在线模式，未 VACUUM）" : ""}`);
    } catch (err) {
      console.error(`[purge] 擦除失败 ${id}：${err instanceof Error ? err.message : err}`);
    }
  }
  db.close();

  // 擦除会把 journal_mode 切到 DELETE（离线 secure_delete/VACUUM 需要），
  // 运行期必须恢复 WAL，否则下次启动变成单写者且失去并发读。
  try {
    const reopen = new Database(dbPath);
    reopen.pragma("journal_mode=WAL");
    reopen.close();
    console.log("[purge] 已恢复 journal_mode=WAL");
  } catch (err) {
    console.error("[purge] 恢复 WAL 失败：", err instanceof Error ? err.message : err);
  }
  console.log(
    `[purge] 库体积：${(sizeBefore / 1024 / 1024).toFixed(1)}MB → ${(statSync(dbPath).size / 1024 / 1024).toFixed(1)}MB`,
  );

  if (kvHits.length) {
    try {
      const kv = JSON.parse(await readFile(kvPath, "utf8")) as { sessions?: Record<string, unknown> };
      for (const id of kvHits) delete kv.sessions?.[id];
      await writeJsonAtomic(kvPath, kv);
      console.log(`[purge] KV 已摘除 ${kvHits.length} 个会话条目`);
    } catch (err) {
      console.error(`[purge] KV 清理失败：${err instanceof Error ? err.message : err}`);
    }
  }

  // 只报告，不自动删除文件（画像/事实文件可能被人工复核过）。
  const dirs = await readdir(dataDir).catch(() => [] as string[]);
  if (dirs.includes("user-facts") || dirs.includes("user_profiles")) {
    // 文件存储随库一起清（用户决策 2026-12-02：测试内容一律不保留）
    const fileSummary = await purgeEvalActors({ dataDir });
    console.log(
      `[purge] 文件清理: user-facts=${fileSummary.userFactFiles} profiles=${fileSummary.profileDirs}` +
        (fileSummary.errors.length ? ` errors=[${fileSummary.errors.join("; ")}]` : ""),
    );
  }
  console.log(`[purge] 完成：擦除 ${erased}/${selected.length} 个 actor。`);
}

await main();
