import test from "node:test";
import assert from "node:assert/strict";

import { PlanningService } from "../src/skills/travel-planning/travel-planning-service.js";
import { travelMediaStore } from "../src/skills/travel-planning/travel-media-store.js";

/**
 * POI 配图兜底链（2026-12-11 用户定调）。
 *
 * 旅游卡片不再使用图片搜索端口（端口只服务日常 search_images 工具）：
 * 主源是媒体库里的飞猪官图（curated），fetchRealImages 只承担兜底——
 * 国内走「高德实拍」，国外走「Wikimedia geosearch → 文本搜索」。
 * 兜底不是每轮都抓：同一 POI 失败后 24h 内不再打外网，除非调用方 force。
 *
 * 全部用例离线可跑（外网调用被桩替换）。
 */

type Probe = {
  fetchRealImages(name: string, type: string, lat?: number, lon?: number, destination?: string, nameEn?: string): Promise<string[]>;
  fetchAmapPoiPhotos(name: string, lat?: number, lon?: number): Promise<string[]>;
  wikiImagesReachable(): Promise<boolean>;
};

type WikiStub = {
  wikiImagesReachable(): Promise<boolean>;
  wikimediaGeosearch(name: string, lat: number, lon: number, r: number): Promise<string[]>;
  fetchImagesFromWikiArticles(titles: string[], v: (i: unknown, t: string) => boolean): Promise<string[]>;
  wikimediaTextSearch(q: string, lat?: number, lon?: number, v?: (i: unknown, t: string) => boolean): Promise<string[]>;
};

const asProbe = (svc: PlanningService): Probe => svc as unknown as Probe;
const wikiStub = (svc: PlanningService, patch: Partial<WikiStub>): WikiStub =>
  Object.assign(svc as unknown as WikiStub, patch);

test("国内 POI 兜底走高德实拍，不碰 Wikimedia", async () => {
  const svc = new PlanningService();
  let wikiTouched = false;
  let amapQueried = "";
  wikiStub(svc, {
    wikiImagesReachable: async () => {
      wikiTouched = true;
      return true;
    },
  });
  asProbe(svc).fetchAmapPoiPhotos = async (n) => {
    amapQueried = n;
    return ["https://aos-comment.amap.com/2026img/real-photo.jpg"];
  };
  const imgs = await asProbe(svc).fetchRealImages("西湖", "attraction", 30.2489, 120.1492, "杭州");
  assert.deepEqual(imgs, ["https://aos-comment.amap.com/2026img/real-photo.jpg"]);
  assert.equal(amapQueried, "西湖");
  assert.ok(!wikiTouched, "国内目的地不进 Wikimedia（不探测不抓取）");
});

test("国内高德也未命中 → 空数组且不抛错", async () => {
  const svc = new PlanningService();
  asProbe(svc).fetchAmapPoiPhotos = async () => [];
  const imgs = await asProbe(svc).fetchRealImages("某冷门国内地点", "attraction", 30.0, 120.0, "杭州");
  assert.deepEqual(imgs, []);
});

test("国外 POI 兜底走 Wikimedia geosearch", async () => {
  const svc = new PlanningService();
  wikiStub(svc, {
    wikiImagesReachable: async () => true,
    wikimediaGeosearch: async () => ["Sultan Park (Malé)", "Sultan Park A"],
    fetchImagesFromWikiArticles: async () => [
      "https://upload.wikimedia.org/sultan-park-a.jpg",
      "https://upload.wikimedia.org/sultan-park-b.jpg",
    ],
    wikimediaTextSearch: async () => [],
  });
  const imgs = await asProbe(svc).fetchRealImages("苏丹公园", "attraction", 4.174, 73.51);
  assert.deepEqual(imgs, [
    "https://upload.wikimedia.org/sultan-park-a.jpg",
    "https://upload.wikimedia.org/sultan-park-b.jpg",
  ]);
});

test("geosearch 只命中 1 张时用文本搜索补位", async () => {
  const svc = new PlanningService();
  wikiStub(svc, {
    wikiImagesReachable: async () => true,
    wikimediaGeosearch: async () => ["Sultan Park (Malé)"],
    fetchImagesFromWikiArticles: async () => ["https://upload.wikimedia.org/sultan-park-a.jpg"],
    wikimediaTextSearch: async () => ["https://upload.wikimedia.org/sultan-park-c.jpg"],
  });
  const imgs = await asProbe(svc).fetchRealImages("苏丹公园", "attraction", 4.174, 73.51);
  assert.deepEqual(imgs, [
    "https://upload.wikimedia.org/sultan-park-a.jpg",
    "https://upload.wikimedia.org/sultan-park-c.jpg",
  ]);
});

test("Wikimedia 不可达 → 返回空数组且不抛错", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  let wikimediaTouched = false;
  probe.wikiImagesReachable = async () => {
    wikimediaTouched = true;
    return false;
  };
  const imgs = await probe.fetchRealImages("某冷门地点", "attraction", 1.5, 2.5);
  assert.deepEqual(imgs, []);
  assert.ok(wikimediaTouched, "国外 POI 应先问一次 Wikimedia 是否可用");
});

test("Wikimedia 跳过判定带窗口缓存：同一窗口内只探测一次", async () => {
  const svc = new PlanningService();
  const probe = asProbe(svc);
  let probes = 0;
  // 探测走真实网络的站点信息接口在 CI 上不可控，这里只锁「窗口内不重复探测」这一层
  (probe as unknown as { wikimediaJson: unknown }).wikimediaJson = async () => {
    probes++;
    return null;
  };
  const first = await probe.wikiImagesReachable();
  const second = await probe.wikiImagesReachable();
  assert.equal(first, false);
  assert.equal(second, false);
  assert.equal(probes, 1, "10 分钟窗口内不应重复探测（否则等于没熔断）");
});

test("兜底失败 24h 内不重复抓取；force 手动补图可绕过", async () => {
  const svc = new PlanningService();
  let fetches = 0;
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
  (svc as unknown as { fetchRealImages(): Promise<string[]> }).fetchRealImages = async () => {
    emptyCalls++;
    return [];
  };
  await svc.backfillMediaForPoi("空结果测试POI", "attraction", 30.2, 120.2, "杭州空结果测试");
  assert.equal(emptyCalls, 1, "空结果不重试（避免同一份空结果打两遍）");

  let errorCalls = 0;
  const svc2 = new PlanningService();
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
