import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import { getDataDir } from "../config/data-dir.js";

/**
 * 作品（Artifact）服务（2026-12-29，2026-12-30 泛化）。
 *
 * 用户在对话里让 Agent「用代码画一个圣诞树 / 做个网页 / 做一份 PDF 或幻灯片」时，
 * 聊天里不该是一屏源码或一个文件路径，而是一张**作品卡**：代码类点开在真实环境里
 * 运行，文档类直接下载。本服务把各类产物统一成作品对象：
 *
 *   - 代码作品（html/svg）：data/code-artifacts/<actor>/<id>/index.html + meta.json，
 *     无头 Chromium 截图作为卡片缩略图，`/api/code-artifacts/<id>/preview` 在客户端
 *     WebView 里真实运行（手机 / Windows 同一份 HTML）；
 *   - 文件作品（pdf/pptx/docx/xlsx/图片/压缩包…）：
 *     data/code-artifacts/<actor>/<id>/payload + meta.json，`/download` 带鉴权下载；
 *   - 卡片统一为 `artifact`（extra.artifact：预览 URL + 下载 URL + 类型/大小/文件名）。
 *
 * HTML 还可经无头 Chromium 导出 PDF（A4 文档或 16:9 幻灯片），或用 pptxgenjs 把
 * `.slide` 分页截图打包成 PPTX —— 让「PDF / 幻灯片」也能走同一条作品卡 + 下载链路。
 *
 * 落盘 + 历史回看：卡片随 pushedCards 写进 WAL/线程快照，换端重开也能看到同一张卡。
 */

export type CodeArtifactKind =
  | "html"
  | "svg"
  | "pdf"
  | "pptx"
  | "ppt"
  | "docx"
  | "doc"
  | "xlsx"
  | "xls"
  | "csv"
  | "md"
  | "txt"
  | "json"
  | "png"
  | "jpg"
  | "webp"
  | "gif"
  | "zip"
  | "other";

export type CodeArtifactRecord = {
  id: string;
  actorId: string;
  title: string;
  kind: CodeArtifactKind;
  createdAt: string;
  /** 内容视口宽高（px）；截图/卡片按此比例展示（文件类为 0）。 */
  width: number;
  height: number;
  /** 服务端相对地址（/agent/images/...）；截图失败时缺省。 */
  screenshotUrl?: string;
  /** 浅色主题下使用的同源截图（仅服务端合成的文档预览页生成）。 */
  screenshotLightUrl?: string;
  /** 作品来源：inline（对话里的代码块）/ workspace（沙盒文件）/ export（HTML 导出）。 */
  origin: "inline" | "workspace" | "export";
  /** 下载时展示的文件名（含扩展名）。 */
  fileName?: string;
  /** MIME 类型（下载响应用）。 */
  mime?: string;
  /** 文件字节数。 */
  size?: number;
};

export type CodeArtifactSourceBlock = {
  html: string;
  kind: "html" | "svg";
  lang: string;
  /** 代码块之前的最后一行说明文字（用作卡片标题候选）。 */
  titleHint: string;
};

export type MaterializeCodeArtifactInput = {
  actorId: string;
  html: string;
  kind?: "html" | "svg";
  title?: string;
  origin?: CodeArtifactRecord["origin"];
  fileName?: string;
  sessionId?: string;
  imageService?: {
    saveImageBuffer(
      actorId: string,
      buf: Buffer,
      sessionId?: string,
      turn?: unknown,
      opts?: { libraryHidden?: boolean; durable?: boolean },
    ): Promise<string>;
  } | null;
  /** 单测注入：跳过真实无头浏览器截图。 */
  skipScreenshot?: boolean;
};

export type MaterializeFileArtifactInput = {
  actorId: string;
  fileName: string;
  data: Buffer | string;
  title?: string;
  origin?: CodeArtifactRecord["origin"];
  sessionId?: string;
  imageService?: MaterializeCodeArtifactInput["imageService"];
  /** 导出 PDF/PPTX 时的源 HTML：用于生成与内容一致的 16:10 卡片首页截图。 */
  previewHtml?: string;
  /** 已渲染好的首页截图（PNG/WebP），优先于自动渲染。 */
  previewPng?: Buffer;
};

