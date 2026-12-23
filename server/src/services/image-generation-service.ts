import { getDataDir } from "../config/data-dir.js";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { loadSharp, withSharpDecodeSlot } from "./sharp-lazy.js";
import { isMediaHidden, mediaEntryOf, recordMediaSession, type MediaTurnInfo } from "./library-meta.js";

import type { ImageGenerationProvider, ImageGenerationResult, ImageGenerateInput } from "./image-generation-providers.js";
import { OpenAICompatibleImageProvider, GeminiImageProvider } from "./image-generation-providers.js";

/** 长边上限，默认 2048；0 / 负数表示不缩放。 */
function resolveStoredImageMaxEdge(): number {
  const n = Number.parseInt(process.env.AGENT_MEDIA_IMAGE_MAX_EDGE ?? "", 10);
  if (!Number.isFinite(n)) return 2048;
  return n <= 0 ? 0 : n;
}

function resolveStoredWebpQuality(): number {
  const n = Number.parseInt(process.env.AGENT_MEDIA_IMAGE_WEBP_QUALITY ?? "", 10);
  return Number.isFinite(n) ? Math.min(100, Math.max(40, n)) : 82;
}

/**
 * 统一落盘编码：EXIF 归正 → 长边限幅 → WebP/PNG。
 *
 * 单张 4096² 的照片型 PNG 解码后位图 200MB+，落盘几十 MB；两三个并发就能把
 * 容器内存顶穿。限幅 + WebP 后同样画面的落盘体积通常降到 1% 量级。
 */
async function encodeForStorage(buf: Buffer): Promise<{ data: Buffer; ext: "webp" }> {
  const sharp = await loadSharp();
  const maxEdge = resolveStoredImageMaxEdge();
  // 解码并发闸：多张图同时进来时串到 2 路，避免位图峰值把容器内存顶穿。
  const data = await withSharpDecodeSlot(async () => {
    // sequentialRead 让 libvips 顺序读入，超大原图的内存占用更可控。
    let pipeline = sharp(buf, { animated: false, sequentialRead: true }).rotate();
    if (maxEdge > 0) {
      pipeline = pipeline.resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true,
      });
    }
    // 照片类一律 WebP：体积约为 PNG 的 1/4，直接降低磁盘占用与解码内存峰值。
    return pipeline.webp({ quality: resolveStoredWebpQuality() }).toBuffer();
  });
  return { data, ext: "webp" };
}

/**
 * 图像生成服务：调用 LLM 提供商的图像接口生成图片，
 * 落盘到本地 `data/images/{actorId}/{imageId}.png` 后返回可访问 URL。
 *
 * 设计要点：
 *   - 与社交动态 / 语音消息独立目录，便于按能力域管理
 *   - 文生图走 OpenAI 兼容通道（key 复用对话 OPENAI_API_KEY）；
 *     图生图（输入参考图，照片风格化用）走 Gemini 图像模型（GEMINI_API_KEY，Nano Banana 系）
 *   - 图片下载/落盘到本地，避免上游链接 24h 过期问题
 *   - HTTP 拉流走 `/agent/images/:actorId/:fileName`（与 voice-messages 同模式）
 */
/**
 * 图片存储域：
 *   - `images`      AI 生成 / 图搜转存，7 天短保留（本地已归档，服务端只做中转）
 *   - `user-images` 用户自己发进对话的照片，30 天保留（与 WAL 同窗口）
 *
 * 两个域必须分开目录：用户照片和生成图共用 `data/images/` 会被同一条 7 天
 * TTL 一刀切——换设备/重装超过 7 天，自己发过的照片就永久拉不回了。
 */
export type ImageStorageKind = "images" | "user-images";

export class ImageGenerationService {
  private readonly storageRoot: string;
  /** 用户照片独立根目录；TTL 与 images 不同，见 media-retention-service。 */
  private readonly userStorageRoot: string;
  private readonly providers: ImageGenerationProvider[] = [];

  constructor(opts: {
    storageRoot?: string;
    userStorageRoot?: string;
    providers?: ImageGenerationProvider[];
  } = {}) {
    this.storageRoot = opts.storageRoot ?? join(getDataDir(), "images");
    this.userStorageRoot = opts.userStorageRoot ?? join(getDataDir(), "user-images");
    // 默认装载内置 provider（未配置对应 key 则各自跳过）
    const openaiCompat = new OpenAICompatibleImageProvider();
    if (openaiCompat.isEnabled()) this.providers.push(openaiCompat);
    const gemini = new GeminiImageProvider();
    if (gemini.isEnabled()) this.providers.push(gemini);
    // 允许外部注入额外 provider
    if (opts.providers) this.providers.push(...opts.providers);
  }

