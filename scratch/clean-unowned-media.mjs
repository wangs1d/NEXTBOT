// 清理「归属不可用」的媒体条目：目的地是脏切片产物，或根本没有目的地
// 用法：node --experimental-sqlite clean-unowned-media.mjs <dbPath> [--apply]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const dbPath = process.argv[2];
const apply = process.argv.includes('--apply');
const db = new DatabaseSync(dbPath);
const dirty = /^(用户|我们|我想|帮我|请问|从|去|到)/;

const rows = db.prepare('SELECT poi_key, name, destination FROM media_pois').all();
const targets = rows.filter((r) => !r.destination || dirty.test(r.destination) || r.destination === '未指定');
console.log(`待清理 ${targets.length}/${rows.length}（无目的地或脏目的地）`);
const byDest = {};
for (const t of targets) byDest[t.destination ?? 'null'] = (byDest[t.destination ?? 'null'] ?? 0) + 1;
console.log('分布:', JSON.stringify(byDest));

if (!apply) {
  console.log('（预演：加 --apply 才删除）');
} else if (targets.length) {
  const bak = `${dbPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(dbPath, bak);
  console.log('已备份 →', bak);
  let mediaRows = 0;
  for (const t of targets) {
    mediaRows += Number(db.prepare('DELETE FROM media WHERE poi_key = ?').run(t.poi_key).changes);
    db.prepare('DELETE FROM media_pois WHERE poi_key = ?').run(t.poi_key);
  }
  console.log(`删除媒体条目 ${targets.length} 个、图片行 ${mediaRows} 行`);
  console.log(
    '清理后 media_pois/media:',
    db.prepare('SELECT COUNT(*) AS n FROM media_pois').get().n,
    db.prepare('SELECT COUNT(*) AS n FROM media').get().n,
  );
  console.log(
    '按目的地:',
    db.prepare('SELECT destination, COUNT(*) AS n FROM media_pois GROUP BY destination').all()
      .map((r) => `${r.destination}=${r.n}`).join(' | '),
  );
}