export type MaterializeArtifactResult = {
  artifact: CodeArtifactRecord;
  card: Record<string, unknown>;
};

/** @deprecated 使用 MaterializeArtifactResult；保留别名兼容既有引用。 */
export type MaterializeCodeArtifactResult = MaterializeArtifactResult;

/** 统一作品卡（extra.artifact）。 */
export const ARTIFACT_CARD_TYPE = "artifact";
/** 旧代码预览卡类型（兼容历史 WAL 与客户端 CodePreviewCard）。 */
export const CODE_PREVIEW_CARD_TYPE = "code_preview";
const ARTIFACT_ID_RE = /^art-[a-z0-9]+-[a-f0-9]{12}$/;
const MAX_HTML_CHARS = 512 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const MIME_BY_KIND: Record<string, string> = {
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  zip: "application/zip",
  other: "application/octet-stream",
};

export function mimeForArtifactKind(kind: string): string {
  return MIME_BY_KIND[kind] ?? MIME_BY_KIND.other;
}

/** 由文件名推作品类型（归一化扩展名；未知类型归 other）。 */
export function kindFromFileName(fileName: string): CodeArtifactKind {
  const m = /\.([a-zA-Z0-9]+)$/.exec(fileName.trim());
  const ext = (m?.[1] ?? "").toLowerCase();
  if (!ext) return "other";
  switch (ext) {
    case "htm":
    case "xhtml":
      return "html";
    case "markdown":
      return "md";
    case "jpeg":
      return "jpg";
    case "html":
    case "svg":
    case "pdf":
    case "pptx":
    case "ppt":
    case "docx":
    case "doc":
    case "xlsx":
    case "xls":
    case "csv":
    case "md":
    case "txt":
    case "json":
    case "png":
    case "jpg":
    case "webp":
    case "gif":
    case "zip":
      return ext as CodeArtifactKind;
    default:
      return "other";
  }
}

function safeActor(actorId: string): string {
  return actorId.replace(/[^a-zA-Z0-9_-]/g, "_") || "anonymous";
}

/** 清洗对外展示/下载用的文件名（去路径分隔符与控制字符，保留中文）。 */
export function safeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const name = cleaned || "artifact";
  if (name.length <= 96) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot > name.length - 12 ? name.slice(dot) : "";
  return `${name.slice(0, 96 - ext.length)}${ext}`;
}

export function artifactsRoot(): string {
  return join(getDataDir(), "code-artifacts");
}

function artifactDir(actorId: string, id: string): string {
  if (!ARTIFACT_ID_RE.test(id)) throw new Error("invalid artifact id");
  return join(artifactsRoot(), safeActor(actorId), id);
}

