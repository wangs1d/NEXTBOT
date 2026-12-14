

import sharp from "sharp";
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

import type { VisionFrame } from "../external-model/types.js";

/**
 * 视觉图片归一化（2026-12-14 根修「发什么都接收不到」）：
 *
 * 背景——线上事故 `.messages[8].content[2]: The image is too large to process:
 * its width and height must each be at most 8192 pixels`。入站只校验了**字节数**，
 * 一张 9000px 的手机原图压到 3MB 也能过关，然后一直留在会话历史里，此后每一轮
 * 请求都带着它 → 每轮 400 → 每轮走 emergencyRegenerate 降级 → agent 只看得到
 * 「（用户发送了摄像头/配图画面…）」占位文本，于是回「没见着正文/接收不到」。
 *
 * 主流做法（OpenAI/Claude/Gemini 一致）：**成本与失败都由像素面积决定，不是文件
 * 字节**。所以入站一律按最长边等比降采样到模型舒适区（默认 1568，Claude 标准层
 * 同口径），重编码时顺带应用 EXIF 方向并剥离元数据（sharp 默认不保留 metadata）。
 *
 * 两层防线：
 *   1. 入站 normalizeVisionFramesForModel —— 新图不再超限；
 *   2. 发送前 guardImagePartsForModel —— 存量历史里的坏图在请求前就地修好，
 *      不需要迁移落盘数据，也不必让用户换会话。
 */

const HARD_MAX_EDGE = 8192;
/** 默认最长边：与 Claude 标准视觉层、OpenAI 2048 方框下的最优区间对齐。 */
const DEFAULT_MAX_EDGE = 1568;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 归一化目标最长边（受硬上限约束，可用 AGENT_VISION_MAX_EDGE 覆盖）。 */
export function visionMaxEdge(): number {
  return Math.min(HARD_MAX_EDGE, envInt("AGENT_VISION_MAX_EDGE", DEFAULT_MAX_EDGE));
}

function visionMaxBytes(): number {
  return Math.min(
    12 * 1024 * 1024,
    envInt("AGENT_VISION_MAX_BYTES_PER_FRAME", DEFAULT_MAX_BYTES),
  );
}

export type NormalizedImage = {
  buffer: Buffer;
  mimeType: string;
  width: number;
  height: number;
  /** 是否真的发生了缩放/重编码；false 时 buffer 就是入参原样。 */
  resized: boolean;
};

/**
 * 按最长边等比降采样 + 重编码。已在目标尺寸内的图**原样返回**（不重编码）：
 * 保住画质、保住前缀缓存里的字节稳定性，也省掉每轮无谓的 CPU。
 *
 * @throws Error 图片无法解析（sharp 读不到尺寸）或重编码后仍超硬上限/体积上限。
 */
export async function normalizeImageForVision(
  input: Buffer,
  mimeType: string,
  maxEdge: number = visionMaxEdge(),
): Promise<NormalizedImage> {
  if (!input.length) throw new Error("VISION_EMPTY_IMAGE");
  const meta = await sharp(input).metadata().catch(() => null);
  const width = meta?.width ?? 0;
  const height = meta?.height ?? 0;
  if (!width || !height) {
    throw new Error("VISION_IMAGE_UNREADABLE: 无法解析图片尺寸");
  }

  const targetEdge = Math.min(HARD_MAX_EDGE, Math.max(64, maxEdge));
  const longest = Math.max(width, height);
  if (longest <= targetEdge) {
    // 尺寸合规：仅在体积超标时才重编码，否则原样透传。
    if (input.length <= visionMaxBytes()) {
      return { buffer: input, mimeType, width, height, resized: false };
    }
  }

  // EXIF 方向在 resize 之前应用（rotate 不带参数 = 按 EXIF 自动摆正），
  // 随后编码不带 metadata → GPS/相机信息一并剥离。
  const pipeline = sharp(input)
    .rotate()
    .resize({
      width: targetEdge,
      height: targetEdge,
      fit: "inside",
      withoutEnlargement: true,
    });

  const lower = mimeType.trim().toLowerCase();
  // 保留族系：JPEG 走 JPEG（照片压缩率高）；PNG/WebP 走 WebP（保住截图文字与
  // 透明通道，三家厂都支持 WebP）。绝不把带 alpha 的图转成 JPEG——那会变黑底。
  const encodeAsJpeg = lower === "image/jpeg";
  const out = encodeAsJpeg
    ? await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer()
    : await pipeline.webp({ quality: 85 }).toBuffer();

  if (out.length > visionMaxBytes()) {
    throw new Error(
      `VISION_IMAGE_TOO_LARGE: 归一化后仍超过 ${visionMaxBytes()} 字节（原 ${input.length} 字节）`,
    );
  }
  const outMeta = await sharp(out).metadata();
  const outWidth = outMeta.width ?? 0;
  const outHeight = outMeta.height ?? 0;
  if (Math.max(outWidth, outHeight) > HARD_MAX_EDGE) {
    throw new Error(
      `VISION_IMAGE_TOO_LARGE: 归一化后边长 ${Math.max(outWidth, outHeight)}px 仍超 ${HARD_MAX_EDGE}px 上限`,
    );
  }

  return {
    buffer: out,
    mimeType: encodeAsJpeg ? "image/jpeg" : "image/webp",
    width: outWidth,
    height: outHeight,
    resized: true,
  };
}

