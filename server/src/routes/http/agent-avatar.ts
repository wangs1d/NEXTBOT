import { createHash } from "node:crypto";
import { getDataDir } from "../../config/data-dir.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

import { resolveActorId, isEphemeralActorId } from "../../agent/actor-id.js";

/**
 * 数字人头像账号级云端持久化（2026-12-07）。
 *
 * 背景：头像此前只活在两个地方——
 *   ① 每台设备本地文件（DigitalHumanAvatarStore，app-support 目录）；
 *   ② GPU 数字人服务的内存（avatar-talk-service，隐私定调磁盘不落头像）。
 * 生产环境没有数字人服务（②不存在），换设备/重装后 ① 也没了 →
 * 「上传的头像进应用就不在」。本端点给头像补上账号级持久层：
 *   - 换头像后客户端推 PUT（原图字节原样落盘，不做任何处理）；
 *   - 应用启动 / 进聊天页前先 GET 拉取，adoptIfChanged 收进本地（即预加载）；
 *   - 云端还没有（新账号/首次启用）但本地有 → 启动时反向补推（自愈）。
 *
 * 与 user-settings 同一套身份/落盘纪律：
 *   - 按 actor 隔离，文件名 = sha256(actorId)（不落原始 id，防目录枚举）；
 *   - 匿名/占位身份直接 400——共享桶写入是跨用户串台，绝不允许；
 *   - 登录同账号是跨设备恢复的前提（游客 inst_ 身份重装即换号，与
 *     user-settings 的边界一致）。
 */

const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

function avatarFilePath(actorId: string): string {
  const hash = createHash("sha256").update(actorId).digest("hex");
  return join(getDataDir(), "agent-avatars", `${hash}.bin`);
}

/** 按魔数识别图片类型：服务端不做任何转码，存什么回什么。 */
function contentTypeOf(bytes: Buffer): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

export function registerAgentAvatarRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { userId?: string; sessionId?: string } }>(
    "/api/agent-avatar",
    async (request, reply) => {
      const q = (request.query ?? {}) as { userId?: string; sessionId?: string };
      const actorId = resolveActorId({ userId: q.userId, sessionId: q.sessionId ?? "" });
      if (isEphemeralActorId(actorId)) {
        return reply.code(400).send({ ok: false, message: "ephemeral identity" });
      }
      const bytes = await readFile(avatarFilePath(actorId)).catch(() => null);
      if (!bytes) {
        return reply.code(404).send({ ok: false, message: "avatar not set" });
      }
      reply.header("content-type", contentTypeOf(bytes));
      reply.header("cache-control", "no-store");
      return reply.send(bytes);
    },
  );

  app.put<{
    Querystring: { userId?: string; sessionId?: string };
    Body: Buffer;
  }>(
    "/api/agent-avatar",
    { bodyLimit: MAX_AVATAR_BYTES },
    async (request, reply) => {
      const q = (request.query ?? {}) as { userId?: string; sessionId?: string };
      const actorId = resolveActorId({ userId: q.userId, sessionId: q.sessionId ?? "" });
      if (isEphemeralActorId(actorId)) {
        return reply.code(400).send({ ok: false, message: "ephemeral identity" });
      }
      const body = request.body;
      if (!body || body.length === 0) {
        return reply.code(400).send({ ok: false, message: "empty body" });
      }
      const file = avatarFilePath(actorId);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, body);
      return { ok: true, bytes: body.length };
    },
  );
}
