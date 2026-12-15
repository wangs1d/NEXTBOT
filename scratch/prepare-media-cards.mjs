// 存量媒体迁移（2026-12-15）：补齐 width/height + 生成 webp 卡片图
// 用法：node --experimental-sqlite prepare-media-cards.mjs <db> [--apply]
// 默认 dry-run，只统计；--apply 才写文件与库。
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const dbPath = process.argv[2] ?? "/root/.local/share/Nextbot/data/travel-poi.db";
const apply = process.argv.includes("--apply");
const assetsRoot = path.join(path.dirname(dbPath), "travel-media", "assets");
const CARD_MAX_EDGE = 1200;
const LOG = (m) => console.log(m);

const db = new DatabaseSync(dbPath);
const rows = db.prepare("SELECT poi_key, item_id, payload_json FROM media WHERE kind = 'image'").all();
LOG(`共 ${rows.length} 条图片记录，assets=${assetsRoot}${apply ? "" : "（dry-run）"}`);

const stat = { ok: 0, hasCard: 0, noFile: 0, external: 0, small: 0, fail: 0, bytesBefore: 0, bytesAfter: 0 };
const update = db.prepare("UPDATE media SET payload_json = ? WHERE poi_key = ? AND kind = 'image' AND item_id = ?");

for (const row of rows) {
  let p;
  try {
    p = JSON.parse(row.payload_json);
  } catch {
    stat.fail++;
    continue;
  }
  const url = String(p.url ?? "");
  if (!/^\/travel\/media\/assets\//.test(url)) {
    stat.external++;
    continue;
  }
  const rel = url.replace(/^\/travel\/media\/assets\//, "");
  const file = path.join(assetsRoot, rel);
  if (!fs.existsSync(file)) {
    stat.noFile++;
    continue;
  }
  const buf = fs.readFileSync(file);
  stat.bytesBefore += buf.length;
  const stem = path.basename(file).replace(/\.[a-z0-9]+$/i, "");
  const dir = path.dirname(file);
  const cardAbs = path.join(dir, `${stem}-card.webp`);
  try {
    const meta = await sharp(buf, { failOn: "none" }).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) {
      stat.fail++;
      continue;
    }
    if (Math.min(w, h) < 320 || Math.max(w, h) < 500) stat.small++;
    if (!fs.existsSync(cardAbs)) {
      if (apply) {
        const card = await sharp(buf, { failOn: "none" })
          .rotate()
          .resize({ width: CARD_MAX_EDGE, height: CARD_MAX_EDGE, fit: "inside", withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();
        fs.writeFileSync(cardAbs, card);
        stat.bytesAfter += card.length;
      }
    } else {
      stat.hasCard++;
      stat.bytesAfter += fs.statSync(cardAbs).size;
    }
    const cardRel = `/travel/media/assets/${path.posix.join(path.posix.dirname(rel), path.basename(cardAbs))}`;
    if (apply) {
      const next = { ...p, cardUrl: cardRel, width: w, height: h };
      update.run(JSON.stringify(next), row.poi_key, row.item_id);
    }
    stat.ok++;
  } catch (e) {
    stat.fail++;
  }
}

LOG(
  `完成：可迁移 ${stat.ok}（其中已有卡片 ${stat.hasCard}）、外部 URL ${stat.external}、` +
    `文件缺失 ${stat.noFile}、偏小 ${stat.small}、失败 ${stat.fail}`,
);
LOG(
  `体积：原图合计 ${(stat.bytesBefore / 1048576).toFixed(1)}MB，` +
    `卡片图合计 ${(stat.bytesAfter / 1048576).toFixed(1)}MB（下发用卡片图）`,
);
if (!apply) LOG("dry-run 结束，加 --apply 执行");
