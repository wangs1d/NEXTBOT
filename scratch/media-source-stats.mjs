// 线上媒体来源分布核对
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('/root/.local/share/Nextbot/data/travel-poi.db', { readOnly: true });
const rows = db.prepare("SELECT payload_json FROM media WHERE kind = 'image'").all();
const m = {};
for (const r of rows) {
  let s = '?';
  try { s = JSON.parse(r.payload_json).source ?? '?'; } catch { /* 坏行 */ }
  m[s] = (m[s] ?? 0) + 1;
}
console.log('图片来源分布:', JSON.stringify(m));
console.log('media_pois:', db.prepare('SELECT COUNT(*) AS n FROM media_pois').get().n, '图片行:', rows.length);
const byDest = db.prepare("SELECT destination, COUNT(*) AS n FROM media_pois GROUP BY destination").all();
console.log('按目的地:', byDest.map((r) => `${r.destination ?? 'null'}=${r.n}`).join(' | '));
