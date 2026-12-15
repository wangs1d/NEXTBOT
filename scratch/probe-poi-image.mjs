// 线上探针：用部署后的 dist 验证「缺坐标补齐 + 别名命中 + 真抓图」
// 用法：node --experimental-sqlite probe.mjs "西湖" attraction 杭州
process.env.NEXTBOT_DATA_DIR = process.env.NEXTBOT_DATA_DIR || '/root/.local/share/Nextbot/data';

const { PlanningService } = await import('/opt/nextbot/server/dist/skills/travel-planning/travel-planning-service.js');
const { travelMediaStore } = await import('/opt/nextbot/server/dist/skills/travel-planning/travel-media-store.js');
process.env.NODE_ENV = 'production';

const name = process.argv[2] || '西湖';
const type = process.argv[3] || 'attraction';
const dest = process.argv[4] || '杭州';

const svc = new PlanningService();
const before = travelMediaStore.imageUrls(type, name, undefined, dest);
console.log(`[probe] 别名/精确命中（补图前）: ${before.length} 张`, before.slice(0, 2));

const t0 = Date.now();
const r = await svc.backfillMediaForPoi(name, type, undefined, undefined, dest, undefined, true);
const ms = Date.now() - t0;
const after = travelMediaStore.imageUrls(type, name, undefined, dest);
console.log(`[probe] backfill 结果:`, JSON.stringify(r), `${ms}ms`);
console.log(`[probe] 补图后: ${after.length} 张`, after.slice(0, 3));
process.exit(0);