  isEnabled(): boolean {
    return this.providers.length > 0;
  }

  /** 取某个存储域的根目录。 */
  private rootFor(kind: ImageStorageKind): string {
    return kind === "user-images" ? this.userStorageRoot : this.storageRoot;
  }

  /**
   * 合成图片并落盘。
   *
   * @returns 成功返回 `{ ok, imageUrl, model, seed? }`；
   *          失败返回 `{ ok: false, error }`。
   */
  async generate(
    prompt: string,
    actorId: string,
    options: {
      model?: string;
      imageSize?: string;
      batchSize?: number;
      /** 归属对话：资料库按对话折叠用，缺省归入历史组。 */
      sessionId?: string;
      /** 轮次归属（2026-11-12）：资料库「每次对话一张卡」 */
      turn?: MediaTurnInfo;
    } = {},
  ): Promise<{ ok: true; imageUrl: string; model: string; seed?: number; revisedPrompt?: string } | { ok: false; error: string }> {
    if (!this.isEnabled()) {
      return { ok: false, error: "图像生成不可用：当前无可用图像 provider" };
    }
    if (!prompt.trim()) {
      return { ok: false, error: "prompt 不能为空" };
    }

    // 按优先级尝试 provider
    let lastError = "所有图像生成 provider 都失败";
    for (const provider of this.providers) {
      try {
        const result: ImageGenerationResult = await provider.generate({
          prompt,
          actorId,
          model: options.model,
          imageSize: options.imageSize,
          batchSize: options.batchSize ?? 1,
        });
        // 落盘第一张图到本地
        const localUrl = await this.storeFirstImage(result.images[0], actorId, options.sessionId, options.turn);
        return {
          ok: true,
          imageUrl: localUrl,
          model: result.model,
          seed: result.images[0].seed,
          revisedPrompt: result.images[0].revisedPrompt,
        };
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        console.warn(`[ImageGenerationService] provider ${provider.name} failed: ${lastError}`);
        // 继续尝试下一个 provider
      }
    }
    return { ok: false, error: lastError };
  }

  /**
   * 图生图：以输入参考图为底进行风格化重绘并落盘（照片风格化等内置能力用）。
   *
   * 仅会命中声明了 `supportsImageInput()` 的 provider（当前为 Gemini 图像模型）；
   * 未配置时返回明确的错误信息。
   */
  async generateFromImage(
    input: ImageGenerateInput,
    prompt: string,
    actorId: string,
    options: {
      model?: string;
      aspectRatio?: string;
      /** 归属对话：资料库按对话折叠用，缺省归入历史组。 */
      sessionId?: string;
      /** 轮次归属（2026-11-12）：资料库「每次对话一张卡」 */
      turn?: MediaTurnInfo;
    } = {},
  ): Promise<{ ok: true; imageUrl: string; model: string; seed?: number; revisedPrompt?: string } | { ok: false; error: string }> {
    if (!input?.dataBase64?.trim()) {
      return { ok: false, error: "图生图缺少输入图片数据" };
    }
    if (!input.mimeType.startsWith("image/")) {
      return { ok: false, error: `图生图输入必须是图片类型，收到 ${input.mimeType}` };
    }
    if (!prompt.trim()) {
      return { ok: false, error: "prompt 不能为空" };
    }
    const capable = this.providers.filter((p) => p.supportsImageInput?.() === true);
    if (capable.length === 0) {
      return { ok: false, error: "图生图未配置：服务端需 GEMINI_API_KEY（Gemini 图像模型 / Nano Banana）" };
    }

    let lastError = "所有图生图 provider 都失败";
    for (const provider of capable) {
      try {
        const result = await provider.generate({
          prompt,
          model: options.model,
          aspectRatio: options.aspectRatio,
          image: input,
        });
        const localUrl = await this.storeFirstImage(result.images[0], actorId, options.sessionId, options.turn);
        return {
          ok: true,
          imageUrl: localUrl,
          model: result.model,
          seed: result.images[0].seed,
          revisedPrompt: result.images[0].revisedPrompt,
        };
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        console.warn(`[ImageGenerationService] img2img provider ${provider.name} failed: ${lastError}`);
      }
    }
    return { ok: false, error: lastError };
  }

  /** 兼容两种上游返回（公网 URL / base64 数据），统一落盘为本地 PNG。 */
  private async storeFirstImage(
    image: ImageGenerationResult["images"][number],
    actorId: string,
    sessionId?: string,
    turn?: MediaTurnInfo,
  ): Promise<string> {
    if (image.url) {
      return this.downloadAndStorePng(image.url, actorId, undefined, sessionId, { turn });
    }
    if (image.base64) {
      return this.saveImageBuffer(actorId, Buffer.from(image.base64, "base64"), sessionId, turn);
    }
    throw new Error("上游返回的图片既无 url 也无 base64 数据");
  }

