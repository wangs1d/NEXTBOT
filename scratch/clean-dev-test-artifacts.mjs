// 清理开发机 POI 库里被旧测试写进来的条目（环境隔离失效期间的产物）
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';

const dbPath = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Nextbot', 'data', 'travel-poi.db');
const db = new DatabaseSync(dbPath);
const suspects = ['西湖', '节流测试冷门POI', '空结果测试POI', '抛错测试POI', '橘子洲', '某冷门国内地点', '某冷门地点', '无坐标地点', '维林吉利岛', '北岳庙', '旧端口图过滤测试POI', '官图优先排序测试POI'];
for (const name of suspects) {
  const rows = db.prepare('SELECT poi_key FROM media_pois WHERE name = ?').all(name);
  for (const r of rows) {
    const media = db.prepare('SELECT payload_json FROM media WHERE poi_key = ?').all(r.poi_key);
    const sources = media.map((m) => {
      try { return JSON.parse(m.payload_json).source; } catch { return '?'; }
    });
    console.log(`删除 ${r.poi_key} (来源: ${sources.join(',') || '无图'})`);
    db.prepare('DELETE FROM media WHERE poi_key = ?').run(r.poi_key);
    db.prepare('DELETE FROM media_pois WHERE poi_key = ?').run(r.poi_key);
  }
}
console.log('剩余 media_pois:', db.prepare('SELECT COUNT(*) n FROM media_pois').get().n);
