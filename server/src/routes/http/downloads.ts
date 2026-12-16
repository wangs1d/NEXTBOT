import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, stat, unlink, rename } from "node:fs/promises";
import { join, basename, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";

import { adminAudit, requireAdmin } from "./admin-auth.js";
import { serverRoot } from "../../config/paths.js";

/**
 * 下载文件存储目录。
 * 优先级：环境变量 DOWNLOADS_DIR → 容器内 /app/downloads → 开发时 ../downloads
 */
function downloadsDir(): string {
  if (process.env.DOWNLOADS_DIR) return resolve(process.env.DOWNLOADS_DIR);
  // Docker 容器内默认路径
  if (process.env.NODE_ENV === "production") return resolve("/app/downloads");
  return resolve(serverRoot(), "downloads");
}

/** 安全文件名 */
function safeName(raw: string): string {
  const base = basename(raw);
  // 只保留字母数字中文点和常用扩展名分隔符
  return base.replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]/g, "_").slice(0, 120);
}

/**
 * 解析单段 Range（`bytes=start-end`）。
 * 多段 / 语法不合法 / 起点越界一律返回 null —— 调用方按整包 200 响应，
 * 不用 416：客户端把 416 当下载失败，会把「Range 过期」误报成网络错误。
 */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;

  let start: number;
  let end: number;
  if (rawStart === "") {
    // 后缀区间：bytes=-500 → 最后 500 字节
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || start >= size || end < start) return null;
  if (end > size - 1) end = size - 1;
  return { start, end };
}

export function registerDownloadRoutes(app: FastifyInstance): void {
  const dir = downloadsDir();

  /**
   * GET /downloads/:file — 安装包分发端点。
   *
   * 2026-12-15 起不再对公网开放：公网下载统一走 CDN 签名域名（清单接口只向
   * 已登录账号下发签名地址）。nginx 对 /downloads/ 只放行回环；这里再核一次
   * nginx 注入的DOWNLOADS_ORIGIN_TOKEN，防止站点配置被回滚后裸链重新公开。
   * DOWNLOADS_ORIGIN_TOKEN 未配置时不校验（本地开发零配置可跑）。
   */
  app.get("/downloads/:file", async (req, reply) => {
    const originToken = process.env.DOWNLOADS_ORIGIN_TOKEN?.trim();
    if (originToken) {
      const got = req.headers["x-downloads-origin-token"];
      if (got !== originToken) {
        return reply.code(403).send({ ok: false, message: "forbidden" });
      }
    }
    const raw = String((req.params as Record<string, string>).file ?? "");
    const file = safeName(raw);
    if (!file || file !== raw) {
      return reply.code(400).send({ ok: false, message: "invalid file name" });
    }
    const target = join(dir, file);
    try {
      const s = await stat(target);
      if (!s.isFile()) throw new Error("not a file");
      const total = s.size;
      // 断点续传：164MB 全量包在移动网络下中断是常态，必须支持单段 Range
      const rangeHeader = req.headers.range;
      const range = parseRange(
        typeof rangeHeader === "string" ? rangeHeader : undefined,
        total,
      );

      reply
        .header("content-type", "application/octet-stream")
        .header("accept-ranges", "bytes")
        .header(
          "content-disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(file)}`,
        );

      if (!range) {
        return reply.header("content-length", total).send(createReadStream(target));
      }
      return reply
        .code(206)
        .header("content-length", range.end - range.start + 1)
        .header("content-range", `bytes ${range.start}-${range.end}/${total}`)
        .send(createReadStream(target, { start: range.start, end: range.end }));
    } catch {
      return reply.code(404).send({ ok: false, message: "file not found" });
    }
  });

  /** GET /api/admin/downloads/list — 列出可下载文件 */
  app.get("/api/admin/downloads/list", { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      await mkdir(dir, { recursive: true });
      const entries = await readdir(dir, { withFileTypes: true });
      const files = await Promise.all(
        entries
          .filter((e) => e.isFile())
          .map(async (e) => {
            const s = await stat(join(dir, e.name));
            return {
              file: e.name,
              name: e.name,
              size: s.size,
              modified: s.mtime.toISOString().slice(0, 10),
            };
          }),
      );
      files.sort((a, b) => b.modified.localeCompare(a.modified));
      return reply.send(files);
    } catch (err) {
      app.log.error(err, "downloads list failed");
      return reply.code(500).send("Failed to list downloads");
    }
  });

  /** POST /api/admin/downloads/upload — 上传桌面应用文件 */
  app.post("/api/admin/downloads/upload", { preHandler: requireAdmin }, async (req, reply) => {
    const data = await req.file();
    if (!data) {
      return reply.code(400).send("No file provided");
    }

    // 允许的扩展名
    const allowedExt = [".exe", ".zip", ".dmg", ".msi", ".apk", ".app", ".tar.gz", ".deb", ".rpm"];
    const ext = data.filename.toLowerCase();
    const isAllowed = allowedExt.some((a) => ext.endsWith(a));
    if (!isAllowed) {
      return reply.code(400).send(`File type not allowed. Allowed: ${allowedExt.join(", ")}`);
    }

    try {
      await mkdir(dir, { recursive: true });

      // 使用 fields 中的 name 或原始文件名
      const displayName = (data.fields?.name as any)?.value as string | undefined;
      const baseName = displayName ? safeName(displayName) : safeName(data.filename);
      const finalName = baseName;

      const tempPath = join(dir, `.upload_${Date.now()}_${finalName}`);
      const targetPath = join(dir, finalName);

      await pipeline(data.file, createWriteStream(tempPath));

      // 如果目标文件已存在，先删除
      try {
        await unlink(targetPath);
      } catch {
        // 不存在则忽略
      }

      await rename(tempPath, targetPath);

      const size = (await stat(targetPath)).size;
      app.log.info(`download uploaded: ${finalName} (${size} bytes)`);
      await adminAudit("downloads.upload", { file: finalName, size }, req);
      return reply.send({ ok: true, file: finalName, url: `/downloads/${encodeURIComponent(finalName)}` });
    } catch (err) {
      app.log.error(err, "download upload failed");
      return reply.code(500).send("Upload failed");
    }
  });

  /** DELETE /api/admin/downloads/:file — 删除文件 */
  app.delete<{ Params: { file: string } }>(
    "/api/admin/downloads/:file",
    { preHandler: requireAdmin },
    async (req, reply) => {
      const name = safeName(req.params.file);
      const path = join(dir, name);

      try {
        await unlink(path);
        app.log.info(`download deleted: ${name}`);
        await adminAudit("downloads.delete", { file: name }, req);
        return reply.send({ ok: true });
      } catch {
        return reply.code(404).send("File not found");
      }
    },
  );
}
