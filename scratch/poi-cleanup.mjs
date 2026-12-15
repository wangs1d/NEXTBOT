// 共用 POI 库巡检 + 脏目的地清理
// 用法：node --experimental-sqlite poi-cleanup.mjs <dbPath> [--apply]
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const dbPath = process.argv[2] || '/root/.local/share/Nextbot/data/travel-poi.db';
const apply = process.argv.includes('--apply');
const db = new DatabaseSync(dbPath);
const all = (s) => db.prepare(s).all();
const one = (s) => db.prepare(s).get();

const norm = (s) => (s ?? '').trim().toLowerCase().replace(/[（(].*?[)）]/g, '').replace(/\s+/g, '').replace(/(特别行政区|自治州|地区|市|县|盟)$/, '');

function haversineKm(a, b, c, d) {
  const R = 6371;
  const dLat = ((c - a) * Math.PI) / 180;
  const dLon = ((d - b) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a * Math.PI) / 180) * Math.cos((c * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// 1) 脏目的地（原句切片产物）
const dirtyRe = /^(用户|我们|我想|帮我|请问|从|去|到)/;
const suspicious = all('SELECT slug, destination, center_lat, center_lng, access_count FROM cities')
  .filter((c) => dirtyRe.test(c.destination) || c.destination.length > 12 || c.destination === '未指定');
console.log('可疑目的地:', suspicious.length ? JSON.stringify(suspicious) : '无');

// 2) 媒体条目归属错位（坐标离所属城市中心 > 500km）
const cities = new Map(all('SELECT slug, destination, center_lat, center_lng FROM cities').map((c) => [norm(c.destination), c]));
const media = all('SELECT poi_key, name, destination, latitude, longitude FROM media_pois');
const mislabeled = [];
for (const m of media) {
  if (!m.destination || m.latitude == null || m.longitude == null) continue;
  const c = cities.get(norm(m.destination));
  if (!c || !c.center_lat) continue;
  const d = haversineKm(c.center_lat, c.center_lng, m.latitude, m.longitude);
  if (d > 500) mislabeled.push({ key: m.poi_key, name: m.name, dest: m.destination, km: Math.round(d) });
}
console.log(`媒体条目归属错位(>500km): ${mislabeled.length}/${media.length}`);
for (const m of mislabeled.slice(0, 15)) console.log(`  ${m.name} dest=${m.dest} 距市中心 ${m.km}km`);

if (apply && suspicious.length) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${dbPath}.bak-${ts}`;
  fs.copyFileSync(dbPath, backup);
  console.log('已备份 →', backup);
  let delPois = 0;
  for (const c of suspicious) {
    delPois += Number(db.prepare('DELETE FROM pois WHERE city_slug = ?').run(c.slug).changes);
    db.prepare('DELETE FROM cities WHERE slug = ?').run(c.slug);
    db.prepare('DELETE FROM meta WHERE key = ?').run(`coord_system:${c.slug}`);
    console.log(`已删除目的地「${c.destination}」(${c.slug})`);
  }
  console.log(`删除 POI 行: ${delPois}`);
  console.log('清理后 cities/pois/media_pois:', one('SELECT COUNT(*) n FROM cities').n, one('SELECT COUNT(*) n FROM pois').n, one('SELECT COUNT(*) n FROM media_pois').n);
} else if (suspicious.length) {
  console.log('（预演模式：加 --apply 才会真的删）');
}
