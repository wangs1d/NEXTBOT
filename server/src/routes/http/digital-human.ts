import type { FastifyInstance } from "fastify";

import {
  digitalHumanStatus,
  ensureDigitalHuman,
  releaseDigitalHuman,
} from "../../services/digital-human-autostart.js";

/**
 * 数字人服务按需生命周期（2026-12-29）。
 *
 * 数字人（avatar-talk-service / uvicorn :8765）不再随后端常驻：
 *   - POST /api/digital-human/ensure  使用数字人时调用：按需拉起 + 续租（leaseMs，默认 90s）；
 *   - POST /api/digital-human/release 关闭数字人/退出使用时调用：停进程、释放 8765 端口与显存；
 *   - GET  /api/digital-human/status  查询当前 running / ready / pid / 租约剩余时间。
 *
 * 租约是兜底：客户端异常退出没来得及 release 时，后端看门狗会在租约到期后自动回收。
 */
export function registerDigitalHumanRoutes(app: FastifyInstance): void {
  app.get("/api/digital-human/status", async () => {
    const status = await digitalHumanStatus();
    return { ok: true, ...status };
  });

  app.post("/api/digital-human/ensure", async (request) => {
    const body = (request.body ?? {}) as { leaseMs?: unknown; waitMs?: unknown };
    const result = await ensureDigitalHuman({
      leaseMs: typeof body.leaseMs === "number" ? body.leaseMs : undefined,
      waitMs: typeof body.waitMs === "number" ? body.waitMs : undefined,
    });
    return result;
  });

  app.post("/api/digital-human/release", async () => {
    const status = await releaseDigitalHuman("客户端 release");
    return { ok: true, ...status };
  });
}