// 探针：整批取图（一次城市榜单调用）+ 境外必应兜底
// 用法：node --experimental-sqlite /tmp/probe-batch.mjs <城市> <名称1,名称2,...>
const city = process.argv[2] ?? "杭州";
const names = (process.argv[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const { PlanningService } = await import("/opt/nextbot/server/dist/skills/travel-planning/travel-planning-service.js");
const svc = new PlanningService();

console.log(`\n=== 批量取图 ${city} | ${names.length} 个景点`);
const t0 = Date.now();
const batch = await svc.batchAttractionImages(names, city);
const ms = Date.now() - t0;
console.log(`批量耗时 ${ms}ms，命中 ${Object.keys(batch).length}/${names.length}`);
for (const n of names) console.log(`  ${batch[n] ? "✓" : "✗"} ${n}  ${batch[n] ?? ""}`);

const missing = names.filter((n) => !batch[n]);
if (missing.length) {
  console.log(`\n=== 逐点兜底（${missing.length} 个）`);
  for (const n of missing) {
    const t = Date.now();
    const r = await svc.backfillMediaForPoi(n, "attraction", undefined, undefined, city);
    console.log(`  ${n}: ${r.images} 张 ${Date.now() - t}ms`);
  }
}
