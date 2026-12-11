import test from "node:test";
import assert from "node:assert/strict";

import { PlanningService } from "../src/skills/travel-planning/travel-planning-service.js";

/**
 * POI 配图源链路（2026-10-12 修复；2026-12-10 必应直抓退役）。
 *
 * 背景：原链路只走 Wikimedia（geosearch + 文本搜索），而 commons/zh.wikipedia
 * 在本机网络下实测 http=000（每次 10~12s 超时）→ POI 配图覆盖率只有 3.4%，
 * 且后台回填是 3 并发 × 2 次重试，等于每个 POI 白烧 ~24s。
 *
 * 现在链路收敛为「飞猪官图（curated 种子）→ 宿主搜索端口 → Wikimedia 兜底
 * （带探测跳过，且只对国外 POI 开放——国内直接跳过）」，内置必应抓取整条退役
 * （用户定调：图源统一 + 质量升级）。这几条测试把顺序与降级行为钉住，
 * 且全部离线可跑（外网调用被桩替换）。
 */

type ImageProbe = {
  fetchRealImages(name: string, type: string, lat?: number, lon?: number, destination?: string, nameEn?: string): Promise<string[]>;
  fetchReachableImages(name: string, qualifier?: string, destination?: string, nameEn?: string, lat?: number, lon?: number): Promise<string[]>;
  fetchStockImagesFor(type: string, name: string, destination?: string): Promise<string[]>;
  fetchAmapPoiPhotos(name: string, lat?: number, lon?: number): Promise<string[]>;
  wikiImagesReachable(): Promise<boolean>;
};

/** Wikimedia 兜底桩：替换 geosearch/文章配图/文本搜索三个私有方法 */
type WikiStub = {
  wikiImagesReachable(): Promise<boolean>;
  wikimediaGeosearch(name: string, lat: number, lon: number, r: number): Promise<string[]>;
  fetchImagesFromWikiArticles(titles: string[], v: (i: unknown, t: string) => boolean): Promise<string[]>;
  wikimediaTextSearch(q: string, lat?: number, lon?: number, v?: (i: unknown, t: string) => boolean): Promise<string[]>;
};

const asProbe = (svc: PlanningService): ImageProbe => svc as unknown as ImageProbe;
const wikiStub = (svc: PlanningService, patch: Partial<WikiStub>): WikiStub =>
  Object.assign(svc as unknown as WikiStub, patch);

test("配图走注入的搜索端口（不再依赖 Wikimedia）", async () => {
  const queries: string[] = [];
  const svc = new PlanningService(undefined, {
    searchImages: async (query) => {
      queries.push(query);
      return ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"];
    },
  });
  const imgs = await asProbe(svc).fetchRealImages("楼外楼", "restaurant", 30.2553, 120.1388);
  assert.equal(imgs.length, 2);
  assert.match(imgs[0]!, /cdn\.example\.com/);
  assert.deepEqual(queries, ["楼外楼 美食"], "查询词=地名+类型限定词（2026-10-15：裸名图搜会配出不相关实拍）");
});

test("目的地参与图搜查询词：同名 POI 不再串城（马尔代夫国家博物馆≠北京）", async () => {
  const queries: string[] = [];
  const svc = new PlanningService(undefined, {
    searchImages: async (query) => {
      queries.push(query);
      return ["https://cdn.example.com/museum.jpg"];
    },
  });
  await asProbe(svc).fetchRealImages("国家博物馆", "attraction", 4.177, 73.51, "马尔代夫");
  assert.deepEqual(queries, ["马尔代夫 国家博物馆 景点"]);
});

test("境外 POI 有英文规范名时优先英文图搜（中文通用名会被本国地标抢走）", async () => {
  const queries: string[] = [];
  const svc = new PlanningService(undefined, {
    searchImages: async (query) => {
      queries.push(query);
      return ["https://cdn.example.com/museum-maldives.jpg"];
    },
  });
  await asProbe(svc).fetchRealImages(
    "国家博物馆",
    "attraction",
    4.177,
    73.51,
    "马尔代夫",
    "National Museum of Maldives",
  );
  assert.deepEqual(queries, ["National Museum of Maldives"]);
});

test("图库源不可用时用图片搜索端口按「目的地+类别」补位", async () => {
  const queries: string[] = [];
  const svc = new PlanningService(undefined, {
    searchImages: async (query) => {
      queries.push(query);
      return ["https://cdn.example.com/maldives-resort.jpg"];
    },
  });
  const urls = await asProbe(svc).fetchStockImagesFor("hotel", "索尼娃贾尼", "马尔代夫");
  assert.deepEqual(urls, ["https://cdn.example.com/maldives-resort.jpg"]);
  assert.match(queries[0] ?? "", /马尔代夫/);
});

