/**
 * 图片归一化回归（2026-12-14 线上事故「发什么都接收不到」）。
 *
 * 事故链条：入站只校验字节数 → 9000px 手机原图（压到 <4MB）通过 → 图留在会话
 * 历史 → 每轮请求都带它 → 每轮 400「image too large…at most 8192 pixels」→
 * 每轮走 emergencyRegenerate 降级 → agent 只看得到占位文本，回「没见着正文」。
 *
 * 锁定契约：
 *   1. 超目标尺寸的图 → 等比降采样到最长边上限内，并重编码
 *   2. 已合规的小图 → 原样返回（不重编码，保住字节稳定与前缀缓存）
 *   3. maxEdge 超过 8192 硬上限 → 被夹回 8192（厂商硬限制不可越）
 *   4. 无法解析的图 → 抛可读错误；入站阶段则丢弃该帧而不是让整轮失败
 *   5. 存量历史的超大 data URL → 发送前守卫就地替换，且不修改入参对象
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import sharp from "sharp";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import {
  guardImagePartsForModel,
  normalizeDataUrlForVision,
  normalizeImageForVision,
  normalizeVisionFramesForModel,
  resetImageGuardCacheForTest,
  visionMaxEdge,
} from "../src/vision/image-normalize.js";
import type { VisionFrame } from "../src/external-model/types.js";

/** 造一张纯色 JPEG，用于确定性测试。 */
async function makeJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 120, g: 80, b: 60 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function dimsOf(buf: Buffer): Promise<{ width: number; height: number }> {
  const m = await sharp(buf).metadata();
  return { width: m.width ?? 0, height: m.height ?? 0 };
}

test("超限大图被等比降采样到目标最长边", async () => {
  const big = await makeJpeg(9000, 1200);
  const norm = await normalizeImageForVision(big, "image/jpeg", 1568);

  assert.equal(norm.resized, true, "9000px 图必须被处理");
  assert.ok(norm.width <= 1568, `宽 ${norm.width} 应 ≤ 1568`);
  assert.ok(norm.height <= 1568, `高 ${norm.height} 应 ≤ 1568`);
  const d = await dimsOf(norm.buffer);
  assert.deepEqual({ width: d.width, height: d.height }, { width: norm.width, height: norm.height });
  // 宽高比保持（9000:1200 = 7.5:1，允许 1px 取整误差）
  assert.ok(Math.abs(d.width / d.height - 7.5) < 0.05, `宽高比失真: ${d.width}x${d.height}`);
  assert.ok(norm.buffer.length < big.length, "重编码后体积应下降");
});

test("已合规的小图原样透传，不重编码", async () => {
  const small = await makeJpeg(800, 600);
  const norm = await normalizeImageForVision(small, "image/jpeg", 1568);

  assert.equal(norm.resized, false);
  assert.equal(norm.mimeType, "image/jpeg");
  assert.equal(Buffer.compare(norm.buffer, small), 0, "合规图必须字节级不变（前缀缓存依赖）");
});

test("maxEdge 超过 8192 硬上限时被夹回", async () => {
  const big = await makeJpeg(9000, 1200);
  const norm = await normalizeImageForVision(big, "image/jpeg", 20000);
  assert.ok(
    Math.max(norm.width, norm.height) <= 8192,
    `被夹回 8192 后仍超限: ${norm.width}x${norm.height}`,
  );
});

test("无法解析的图抛可读错误", async () => {
  const garbage = Buffer.from("not-an-image-at-all");
  await assert.rejects(
    () => normalizeImageForVision(garbage, "image/jpeg", 1568),
    /VISION_IMAGE_UNREADABLE|Input file contains unsupported image format|unsupported/i,
  );
});

test("默认 maxEdge 落在安全区间且不越硬上限", () => {
  const edge = visionMaxEdge();
  assert.ok(edge > 512 && edge <= 8192, `默认 maxEdge 异常: ${edge}`);
});

test("入站：坏帧被丢弃而不是让整轮失败", async () => {
  const good = await makeJpeg(4000, 1000);
  const frames: VisionFrame[] = [
    { sourceKind: "device_camera", mimeType: "image/jpeg", dataBase64: good.toString("base64") },
    { sourceKind: "device_camera", mimeType: "image/jpeg", dataBase64: "Zm9vYmFy" },
  ];

  const out = await normalizeVisionFramesForModel(frames, 1568);
  assert.ok(out, "至少保留一帧");
  assert.equal(out.length, 1, "坏帧应被丢弃");
  const d = await dimsOf(Buffer.from(out[0].dataBase64, "base64"));
  assert.ok(Math.max(d.width, d.height) <= 1568, `好帧也应按目标尺寸归一化: ${d.width}x${d.height}`);
});

