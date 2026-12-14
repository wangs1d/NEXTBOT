/**
 * 端到端复现验证（2026-12-14 事故）：9000px 手机原图 → 入站 → 历史 → 请求。
 * 直接调用真实模块，不 mock，确认发往模型的每张图最长边 ≤ 8192（厂商硬限）。
 *
 * 运行：node --import tsx scripts/verify-vision-size-fix.ts
 */
import sharp from "sharp";

import { sanitizeVisionFramesFromWire } from "../src/vision/sanitize-vision-frames.js";
import {
  guardImagePartsForModel,
  normalizeVisionFramesForModel,
  visionMaxEdge,
} from "../src/vision/image-normalize.js";
import { openAiUserContentFromTurn } from "../src/external-model/build-user-message-content.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

const HARD_LIMIT = 8192; // 报错原文：must each be at most 8192 pixels

async function jpeg(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 90, g: 110, b: 130 } } })
    .jpeg({ quality: 92 })
    .toBuffer();
}

function dataUrlOf(buf: Buffer, mime = "image/jpeg"): string {
  return `data:${mime};base64,${buf.toString("base64")}`;
}

async function maxEdgeOfDataUrl(url: string): Promise<number> {
  const b64 = url.slice(url.indexOf(",") + 1);
  const m = await sharp(Buffer.from(b64, "base64")).metadata();
  return Math.max(m.width ?? 0, m.height ?? 0);
}

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function main(): Promise<void> {
  console.log(`默认归一化最长边 = ${visionMaxEdge()}px（硬上限 ${HARD_LIMIT}px）\n`);

  // ── 场景 1：全新一张 9000×3000 手机原图入站 ──
  const raw = await jpeg(9000, 3000);
  console.log(`[入站] 原图 ${(raw.length / 1024).toFixed(0)}KB, 9000x3000`);

  const sanitized = sanitizeVisionFramesFromWire([
    { sourceKind: "device_camera", mimeType: "image/jpeg", dataBase64: raw.toString("base64") },
  ]);
  const normalized = await normalizeVisionFramesForModel(sanitized);
  check("入站后仍有帧", (normalized?.length ?? 0) === 1);

  const userTurnContent = openAiUserContentFromTurn({
    text: "这是我上次拍的",
    visionFrames: normalized,
  });
  const parts = Array.isArray(userTurnContent) ? userTurnContent : [];
  const imageParts = parts.filter((p) => p.type === "image_url");
  check("用户轮注入 1 张图", imageParts.length === 1);

  const inboundEdge = await maxEdgeOfDataUrl(
    (imageParts[0] as { image_url: { url: string } }).image_url.url,
  );
  check(`入站图最长边 ≤ ${HARD_LIMIT}`, inboundEdge <= HARD_LIMIT, `${inboundEdge}px`);
  check(`入站图落在舒适区 ${visionMaxEdge()}px`, inboundEdge <= visionMaxEdge(), `${inboundEdge}px`);

  // ── 场景 2：存量历史里已经躺着那张 9000px 坏图（事故现场） ──
  const poisonedHistory: ChatCompletionMessageParam[] = [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "之前那次" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "这是我上次去出去玩的时候拍的" },
        { type: "image_url", image_url: { url: dataUrlOf(raw), detail: "auto" } },
      ],
    },
  ];

  const beforeEdge = await maxEdgeOfDataUrl(
    ((poisonedHistory[2].content as { image_url?: { url: string } }[])[1].image_url?.url) ?? "",
  );
  check("存量历史确实是坏图（复现事故）", beforeEdge > HARD_LIMIT, `${beforeEdge}px > ${HARD_LIMIT}px`);

  const guarded = await guardImagePartsForModel(poisonedHistory);
  const afterUrl =
    (guarded[2].content as { image_url?: { url: string } }[])[1].image_url?.url ?? "";
  const afterEdge = await maxEdgeOfDataUrl(afterUrl);
  check("守卫后历史图 ≤ 硬上限", afterEdge <= HARD_LIMIT, `${afterEdge}px`);
  check(`守卫后历史图 ≤ ${visionMaxEdge()}px`, afterEdge <= visionMaxEdge(), `${afterEdge}px`);

  const origUrl =
    (poisonedHistory[2].content as { image_url?: { url: string } }[])[1].image_url?.url ?? "";
  check("守卫未改写入参对象", origUrl.length > 0 && origUrl !== afterUrl);

  // ── 场景 3：整条请求扫描（模拟 provider 发出前） ──
  const everyImageOk = (
    await Promise.all(
      guarded.flatMap((m) =>
        Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === "image_url")
              .map(async (p) => {
                const u = (p as { image_url: { url: string } }).image_url.url;
                return u.startsWith("data:") ? (await maxEdgeOfDataUrl(u)) <= HARD_LIMIT : true;
              })
          : [],
      ),
    )
  ).every(Boolean);
  check("整条请求内所有图均合规（不会再 400）", everyImageOk);

  console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
