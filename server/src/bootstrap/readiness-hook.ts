import type { FastifyInstance } from "fastify";
import { isBootPending } from "./boot-readiness.js";

/** Fail closed: initialization must never expose partially loaded state. */
export function registerReadinessGate(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?", 1)[0];
    if (["/health", "/health/live", "/health/ready"].includes(path)) return;
    if (isBootPending()) {
      return reply.code(503).header("Retry-After", "2").send({
        ok: false, code: "BOOT_NOT_READY", message: "Service is initializing; retry shortly.",
      });
    }
  });
}