/**
 * 入站归一化：把 WebSocket 传来的帧逐张降到模型安全尺寸。
 * 单帧不可解析/归一化失败 → 丢弃该帧并记日志，绝不因此让整轮对话失败
 * （用户宁可少一张图，也不该「什么都发不出去」）。
 */
export async function normalizeVisionFramesForModel(
  frames: VisionFrame[] | undefined,
  maxEdge: number = visionMaxEdge(),
): Promise<VisionFrame[] | undefined> {
  if (!frames?.length) return frames;
  const out: VisionFrame[] = [];
  for (const frame of frames) {
    try {
      const buf = Buffer.from(frame.dataBase64, "base64");
      const norm = await normalizeImageForVision(buf, frame.mimeType, maxEdge);
      out.push({
        ...frame,
        mimeType: norm.mimeType,
        dataBase64: norm.resized ? norm.buffer.toString("base64") : frame.dataBase64,
      });
    } catch (err) {
      console.warn(
        `[vision-normalize] 丢弃无法归一化的帧 source=${frame.sourceId ?? frame.sourceKind}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return out.length ? out : undefined;
}

// ── 发送前守卫（存量历史兜底） ────────────────────────────────────────────
// 守卫每轮都会扫历史里的图，如果每次都对整段 base64 做 sha1 + 解码，几 MB 的图
// 会稳定吃掉每轮几十毫秒。改用「长度 + 首尾片段」组成的廉价键：同图必然同键，
// 不同图撞键概率可忽略；命中后直接返回，热路径零解码。
const dataUrlCache = new Map<string, string>();
const DATA_URL_CACHE_MAX = 128;

/** 廉价内容键（避免对 MB 级 base64 做完整哈希）。 */
function cheapContentKey(b64: string): string {
  return `${b64.length}:${b64.slice(0, 64)}:${b64.slice(-64)}`;
}

/** 测试用：清空守卫缓存。 */
export function resetImageGuardCacheForTest(): void {
  dataUrlCache.clear();
}

/**
 * 把一条 `data:image/...;base64,...` 归一化；非 data URL、非受支持格式、
 * 或解码失败一律**原样返回**——守卫只做减法，绝不因为一张坏图打断请求。
 */
export async function normalizeDataUrlForVision(
  url: string,
  maxEdge: number = visionMaxEdge(),
): Promise<string> {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(url);
  if (!match) return url;
  const mime = match[1].toLowerCase();
  if (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/webp") return url;

  const b64 = match[2];
  const key = cheapContentKey(b64);
  const cached = dataUrlCache.get(key);
  if (cached) return cached;

  let buf: Buffer;
  try {
    buf = Buffer.from(b64, "base64");
  } catch {
    return url;
  }
  if (!buf.length) return url;

  let result = url;
  try {
    const norm = await normalizeImageForVision(buf, mime, maxEdge);
    if (norm.resized) {
      result = `data:${norm.mimeType};base64,${norm.buffer.toString("base64")}`;
    }
  } catch (err) {
    console.warn(
      `[vision-normalize] 历史图守卫跳过（保留原样）: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    // 解不开的图保留原样也不会更糟；真超限时 provider 还有自己的容错。
  }

  if (dataUrlCache.size >= DATA_URL_CACHE_MAX) {
    const oldest = dataUrlCache.keys().next().value;
    if (oldest) dataUrlCache.delete(oldest);
  }
  dataUrlCache.set(key, result);
  return result;
}

/**
 * 请求发出前的最后一道闸：扫描 messages 里所有 image_url 的 data URL，超限/
 * 超体积的就地换成归一化后的版本。
 *
 * 不修改入参对象：只有真正改动过的消息才浅拷贝，没图/图合规时直接返回原数组
 * ——热路径零额外分配。
 */
export async function guardImagePartsForModel(
  messages: ChatCompletionMessageParam[],
  maxEdge: number = visionMaxEdge(),
): Promise<ChatCompletionMessageParam[]> {
  let result: ChatCompletionMessageParam[] | null = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!Array.isArray(msg.content)) continue;
    let parts: ChatCompletionContentPart[] | null = null;

    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j];
      if (part?.type !== "image_url") continue;
      const imageUrl = part.image_url;
      const raw = typeof imageUrl === "string" ? imageUrl : imageUrl?.url;
      if (typeof raw !== "string" || !raw.startsWith("data:")) continue;

      const next = await normalizeDataUrlForVision(raw, maxEdge);
      if (next === raw) continue;

      parts = parts ?? ([...msg.content] as ChatCompletionContentPart[]);
      parts[j] = {
        type: "image_url",
        image_url: {
          ...(typeof imageUrl === "object" && imageUrl ? imageUrl : {}),
          url: next,
        },
      };
    }

    if (parts) {
      result = result ?? [...messages];
      result[i] = { ...msg, content: parts } as ChatCompletionMessageParam;
    }
  }

  return result ?? messages;
}
