// HTTP 路由：Agent 专属页的「人设」档案。
//
//   GET  /api/agent-archive/soul
//        → { doc: SOUL.md 的分层结构, entries: 演化层键值 }
//   POST /api/agent-archive/soul        {key,value}           改一条处事层默契
//   POST /api/agent-archive/soul-doc    {section,line,text}   改冻结层某一句
//
// 边界：
//   - 冻结层 agent/SOUL.md 与演化层 disposition.md 是**两份真实文件**，这里
//     不加第三个人格源，人格出口仍唯一（buildPersonaPrompt）；
//   - 冻结层只按「句」改写，标题结构不让动（改坏了整份人格就散了）；
//   - 处置层是**部署级**的（data/profile/soul，不分账号）——单人部署无感，
//     多账号部署下改动对所有账号生效，UI 侧需要如实说明。
import type { FastifyInstance } from "fastify";

import {
  readDispositionEntries,
  readSoulDoc,
  updateSoulDocLine,
  upsertDispositionEntry,
} from "../../agent/soul-store.js";

export function registerAgentArchiveRoutes(app: FastifyInstance): void {
  app.get("/api/agent-archive/soul", async () => {
    return {
      ok: true,
      doc: readSoulDoc(),
      entries: readDispositionEntries(),
    };
  });

  app.post("/api/agent-archive/soul", async (request, reply) => {
    const body = (request.body ?? {}) as { key?: string; value?: string };
    const key = String(body.key ?? "").trim();
    const value = String(body.value ?? "");
    if (!key) return reply.code(400).send({ ok: false, error: "key required" });
    const entries = upsertDispositionEntry(key, value);
    if (!entries) {
      return reply.code(400).send({
        ok: false,
        error: "键 1-12 字、值 1-60 字；条目上限 12 条",
      });
    }
    return { ok: true, entries };
  });

  app.post("/api/agent-archive/soul-doc", async (request, reply) => {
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
    if (!updateSoulDocLine(section, line, text)) {
      return reply.code(400).send({
        ok: false,
        error: "改写失败：句子 1-200 字，且段/行必须存在",
      });
    }
    return { ok: true, doc: readSoulDoc() };
  });
}
