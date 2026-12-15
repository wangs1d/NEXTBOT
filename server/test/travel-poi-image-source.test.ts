import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 数据目录必须在模块导入前隔离：媒体库/POI 库都是导入即构造的单例，
// 不隔离会写穿开发机的真实数据（曾经把测试用的西湖图写进真库）。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "travel-poi-source-test-"));
process.env.TRAVEL_POI_DB_DIR = path.join(tmpRoot, "poi");
process.env.NEXTBOT_DATA_DIR = path.join(tmpRoot, "data");

// 动态导入：ESM 的静态 import 会被提升到所有顶层语句之前执行，环境变量就白设了
// （曾经因此写穿开发机真实数据：临时目录没生效，测试把西湖图写进真库）。
const { PlanningService } = await import(
  "../src/skills/travel-planning/travel-planning-service.js"
);
const { travelMediaStore } = await import(
  "../src/skills/travel-planning/travel-media-store.js"
);

/**
 * POI 配图链（2026-12-15 用户定调重建）。
 *
 * 取图顺序：**飞猪官图(curated) → 国内高德实拍 → 无图**。
 * Wikimedia 整条链路（geosearch / Commons 文本搜索 / 可达性探测）已删除，
 * 阿里云 ECS 到 en.wikipedia.org 与 commons.wikimedia.org 完全不通，留着只是
 * 让每个域外 POI 白付探测罚金再返回空。
 * 兜底不是每轮都抓：同一 POI 失败后 24h 内不再打外网，除非调用方 force。
 *
 * 全部用例离线可跑（外网调用被桩替换）。
 */

type Probe = {
  fetchRealImages(name: string, lat?: number, lon?: number): Promise<string[]>;
  fetchAmapPoiPhotos(name: string, lat?: number, lon?: number): Promise<string[]>;
  fetchFliggyOfficialImages(name: string, type: string, destination?: string): Promise<string[]>;
  localizeAndAttach(
    type: string,
    name: string,
    urls: string[],
    coords?: { latitude: number; longitude: number },
    timeoutMs?: number,
    destination?: string,
    source?: string,
  ): Promise<string[]>;
  fetchSingleWithRetry(name: string, lat?: number, lon?: number): Promise<string[]>;
};

const asProbe = (svc: PlanningService): Probe => svc as unknown as Probe;

test("官图优先：飞猪官图命中就以 curated 入库，完全不碰高德", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  const store = travelMediaStore as unknown as Probe;
  const origLocalize = store.localizeAndAttach.bind(travelMediaStore);
  let amapCalls = 0;
  let sourceUsed = "";
  probe.fetchFliggyOfficialImages = async () => ["https://img.alicdn.com/juzizhou.jpg"];
  // 入库动作走 travelMediaStore 单例（不是 this.…），桩要打在单例上；
  // 否则会真的发网络下载，用例结果取决于本机能不能连 alicdn。
  store.localizeAndAttach = async (_t, _n, urls, _c, _ms, _d, source) => {
    sourceUsed = source ?? "";
    return urls.map((u) => `/travel/media/assets/poi-x/${u.split("/").pop()}`);
  };
  probe.fetchAmapPoiPhotos = async () => {
    amapCalls++;
    return [];
  };

  try {
    const res = await svc.backfillMediaForPoi("橘子洲", "attraction", 28.18, 112.96, "长沙");
    assert.equal(res.images, 1);
    assert.equal(sourceUsed, "curated", "官图必须按 curated 档入库（展示优先级最高）");
    assert.equal(amapCalls, 0, "官图命中后不应再打高德");
  } finally {
    store.localizeAndAttach = origLocalize;
  }
});

test("官图没有 → 国内高德实拍兜底", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  let amapQueried = "";
  const store = travelMediaStore as unknown as Probe;
  const origLocalize = store.localizeAndAttach.bind(travelMediaStore);
  probe.fetchFliggyOfficialImages = async () => [];
  probe.fetchAmapPoiPhotos = async (n) => {
    amapQueried = n;
    return ["https://aos-comment.amap.com/2026img/real-photo.jpg"];
  };
  store.localizeAndAttach = async (_t, _n, urls) => urls;
  try {
    const res = await svc.backfillMediaForPoi("西湖", "attraction", 30.2489, 120.1492, "杭州");
    assert.equal(res.images, 1);
    assert.equal(amapQueried, "西湖");
  } finally {
    store.localizeAndAttach = origLocalize;
  }
});

test("域外 POI：不走高德（国内实拍源），路由到必应图搜兜底", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  let amapCalls = 0;
  probe.fetchFliggyOfficialImages = async () => [];
  probe.fetchAmapPoiPhotos = async () => {
    amapCalls++;
    return [];
  };
  // 这里只锁「路由」：境外不该碰高德。必应抓图的解析与过滤在
  // travel-bing-images.test.ts 里离线覆盖，用例本身不发外网请求。
  probe.fetchSingleWithRetry = async () => [];
  const res = await svc.backfillMediaForPoi("苏丹公园", "attraction", 4.174, 73.51, "马尔代夫");
  assert.equal(res.images, 0);
  assert.equal(amapCalls, 0, "域外点位不该走高德（国内实拍源）");
});

