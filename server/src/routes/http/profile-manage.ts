import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { makeEvidence, type ClaimMetadata } from "../../agentic-memory/claim-metadata.js";
import { profileRecallRevision } from "../../brain/profile-context-recall.js";
import { readMemoryInjectionTrace } from "../../agent/memory-injection-trace.js";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { UserProfileAggregator } from "../../brain/user-profile-aggregator.js";
import { readProfileMeta, parseProfileLines, profileFilesRevision } from "../../brain/profile-lines-meta.js";
import { UserProfileStore } from "../../services/user-personalization/user-profile-store.js";
import { ActorContextService, locationDisplayName } from "../../services/actor-context-service.js";
import { GeofenceService } from "../../services/geofence-service.js";
import {
  readProfileAudit,
  type ProfileAuditOutcome,
  type ProfileAuditStage,
} from "../../services/user-personalization/profile-audit.js";
import { getIdentityMetrics } from "../../services/user-personalization/profile-metrics.js";
import { requireActor, sessionIdBelongsTo } from "../../http/request-actor.js";

const SECTION_KEYS = new Set(["basic", "location", "interest", "communication", "note"]);
const SECTION_TITLE_TO_KEY: Record<string, string> = {
  基本信息: "basic",
  居住与位置: "location",
  兴趣与习惯: "interest",
  沟通偏好: "communication",
  备注: "note",
};

function manualClaim(text: string, changeKind: "update" | "correction" = "update"): ClaimMetadata {
  const evidence = makeEvidence({ id: `profile-manage:${randomUUID()}`, text, sourceRef: "profile-manage:user-edit", observedAt: new Date().toISOString(), role: "user" }, text);
  return { epistemicStatus: "self_reported", verification: "grounded", evidence: evidence ? [evidence] : [], changeKind, usagePolicy: "background" };
}

/**
 * 「它眼里的你」记忆管理 API（2026-09-29 P0-1，对标 ChatGPT Saved Memories）：
 * 用户可见、可改、可删自己的画像行。理解档案/事实库 v1 只读展示（它们自带
 * 演变历史，改写语义交还给对话中的纠正回路，避免用户直改破坏演变链）。
 *
 * 身份（2026-12-12）：actorId 一律从请求凭据裁决（`requireActor`），不再读
 * query/body 自报值——此前裸传别人邮箱就能读、改、删别人的画像与事实。
 */
