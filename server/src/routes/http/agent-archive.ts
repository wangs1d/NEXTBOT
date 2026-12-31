// HTTP 路由：Agent 专属页的「人设」档案（只读人格文档 SOUL.md）。
//
//   GET  /api/agent-archive/soul      → { doc: SOUL.md 的分层结构 }
//   POST /api/agent-archive/soul-doc  {section,line,text} 改冻结层某一句
//
// 边界：
//   - 人格只有一份冻结文档 agent/SOUL.md，这里不加第二个人格源，人格出口仍唯一
//     （buildPersonaPrompt）；
//   - 冻结层只按「句」改写，标题结构不让动（改坏了整份人格就散了）；
//   - 按账号隔离：profile/soul/actors/<actor>/SOUL.md，读写一律用请求者自己的 actorId。
//   - 2026-12-31：处事层（disposition.md）及其读写接口（/soul、/soul/delete）整体删除，
//     记忆/画像不得再改写人设。
import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import { readSoulDocForUi, updateSoulDocLine } from "../../agent/soul-store.js";

export function registerAgentArchiveRoutes(app: FastifyInstance): void {
  app.get("/api/agent-archive/soul", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return {
      ok: true,
      doc: readSoulDocForUi(actorId),
    };
  });

  app.post("/api/agent-archive/soul-doc", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = (request.body ?? {}) as {
      section?: unknown;
      line?: unknown;
      text?: unknown;
    };
    const section = Number(body.section);
    const line = Number(body.line);
    const text = String(body.text ?? "");
    if (!Number.isInteger(section) || !Number.isInteger(line)) {
      return reply.code(400).send({ ok: false, error: "section/line must be integers" });
    }
    if (!updateSoulDocLine(section, line, text, actorId)) {
      return reply.code(400).send({
        ok: false,
        error: "改写失败：句子 1-200 字，且段/行必须存在",
      });
    }
    return { ok: true, doc: readSoulDocForUi(actorId) };
  });
}
