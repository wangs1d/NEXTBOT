/**
 * 前后对比真链验证（2026-12-29）：同一 query 下对比旧软闸 vs 新来源闸分层。
 * 运行：cd server && node --import tsx ../scratch/verify-image-quality-20261229.ts
 */
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import dotenv from "dotenv";

const SCRATCH = resolve(process.cwd(), "../scratch");
const OUT = resolve(SCRATCH, "image-quality-compare-20261229");
process.env.NEXTBOT_DATA_DIR = resolve(SCRATCH, "image-quality-data-20261229");
dotenv.config({ path: resolve(process.cwd(), ".env.local"), override: true });

const { UpstreamSearchService, rankImageCandidates, imageRelevanceRatio } =
  await import("../server/src/services/upstream-search-service.js");
const { ImageGenerationService } = await import("../server/src/services/image-generation-service.js");
const { getDataDir } = await import("../server/src/config/data-dir.js");

const ACTOR = "verify-quality-20261229";
const storage = new ImageGenerationService();
const service = new UpstreamSearchService({} as never);
service.setImageStorageService(storage);

const queries = [
  ["hemu", "新疆禾木村 冬季雪景"],
  ["singer", "刘亦菲 写真"],
  ["lighthouse", "灯塔 风景"],
] as const;

function slug(s: string) {
  return s.replace(/[^\w\u4e00-\u9fa5-]/g, "_").slice(0, 24);
}

/** 复现改版前的来源闸：仅按黑名单 host 软降权到队尾，不限放行数量。 */
const OLD_STOCK_HOSTS = [
  "699pic.com", "nipic.com", "nipic.cn", "vcg.com", "gettyimages.com", "ibaotu.com",
  "51yuansu.com", "gaoding.com", "818ps.com", "photophoto.cn", "quanjing.com",
  "dfic.cn", "nximg.cn", "ztupic.com", "picoriline.com", "grok4ai.com",
  "weibomingzi.com", "58pic.com", "ooopic.com", "tooopen.com",
];
const OLD_MAP_HOSTS = ["map.baidu.com", "map.qq.com", "ditu.amap.com", "map.amap.com", "autonavi.com", "bdimg.com", "mapbar.com"];
function oldIsBlocked(it: any, allowWatermarkStock = false): boolean {
  for (const u of [it.pageUrl, it.mediaUrl, it.thumbnailUrl].filter(Boolean)) {
    try {
      const host = new URL(u).hostname.toLowerCase();
      if (!allowWatermarkStock && OLD_STOCK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
      if (OLD_MAP_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return true;
    } catch { /* ignore */ }
  }
  if (it.width > 0 && it.height > 0 && (it.width < 180 || it.height < 180)) return true;
  return /(?:百度地图|高德地图|腾讯地图|搜狗地图|北斗地图|位置示意图|卫星地图|卫星图|街景地图|电子地图|导航地图|交通地图)/.test(it.title || "");
}

/** 复现旧逻辑：水印图库软闸只降权到队尾、不限数量，前 4 张全收。 */
async function oldGateItems(query: string, limit: number) {
  const batches = await (service as unknown as {
    fetchBingImageBatches: (q: string, limit: number) => Promise<Array<{ label: string; query: string; items: any[] }>>;
  }).fetchBingImageBatches(query, limit * 5);
  const scored = batches
    .map((b) => ({ ...b, items: rankImageCandidates(b.items, b.query), ratio: imageRelevanceRatio(b.items, b.query) }))
    .filter((b) => b.items.length > 0)
    .sort((a, b) => b.ratio - a.ratio || b.items.length - a.items.length);
  const seen = new Set<string>();
  const merged: any[] = [];
  for (const it of scored.flatMap((b) => b.items)) {
    const key = (it.mediaUrl || it.pageUrl || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(it);
  }
  const strict: any[] = [];
  const relaxed: any[] = [];
  for (const it of merged) {
    if (!oldIsBlocked(it)) strict.push(it);
    else if (!oldIsBlocked(it, true)) relaxed.push(it);
  }
  return [...strict, ...relaxed].slice(0, limit + 3);
}

await mkdir(OUT, { recursive: true });
console.log(`[verify] 输出目录: ${OUT}`);
console.log(`[verify] 数据根: ${getDataDir()}`);

for (const [key, query] of queries) {
  for (const mode of ["before", "after"] as const) {
    const dir = resolve(OUT, mode, key);
    await mkdir(dir, { recursive: true });
    let candidates: any[] = [];
    let notes: string[] = [];
    let provider = "";
    if (mode === "before") {
      candidates = await oldGateItems(query, 4);
      notes = ["旧逻辑：水印站软闸降权到队尾、不限数量"];
    } else {
      const res = await service.searchImages(query, 4, ACTOR);
      provider = res.provider;
      notes = res.notes;
      candidates = res.items;
    }
    console.log(`\n=== ${mode.toUpperCase()} | ${query} | provider=${provider || "old-gate"} | items=${candidates.length} ===`);
    for (const n of notes) console.log(`  note: ${n}`);
    let idx = 0;
    for (const it of candidates) {
      if (idx >= 4) break;
      let local = it.mediaUrl;
      if (mode === "before") {
        try {
          local = await storage.downloadAndStorePng(it.mediaUrl, ACTOR, 8000);
        } catch (e) {
          console.log(`  [skip] ${(it.title || "").slice(0, 40)} -> ${(e as Error).message}`);
          continue;
        }
      }
      idx += 1;
      const ext = String(local).match(/\.(webp|png)$/)?.[1] ?? "webp";
      const target = resolve(dir, `${idx}.${ext}`);
      await copyFile(resolve(getDataDir(), "images", ACTOR, String(local).split("/").pop()!), target);
      console.log(`  [${idx}] ${(it.title || "").slice(0, 56)} | ${it.pageUrl || ""}`);
    }
    const files = await readdir(dir);
    console.log(`  saved=${files.length}: ${files.join(", ")}`);
  }
}
console.log("\nDONE");
