// 存量卡片图清理（2026-12-15）：原图本来就不大（长边≤1200 且 ≤250KB）时，
// 派生 WebP 反而更占体积（实测 203KB → 233KB）。把这些 cardUrl 撤掉、文件删除，
// 展示层自动回退原图。
// 用法：node --experimental-sqlite prune-media-cards.mjs <db> [--apply]
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const dbPath = process.argv[2] ?? "/root/.local/share/Nextbot/data/travel-poi.db";
const apply = process.argv.includes("--apply");
const assetsRoot = path.join(path.dirname(dbPath), "travel-media", "assets");
const CARD_MAX_EDGE = 1200;
const MIN_BYTES = 250 * 1024;

const db = new DatabaseSync(dbPath);
const rows = db.prepare("SELECT poi_key, item_id, payload_json FROM media WHERE kind = 'image'").all();
const update = db.prepare(
  "UPDATE media SET payload_json = ? WHERE poi_key = ? AND kind = 'image' AND item_id = ?",
);

let keep = 0;
let prune = 0;
let freed = 0;
for (const row of rows) {
  let p;
  try {
    p = JSON.parse(row.payload_json);
  } catch {
    continue;
  }
  if (!p.cardUrl) continue;
  const origRel = String(p.url ?? "").replace(/^\/travel\/media\/assets\//, "");
  const origAbs = path.join(assetsRoot, origRel);
  if (!fs.existsSync(origAbs)) continue;
  const buf = fs.readFileSync(origAbs);
  let long = 0;
  try {
    const meta = await sharp(buf, { failOn: "none" }).metadata();
    long = Math.max(meta.width ?? 0, meta.height ?? 0);
  } catch {
    continue;
  }
  const small = long > 0 && long <= CARD_MAX_EDGE && buf.length <= MIN_BYTES;
  if (!small) {
    keep++;
    continue;
  }
  const cardRel = String(p.cardUrl).replace(/^\/travel\/media\/assets\//, "");
  const cardAbs = path.join(assetsRoot, cardRel);
  if (apply) {
    try {
      if (fs.existsSync(cardAbs)) {
        freed += fs.statSync(cardAbs).size;
        fs.unlinkSync(cardAbs);
      }
    } catch {
      /* 删不掉就留着，不影响功能 */
    }
    const next = { ...p };
    delete next.cardUrl;
    update.run(JSON.stringify(next), row.poi_key, row.item_id);
  }
  prune++;
}

console.log(
  `原图本身够小可撤掉派生图 ${prune} 条，保留派生图 ${keep} 条，可省 ${(freed / 1048576).toFixed(1)}MB${apply ? "" : "（dry-run）"}`,
);
