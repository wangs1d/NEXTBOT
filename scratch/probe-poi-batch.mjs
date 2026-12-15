// 配图补齐命中率抽样：对指定目的地的缺图 POI 逐个走 backfill，统计新增命中
// 用法：node --experimental-sqlite batch.mjs 杭州 12
process.env.NEXTBOT_DATA_DIR = process.env.NEXTBOT_DATA_DIR || '/root/.local/share/Nextbot/data';
const dbPath = '/root/.local/share/Nextbot/data/travel-poi.db';

const { DatabaseSync } = await import('node:sqlite');
const db = new DatabaseSync(dbPath, { readOnly: true });
const dest = process.argv[2] || '杭州';
const limit = Number(process.argv[3] || 10);

const { PlanningService } = await import('/opt/nextbot/server/dist/skills/travel-planning/travel-planning-service.js');
const { travelMediaStore } = await import('/opt/nextbot/server/dist/skills/travel-planning/travel-media-store.js');

const rows = db
  .prepare(
    `SELECT p.name, p.type, c.destination FROM pois p JOIN cities c ON c.slug = p.city_slug
      WHERE c.destination = ? AND p.type = 'attraction' LIMIT ?`,
  )
  .all(dest, limit);

const svc = new PlanningService();
let aliasHits = 0;
let fetched = 0;
let empty = 0;
const t0 = Date.now();
for (const r of rows) {
  const pre = travelMediaStore.imageUrls('attraction', r.name, undefined, r.destination).length;
  if (pre > 0) {
    aliasHits++;
    console.log(`  已有(精确/别名)  ${r.name} → ${pre} 张`);
    continue;
  }
  const res = await svc.backfillMediaForPoi(r.name, r.type, undefined, undefined, r.destination);
  const post = travelMediaStore.imageUrls('attraction', r.name, undefined, r.destination).length;
  if (post > 0) {
    fetched++;
    console.log(`  新补到        ${r.name} → ${post} 张 (${res.images})`);
  } else {
    empty++;
    console.log(`  仍无图         ${r.name}`);
  }
}
console.log(
  `\n[${dest}] 抽样 ${rows.length} 个景点：别名/已有 ${aliasHits}，新补 ${fetched}，仍空 ${empty}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
);
process.exit(0);