export function registerProfileManageRoutes(app: FastifyInstance): void {
  app.get("/api/profile/manage", async (request, reply) => {
    const query = request.query as { actorId?: string; sessionId?: string };
    const actorId = requireActor(request, reply, { mode: "account" });
    if (!actorId) return;

    const store = new UserProfileStore();
    const markdown = await new UserProfileAggregator().readProfile(actorId);
    // 只读：不再在 GET 时回填 meta（旧行保留 null 时间，避免把旧记录漂新成现在）
    const meta = await readProfileMeta(actorId);
    const metaByLine = new Map(meta.map((m) => [`${m.section}:${m.line}`, m]));

    const sections = new Map<
      string,
      { key: string; title: string; lines: Array<Record<string, unknown>> }
    >();
    for (const { section, line } of parseProfileLines(markdown)) {
      const key = SECTION_TITLE_TO_KEY[section] ?? section;
      if (!sections.has(key)) sections.set(key, { key, title: section, lines: [] });
      const m = metaByLine.get(`${section}:${line}`);
      sections.get(key)!.lines.push({
        id: m?.claimId ?? null,
        claimId: m?.claimId ?? null,
        text: line,
        lastConfirmedAt: m?.lastConfirmedAt ?? null,
        seenCount: m?.seenCount ?? 0,
        metadata: m?.metadata ?? null,
      });
    }
    // 5 个规范分区恒输出（2026-12-02，对齐 Muse/ChatGPT 的固定分区档案）：
    // 空分区也要返回——客户端据此渲染空态引导 + 「新增一行」入口，而不是
    // 让分区凭空消失（兴趣分区清空后就再也加不回去的教训）。
    const CANONICAL_SECTIONS: Array<{ key: string; title: string }> = [
      { key: "basic", title: "基本信息" },
      { key: "location", title: "居住与位置" },
      { key: "interest", title: "兴趣与习惯" },
      { key: "communication", title: "沟通偏好" },
      { key: "note", title: "备注" },
    ];
    for (const c of CANONICAL_SECTIONS) {
      if (!sections.has(c.key)) sections.set(c.key, { key: c.key, title: c.title, lines: [] });
    }

    // 理解档案 / 事实库只读概览（库未装配时为空数组）
    let understandings: Array<Record<string, unknown>> = [];
    let facts: Array<Record<string, unknown>> = [];
    // 溯源（2026-12-01）：用户要能回答「这条是从哪来的、什么时候改过」。
    // changes 是理解档案的演变记录，stats 是 active/superseded 计数（无待确认态）。
    let understandingChanges: Array<Record<string, unknown>> = [];
    let understandingStats: Record<string, number> | null = null;
    try {
      const { getMemoryComponents } = await import("../../agentic-memory/index.js");
      const components = getMemoryComponents();
      understandings = (components.understandingStore?.getActiveUnderstandings?.(actorId) ?? []).map(
        (n) => ({ id: n.id, topic: n.topic, note: n.note, kind: n.kind, confidence: n.confidence, metadata: n.metadata, lastConfirmedAt: n.lastConfirmedAt, createdAt: n.createdAt, sourceRef: n.sourceRef }),
      );
      if (components.primary) {
        // 单一事实源：画像 facts 是主库的只读投影，不再读旧 structured_facts。
        const { buildProfileView } = await import("../../memory-primary/profile-view.js");
        facts = buildProfileView(components.primary, actorId).facts.map((f) => ({
          field: f.predicate,
          value: f.value,
          id: f.id,
          metadata: { slot: f.slot, tag: f.tag, tagLabel: f.tagLabel, pinned: f.pinned, sensitive: f.sensitive, usagePolicy: f.usagePolicy },
          confidence: f.confidence,
          temporal: f.temporal,
          confirmCount: 1,
          factId: f.id,
        }));
      } else {
        facts = (components.factStore?.getActiveFacts?.(actorId) ?? []).map((f) => ({
          field: f.field,
          value: f.value,
          id: f.id, metadata: f.metadata, confidence: f.confidence, temporal: f.temporal, confirmCount: f.confirmCount,
          factId: f.id,
        }));
      }
      understandingChanges = (components.understandingStore?.getChangeLog?.(actorId, { limit: 20 }) ?? []) as unknown as Array<Record<string, unknown>>;
      understandingStats = components.understandingStore?.stats?.() ?? null;
    } catch {
      /* 记忆系统未启用 → 空概览 */
    }

    let pendingTurns = 0;
    try {
      const pendingPath = join(dirname(store.profilePath(actorId)), "pending-turns.json");
      const parsed = JSON.parse(await readFile(pendingPath, "utf8"));
      if (Array.isArray(parsed)) pendingTurns = parsed.length;
    } catch {
      /* 无队列文件 */
    }

    // 居住与位置（2026-12-02 用户定：位置要有专门一块，不再散在画像行里）。
    // currentPlace 是定位管线的最新快照（自动观察），geofences 是用户/Agent
    // 建的地理围栏——两者都不是画像行，客户端按只读条目渲染，不进 USER_PROFILE.md
    // （它们持续变化，写进画像就是又一份会漂移的副本）。
    let currentPlace: string | null = null;
    let geofences: Array<Record<string, unknown>> = [];
    try {
      const loc = new ActorContextService().get(actorId)?.location;
      if (loc) {
        const place = locationDisplayName(loc);
        currentPlace = place || null;
      }
    } catch {
      /* 位置快照不可用 → null */
    }
    try {
      geofences = new GeofenceService()
        .list(actorId)
        .map((f) => ({
          id: f.id,
          name: f.name,
          radiusMeters: f.radiusMeters,
          event: f.event,
          enabled: f.enabled,
        }));
    } catch {
      /* 围栏库不可用 → 空列表 */
    }

    return {
      ok: true,
      actorId,
      markdown,
      sections: [...sections.values()],
      understandings,
      facts,
      pendingTurns,
      // 待确认审核流程已删除：画像默认自动记下，只保留事后纠正/固定/遗忘。
      pendingClaims: [] as Array<Record<string, unknown>>,
      understandingChanges,
      understandingStats,
      location: { currentPlace, geofences },
      injectionTrace: query.sessionId && sessionIdBelongsTo(query.sessionId, actorId) ? readMemoryInjectionTrace(actorId, query.sessionId, profileRecallRevision(actorId)) : null,
    };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/profile/manage/line", async (request, reply) => {
    const body = request.body ?? {};
    const actorId = requireActor(request, reply, { mode: "account" });
    if (!actorId) return;
    const op = String(body.op ?? "").trim();
    const section = String(body.section ?? "").trim();
    const line = typeof body.line === "string" ? body.line.trim() : "";
    const claimId = typeof body.claimId === "string" ? body.claimId.trim() : "";
    let match = typeof body.match === "string" ? body.match.trim() : "";
    if (!["ADD", "UPDATE", "DELETE"].includes(op)) {
      return reply.code(400).send({ ok: false, error: "op 必须是 ADD/UPDATE/DELETE" });
    }
    if (!SECTION_KEYS.has(section)) {
      return reply.code(400).send({ ok: false, error: "section 必须是 basic/interest/communication/note" });
    }
    if ((op === "ADD" || op === "UPDATE") && !line) {
      return reply.code(400).send({ ok: false, error: "line required" });
    }
    if ((op === "UPDATE" || op === "DELETE") && !claimId && !match) {
      return reply.code(400).send({ ok: false, error: "claimId or match required" });
    }

    let previousLine: string | null = null;
    if (claimId) {
      const meta = await readProfileMeta(actorId);
      const target = meta.find((entry) => entry.claimId === claimId);
      if (!target) return reply.code(404).send({ ok: false, error: "claim not found" });
      const targetSection = Object.entries(SECTION_TITLE_TO_KEY).find(([title]) => title === target.section)?.[1] ?? target.section;
      if (targetSection !== section) return reply.code(409).send({ ok: false, error: "claim does not belong to section" });
      previousLine = target.line;
      match = target.line;
    }

    const result = await new UserProfileAggregator().updateProfile(actorId, [
      {
        op: op as "ADD" | "UPDATE" | "DELETE",
        section: section as "basic" | "location" | "interest" | "communication" | "note",
        ...(claimId ? { claimId } : {}),
        metadata: manualClaim(line || `删除：${match}`, op === "UPDATE" ? "correction" : "update"),
        ...(line ? { line } : {}),
        ...(match ? { match } : {}),
      },
    ]);
    if (result.skipped.length > 0 && !result.changed) {
      return reply.code(400).send({
        ok: false,
        error: `该内容不符合画像写入门槛（疑问句 / 临时安排 / 行为频率 / 对助手的观察 / 不确定推断 / 无明确主语），未写入：${result.skipped[0]}`,
      });
    }
    if (!result.changed) {
      return reply.code(409).send({ ok: false, error: "没有产生变更（行已存在或定位词未命中）" });
    }
    if (!result.verified) {
      return reply.code(500).send({ ok: false, error: "写入校验未通过" });
    }
    const currentMeta = await readProfileMeta(actorId);
    const updated = line
      ? currentMeta.find((entry) => {
          const entrySection = Object.entries(SECTION_TITLE_TO_KEY).find(([title]) => title === entry.section)?.[1] ?? entry.section;
          return entry.line === line && entrySection === section;
        })
      : null;
    return {
      ok: true,
      markdown: result.profile,
      changed: result.changed,
      revision: profileFilesRevision(actorId),
      change: {
        op,
        section,
        claimId: (updated?.claimId ?? claimId) || null,
        previousLine,
        line: op === "DELETE" ? null : line,
      },
      affects: { profileMarkdown: true, structuredFacts: section === "basic" },
    };
  });

  /**
   * 用户自报的结构化事实写入（首启向导「怎么称呼你」等）：与对话纠正同走
   * factStore.applyFact 字段级事务（旧值入历史、新值生效），prompt 的 userAlias
   * 由 userFacts 块现成通道消费，无需动记忆管线。
   */
  app.post<{ Body: Record<string, unknown> }>("/api/profile/manage/fact", async (request, reply) => {
    const body = request.body ?? {};
    const actorId = requireActor(request, reply, { mode: "account" });
    if (!actorId) return;
    const factId = typeof body.factId === "string" ? body.factId.trim() : "";
    let field = String(body.field ?? "").trim();
    const value = String(body.value ?? "").trim();
    if ((!field && !factId) || !value) return reply.code(400).send({ ok: false, error: "factId or field, plus value required" });

    const { getMemoryComponents } = await import("../../agentic-memory/index.js");
    const components = getMemoryComponents();
    // 单一事实源：画像事实写入只走 MemoryWriteGateway → memory-primary（单值槽位唯一化在网关内完成）。
    if (components.primary) {
      const primary = components.primary;
      const { getMemoryWriteGateway } = await import("../../memory-primary/write-gateway.js");
      if (factId) {
        const target = primary.listFacts(actorId, { status: "active", limit: 500 }).find((fact) => fact.id === factId);
        if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
        if (field && field !== target.predicate) return reply.code(409).send({ ok: false, error: "factId/field mismatch" });
        field = target.predicate;
      }
      const outcome = getMemoryWriteGateway(primary).writeFact(actorId, {
        entity: "user",
        predicate: field,
        value,
        temporal: "current",
        confidence: 1.0,
        manual: true,
        sourceRef: "profile-manage:user-edit",
        metadata: manualClaim(`${field}：${value}`, body.changeKind === "correction" ? "correction" : "update") as unknown as Record<string, unknown>,
      });
      if (!outcome.ok) {
        return reply.code(400).send({ ok: false, error: "字段或值不合法（值过长/字段未识别）" });
      }
      return {
        ok: true,
        changed: true,
        field,
        value,
        id: outcome.fact.id,
        factId: outcome.fact.id,
        previousFactIds: outcome.superseded.map((fact) => fact.id),
        revision: primary.revision(actorId),
        metadata: outcome.fact.metadata,
      };
    }
    const factStore = components.factStore;
    if (!factStore) {
      return reply.code(503).send({ ok: false, error: "事实库未装配（记忆系统未启用）" });
    }
    if (factId) {
      const target = factStore.getActiveFacts(actorId).find((fact) => fact.id === factId);
      if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
      if (field && field !== target.field) return reply.code(409).send({ ok: false, error: "factId/field mismatch" });
      field = target.field;
    }
    const result = factStore.applyFact(
      { actorId, entity: "user", field, value, confidence: 1.0, sourceRef: "profile-manage:user-edit", metadata: manualClaim(`${field}：${value}`, body.changeKind === "correction" ? "correction" : "update") },
      "ProfileManageRoute",
    );
    if (!result) {
      return reply.code(400).send({ ok: false, error: "字段或值不合法（值过长/字段未识别）" });
    }
    await new UserProfileAggregator().reconcileProfileFieldAuthority(actorId);
    if (result.changed && result.previous.length) {
      const { getMemoryLifecycleService } = await import("../../agentic-memory/memory-lifecycle-controller.js");
      await getMemoryLifecycleService().execute({ actorId, intent: "supersede", target: { kind: "fact_field", field, newValue: value, previousValues: result.previous.map((fact) => fact.value) }, reason: "user_profile_edit" });
    }
    return {
      ok: true,
      changed: result.changed,
      field,
      value,
      id: result.fact.id,
      factId: result.fact.id,
      previousFactIds: result.previous.map((fact) => fact.id),
      revision: factStore.getRevision(actorId),
      metadata: result.fact.metadata,
    };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/profile/manage/fact/forget", async (request, reply) => {
    const body = request.body ?? {};
    const actorId = requireActor(request, reply, { mode: "account" });
    if (!actorId) return;
    const factId = typeof body.factId === "string" ? body.factId.trim() : "";
    if (!factId) return reply.code(400).send({ ok: false, error: "factId required" });
    const { getMemoryComponents } = await import("../../agentic-memory/index.js");
    const components = getMemoryComponents();
    if (components.primary) {
      const primary = components.primary;
      const target = primary.listFacts(actorId, { status: "active", limit: 500 }).find((fact) => fact.id === factId);
      if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
      const { getMemoryWriteGateway } = await import("../../memory-primary/write-gateway.js");
      const res = getMemoryWriteGateway(primary).forgetField(actorId, target.predicate);
      return { ok: true, factId, field: target.predicate, cleared: res.forgottenFacts > 0, revision: primary.revision(actorId) };
    }
    const factStore = components.factStore;
    if (!factStore) return reply.code(503).send({ ok: false, error: "事实库未配置" });
    const target = factStore.getActiveFacts(actorId).find((fact) => fact.id === factId);
    if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
    const cleared = factStore.clearFact(actorId, target.field);
    await new UserProfileAggregator().reconcileProfileFieldAuthority(actorId, undefined, [target.field]);
    return { ok: true, factId, field: target.field, cleared, revision: factStore.getRevision(actorId) };
  });

  /**
   * 画像写入诊断（2026-12-02）：把「为什么没记住 / 为什么重复」从翻日志变成
   * 一次可查的结构化响应。
   *
   *   - audit：近 N 条写入决策（加了什么、被哪条判据拦下、为什么）
   *   - metrics：同一性判据的健康度（嵌入端点是否曾成功、降级时间与原因）
   *   - ttl：embedding 降级时能力实际掉档到哪一层
   *
   * 只读，不改变任何状态。
   *
   * 身份（2026-12-12）：原来「不传 actorId 时返回全局视图」——这是跨用户泄漏
   * （审计里的 actorId 与 key 都属于别人）。现在归属一律是请求者本人；查询参数
   * 里的 actorId 只作**筛选**（传别人的反而不出任何行），不再是身份来源。
   */
  app.get("/api/profile/manage/audit", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const query = request.query as {
      actorId?: string;
      key?: string;
      stage?: string;
      outcome?: string;
      limit?: string;
    };
    const requestedActor = String(query.actorId ?? "").trim();
    const limit = Number.parseInt(String(query.limit ?? "50"), 10);
    return {
      ok: true,
      audit: readProfileAudit({
        // 归属恒为本人；客户端显式指定别的 actorId 时不越权读，直接空结果
        actorId: requestedActor && requestedActor !== actorId ? "\u0000__none__" : actorId,
        key: String(query.key ?? "").trim() || undefined,
        stage: (query.stage as ProfileAuditStage | undefined) || undefined,
        outcome: (query.outcome as ProfileAuditOutcome | undefined) || undefined,
        limit: Number.isFinite(limit) ? limit : 50,
      }),
      metrics: getIdentityMetrics(),
    };
  });
}
