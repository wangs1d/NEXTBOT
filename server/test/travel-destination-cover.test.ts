/**
 * 目的地代表性封面单测（无外部网络）：
 *
 * 行程卡海报背景的保证链（2026-12-11 用户定调）：
 * 本地图库 → 媒体库官图候选（飞猪 curated 优先，缺图时一次兜底补图，
 * 国内高德/国外 Wikimedia）→ 招牌景点实拍 → 旧主封面 → 失败返回 undefined
 * （诚实降级，不放与目的地不符的图）。旅游卡片不再使用图片搜索端口。
 *
 * 覆盖：
 *   - 封面缓存库：名称归一化命中（杭州市≈杭州）、落盘持久化、空 URL 拒绝；
 *   - resolveDestinationCover：媒体库候选命中写缓存（二次调用零请求）、
 *     全链失败返回 undefined 且不写缓存。
 *
 * fetch 全部替换为本地桩。
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

// 封面缓存指向临时目录：单例在 import 时读环境变量，必须先设再动态 import
const coverDir = mkdtempSync(join(tmpdir(), "dest-cover-test-"));
process.env.TRAVEL_MEDIA_STORE_DIR = coverDir;

const { destinationCoverStore } = await import(
  "../src/skills/travel-planning/travel-destination-cover-store.js"
);
const { travelMediaStore } = await import(
  "../src/skills/travel-planning/travel-media-store.js"
);
const { PlanningService } = await import(
  "../src/skills/travel-planning/travel-planning-service.js"
);

// ==================== fetch 桩 ====================

type FetchStub = (url: string) => Promise<Response>;

const realFetch = globalThis.fetch;
let stub: FetchStub | null = null;

function emptyPagesResponse(): Response {
  return new Response(JSON.stringify({ query: { pages: {} } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function installStub(fn: FetchStub | null): void {
  stub = fn;
  globalThis.fetch = ((input: RequestInfo | URL): Promise<Response> => {
    if (!stub) throw new Error("测试未配置 fetch 桩");
    return stub(String(input));
  }) as typeof fetch;
}

after(() => {
  globalThis.fetch = realFetch;
});

const service = new PlanningService();
const resolveCoverOn = (
  svc: PlanningService,
  dest: string,
  attractionNames: string[] = [],
): Promise<string | undefined> =>
  (svc as unknown as {
    resolveDestinationCover(
      d: string,
      c: { latitude: number; longitude: number },
      names: string[],
    ): Promise<string | undefined>;
  }).resolveDestinationCover(dest, { latitude: 30.25, longitude: 120.17 }, attractionNames);

// ==================== 封面缓存库 ====================

describe("destinationCoverStore (封面缓存)", () => {
  it("名称归一化命中：杭州市 / 带空白 都命中 杭州 的封面", () => {
    destinationCoverStore.set("杭州市", { url: "https://x/westlake.jpg", source: "wikipedia-lead" });
    assert.deepEqual(destinationCoverStore.get("杭州"), {
      url: "https://x/westlake.jpg",
      source: "wikipedia-lead",
    });
    assert.deepEqual(destinationCoverStore.get(" 杭州 "), {
      url: "https://x/westlake.jpg",
      source: "wikipedia-lead",
    });
  });

  it("落盘持久化：临时目录出现 destination-covers.json（v4 形状）且含归一化键", () => {
    const file = join(coverDir, "destination-covers.json");
    assert.ok(existsSync(file));
    const raw = JSON.parse(readFileSync(file, "utf-8")) as {
      version: number;
      covers: Record<string, { url: string }>;
    };
    assert.equal(raw.version, 4);
    assert.equal(raw.covers["杭州"]?.url, "https://x/westlake.jpg");
  });

  it("空 URL 拒绝写入：不产生坏缓存条目", () => {
    destinationCoverStore.set("空图目的地", { url: "  ", source: "wikimedia" });
    assert.equal(destinationCoverStore.get("空图目的地"), null);
  });
});

// ==================== 封面解析主链 ====================

describe("resolveDestinationCover (解析主链)", () => {
  it("媒体库官图命中：封面入库并返回（旅游卡片不再用图搜端口）", async () => {
    const dest = "杭州封面媒体库测试";
    travelMediaStore.addImage(
      "attraction",
      "西湖媒体库测试",
      { url: "https://cdn.example.com/hangzhou-panorama.jpg", source: "curated" },
      { latitude: 30.25, longitude: 120.17 },
      dest,
    );
    installStub(async (url) => {
      if (url.startsWith("https://cdn.example.com/")) {
        // 远端图下载失败 → saveRemoteAsset 返回 null，按原始 URL 入库
        return new Response("nope", { status: 404 });
      }
      throw new Error(`不应发起其它请求: ${url}`);
    });
    const svc = new PlanningService();
    const url = await resolveCoverOn(svc, dest, ["西湖媒体库测试"]);
    assert.equal(url, "https://cdn.example.com/hangzhou-panorama.jpg");
    assert.equal(destinationCoverStore.get(dest)?.url, url);

    // 二次调用零网络：图库已入库，直接本地挑图
    installStub(async (url) => {
      throw new Error(`缓存命中不应再发请求: ${url}`);
    });
    assert.equal(await resolveCoverOn(svc, dest, ["西湖媒体库测试"]), url);
  });

  it("全链未命中：返回 undefined 且不写缓存（诚实降级，不放不符图）", async () => {
    installStub(async () => emptyPagesResponse());
    const url = await resolveCoverOn(service, "荒芜封面测试乙");
    assert.equal(url, undefined);
    assert.equal(destinationCoverStore.get("荒芜封面测试乙"), null);
  });
});