test("国内高德也未命中 → 空数组且不抛错", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  probe.fetchFliggyOfficialImages = async () => [];
  probe.fetchAmapPoiPhotos = async () => [];
  const imgs = await probe.fetchRealImages("某冷门国内地点", 30.0, 120.0);
  assert.deepEqual(imgs, []);
});

test("兜底失败 24h 内不重复抓取；force 手动补图可绕过", async () => {
  const svc = new PlanningService();
  let fetches = 0;
  asProbe(svc).fetchFliggyOfficialImages = async () => [];
  asProbe(svc).fetchAmapPoiPhotos = async () => {
    fetches++;
    return [];
  };

  const first = await svc.backfillMediaForPoi("节流测试冷门POI", "attraction", 30.1, 120.1, "杭州节流测试");
  assert.equal(first.images, 0);
  const second = await svc.backfillMediaForPoi("节流测试冷门POI", "attraction", 30.1, 120.1, "杭州节流测试");
  assert.equal(second.images, 0);
  assert.equal(fetches, 1, "失败后 24h 窗口内重复调用不应再打外网");

  await svc.backfillMediaForPoi("节流测试冷门POI", "attraction", 30.1, 120.1, "杭州节流测试", undefined, true);
  assert.equal(fetches, 2, "手动补图（force）应绕过节流");
});

test("空结果不重试；网络抛错重试一次", async () => {
  const svc = new PlanningService();
  let emptyCalls = 0;
  (svc as unknown as { fetchFliggyOfficialImages(): Promise<string[]> }).fetchFliggyOfficialImages =
    async () => [];
  (svc as unknown as { fetchRealImages(): Promise<string[]> }).fetchRealImages = async () => {
    emptyCalls++;
    return [];
  };
  await svc.backfillMediaForPoi("空结果测试POI", "attraction", 30.2, 120.2, "杭州空结果测试");
  assert.equal(emptyCalls, 1, "空结果不重试（避免同一份空结果打两遍）");

  let errorCalls = 0;
  const svc2 = new PlanningService();
  (svc2 as unknown as { fetchFliggyOfficialImages(): Promise<string[]> }).fetchFliggyOfficialImages =
    async () => [];
  (svc2 as unknown as { fetchRealImages(): Promise<string[]> }).fetchRealImages = async () => {
    errorCalls++;
    throw new Error("network down");
  };
  await assert.rejects(
    svc2.backfillMediaForPoi("抛错测试POI", "attraction", 30.3, 120.3, "杭州抛错测试"),
    /network down/,
  );
  assert.equal(errorCalls, 2, "网络抛错应按 300ms 退避重试 1 次后仍失败");
});

test("旧图搜端口产物在展示层被过滤（库内保留、不再下发）", () => {
  const name = "旧端口图过滤测试POI";
  const dest = "杭州旧端口测试";
  travelMediaStore.addImage("attraction", name, {
    url: "/agent/images/shared-travel-img/1700000000000-abcd.webp",
    source: "web",
  }, undefined, dest);
  travelMediaStore.addImage("attraction", name, {
    url: "/travel/media/assets/poi-x/real.jpg",
    source: "web",
  }, undefined, dest);

  assert.deepEqual(travelMediaStore.imageUrls("attraction", name, undefined, dest), [
    "/travel/media/assets/poi-x/real.jpg",
  ]);
  assert.equal(travelMediaStore.aggregate("attraction", name, dest)?.imageCount, 1);
});

test("媒体库排序：飞猪官图（curated）排在用户上传之前", () => {
  const name = "官图优先排序测试POI";
  const dest = "杭州官图优先测试";
  travelMediaStore.addImage("attraction", name, {
    url: "/travel/media/assets/poi-x/user-upload.jpg",
    source: "user",
  }, undefined, dest);
  travelMediaStore.addImage("attraction", name, {
    url: "/travel/media/assets/poi-x/flyai-official.jpg",
    source: "curated",
  }, undefined, dest);

  assert.deepEqual(travelMediaStore.imageUrls("attraction", name, undefined, dest), [
    "/travel/media/assets/poi-x/flyai-official.jpg",
    "/travel/media/assets/poi-x/user-upload.jpg",
  ]);
});

test("POI 缓存旧数据里烤死的高德图 URL 读取时被过滤（高德图退役）", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc) as unknown as {
    findCachedPOIImages(entry: unknown, type: string, poiId?: string): string[];
  };
  const entry = {
    destination: "贵阳",
    data: {
      attractions: [
        {
          id: "amap-B001",
          images: [
            "https://aos-comment.amap.com/2021img/user-photo.jpg",
            "https://store.is.autonavi.com/showpic/door-photo.png",
            "https://cdn.example.com/web-search-hit.jpg",
          ],
        },
      ],
    },
  };
  const imgs = probe.findCachedPOIImages(entry, "attraction", "amap-B001");
  assert.deepEqual(
    imgs,
    ["https://cdn.example.com/web-search-hit.jpg"],
    "amap/autonavi host 的旧实拍图必须丢弃，只放行媒体库回填的图",
  );
});