  /**
   * 把图片 buffer 统一转成 PNG/WebP 落盘（Gemini 系直接返回 base64 数据时使用）。
   *
   * `durable: true` 落 `data/user-images/`（用户自己发的照片，30 天保留）；
   * 缺省落 `data/images/`（AI 生成/图搜转存，7 天中转）。
   */
  async saveImageBuffer(
    actorId: string,
    buf: Buffer,
    sessionId?: string,
    turn?: MediaTurnInfo,
    opts: { libraryHidden?: boolean; durable?: boolean } = {},
  ): Promise<string> {
    const kind: ImageStorageKind = opts.durable === true ? "user-images" : "images";
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    const dir = join(this.rootFor(kind), safeActorId);
    await mkdir(dir, { recursive: true });
    const { data, ext } = await encodeForStorage(buf);
    const fileName = `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
    await writeFile(join(dir, fileName), data);
    // libraryHidden=true：用户聊天照片是附件不是能力产物，不进资料库卡片流
    recordMediaSession(actorId, "images", fileName, sessionId, opts.libraryHidden === true, turn);
    return `/agent/${kind}/${safeActorId}/${fileName}`;
  }

  /**
   * 把服务端已持有的 PNG 直接落盘（如购物流程登录/支付二维码截图），
   * 复用 data/images/{actorId}/ 目录与 /agent/images/ 静态拉流路由。
   * 命名规则与 resolveFilePath 校验保持一致：`{ts}-{uuid8}.png`。
   */
  async savePng(
    actorId: string,
    png: Buffer,
    sessionId?: string,
    opts: { libraryHidden?: boolean; turn?: MediaTurnInfo } = {},
  ): Promise<string> {
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    const dir = join(this.storageRoot, safeActorId);
    await mkdir(dir, { recursive: true });
    const fileName = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
    await writeFile(join(dir, fileName), png);
    recordMediaSession(actorId, "images", fileName, sessionId, opts.libraryHidden === true, opts.turn);
    return `/agent/images/${safeActorId}/${fileName}`;
  }

  /**
   * 记录已落盘图片所属的对话（worker 线程直接写盘的图片由主线程补记）。
   * 入参为 `/agent/images/<actor>/<file>` 形式的相对 URL。
   */
  recordImageOwner(actorId: string, imageUrl: string, sessionId?: string, turn?: MediaTurnInfo): void {
    const fileName = imageUrl.split("/").pop() ?? "";
    recordMediaSession(actorId, "images", fileName, sessionId, false, turn);
  }

  /** 把远程图片下载并统一转成 PNG 落盘，返回可访问的相对路径。 */
  async downloadAndStorePng(
    remoteUrl: string,
    actorId: string,
    timeoutMs = 30_000,
    sessionId?: string,
    opts: { libraryHidden?: boolean; turn?: MediaTurnInfo } = {},
  ): Promise<string> {
    // actorId 限制为 [a-zA-Z0-9_-]，避免路径穿越
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    const dir = join(this.storageRoot, safeActorId);
    await mkdir(dir, { recursive: true });

    // 拉远程图（上游返回公网 URL），可传入更短的预算；默认 30s 超时防止挂起
    const res = await fetch(remoteUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      throw new Error(`下载图像失败：HTTP ${res.status} ${res.statusText}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const { data, ext } = await encodeForStorage(buf);
    const imageId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
    const fileName = `${imageId}.${ext}`;
    const fullPath = join(dir, fileName);
    await writeFile(fullPath, data);
    recordMediaSession(actorId, "images", fileName, sessionId, opts.libraryHidden === true, opts.turn);

    // 返回相对路径，供客户端拼接 base URL 拉流
    return `/agent/images/${safeActorId}/${fileName}`;
  }

  /** 静态拉流时校验路径并返回绝对路径；不通过返回 null。 */
  resolveFilePath(
    actorId: string,
    fileName: string,
    kind: ImageStorageKind = "images",
  ): string | null {
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    // 文件名严格校验：时间戳-uuid8.png|webp（webp 为 2026-11 起的新默认落盘格式）
    if (!/^\d+-[a-f0-9]{8}\.(?:png|webp)$/.test(fileName)) return null;
    const root = this.rootFor(kind);
    const full = join(root, safeActorId, fileName);
    // 路径穿越防护
    const normalized = full.normalize();
    const baseDir = join(root, safeActorId).normalize();
    if (!normalized.startsWith(baseDir)) return null;
    return full;
  }

