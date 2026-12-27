// HTTP 路由：记忆管理（记忆可见、可改、可纠错）
//
//   GET  /api/memory/items?q=&limit=    列出请求者自己的长期记忆（可选关键词过滤）
//   POST /api/memory/update      {id,content}   编辑一条记忆（mem0 原生 update，向量同步重建）
//   POST /api/memory/delete      {id}           删除一条记忆（bridge 调和 + 强化侧表级联回收）
//   GET  /api/memory/profile     读取"我对用户的理解"（USER_PROFILE.md）
//
// 身份（2026-12-12）：actorId 一律从请求凭据裁决（`requireActor`）。此前这些
// 路由直接读 query/body 里的 actorId——周界开着时恰好被钉死，但只要走到公开面
// 或 hook 没覆盖，裸传别人邮箱就能读、改、删别人的全部长期记忆。
// 单条 memory id 还要过 `memoryEntryBelongsTo`：不能凭一个 id 改别人的条目。
//
// 画像文件由 UserProfileAggregator 按轮次增量维护，这里仅提供只读视图。
import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import { getMemoryComponents } from "../../agentic-memory/index.js";
import { getMemorySuppressionStore } from "../../agentic-memory/memory-suppression.js";
import { getMemoryLifecycleService } from "../../agentic-memory/memory-lifecycle-controller.js";
import { getRerankStatsSnapshot } from "../../agentic-memory/rerank-cross-encoder.js";
import { canonicalFactField } from "../../agentic-memory/structured-fact-store.js";
import { UserProfileAggregator } from "../../brain/user-profile-aggregator.js";
import { forgetMemoryTarget } from "../../services/memory-forget-service.js";
import { replaceManualFactsInPrimary } from "../../memory-primary/index.js";

type PrimaryMemoryItem = {
  id: string;
  content: string;
  createdAt?: string;
  updatedAt?: string;
  source?: string;
  importance?: number;
  highSignal?: boolean;
};

type OwnedPrimaryItem =
  | { kind: "fact"; rawId: string; text: string; fact: import("../../memory-primary/types.js").MemoryFact }
  | { kind: "episode"; rawId: string; text: string; episode: import("../../memory-primary/types.js").MemoryEpisode };

function primaryItemText(fact: { predicate: string; value: string }): string {
  return `${fact.predicate}：${fact.value}`;
}

/**
 * 在 memory-primary（唯一权威）里定位一条属于 actorId 的可见记忆。
 * 统一 ID 约定：fact → "mem:fact:<id>"，episode → "mem:ep:<id>"；也接受裸 id。
 */
function findOwnedPrimaryItem(actorId: string, id: string): OwnedPrimaryItem | null {
  const primary = getMemoryComponents().primary;
  if (!primary) return null;
  const trimmed = id.trim();
  if (!trimmed) return null;
  const factId = trimmed.startsWith("mem:fact:") ? trimmed.slice("mem:fact:".length) : trimmed;
  const episodeId = trimmed.startsWith("mem:ep:") ? trimmed.slice("mem:ep:".length) : trimmed;
  if (trimmed.startsWith("mem:fact:") || !trimmed.startsWith("mem:ep:")) {
    const fact = primary.listFacts(actorId, { status: "all", limit: 5000 }).find(
      (f) => f.id === factId && f.status !== "forgotten",
    );
    if (fact) return { kind: "fact", rawId: fact.id, text: primaryItemText(fact), fact };
  }
  if (trimmed.startsWith("mem:ep:") || !trimmed.startsWith("mem:fact:")) {
    const episode = primary.listEpisodes(actorId, { includeExpired: true }).find(
      (e) => e.id === episodeId && e.status !== "forgotten",
    );
    if (episode) return { kind: "episode", rawId: episode.id, text: episode.summary, episode };
  }
  return null;
}

