// 清理共用媒体库里归属错位的条目（坐标离所属目的地中心 > 500km）
// 用法：node --experimental-sqlite clean-mislabeled.mjs <dbPath> [--apply]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const dbPath = process.argv[2];
const apply = process.argv.includes('--apply');
if (!dbPath) throw new Error('缺少 dbPath');
const db = new DatabaseSync(dbPath);
const all = (s) => db.prepare(s).all();
const one = (s) => db.prepare(s).get();

const norm = (s) => (s ?? '').trim().toLowerCase().replace(/[（(].*?[)）]/g, '').replace(/\s+/g, '').replace(/(特别行政区|自治州|地区|市|县|盟)$/, '');
function km(a, b, c, d) {
  const R = 6371;
  const dLat = ((c - a) * Math.PI) / 180;
  const dLon = ((d - b) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a * Math.PI) / 180) * Math.cos((c * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

const cities = new Map(all('SELECT slug, destination, center_lat, center_lng FROM cities').map((c) => [norm(c.destination), c]));
const media = all('SELECT poi_key, name, destination, latitude, longitude FROM media_pois');
const bad = [];
for (const m of media) {
  if (!m.destination || m.latitude == null || m.longitude == null) continue;
  const c = cities.get(norm(m.destination));
  if (!c || !c.center_lat) continue;
  const d = km(c.center_lat, c.center_lng, m.latitude, m.longitude);
  if (d > 500) bad.push({ ...m, km: Math.round(d) });
}

console.log(`归属错位 ${bad.length} 条（总计 ${media.length}）`);
for (const b of bad) console.log(`  ${b.name}  dest=${b.destination} 距市中心 ${b.km}km`);

if (!apply) {
  console.log('（预演：加 --apply 才删除）');
} else if (bad.length) {
  const bak = `${dbPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(dbPath, bak);
  console.log('已备份 →', bak);
  let mediaRows = 0;
  for (const b of bad) {
    mediaRows += Number(db.prepare('DELETE FROM media WHERE poi_key = ?').run(b.poi_key).changes);
    db.prepare('DELETE FROM media_pois WHERE poi_key = ?').run(b.poi_key);
  }
  console.log(`删除媒体条目 ${bad.length} 个、图片行 ${mediaRows} 行`);
  console.log('清理后 media_pois/media:', one('SELECT COUNT(*) n FROM media_pois').n, one('SELECT COUNT(*) n FROM media').n);
}