test("图搜端口返回的水印站/图标类 URL 被过滤", async () => {
  const svc = new PlanningService(undefined, {
    searchImages: async () => [
      "https://img.shetu66.com/watermarked.png",
      "https://cdn.example.com/icon-logo.png",
      "https://cdn.example.com/real-photo.jpg",
    ],
  });
  const imgs = await asProbe(svc).fetchRealImages("苏丹公园", "attraction", 4.17, 73.51, "马尔代夫");
  assert.deepEqual(imgs, ["https://cdn.example.com/real-photo.jpg"]);
});

test("端口返回空时降级到 Wikimedia 兜底（必应直抓已退役）", async () => {
  const svc = new PlanningService(undefined, { searchImages: async () => [] });
  wikiStub(svc, {
    wikiImagesReachable: async () => true,
    wikimediaGeosearch: async () => ["File:Sultan Park A.jpg", "File:Sultan Park B.jpg"],
    fetchImagesFromWikiArticles: async () => [
      "https://upload.wikimedia.org/sultan-park-a.jpg",
      "https://upload.wikimedia.org/sultan-park-b.jpg",
    ],
  });
  // 国外坐标（马尔代夫）：国内坐标会走「高德实拍兜底」分支（见下一条用例）
  const imgs = await asProbe(svc).fetchRealImages("苏丹公园", "attraction", 4.174, 73.51);
  assert.deepEqual(imgs, [
    "https://upload.wikimedia.org/sultan-park-a.jpg",
    "https://upload.wikimedia.org/sultan-park-b.jpg",
  ]);
});

test("端口抛错不连累配图（Wikimedia 兜底而非中断）", async () => {
  const svc = new PlanningService(undefined, {
    searchImages: async () => {
      throw new Error("search port down");
    },
  });
  let wikiTouched = false;
  wikiStub(svc, {
    wikiImagesReachable: async () => {
      wikiTouched = true;
      return true;
    },
    wikimediaGeosearch: async () => ["File:SultanPark.jpg"],
    fetchImagesFromWikiArticles: async () => ["https://upload.wikimedia.org/sultan-park.jpg"],
    wikimediaTextSearch: async () => [],
  });
  const imgs = await asProbe(svc).fetchRealImages("苏丹公园", "attraction", 4.175, 73.509);
  assert.ok(wikiTouched, "端口失败后必须落到 Wikimedia 兜底");
  assert.deepEqual(imgs, ["https://upload.wikimedia.org/sultan-park.jpg"]);
});

test("端口落空（国内）→ 高德实拍兜底，不碰 Wikimedia", async () => {
  const svc = new PlanningService(undefined, { searchImages: async () => [] });
  let wikiTouched = false;
  let amapQueried = "";
  wikiStub(svc, {
    wikiImagesReachable: async () => {
      wikiTouched = true;
      return true;
    },
  });
  (svc as unknown as { fetchAmapPoiPhotos(n: string, la?: number, lo?: number): Promise<string[]> }).fetchAmapPoiPhotos =
    async (n) => {
      amapQueried = n;
      return ["https://aos-comment.amap.com/2026img/real-photo.jpg"];
    };
  const imgs = await asProbe(svc).fetchRealImages("西湖", "attraction", 30.2489, 120.1492, "杭州");
  assert.deepEqual(imgs, ["https://aos-comment.amap.com/2026img/real-photo.jpg"]);
  assert.equal(amapQueried, "西湖");
  assert.ok(!wikiTouched, "国内目的地不进 Wikimedia（不探测不抓取）");
});

test("高德兜底也未命中（国内）→ 空数组且不抛错", async () => {
  const svc = new PlanningService(undefined, { searchImages: async () => [] });
  (svc as unknown as { fetchAmapPoiPhotos(): Promise<string[]> }).fetchAmapPoiPhotos = async () => [];
  const imgs = await asProbe(svc).fetchRealImages("某冷门国内地点", "attraction", 30.0, 120.0, "杭州");
  assert.deepEqual(imgs, []);
});

test("端口没图 + Wikimedia 不可达 → 返回空数组且不抛错", async () => {
  const svc = new PlanningService(undefined, { searchImages: async () => [] });
  const probe = asProbe(svc);
  let wikimediaTouched = false;
  probe.wikiImagesReachable = async () => {
    wikimediaTouched = true;
    return false;
  };
  const imgs = await probe.fetchRealImages("某冷门地点", "attraction", 1.5, 2.5);
  assert.deepEqual(imgs, []);
  assert.ok(wikimediaTouched, "端口落空后应问一次 Wikimedia 是否可用");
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

test("POI 缓存旧数据里烤死的高德图 URL 读取时被过滤（2026-10-15 高德图退役）", async () => {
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
    "amap/autonavi host 的旧实拍图必须丢弃，只放行 web 图搜回填的图",
  );
});
