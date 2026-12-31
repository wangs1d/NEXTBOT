import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import {
  loadArtifact,
  loadCodeArtifact,
  mimeForArtifactKind,
} from "../../services/code-artifact-service.js";

/** Content-Disposition：ASCII 回退名 + RFC 5987 UTF-8 文件名（中文名安全）。 */
function attachmentHeader(fileName: string, fallbackExt: string): string {
  const fallback = `artifact.${fallbackExt || "bin"}`;
  const encoded = encodeURIComponent(fileName) || fallback;
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * 作品路由（2026-12-29，2026-12-30 扩展下载）。
 *
 * - GET /api/code-artifacts/:id/preview  —— 代码作品（html/svg）在客户端 WebView 里
 *   真实运行；周界鉴权 `?token=` 落同站 Cookie；CSP sandbox 让作品脚本跑在独立源，
 *   碰不到本服务接口与 Cookie。
 * - GET /api/code-artifacts/:id/download —— 任意作品（代码源文件 / PDF / PPTX / DOCX /
 *   XLSX / 图片 / zip…）带鉴权下载：Content-Disposition attachment + 正确 MIME。
 * - GET /api/code-artifacts/:id          —— 作品元信息。
 *
 * 归属校验：只允许作品所属 actor 访问，他人拿到 id 也 404。
 */
export function registerCodeArtifactRoutes(app: FastifyInstance): void {
  app.get<{ Params: { id: string } }>(
    "/api/code-artifacts/:id/preview",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const loaded = await loadCodeArtifact(actorId, request.params.id);
      if (!loaded) {
        return reply.code(404).send({ ok: false, error: "作品不存在或已失效" });
      }
      void reply.header("Content-Type", "text/html; charset=utf-8");
      void reply.header("Cache-Control", "no-store");
      void reply.header("X-Content-Type-Options", "nosniff");
      // sandbox allow-scripts：作品脚本可运行（动画/交互），但页面处于不透明源，
      // 不能以同源身份调用后端 API（即使浏览器带了 Cookie）。
      void reply.header(
        "Content-Security-Policy",
        "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox",
      );
      return reply.send(loaded.html);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/code-artifacts/:id/download",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const loaded = await loadArtifact(actorId, request.params.id);
      if (!loaded) {
        return reply.code(404).send({ ok: false, error: "作品不存在或已失效" });
      }
      const info = await stat(loaded.filePath).catch(() => null);
      if (!info?.isFile()) {
        return reply.code(404).send({ ok: false, error: "作品文件已失效" });
      }
      const record = loaded.record;
      const htmlKind = record.kind === "html" || record.kind === "svg";
      const fileName =
        record.fileName || `${record.title || "artifact"}.${htmlKind ? record.kind : "bin"}`;
      const ext =
        /\.([a-zA-Z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase() || (htmlKind ? "html" : "bin");
      void reply.header("Content-Type", record.mime ?? mimeForArtifactKind(record.kind ?? "other"));
      void reply.header("Content-Disposition", attachmentHeader(fileName, ext));
      void reply.header("Content-Length", String(info.size));
      void reply.header("Cache-Control", "no-store");
      void reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(createReadStream(loaded.filePath));
    },
  );

  // 作品元信息（调试/自动化验证用；不返回正文）
  app.get<{ Params: { id: string } }>(
    "/api/code-artifacts/:id",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const loaded = await loadArtifact(actorId, request.params.id);
      if (!loaded) {
        return reply.code(404).send({ ok: false, error: "作品不存在或已失效" });
      }
      return { ok: true, artifact: loaded.record };
    },
  );
}