test("入站：全部帧都坏时返回 undefined（等价纯文本轮）", async () => {
  const frames: VisionFrame[] = [
    { sourceKind: "device_camera", mimeType: "image/jpeg", dataBase64: "YmFk" },
  ];
  const out = await normalizeVisionFramesForModel(frames, 1568);
  assert.equal(out, undefined);
});

test("守卫：存量历史的超大 data URL 被就地归一化，且不改入参", async () => {
  resetImageGuardCacheForTest();
  const big = await makeJpeg(9000, 1200);
  const hugeUrl = `data:image/jpeg;base64,${big.toString("base64")}`;

  const original: ChatCompletionMessageParam[] = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: [
        { type: "text", text: "这是我上次去玩拍的" },
        { type: "image_url", image_url: { url: hugeUrl, detail: "auto" } },
      ],
    },
  ];

  const guarded = await guardImagePartsForModel(original, 1568);

  // 入参对象未被就地改写
  const origParts = original[1].content as { type: string; image_url?: { url: string } }[];
  assert.equal(origParts[1].image_url?.url, hugeUrl, "守卫不得修改入参对象");

  // 输出已替换
  const parts = guarded[1].content as { type: string; image_url?: { url: string } }[];
  const nextUrl = parts[1].image_url?.url ?? "";
  assert.ok(nextUrl.startsWith("data:image/"), "应是 data URL");
  assert.ok(nextUrl.length < hugeUrl.length, "归一化后应更短");
  const d = await dimsOf(Buffer.from(nextUrl.split(",")[1], "base64"));
  assert.ok(Math.max(d.width, d.height) <= 1568, `历史图应降到安全尺寸: ${d.width}x${d.height}`);
});

test("守卫：没有图片时返回原数组引用（热路径零分配）", async () => {
  const messages: ChatCompletionMessageParam[] = [
    { role: "user", content: "纯文字" },
    { role: "assistant", content: "好的" },
  ];
  const out = await guardImagePartsForModel(messages, 1568);
  assert.equal(out, messages);
});

test("守卫：合规的小图和 http URL 一律原样放过", async () => {
  resetImageGuardCacheForTest();
  const small = await makeJpeg(640, 480);
  const smallUrl = `data:image/jpeg;base64,${small.toString("base64")}`;
  const messages: ChatCompletionMessageParam[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "看看" },
        { type: "image_url", image_url: { url: smallUrl } },
        { type: "image_url", image_url: { url: "https://cdn.example.com/a.jpg" } },
      ],
    },
  ];

  const out = await guardImagePartsForModel(messages, 1568);
  assert.equal(out, messages, "无需改动时应返回原数组");
  const parts = out[0].content as { image_url?: { url: string } }[];
  assert.equal(parts[1].image_url?.url, smallUrl);
  assert.equal(parts[2].image_url?.url, "https://cdn.example.com/a.jpg");
});

test("守卫：同一张图第二次命中缓存（字符串完全一致）", async () => {
  resetImageGuardCacheForTest();
  const big = await makeJpeg(9000, 1200);
  const hugeUrl = `data:image/jpeg;base64,${big.toString("base64")}`;

  const first = await normalizeDataUrlForVision(hugeUrl, 1568);
  const second = await normalizeDataUrlForVision(hugeUrl, 1568);
  assert.equal(second, first, "缓存应返回同一结果");
  assert.notEqual(first, hugeUrl);
});

test("守卫：已归一化的图重复扫描时不再改动（幂等，热路径零工作）", async () => {
  resetImageGuardCacheForTest();
  const big = await makeJpeg(9000, 1200);
  const hugeUrl = `data:image/jpeg;base64,${big.toString("base64")}`;

  const once = await normalizeDataUrlForVision(hugeUrl, 1568);
  // 用第一遍的结果再走一次：应原样返回（已在目标尺寸内）
  const twice = await normalizeDataUrlForVision(once, 1568);
  assert.equal(twice, once, "归一化必须幂等");

  // 走完整 messages 守卫：第二次不应再产生新数组（内容已合规）
  const messages: ChatCompletionMessageParam[] = [
    { role: "user", content: [{ type: "image_url", image_url: { url: once } }] },
  ];
  const out = await guardImagePartsForModel(messages, 1568);
  assert.equal(out, messages, "已合规的图不应触发消息拷贝");
});
