// 核查脏归属：同名 POI 在 pois 里的真实城市 vs media_pois 挂的目的地
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('/root/.local/share/Nextbot/data/travel-poi.db', { readOnly: true });
const names = ['北岳庙', '定窑考古遗址公园', '不老峰景区', '虎山风景区', '西大洋水库风景区', '尚客优连锁酒店'];
for (const n of names) {
  const rows = db.prepare('SELECT p.name, p.type, c.destination FROM pois p JOIN cities c ON c.slug = p.city_slug WHERE p.name LIKE ?').all(`%${n}%`);
  console.log(n, '→ pois:', JSON.stringify(rows));
}
console.log('--- 各城市 POI 数与中心点 ---');
for (const c of db.prepare('SELECT slug, destination, center_lat, center_lng, access_count FROM cities').all()) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM pois WHERE city_slug = ?').get(c.slug).n;
  console.log(`${c.destination} (${c.slug}) pois=${n} center=${c.center_lat},${c.center_lng} access=${c.access_count}`);
}