function newArtifactId(): string {
  return `art-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
}

function extOfKind(kind: CodeArtifactKind): string {
  if (kind === "other") return "bin";
  return kind;
}

/** SVG 片段包装成可独立打开的 HTML 文档（居中、自适应视口）。 */
export function wrapSvgAsHtml(svg: string): string {
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<style>",
    "html,body{margin:0;height:100%;background:#0b1020;}",
    "body{display:flex;align-items:center;justify-content:center;}",
    "svg{max-width:100%;max-height:100%;height:auto;width:auto;}",
    "</style></head><body>",
    svg,
    "</body></html>",
  ].join("\n");
}

/** 把代码块前的说明文字收成一句短标题（卡片标题不要整段长文）。 */
export function deriveArtifactTitle(textBeforeBlock: string): string {
  const lines = textBeforeBlock
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines.length > 0 ? lines[lines.length - 1] : "";
  const cleaned = last
    .replace(/```[a-zA-Z0-9_-]*\s*/g, "")
    .replace(/[#*_`>~]/g, "")
    .replace(/^[：:，,。.!！?？\-\s]+/, "")
    .replace(/[：:，,。.!！?？\s]+$/, "")
    .trim();
  if (!cleaned) return "代码作品预览";
  // 去掉「画好了大哥，」这类开场白，优先取第一个像标题的分句。
  const parts = cleaned
    .split(/[，,；;]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 18);
  const greeting = /^(画好了|做好了|搞定|好的|来啦|给你|这是|看这|哈哈|大哥|兄弟|没问题)/;
  const candidate = parts.find((s) => !greeting.test(s) && !/[？?]$/.test(s)) ?? parts[0] ?? cleaned;
  return candidate.length > 24 ? `${candidate.slice(0, 23)}…` : candidate;
}

function looksLikeHtml(body: string): boolean {
  return /<!doctype\s+html|<html[\s>]|<body[\s>]|<\/html\s*>/i.test(body);
}

function looksLikeSvg(body: string): boolean {
  return /<svg[\s>]/i.test(body) && /<\/svg\s*>/i.test(body);
}

/**
 * 从助手回复正文里抽取可渲染的 HTML/SVG 代码作品。
 * 只认围栏标注 html/htm/svg/xhtml、或内容本身就是完整 HTML/SVG 的代码块；
 * 同时支持模型没加围栏、直接贴 `<!DOCTYPE html>…</html>` / `<svg>…</svg>` 的情况。
 */
export function extractCodeArtifactsFromText(text: string): CodeArtifactSourceBlock[] {
  if (!text || !/```|<svg|<!doctype|<html/i.test(text)) return [];
  const blocks: CodeArtifactSourceBlock[] = [];
  const seen = new Set<string>();
  const pushBlock = (raw: string, lang: string, kind: "html" | "svg", titleHint: string): void => {
    const body = raw.trim();
    if (!body || body.length < 24 || body.length > MAX_HTML_CHARS) return;
    const html = kind === "svg" ? wrapSvgAsHtml(body) : body;
    if (seen.has(html)) return;
    seen.add(html);
    blocks.push({ html, kind, lang, titleHint });
  };

  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text))) {
    const lang = (m[1] || "").toLowerCase();
    const body = m[2] || "";
    const titleHint = deriveArtifactTitle(text.slice(0, m.index));
    if (lang === "svg") {
      if (looksLikeSvg(body)) pushBlock(body, lang, "svg", titleHint);
      continue;
    }
    if (lang === "html" || lang === "htm" || lang === "xhtml") {
      if (looksLikeHtml(body)) pushBlock(body, lang, "html", titleHint);
      else if (looksLikeSvg(body)) pushBlock(body, lang, "svg", titleHint);
      continue;
    }
    if (lang === "" || lang === "xml") {
      if (looksLikeHtml(body)) pushBlock(body, lang || "html", "html", titleHint);
      else if (looksLikeSvg(body)) pushBlock(body, lang || "svg", "svg", titleHint);
    }
  }
  if (blocks.length > 0) return blocks.slice(0, 2);

  // 无围栏裸 HTML 文档
  const docMatch = /<!DOCTYPE html[\s\S]*?<\/html\s*>/i.exec(text);
  if (docMatch) {
    pushBlock(docMatch[0], "html", "html", deriveArtifactTitle(text.slice(0, docMatch.index)));
    return blocks;
  }
  const svgMatch = /<svg[\s\S]*?<\/svg\s*>/i.exec(text);
  if (svgMatch && looksLikeSvg(svgMatch[0])) {
    pushBlock(svgMatch[0], "svg", "svg", deriveArtifactTitle(text.slice(0, svgMatch.index)));
  }
  return blocks;
}

/** 旧版 code_preview 卡片（历史 WAL 兼容；新作品统一用 buildArtifactCard）。 */
export function buildCodePreviewCard(record: CodeArtifactRecord): Record<string, unknown> {
  return {
    cardType: CODE_PREVIEW_CARD_TYPE,
    title: record.title,
    items: [],
    footer: record.screenshotUrl
      ? "点开查看真实渲染效果，也可保存截图"
      : "点开查看真实渲染效果",
    extra: {
      codePreview: {
        artifactId: record.id,
        title: record.title,
        kind: record.kind,
        previewUrl: `/api/code-artifacts/${record.id}/preview`,
        screenshotUrl: record.screenshotUrl ?? "",
        width: record.width,
        height: record.height,
      },
    },
  };
}

/**
 * 统一作品卡（cardType: artifact）。
 *
 * 载荷 extra.artifact：
 *   { artifactId, title, kind, fileName, mime, size,
 *     previewUrl（html/svg 才有真实运行环境）, downloadUrl,
 *     screenshotUrl（深色主题）, screenshotLightUrl（浅色主题，可选）, width, height }
 *
 * 客户端按 kind 决定展示：html/svg → 「查看真实效果」（WebView）+「下载」；
 * pdf/pptx/docx/xlsx/图片… → 「下载」。
 */
export function buildArtifactCard(record: CodeArtifactRecord): Record<string, unknown> {
  const previewable = record.kind === "html" || record.kind === "svg";
  return {
    cardType: ARTIFACT_CARD_TYPE,
    title: record.title,
    items: [],
    footer: previewable
      ? "点开查看真实效果，也可下载源文件"
      : "点下方按钮下载文件",
    extra: {
      artifact: {
        artifactId: record.id,
        title: record.title,
        kind: record.kind,
        fileName: record.fileName ?? "",
        mime: record.mime ?? mimeForArtifactKind(record.kind),
        size: record.size ?? 0,
        previewUrl: previewable ? `/api/code-artifacts/${record.id}/preview` : "",
        downloadUrl: `/api/code-artifacts/${record.id}/download`,
        screenshotUrl: record.screenshotUrl ?? "",
        ...(record.screenshotLightUrl ? { screenshotLightUrl: record.screenshotLightUrl } : {}),
        width: record.width,
        height: record.height,
      },
    },
  };
}

/** 无头 Chromium 渲染并截图；失败返回 null（截图是增强项，不阻断作品卡）。 */
export async function renderHtmlToPng(
  html: string,
  opts: { width?: number; height?: number; fixed?: boolean } = {},
): Promise<{ png: Buffer; width: number; height: number } | null> {
  if ((process.env.CODE_ARTIFACT_SCREENSHOT ?? "").toLowerCase() === "off") return null;
  let browser: import("playwright").Browser | null = null;
  try {
    const pw = await import("playwright");
    browser = await pw.chromium.launch({
      headless: true,
      timeout: 12_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const initWidth = Math.max(320, Math.min(1200, opts.width ?? 900));
    const initHeight = Math.max(300, Math.min(1600, opts.height ?? 1200));
    const context = await browser.newContext({
      viewport: { width: initWidth, height: initHeight },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 10_000 });
    await page.waitForTimeout(250);
    let width = initWidth;
    let height = initHeight;
    if (!opts.fixed) {
      const size = await page.evaluate(() => {
        const de = document.documentElement;
        const body = document.body;
        return {
          w: Math.max(de?.scrollWidth ?? 0, body?.scrollWidth ?? 0, 320),
          h: Math.max(de?.scrollHeight ?? 0, body?.scrollHeight ?? 0, 300),
        };
      });
      width = Math.max(320, Math.min(1200, Math.round(size.w)));
      height = Math.max(300, Math.min(2000, Math.round(size.h)));
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(80);
    }
    const png = (await page.screenshot({ type: "png" })) as Buffer;
    await context.close();
    return { png, width, height };
  } catch (err) {
    console.warn(
      `[code-artifact] screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  }
}

function exportDisabled(): boolean {
  return (process.env.CODE_ARTIFACT_SCREENSHOT ?? "").toLowerCase() === "off";
}

/**
 * 把 HTML 导出为 PDF（无头 Chromium）。
 *   - 普通文档：A4 竖版、12mm 页边距、保留背景色；
 *   - 幻灯片（slide=true）：16:9（13.333in × 7.5in）、无页边距，`.slide` 一页一张
 *     （自动注入打印分页样式，模型不用自己写 @media print）。
 */
export async function renderHtmlToPdf(
  html: string,
  opts: { slide?: boolean } = {},
): Promise<Buffer | null> {
  if (exportDisabled()) return null;
  const isSlide = opts.slide === true;
  let browser: import("playwright").Browser | null = null;
  try {
    const pw = await import("playwright");
    browser = await pw.chromium.launch({
      headless: true,
      timeout: 15_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const context = await browser.newContext({
      viewport: isSlide ? { width: 1280, height: 720 } : { width: 900, height: 1200 },
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 15_000 });
    if (isSlide) {
      await page.addStyleTag({
        content:
          "@media print{.slide{break-after:page;page-break-after:always;}.slide:last-child{break-after:auto;page-break-after:auto;}}",
      });
    }
    await page.waitForTimeout(300);
    const pdf = await page.pdf(
      isSlide
        ? {
            width: "13.333in",
            height: "7.5in",
            printBackground: true,
            margin: { top: "0in", right: "0in", bottom: "0in", left: "0in" },
          }
        : {
            format: "A4",
            printBackground: true,
            margin: { top: "12mm", right: "12mm", bottom: "12mm", left: "12mm" },
          },
    );
    await context.close();
    return Buffer.from(pdf);
  } catch (err) {
    console.warn(
      `[code-artifact] pdf export failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 把 HTML 幻灯片（每页 `.slide` / `[data-slide]`，1280×720）逐页截图打包成 PPTX。
 * 每页是一张全幅图片（16:9 LAYOUT_WIDE），保证视觉与网页完全一致（不可编辑）。
 * 没有 `.slide` 元素时整页作为 1 张。
 */
export async function renderHtmlToPptx(html: string): Promise<Buffer | null> {
  if (exportDisabled()) return null;
  let browser: import("playwright").Browser | null = null;
  try {
    const pw = await import("playwright");
    browser = await pw.chromium.launch({
      headless: true,
      timeout: 15_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1.5,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 15_000 });
    await page.waitForTimeout(400);
    const slides = page.locator(".slide, [data-slide]");
    const count = await slides.count();
    const pngs: Buffer[] = [];
    if (count > 0) {
      for (let i = 0; i < count; i++) {
        const el = slides.nth(i);
        await el.scrollIntoViewIfNeeded().catch(() => undefined);
        await page.waitForTimeout(80);
        pngs.push((await el.screenshot({ type: "png" })) as Buffer);
      }
    } else {
      pngs.push((await page.screenshot({ type: "png" })) as Buffer);
    }
    await context.close();

    const mod = (await import("pptxgenjs")) as unknown as {
      default?: new () => PptxLike;
    };
    const Ctor = mod.default ?? (mod as unknown as new () => PptxLike);
    const pptx = new Ctor();
    pptx.layout = "LAYOUT_WIDE";
    for (const png of pngs) {
      const slide = pptx.addSlide();
      slide.addImage({
        data: `image/png;base64,${png.toString("base64")}`,
        x: 0,
        y: 0,
        w: 13.333,
        h: 7.5,
      });
    }
    const out = await pptx.write({ outputType: "nodebuffer" });
    return Buffer.isBuffer(out) ? out : Buffer.from(out as ArrayBuffer);
  } catch (err) {
    console.warn(
      `[code-artifact] pptx export failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  }
}

type PptxLike = {
  layout: string;
  addSlide(): { addImage(opts: Record<string, unknown>): void };
  write(opts: { outputType: string }): Promise<unknown>;
};

export async function materializeCodeArtifact(
  input: MaterializeCodeArtifactInput,
): Promise<MaterializeCodeArtifactResult> {
  const html = input.html.trim();
  if (!html) throw new Error("empty artifact html");
  if (html.length > MAX_HTML_CHARS) throw new Error("artifact html too large");
  const kind: "html" | "svg" =
    input.kind ?? (looksLikeSvg(html) && !looksLikeHtml(html) ? "svg" : "html");
  const id = newArtifactId();
  const dir = artifactDir(input.actorId, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.html"), html, "utf8");

  let screenshotUrl: string | undefined;
  // 统一 16:10 横幅首屏截图（与 PDF/文档卡一致，铺满卡片宽度不出现竖条）。
  let width = PREVIEW_WIDTH;
  let height = PREVIEW_HEIGHT;
  if (!input.skipScreenshot) {
    const shot = await renderHtmlToPng(html, {
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
      fixed: true,
    });
    if (shot) {
      width = shot.width;
      height = shot.height;
      if (input.imageService) {
        try {
          screenshotUrl = await input.imageService.saveImageBuffer(
            input.actorId,
            shot.png,
            input.sessionId,
            undefined,
            { libraryHidden: true },
          );
        } catch (err) {
          console.warn(
            `[code-artifact] save screenshot failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  const title = (input.title ?? "").trim().slice(0, 48) || "代码作品预览";
  const fileName =
    input.fileName && /\.(?:html?|svg)$/i.test(input.fileName)
      ? safeFileName(input.fileName)
      : `${safeFileName(title)}.${kind === "svg" ? "svg" : "html"}`;
  const record: CodeArtifactRecord = {
    id,
    actorId: input.actorId,
    title,
    kind,
    createdAt: new Date().toISOString(),
    width,
    height,
    ...(screenshotUrl ? { screenshotUrl } : {}),
    origin: input.origin ?? "inline",
    fileName,
    mime: mimeForArtifactKind(kind),
    size: Buffer.byteLength(html, "utf8"),
  };
  await writeFile(join(dir, "meta.json"), JSON.stringify(record, null, 2), "utf8");
  return { artifact: record, card: buildArtifactCard(record) };
}

const PREVIEW_WIDTH = 960;
const PREVIEW_HEIGHT = 600;

/// 合成的文档预览页配色，与客户端 AppTheme 的 dark / warm 两套 ColorScheme 对齐。
const PREVIEW_PALETTE = {
  dark: {
    bg: "#161616",
    kicker: "#8a8a8a",
    title: "#e8e8e8",
    body: "#bebebe",
  },
  light: {
    bg: "#fdfeff",
    kicker: "#98a2b3",
    title: "#232833",
    body: "#475467",
  },
} as const;
type PreviewTheme = keyof typeof PREVIEW_PALETTE;

function escapePreviewText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function documentPreviewHtml(title: string, text: string, theme: PreviewTheme): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 40)
    .join("\n")
    .slice(0, 1600);
  const c = PREVIEW_PALETTE[theme];
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;width:${PREVIEW_WIDTH}px;height:${PREVIEW_HEIGHT}px;overflow:hidden;background:${c.bg};color:${c.title};font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif}
.wrap{padding:42px 54px;height:100%;display:flex;flex-direction:column}
.kicker{font-size:13px;color:${c.kicker};letter-spacing:.08em}
.title{font-size:30px;font-weight:600;margin:10px 0 24px;color:${c.title};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.body{font-size:16px;line-height:1.85;color:${c.body};white-space:pre-wrap;overflow:hidden}
</style></head><body><div class="wrap"><div class="kicker">DOCUMENT PREVIEW</div><div class="title">${escapePreviewText(title)}</div><div class="body">${escapePreviewText(lines)}</div></div></body></html>`;
}

/** 用 pdf.js（Chromium 内主线程 worker）渲染 PDF 第一页为 16:10 横幅截图。 */
async function renderPdfPreviewPng(buf: Buffer, theme: PreviewTheme): Promise<Buffer | null> {
  if (exportDisabled()) return null;
  let browser: import("playwright").Browser | null = null;
  try {
    const require = createRequire(import.meta.url);
    const pdfjsPath = require.resolve("pdfjs-dist/legacy/build/pdf.js");
    const workerPath = require.resolve("pdfjs-dist/legacy/build/pdf.worker.js");
    const pw = await import("playwright");
    browser = await pw.chromium.launch({
      headless: true,
      timeout: 15_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    const page = await browser.newPage({
      viewport: { width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT },
    });
    await page.setContent(
      `<html><body style="margin:0;width:${PREVIEW_WIDTH}px;height:${PREVIEW_HEIGHT}px;background:${PREVIEW_PALETTE[theme].bg};display:flex;align-items:center;justify-content:center;overflow:hidden"><canvas id="nb_pdf_canvas"></canvas></body></html>`,
    );
    await page.addScriptTag({ path: workerPath });
    await page.addScriptTag({ path: pdfjsPath });
    await page.evaluate(
      async (arg: { b64: string; width: number; height: number }) => {
        const pdfjs = (globalThis as unknown as { pdfjsLib: any }).pdfjsLib;
        const bytes = Uint8Array.from(atob(arg.b64), (c) => c.charCodeAt(0));
        const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true }).promise;
        const first = await doc.getPage(1);
        const base = first.getViewport({ scale: 1 });
        const scale = Math.min((arg.width - 40) / base.width, (arg.height - 40) / base.height);
        const vp = first.getViewport({ scale });
        const canvas = document.getElementById("nb_pdf_canvas") as HTMLCanvasElement;
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        await first.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      },
      { b64: buf.toString("base64"), width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT },
    );
    return (await page.screenshot({ type: "png" })) as Buffer;
  } catch (err) {
    console.warn(
      `[code-artifact] pdf preview failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  }
}

function stripXmlTags(xml: string): string[] {
  return xml
    .replace(/<[^>]+>/g, "\n")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 从 Office / 文本文件中提取首页内容图片或文本，供统一卡片展示。 */
async function renderDocumentPreviewPng(
  fileName: string,
  buf: Buffer,
  title: string,
  theme: PreviewTheme,
): Promise<Buffer | null> {
  const kind = kindFromFileName(fileName);
  if (kind === "pdf") return renderPdfPreviewPng(buf, theme);
  if (kind === "png" || kind === "jpg" || kind === "webp" || kind === "gif") return buf;

  let text: string | null = null;
  if (kind === "pptx" || kind === "docx" || kind === "xlsx") {
    try {
      const JSZip = (await import("jszip")).default;
      const zip = await JSZip.loadAsync(buf);
      if (kind === "pptx") {
        // 图片版 PPTX（我们导出的格式）第一页就是整页图片，直接取来做卡片封面。
        const rels = zip.file("ppt/slides/_rels/slide1.xml.rels");
        if (rels) {
          const relXml = await rels.async("string");
          const match = /Target="\.\.\/(media\/[^"]+\.(?:png|jpe?g|webp))"/i.exec(relXml);
          if (match) {
            const media = zip.file(`ppt/${match[1]}`);
            if (media) return Buffer.from(await media.async("nodebuffer"));
          }
        }
        const slide = zip.file("ppt/slides/slide1.xml");
        if (slide) text = stripXmlTags(await slide.async("string")).join("\n");
      } else if (kind === "docx") {
        const doc = zip.file("word/document.xml");
        if (doc) text = stripXmlTags(await doc.async("string")).join("\n");
      } else {
        const shared = zip.file("xl/sharedStrings.xml");
        if (shared) text = stripXmlTags(await shared.async("string")).join("\n");
      }
    } catch (err) {
      console.warn(
        `[code-artifact] office preview failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (
    kind === "csv" ||
    kind === "md" ||
    kind === "txt" ||
    kind === "json"
  ) {
    text = buf.toString("utf8");
  }
  if (!text || !text.trim()) return null;
  const shot = await renderHtmlToPng(documentPreviewHtml(title, text, theme), {
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
    fixed: true,
  });
  return shot?.png ?? null;
}

/**
 * 落盘一个文件类作品（PDF / PPTX / DOCX / XLSX / 图片 / zip …），返回可下载作品卡。
 * 原始字节写 `payload`，meta 记下载名 / MIME / 大小；同时生成 16:10 内容首页截图，
 * 让文档卡与代码作品卡长得完全一样（中间展示真实内容，点开全屏看，右下角下载）。
 */
export async function materializeFileArtifact(
  input: MaterializeFileArtifactInput,
): Promise<MaterializeArtifactResult> {
  const fileName = safeFileName(input.fileName);
  const kind = kindFromFileName(fileName);
  if (kind === "html" || kind === "svg") {
    throw new Error("html/svg 作品请使用 materializeCodeArtifact");
  }
  const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data, "utf8");
  if (buf.length === 0) throw new Error("empty artifact file");
  if (buf.length > MAX_FILE_BYTES) throw new Error("artifact file too large");
  const id = newArtifactId();
  const dir = artifactDir(input.actorId, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "payload"), buf);

  const title =
    (input.title ?? "").trim().slice(0, 48) || fileName.replace(/\.[^.]+$/, "") || "作品文件";
  let screenshotUrl: string | undefined;
  let screenshotLightUrl: string | undefined;
  if (input.imageService) {
    const saveShot = async (png: Buffer): Promise<string> =>
      input.imageService!.saveImageBuffer(
        input.actorId,
        png,
        input.sessionId,
        undefined,
        { libraryHidden: true },
      );
    try {
      // 内容自带画面（HTML 导出预览 / 图片 / PPTX 首页图）：背景由内容决定，不套主题色。
      let previewPng = input.previewPng ?? null;
      if (!previewPng && input.previewHtml?.trim()) {
        const shot = await renderHtmlToPng(input.previewHtml, {
          width: PREVIEW_WIDTH,
          height: PREVIEW_HEIGHT,
          fixed: true,
        });
        previewPng = shot?.png ?? null;
      }
      if (previewPng) {
        screenshotUrl = await saveShot(previewPng);
      } else {
        // 服务端合成的文档预览页：生成深色/浅色两套，客户端按当前主题选用。
        const darkPng = await renderDocumentPreviewPng(fileName, buf, title, "dark");
        if (darkPng) screenshotUrl = await saveShot(darkPng);
        const lightPng = await renderDocumentPreviewPng(fileName, buf, title, "light");
        if (lightPng) screenshotLightUrl = await saveShot(lightPng);
      }
    } catch (err) {
      console.warn(
        `[code-artifact] document preview failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const record: CodeArtifactRecord = {
    id,
    actorId: input.actorId,
    title,
    kind,
    createdAt: new Date().toISOString(),
    width: screenshotUrl ? PREVIEW_WIDTH : 0,
    height: screenshotUrl ? PREVIEW_HEIGHT : 0,
    ...(screenshotUrl ? { screenshotUrl } : {}),
    ...(screenshotLightUrl ? { screenshotLightUrl } : {}),
    origin: input.origin ?? "workspace",
    fileName,
    mime: mimeForArtifactKind(kind),
    size: buf.length,
  };
  await writeFile(join(dir, "meta.json"), JSON.stringify(record, null, 2), "utf8");
  return { artifact: record, card: buildArtifactCard(record) };
}

export type LoadedArtifact = {
  record: CodeArtifactRecord;
  /** html/svg 作品的内容（index.html）。 */
  html?: string;
  /** 磁盘上的文件绝对路径（html 的 index.html 或文件类的 payload）。 */
  filePath: string;
};

export async function loadArtifact(actorId: string, id: string): Promise<LoadedArtifact | null> {
  if (!ARTIFACT_ID_RE.test(id)) return null;
  const dir = artifactDir(actorId, id);
  try {
    const metaRaw = await readFile(join(dir, "meta.json"), "utf8");
    const record = JSON.parse(metaRaw) as CodeArtifactRecord;
    if (!record || record.actorId !== actorId || record.id !== id) return null;
    const kind = record.kind ?? "html";
    const isHtml = kind === "html" || kind === "svg";
    const filePath = join(dir, isHtml ? "index.html" : "payload");
    if (isHtml) {
      const html = await readFile(filePath, "utf8");
      return { record, html, filePath };
    }
    return { record, filePath };
  } catch {
    return null;
  }
}

export async function loadCodeArtifact(
  actorId: string,
  id: string,
): Promise<{ record: CodeArtifactRecord; html: string } | null> {
  const loaded = await loadArtifact(actorId, id);
  if (!loaded || loaded.html === undefined) return null;
  return { record: loaded.record, html: loaded.html };
}

/** 从助手回复正文自动产出所有作品卡（最多 2 张）。失败只记日志不抛。 */
export async function materializeCodePreviewsFromText(input: {
  actorId: string;
  text: string;
  sessionId?: string;
  imageService?: MaterializeCodeArtifactInput["imageService"];
}): Promise<MaterializeArtifactResult[]> {
  const blocks = extractCodeArtifactsFromText(input.text);
  const out: MaterializeArtifactResult[] = [];
  for (const block of blocks) {
    try {
      const res = await materializeCodeArtifact({
        actorId: input.actorId,
        html: block.html,
        kind: block.kind,
        title: block.titleHint,
        origin: "inline",
        sessionId: input.sessionId,
        imageService: input.imageService,
      });
      out.push(res);
    } catch (err) {
      console.warn(
        `[code-artifact] materialize failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return out;
}
