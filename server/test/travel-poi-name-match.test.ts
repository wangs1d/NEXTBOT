import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * POI 名称别名匹配 + 坐标补齐 + 脏目的地清洗（2026-12-14）
 *
 * 线上问题：431 个 POI 只有 52 个有图（12%），因为
 *   1) 媒体库 key 用「高德全名」，ai-search 成稿给的是简称 → 精确 key 命中不了；
 *   2) backfill 拿不到坐标 → 国内高德实拍与国外 geosearch 两条兜底都走不动。
 *
 * 本用例锁三件事：
 *   - 名称变体/包含度匹配只认「同一地点」，跨实体必须拒（不串图）；
 *   - 别名命中能让 imageUrls 在简称下取到全名条目的图；
 *   - 缺坐标时能从 pois 表按名称补齐（同目的地+同类型才取）。
 *
 * 运行：npx tsx --test test/travel-poi-name-match.test.ts
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "travel-poi-alias-test-"));
process.env.TRAVEL_POI_DB_DIR = path.join(tmpDir, "poi");

const { placeNameVariants, placeNameMatchScore, sanitizeDestination } = await import(
  "../src/utils/place-name.js"
);
const { travelPoiDb } = await import("../src/skills/travel-planning/travel-poi-db.js");
const { travelMediaStore } = await import(
  "../src/skills/travel-planning/travel-media-store.js"
);
const { PlanningService } = await import(
  "../src/skills/travel-planning/travel-planning-service.js"
);
const { composeTravelPlanRequest } = await import("../src/agent/realtime-search-query.js");

// ==================== 名称变体 / 匹配分 ====================

test("place-name: 变体覆盖去括号、剥装饰后缀、剥目的地前缀", () => {
  assert.ok(placeNameVariants("故宫博物院").includes("故宫"));
  assert.ok(placeNameVariants("西大洋水库风景区").includes("西大洋水库"));
  assert.ok(placeNameVariants("定窑考古遗址公园(装修中)").includes("定窑考古遗址公园"));
  assert.ok(placeNameVariants("厦门市园林植物园", "厦门").includes("园林植物园"));
  // 精确名永远排第一（调用方按序取，先精确后模糊）
  assert.equal(placeNameVariants("故宫博物院")[0], "故宫博物院");
});

test("place-name: 同一地点给高分，不同实体给 0（不串图）", () => {
  assert.equal(placeNameMatchScore("故宫", "故宫博物院"), 1);
  // 「植物园」是「园林植物园」的子串 → 按长度比给分，够过 0.45 门槛
  assert.ok(placeNameMatchScore("植物园", "厦门市园林植物园", "厦门", "厦门") >= 0.45);
  assert.ok(placeNameMatchScore("西大洋水库", "西大洋水库风景区") >= 0.45);
  // 短名占比不足一半 → 视为不同实体
  assert.equal(placeNameMatchScore("鼓浪屿", "鼓浪屿耶稣君王堂"), 0);
  assert.equal(placeNameMatchScore("北岳庙", "尚客优连锁酒店"), 0);
});

// ==================== 脏目的地清洗 ====================

test("place-name: 清洗原句切片出来的假地名", () => {
  // 6 字切片产物（线上曾入库一条「用户从贵州兴」）
  assert.equal(sanitizeDestination("用户从贵州兴"), "贵州兴");
  assert.equal(sanitizeDestination("从贵州兴义"), "贵州兴义");
  // 真地名不能被削（「从江」「自贡」是县级地名）
  assert.equal(sanitizeDestination("从江"), "从江");
  assert.equal(sanitizeDestination("自贡"), "自贡");
  // 明显不是地名的直接判空
  assert.equal(sanitizeDestination("未指定"), null);
  assert.equal(sanitizeDestination("去成都玩几天"), null);
  assert.equal(sanitizeDestination("帮我安排一下"), null);
  assert.equal(sanitizeDestination(""), null);
});

test("place-name: 目的地嗅探不再把人称词粘进地名", () => {
  const req = composeTravelPlanRequest("用户从贵州兴义出发去杭州玩三天");
  assert.notEqual(req.destination, "用户从贵州兴");
  assert.equal(req.destination, "杭州");
});

// ==================== 别名命中（媒体库） ====================

test("media: 简称能取到「高德全名」条目下的图；跨目的地不串图", () => {
  // 全名条目（模拟历史上按高德名写入的媒体记录）
  travelMediaStore.addImage(
    "attraction",
    "故宫博物院",
    { url: "https://example.com/gugong.jpg", source: "curated" },
    { latitude: 39.9163, longitude: 116.3972 },
    "北京",
  );
  assert.deepEqual(travelMediaStore.imageUrls("attraction", "故宫", undefined, "北京"), [
    "https://example.com/gugong.jpg",
  ]);
  // 不同目的地必须取不到（否则就是 2026-12-09 的串图事故）
  assert.deepEqual(travelMediaStore.imageUrls("attraction", "故宫", undefined, "上海"), []);
});

// ==================== 坐标补齐（pois 表） ====================

test("coords: 缺坐标时按名称从 pois 表补齐，且只认同目的地", () => {
  const now = new Date().toISOString();
  travelPoiDb.upsertCity({
    slug: "hangzhou",
    destination: "杭州",
    centerLat: 30.2489,
    centerLng: 120.2053,
    createdAt: now,
    lastAccessedAt: now,
    accessCount: 1,
  });
  travelPoiDb.replacePois("hangzhou", [
    {
      poiId: "B0FFH1",
      type: "attraction",
      name: "西湖风景名胜区",
      latitude: 30.2431,
      longitude: 120.1502,
      address: "西湖区龙井路1号",
      payload: {},
    },
  ]);
  const svc = new PlanningService();
  const resolve = (
    svc as unknown as {
      resolvePoiCoordsFromDb: (
        name: string,
        type: "attraction",
        destination?: string,
      ) => { latitude: number; longitude: number } | null;
    }
  ).resolvePoiCoordsFromDb.bind(svc);

  // 简称 → 全名条目，坐标拿到
  assert.deepEqual(resolve("西湖", "attraction", "杭州"), {
    latitude: 30.2431,
    longitude: 120.1502,
  });
  // 同名的异地查询不能借坐标（否则图会挂到别的城市）
  assert.equal(resolve("西湖", "attraction", "上海"), null);
  // 类型不匹配也不借
  assert.equal(resolve("西湖", "hotel", "杭州"), null);
});
