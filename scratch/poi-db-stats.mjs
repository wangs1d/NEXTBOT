// 旅游 POI 库统计（服务器侧只读探针）
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

const dbPath = process.argv[2] || '/root/.local/share/Nextbot/data/travel-poi.db';
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = (sql) => db.prepare(sql).all();
const n = (sql) => db.prepare(sql).get().n;

console.log('pois 总行数:', n('SELECT COUNT(*) AS n FROM pois'));
console.log('去重 name_norm:', n('SELECT COUNT(DISTINCT name_norm) AS n FROM pois'));
console.log('城市数:', n('SELECT COUNT(*) AS n FROM cities'));
console.log('有坐标:', n('SELECT COUNT(*) AS n FROM pois WHERE latitude IS NOT NULL AND latitude <> 0'));
console.log('按类型:', JSON.stringify(rows('SELECT type, COUNT(*) AS n FROM pois GROUP BY type')));

const withImages = rows('SELECT payload_json FROM pois').filter((r) => {
  try { return Array.isArray(JSON.parse(r.payload_json).images) && JSON.parse(r.payload_json).images.length > 0; } catch { return false; }
}).length;
console.log('payload.images 非空:', withImages);

console.log('media_pois:', n('SELECT COUNT(*) AS n FROM media_pois'));
console.log('media 行:', n('SELECT COUNT(*) AS n FROM media'));
console.log('media 分布:', JSON.stringify(rows('SELECT kind, COUNT(*) AS n FROM media GROUP BY kind')));
console.log('有 image 的 poi_key:', n("SELECT COUNT(DISTINCT poi_key) AS n FROM media WHERE kind = 'image'"));
console.log('库文件字节:', fs.statSync(dbPath).size);
console.log('城市明细:', rows('SELECT destination, access_count, center_lat, center_lng FROM cities').map((c) => `${c.destination}[${c.access_count}]`).join(' | '));