  /** 静态拉流时检查文件是否存在。 */
  async fileExists(path: string): Promise<boolean> {
    try {
      const s = await stat(path);
      return s.isFile();
    } catch {
      return false;
    }
  }

  /**
   * 缩略图（2026-11-12）：把 `/agent/images/...` 的原图按需压成窄幅 webp 并落盘缓存。
   *
   * 动机：资料库/图库网格的格子只有 100~130px，此前直接拉原图（生成图常 1~3MB
   * PNG），一屏三十张就是几十 MB —— 手机端"照片一张张慢慢浮出来"的带宽根因。
   * 客户端用 `?w=400` 请求，这里首次 sharp 压一次、落盘到 `images-thumbs/`，
   * 之后直接静态返回；文件不可变，配 immutable 长缓存。
   *
   * 与业务目录隔离（`<storageRoot>-thumbs`）：不影响 listImages 的合法文件名扫描，
   * 也不会被原图的清理/删除逻辑误删。
   *
   * 失败（sharp 不可用 / 解码失败）返回 null，调用方回退原图，展示不受影响。
   */
  async thumbnailPath(
    actorId: string,
    fileName: string,
    width: number,
    kind: ImageStorageKind = "images",
  ): Promise<string | null> {
    const source = this.resolveFilePath(actorId, fileName, kind);
    if (!source) return null;
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    const dir = join(`${this.storageRoot}-thumbs`, safeActorId);
    const target = join(dir, `${fileName.replace(/\.(?:png|webp)$/i, "")}@${width}.webp`);
    try {
      if (existsSync(target)) return target;
      await mkdir(dir, { recursive: true });
      const sharp = await loadSharp();
      // 缩略图是"一屏几十张"的并发入口：同样走解码闸，防止历史大图把内存打爆。
      const buf = await withSharpDecodeSlot(() =>
        sharp(source, { sequentialRead: true })
          .resize({ width, withoutEnlargement: true })
          .webp({ quality: 78 })
          .toBuffer(),
      );
      await writeFile(target, buf);
      return target;
    } catch {
      return null;
    }
  }

  /**
   * 列出该 actor 名下的图片（资料库聚合用）：按修改时间倒序。
   *
   * 2026-12-21 起用户照片落独立目录 `user-images/`（30 天保留），资料库要
   * 两个域一起扫，否则用户自己发的照片会从相册里消失。
   */
  listImages(actorId: string, limit = 200): Array<{
    name: string;
    size: number;
    updatedAt: string;
    url: string;
    /** 产出该图的对话 id；历史图片为空串（资料库归入「历史记录」组）。 */
    sessionId: string;
    /** 产出该图的轮次 id（chat.user_message.messageId）；主对话按轮次细分卡片用 */
    turnId: string;
    /** 用户请求原文片段（≤40 字），资料库卡片标题 */
    turnTitle: string;
    /** 图片来源：camera / gallery（用户实拍）/ generated / search（AI 生成或图搜转存） */
    source: string;
  }> {
    const safeActorId = actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
    const sources: Array<{ dir: string; urlBase: string }> = [
      { dir: join(this.storageRoot, safeActorId), urlBase: "/agent/images" },
      { dir: join(this.userStorageRoot, safeActorId), urlBase: "/agent/user-images" },
    ];
    try {
      const out: Array<{
        name: string;
        size: number;
        updatedAt: string;
        url: string;
        sessionId: string;
        turnId: string;
        turnTitle: string;
        source: string;
      }> = [];
      for (const { dir, urlBase } of sources) {
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir)) {
          // 与 resolveFilePath 校验一致：只收时间戳-uuid8.{png,webp}，避免脏文件拉流 404。
          if (!/^\d+-[a-f0-9]{8}\.(?:png|webp)$/.test(name)) continue;
          // 购物比价商品图、扫码截图等工具性图片不进资料库。
          if (isMediaHidden(actorId, "images", name)) continue;
          try {
            const st = statSync(join(dir, name));
            if (!st.isFile()) continue;
            const entry = mediaEntryOf(actorId, "images", name);
            out.push({
              name,
              size: st.size,
              updatedAt: st.mtime.toISOString(),
              url: `${urlBase}/${safeActorId}/${name}`,
              sessionId: entry?.sessionId ?? "",
              turnId: entry?.turnId ?? "",
              turnTitle: entry?.title ?? "",
              source: entry?.source ?? "generated",
            });
          } catch {
            // 单个文件 stat 失败跳过
          }
        }
      }
      out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return out.slice(0, Math.max(1, limit));
    } catch {
      return [];
    }
  }

  /** 提供给 HTTP 路由用：返回 readable stream。 */
  createReadStream(path: string) {
    return createReadStream(path);
  }
}
