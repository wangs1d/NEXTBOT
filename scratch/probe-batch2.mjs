// 探针：模拟真实链路（先热榜预热 = startPlanTurn 已完成，再整批取图）
// 用法：node --experimental-sqlite /tmp/pb2.mjs <城市> <名称1,名称2,...>
const city = process.argv[2] ?? "杭州";
const names = (process.argv[3] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const { PlanningService } = await import("/opt/nextbot/server/dist/skills/travel-planning/travel-planning-service.js");
const { lookupFlyaiHotAttractions } = await import("/opt/nextbot/server/dist/skills/travel-planning/travel-live-pricing.js");
const svc = new PlanningService();

// 预热：真实链路里 startPlanTurn 与 ai-search 并行取过热榜（limit 12）
const tw = Date.now();
await lookupFlyaiHotAttractions(city, 12);
console.log(`\n[预热] 热榜 ${Date.now() - tw}ms（真实链路里与 ai-search 并行，用户不额外等待）`);

const t0 = Date.now();
const batch = await svc.batchAttractionImages(names, city);
console.log(`[批量] ${Date.now() - t0}ms 命中 ${Object.keys(batch).length}/${names.length}`);
for (const n of names) console.log(`  ${batch[n] ? "✓" : "✗"} ${n}`);

const missing = names.filter((n) => !batch[n]);
if (missing.length) {
  console.log(`[长尾] ${missing.length} 个逐点兜底`);
  for (const n of missing) {
    const t = Date.now();
    // force：24h 失败节流会挡住上一轮（还没必应兜底时）的失败记录，验证要用 force
    const r = await svc.backfillMediaForPoi(n, "attraction", undefined, undefined, city, undefined, true);
    console.log(`  ${n}: ${r.images} 张 ${Date.now() - t}ms`);
  }
}
