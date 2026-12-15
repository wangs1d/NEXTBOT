// 别名匹配可行性抽样：media_pois（有图）vs pois（高德全名）
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('/root/.local/share/Nextbot/data/travel-poi.db', { readOnly: true });
const media = db.prepare('SELECT poi_key, type, name, destination FROM media_pois').all();
const withImg = new Set(db.prepare("SELECT DISTINCT poi_key FROM media WHERE kind = 'image'").all().map((r) => r.poi_key));

const nullDest = media.filter((m) => !m.destination).length;
console.log('media_pois 总数:', media.length, ' destination 为空:', nullDest, ' 有图:', withImg.size);
console.log('有图且 destination 为空的:', media.filter((m) => withImg.has(m.poi_key) && !m.destination).length);
console.log('样本(有图):');
for (const m of media.filter((m) => withImg.has(m.poi_key)).slice(0, 25)) {
  console.log(`  [${m.type}] ${m.name}  dest=${m.destination ?? 'null'}  key=${m.poi_key}`);
}
console.log('pois 样本(厦门):');
const pois = db.prepare(`SELECT p.name, p.type, c.destination FROM pois p JOIN cities c ON c.slug = p.city_slug WHERE c.destination LIKE '%厦门%' LIMIT 12`).all();
for (const p of pois) console.log(`  [${p.type}] ${p.name}`);