export function registerMemoryCrudRoutes(app: FastifyInstance): void {
  app.get("/api/memory/items", async (request, reply) => {
    const query = request.query as { actorId?: string; q?: string; limit?: string };
    // 身份从请求凭据裁决（周界 hook），不再读 ?actorId=：此前裸传别人邮箱
    // 就能读出别人的全部长期记忆条目。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const primary = getMemoryComponents().primary;
    if (!primary) {
      return reply.code(503).send({ ok: false, error: "记忆系统未启用（memory-primary 未初始化）" });
    }
    const keyword = String(query.q ?? "").trim().toLowerCase();
    const limit = Math.min(Math.max(Number(query.limit) > 0 ? Number(query.limit) : 200, 1), 1000);
    try {
      // 2026-12-27：长期记忆唯一权威 = memory-primary；不再读第二套索引。
      const items: PrimaryMemoryItem[] = [];
      for (const fact of primary.listFacts(actorId, { status: "active", limit: 5000 })) {
        items.push({
          id: `mem:fact:${fact.id}`,
          content: primaryItemText(fact),
          createdAt: fact.createdAt,
          updatedAt: fact.updatedAt,
          source: fact.sourceRef ?? undefined,
          importance: fact.pinned ? 1 : undefined,
          highSignal: fact.pinned,
        });
      }
      for (const episode of primary.listEpisodes(actorId)) {
        if (episode.status !== "active") continue;
        items.push({
          id: `mem:ep:${episode.id}`,
          content: episode.summary,
          createdAt: episode.createdAt,
          updatedAt: episode.updatedAt,
          source: "episode",
          importance: episode.salience,
          highSignal: episode.permanent,
        });
      }
      const filtered = items
        .filter((m) => !keyword || m.content.toLowerCase().includes(keyword))
        .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")))
        .slice(0, limit);
      return { ok: true, actorId, count: filtered.length, items: filtered };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `读取记忆失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post("/api/memory/update", async (request, reply) => {
    const body = (request.body ?? {}) as { actorId?: string; id?: string; content?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const id = String(body.id ?? "").trim();
    const content = String(body.content ?? "").trim();
    if (!id) return reply.code(400).send({ ok: false, error: "id required" });
    if (!content) return reply.code(400).send({ ok: false, error: "content required（清空请直接删除）" });
    const primary = getMemoryComponents().primary;
    if (!primary) {
      return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
    }
    try {
      const owned = findOwnedPrimaryItem(actorId, id);
      if (!owned) return reply.code(404).send({ ok: false, error: "记忆不存在" });
      if (owned.kind === "fact") {
        // 主库事实：写新并验证成功后再撤旧；失败关闭不返回假 ok
        const rep = replaceManualFactsInPrimary(primary, actorId, owned.text, content, {
          sourceRef: `memory-crud:update:${owned.rawId}`,
        });
        if (!rep.ok) {
          return reply.code(409).send({ ok: false, error: "主库事实写入失败，已保留原记忆", rejected: rep.result.rejected });
        }
      } else {
        // 情景记忆：重建摘要（新情景入主库，旧情景撤回），保持发生时间/主题等字段
        const ep = owned.episode;
        primary.addEpisode(actorId, {
          summary: content,
          occurredAt: ep.occurredAt,
          participants: ep.participants,
          topics: ep.topics,
          salience: ep.salience,
          permanent: ep.permanent,
          expiresAt: ep.expiresAt,
          sourceEventIds: ep.sourceEventIds,
          metadata: { ...(ep.metadata ?? {}), editedFrom: ep.id },
        });
        primary.forget(actorId, { episodeId: ep.id, reason: "manual_edit" });
      }
      return { ok: true, id };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `更新记忆失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post("/api/memory/delete", async (request, reply) => {
    const body = (request.body ?? {}) as { actorId?: string; id?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const id = String(body.id ?? "").trim();
    if (!id) return reply.code(400).send({ ok: false, error: "id required" });
    const primary = getMemoryComponents().primary;
    if (!primary) {
      return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
    }
    try {
      // 归属校验：只在请求者自己的主库分区里定位；归属不符不记删除
      const owned = findOwnedPrimaryItem(actorId, id);
      if (!owned) return reply.code(404).send({ ok: false, error: "记忆不存在或删除失败" });
      const out = owned.kind === "fact"
        ? primary.forget(actorId, { factId: owned.rawId, reason: "manual_delete" })
        : primary.forget(actorId, { episodeId: owned.rawId, reason: "manual_delete" });
      if (out.forgottenFacts + out.forgottenEpisodes === 0) {
        return reply.code(404).send({ ok: false, error: "记忆不存在或删除失败" });
      }
      return { ok: true, id };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `删除记忆失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post("/api/memory/forget", async (request, reply) => {
    const body = (request.body ?? {}) as { actorId?: string; target?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const target = String(body.target ?? "").trim();
    if (target.length < 2) {
      return reply.code(400).send({ ok: false, error: "至少 2 个字符的 target 必填" });
    }
    try {
      const result = await forgetMemoryTarget(actorId, target);
      return { ok: true, ...result };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: `遗忘失败：${err instanceof Error ? err.message : String(err)}` });
    }
  });

  app.get("/api/memory/profile", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const markdown = await new UserProfileAggregator().readProfile(actorId);
      return { ok: true, actorId, markdown };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `读取用户画像失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  // ─── 档案面板（2026-10-19 P2：记忆可见、可改、可软抑制）───
  // 与 /api/memory/items（原始 Mem0 条目）互补：这里返回**结构化档案**的
  // 现状 / 计划 / 历史三类，带来源与时间，供面板直接渲染。

  app.get("/api/memory/facts", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const store = getMemoryComponents().factStore;
    if (!store) return reply.code(503).send({ ok: false, error: "结构化事实库未启用" });
    try {
      return {
        ok: true,
        actorId,
        current: store.getActiveFacts(actorId),
        plans: store.getPlannedFacts(actorId),
        // 只有历史、没有现状的字段（"以前住浙江"但没说过现在）
        past: store.getPastFacts(actorId).map((f) => ({ ...f })),
        suppressed: [...(getMemorySuppressionStore()?.suppressedFields(actorId) ?? [])],
      };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `读取档案失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  /**
   * 忘掉前的影响预览（P2-10）：让用户在点"忘掉"之前知道会动什么。
   * 只读，不产生任何变更。
   */
  app.post("/api/memory/facts/forget/preview", async (request, reply) => {
    const body = request.body as { actorId?: string; field?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const field = String(body?.field ?? "").trim();
    if (!field) return reply.code(400).send({ ok: false, error: "field required" });
    const store = getMemoryComponents().factStore;
    if (!store) return reply.code(503).send({ ok: false, error: "结构化事实库未启用" });
    const canonical = canonicalFactField(field);
    return {
      ok: true,
      field: canonical,
      active: store.getFact(actorId, canonical),
      plannedCount: store.getPlannedFacts(actorId).filter((p) => p.field === canonical).length,
      historicalCount: store.getPastFacts(actorId, canonical).length,
      note: "现状值与未执行的计划将下线；历史行保留可追溯，不会物理删除。",
    };
  });

  /** 字段级遗忘：supersede 下线（历史保留），不是物理删除 */
  app.post("/api/memory/facts/forget", async (request, reply) => {    const body = request.body as { actorId?: string; field?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const field = String(body?.field ?? "").trim();
    if (!field) return reply.code(400).send({ ok: false, error: "field required" });
    const store = getMemoryComponents().factStore;
    if (!store) return reply.code(503).send({ ok: false, error: "结构化事实库未启用" });
    const cleared = store.clearFact(actorId, field);
    if (cleared === null) return reply.code(400).send({ ok: false, error: "字段名无效" });
    return { ok: true, cleared };
  });

  /**
   * 计划确认：必须带证据（用户明确陈述 / 位置）。
   * 这是"计划 → 事实"的唯一人工入口——不提供"无证据确认"。
   */
  app.post("/api/memory/facts/plan/confirm", async (request, reply) => {
    const body = request.body as {
      actorId?: string;
      field?: string;
      evidenceRef?: string;
      became?: "current" | "past";
    };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const field = String(body?.field ?? "").trim();
    const evidenceRef = String(body?.evidenceRef ?? "").trim();
    if (!field || !evidenceRef) {
      return reply.code(400).send({ ok: false, error: "field/evidenceRef required" });
    }
    const store = getMemoryComponents().factStore;
    if (!store) return reply.code(503).send({ ok: false, error: "结构化事实库未启用" });
    const result = store.confirmPlan(actorId, field, {
      became: body?.became === "past" ? "past" : "current",
      evidenceRef,
    });
    if (!result) return reply.code(404).send({ ok: false, error: "没有待确认的计划" });
    return { ok: true, fact: result.fact, changed: result.changed };
  });

  // ─── 生活模型（Life Model）：实体 / 关系 可查可删（2026-10-20 P2）───
  // 「我妹妹叫什么」「我和老王最近怎么样」这类问题的数据结构；用户可查看与删除。

  app.get("/api/memory/life", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const components = getMemoryComponents();
    const store = components.lifeModel;
    if (store) {
      try {
        const all = store.listEntities(actorId);
        const byId = new Map(all.map((e) => [e.id, e]));
        return {
          ok: true,
          actorId,
          selfAgentEdge: store.getSelfAgentEdge(actorId),
          entities: all
            .filter((e) => e.kind !== "self")
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              name: e.canonicalName,
              aliases: e.aliases,
              sensitivity: e.sensitivity,
              lastSeenAt: e.lastSeenAt,
            })),
          relations: store
            .getEdges(actorId)
            .filter((e) => e.kind !== "self_agent")
            .map((e) => ({
              id: e.id,
              kind: e.kind,
              subKind: e.subKind,
              intimacy: e.intimacy,
              sentiment: e.sentiment,
              status: e.status,
              from: byId.get(e.fromEntityId)?.canonicalName ?? e.fromEntityId,
              to: byId.get(e.toEntityId)?.canonicalName ?? e.toEntityId,
            })),
        };
      } catch (err) {
        return reply.code(500).send({
          ok: false,
          error: `读取生活模型失败: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    // 完全统一后无独立 life_model 库：实体/关系直接读 memory-primary 的 L3 投影。
    if (components.primary) {
      const { listPrimaryLifeGraph } = await import("../../memory-primary/legacy-store-facades.js");
      const graph = listPrimaryLifeGraph(components.primary, actorId);
      return {
        ok: true,
        actorId,
        selfAgentEdge: null,
        entities: graph.entities.map((e) => ({
          id: e.id, kind: e.kind, name: e.name, aliases: e.aliases, sensitivity: e.sensitivity, lastSeenAt: e.lastSeenAt,
        })),
        relations: graph.relations,
      };
    }
    return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
  });

  /** 「忘掉这个人」：实体 + 边 + 轨迹 + 该实体名下事实 三清（隐私级物理删除）。 */
  app.post("/api/memory/life/forget", async (request, reply) => {
    const body = (request.body ?? {}) as { actorId?: string; entityId?: string; name?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const components = getMemoryComponents();
    const store = components.lifeModel;
    const entityId = String(body.entityId ?? "").trim();
    const name = String(body.name ?? "").trim();
    if (store) {
      const entity = entityId
        ? store.getEntity(actorId, entityId)
        : name
          ? store.findEntityByName(actorId, name)
          : null;
      if (!entity) return reply.code(404).send({ ok: false, error: "实体不存在" });
      const removed = store.deleteEntity(actorId, entity.id);
      const removedFacts = components.factStore?.deleteFactsByEntity(actorId, entity.canonicalName) ?? 0;
      return {
        ok: true,
        entity: entity.canonicalName,
        removedEntities: removed.entities,
        removedEdges: removed.edges,
        removedFacts,
      };
    }
    // 主库 L3 投影：按实体名/ID 忘掉该人的全部事实与关系（统一走主库遗忘墓碑）。
    const primary = components.primary;
    if (!primary) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
    const { listPrimaryLifeGraph } = await import("../../memory-primary/legacy-store-facades.js");
    const graph = listPrimaryLifeGraph(primary, actorId);
    const target = entityId
      ? graph.entities.find((e) => e.id === entityId)
      : name
        ? graph.entities.find((e) => e.name === name || e.aliases.includes(name))
        : undefined;
    if (!target) return reply.code(404).send({ ok: false, error: "实体不存在" });
    const activeFacts = primary.listFacts(actorId, { status: "active", limit: 5000 });
    const matches = activeFacts.filter((f) =>
      f.entity === target.name || f.predicate === `指代·${target.name}` || f.value === target.name);
    let removedFacts = 0;
    for (const fact of matches) {
      removedFacts += primary.forget(actorId, { factId: fact.id, reason: "life_entity_forget" }).forgottenFacts;
    }
    const remainingRelations = listPrimaryLifeGraph(primary, actorId).relations;
    return {
      ok: true,
      entity: target.name,
      removedEntities: 1,
      removedEdges: Math.max(0, graph.relations.length - remainingRelations.length),
      removedFacts,
    };
  });

  // ─── 软抑制："别再提这个"（不删源，只降低主动提及）───

  /** 精排门控观测（P0-3）：跑几天真实对话后据此决定 adaptive 是否设默认 */
  app.get("/api/memory/rerank-stats", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, stats: getRerankStatsSnapshot() };
  });

  app.get("/api/memory/suppressions", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, actorId, items: getMemorySuppressionStore()?.list(actorId) ?? [] };
  });

  app.post("/api/memory/suppressions", async (request, reply) => {
    const body = request.body as {
      actorId?: string;
      kind?: "field" | "text";
      key?: string;
      reason?: string;
    };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const key = String(body?.key ?? "").trim();
    if (!key) return reply.code(400).send({ ok: false, error: "key required" });
    const store = getMemorySuppressionStore();
    if (!store) return reply.code(503).send({ ok: false, error: "抑制存储未启用" });
    const kind = body?.kind === "text" ? "text" : "field";
    const result = await getMemoryLifecycleService().execute({
      actorId,
      intent: "suppress",
      target: { kind, key },
      reason: body?.reason,
    });
    const item = result.actions["suppress:suppression"] as ReturnType<typeof store.add>;
    if (!item) return reply.code(400).send({ ok: false, error: "key 无效" });
    return { ok: true, item };
  });

  app.post("/api/memory/suppressions/remove", async (request, reply) => {
    const body = request.body as { actorId?: string; kind?: "field" | "text"; key?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const key = String(body?.key ?? "").trim();
    if (!key) return reply.code(400).send({ ok: false, error: "key required" });
    const removed = getMemorySuppressionStore()?.remove(
      actorId,
      body?.kind === "text" ? "text" : "field",
      key,
    );
    return { ok: true, removed: Boolean(removed) };
  });
}
