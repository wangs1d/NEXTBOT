import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/**
 * 入库质量闸 + 卡片派生图（2026-12-15 主流管线：单一入口、解码判定、派生图下发）。
 *
 * 三条判据必须同时成立，任何一条破了卡片上就会出现糊图/畸形图/空图：
 *   1. 明确不可用的候选（图标、缩略图、长截图）**不入库、也不留外链**；
 *   2. 可用候选入库时**解码出真实宽高**（不信图源元数据），并生成 webp 卡片图；
 *   3. 展示层拿到的（imageUrls()[0]）是卡片图，不是 1~3MB 的原图。
 *
 * 用本地 http 服务喂真实图片字节，走完整下载→解码→派生链路（离线可跑）。
 */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "travel-media-ingest-"));
// 数据目录必须在模块导入前隔离（ESM 静态 import 会提升，故用动态 import）
process.env.TRAVEL_POI_DB_DIR = path.join(tmpRoot, "poi");
process.env.NEXTBOT_DATA_DIR = path.join(tmpRoot, "data");

const sharp = (await import("sharp")).default;
const { travelMediaStore } = await import(
  "../src/skills/travel-planning/travel-media-store.js"
);

const jpeg = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 40, g: 120, b: 90 } } })
    .jpeg({ quality: 88 })
    .toBuffer();

const server = http.createServer((req, res) => {
  const route = String(req.url ?? "");
  const spec = /^\/(\d+)x(\d+)\.jpg$/.exec(route);
  if (!spec) {
    res.statusCode = 404;
    res.end();
    return;
  }
  jpeg(Number(spec[1]), Number(spec[2]))
    .then((buf) => {
      res.setHeader("content-type", "image/jpeg");
      res.end(buf);
    })
    .catch(() => {
      res.statusCode = 500;
      res.end();
    });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
const img = (w: number, h: number) => `http://127.0.0.1:${port}/${w}x${h}.jpg`;

test.after(() => {
  server.close();
});

const coords = { latitude: 30.25, longitude: 120.15 };

test("正常图：入库并生成 webp 卡片图，展示 URL 指向卡片图", async () => {
  const out = await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点甲",
    [img(1600, 1200)],
    coords,
    undefined,
    "杭州",
    "curated",
  );
  assert.equal(out.length, 1);
  assert.match(out[0]!, /-card\.webp$/, "展示 URL 必须是卡片派生图");

  const entry = travelMediaStore.get("attraction", "测试景点甲", "杭州");
  const first = entry?.images[0];
  assert.equal(first?.width, 1600);
  assert.equal(first?.height, 1200);
  assert.equal(first?.source, "curated");
  assert.match(first?.url ?? "", /\.jpg$/, "原图留档");
  assert.match(first?.cardUrl ?? "", /-card\.webp$/);
  // 展示层取到的是卡片图
  assert.equal(
    travelMediaStore.imageUrls("attraction", "测试景点甲", undefined, "杭州")[0],
    first?.cardUrl,
  );
});

test("卡片图是长边 ≤1200 的 WebP（不裁剪：竖图不变形）", async () => {
  const out = await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点乙",
    [img(900, 1600)],
    coords,
    undefined,
    "杭州",
    "curated",
  );
  assert.equal(out.length, 1);
  const entry = travelMediaStore.get("attraction", "测试景点乙", "杭州");
  const cardUrl = entry?.images[0]?.cardUrl ?? "";
  const rel = cardUrl.replace(/^\/travel\/media\/assets\//, "");
  const file = path.join(process.env.NEXTBOT_DATA_DIR!, "travel-media", "assets", rel);
  const meta = await sharp(fs.readFileSync(file)).metadata();
  assert.equal(meta.format, "webp");
  assert.equal(Math.max(meta.width ?? 0, meta.height ?? 0), 1200);
  // 竖构图按比例缩，不是裁成 16:9
  assert.ok((meta.height ?? 0) > (meta.width ?? 0), "竖图仍是竖图");
});

test("质量闸：小图（图标/缩略图）不入库，也不留外链", async () => {
  const out = await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点丙",
    [img(120, 90)],
    coords,
    undefined,
    "杭州",
    "web",
  );
  assert.deepEqual(out, []);
  assert.equal(travelMediaStore.get("attraction", "测试景点丙", "杭州"), null);
});

test("质量闸：长截图/全景条（纵横比 >2.6）不入库", async () => {
  const out = await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点丁",
    [img(2400, 400)],
    coords,
    undefined,
    "杭州",
    "web",
  );
  assert.deepEqual(out, []);
  assert.equal(travelMediaStore.get("attraction", "测试景点丁", "杭州"), null);
});

test("主图择优：同档里像素多的排前面（展示层只取第一张）", async () => {
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点戊",
    [img(800, 600)],
    coords,
    undefined,
    "杭州",
    "web",
  );
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点戊",
    [img(2000, 1500)],
    coords,
    undefined,
    "杭州",
    "web",
  );
  const entry = travelMediaStore.get("attraction", "测试景点戊", "杭州");
  assert.equal(entry?.images[0]?.width, 2000, "2000px 那张必须排到第一");
  assert.equal(entry?.images[1]?.width, 800);
});

test("来源档优先：官图小图仍压过 web 大图（主体正确比像素更重要）", async () => {
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点己",
    [img(2400, 1800)],
    coords,
    undefined,
    "杭州",
    "web",
  );
  await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点己",
    [img(900, 675)],
    coords,
    undefined,
    "杭州",
    "curated",
  );
  const entry = travelMediaStore.get("attraction", "测试景点己", "杭州");
  assert.equal(entry?.images[0]?.source, "curated");
});

test("小图不派生：已经够小的原图不重编码（避免卡片比原图还大）", async () => {
  // 900×675 / 纯色 JPEG 只有十几 KB，长边与体积都没到派生门槛
  const out = await travelMediaStore.localizeAndAttach(
    "attraction",
    "测试景点庚",
    [img(900, 675)],
    coords,
    undefined,
    "杭州",
    "curated",
  );
  assert.equal(out.length, 1);
  assert.doesNotMatch(out[0]!, /-card\.webp$/, "小图应直接下发原图");
  const entry = travelMediaStore.get("attraction", "测试景点庚", "杭州");
  assert.equal(entry?.images[0]?.cardUrl, undefined);
  assert.equal(entry?.images[0]?.width, 900);
});
