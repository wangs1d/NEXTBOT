import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 媒体入库归属闸（2026-12-15）
 *
 * 事故：河北曲阳的一批 POI 被以 destination=马尔代夫 写进共用媒体库
 * （距市中心 5600km+），之后马尔代夫行程取不到、曲阳行程也取不到，
 * 只能人工巡检清库。现在写入前做坐标-目的地一致性校验：明确矛盾不落库。
 *
 * 运行：npx tsx --test test/travel-poi-media-guard.test.ts
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "travel-poi-guard-test-"));
process.env.TRAVEL_POI_DB_DIR = path.join(tmpDir, "poi");

const { travelPoiDb } = await import("../src/skills/travel-planning/travel-poi-db.js");
const { travelMediaStore } = await import(
  "../src/skills/travel-planning/travel-media-store.js"
);

const now = new Date().toISOString();
travelPoiDb.upsertCity({
  slug: "maldives",
  destination: "马尔代夫",
  centerLat: 4.175,
  centerLng: 73.51,
  createdAt: now,
  lastAccessedAt: now,
  accessCount: 1,
});

test("媒体库：跨洲错标坐标的图拒绝入库（不建条目、不落库）", async () => {
  // 河北曲阳的坐标挂在马尔代夫名下 → 必须拦住
  const attached = await travelMediaStore.localizeAndAttach(
    "attraction",
    "北岳庙",
    ["https://example.com/beiyuemiao.jpg"],
    { latitude: 38.63, longitude: 114.68 },
    undefined,
    "马尔代夫",
    "curated",
  );
  assert.deepEqual(attached, []);
  assert.equal(travelMediaStore.get("attraction", "北岳庙", "马尔代夫"), null);
});

test("媒体库：坐标对得上的照常入库（闸只拦明确矛盾）", async () => {
  // 马尔代夫本地坐标（下载会失败，但条目该建出来，说明没有误杀）
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "维林吉利岛",
    ["https://example.com/velingili.jpg"],
    { latitude: 4.18, longitude: 73.5 },
    undefined,
    "马尔代夫",
    "curated",
  );
  assert.notEqual(travelMediaStore.get("attraction", "维林吉利岛", "马尔代夫"), null);
});

test("媒体库：没有坐标或没有目的地时放行（不猜测）", async () => {
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "无坐标地点",
    ["https://example.com/noc.jpg"],
    undefined,
    undefined,
    "马尔代夫",
    "curated",
  );
  assert.notEqual(travelMediaStore.get("attraction", "无坐标地点", "马尔代夫"), null);
});

test("poi 缓存：坐标离中心过远的行不写进 pois 表", async () => {
  const { poiCache } = await import("../src/skills/travel-planning/poi-cache-manager.js");
  const entry = poiCache.set(
    "测试城",
    {
      attractions: [
        {
          id: "ok-1",
          name: "市中心景点",
          latitude: 31.23,
          longitude: 121.47,
          address: "",
        } as never,
        {
          id: "bad-1",
          name: "错标到外省的景点",
          latitude: 38.63,
          longitude: 114.68,
          address: "",
        } as never,
      ],
      hotels: [],
      restaurants: [],
    },
    { latitude: 31.23, longitude: 121.47 },
  );
  const rows = travelPoiDb.listPois(entry.queryKey);
  assert.deepEqual(rows.map((r) => r.name), ["市中心景点"]);
});
