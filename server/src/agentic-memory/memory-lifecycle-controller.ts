import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { backgroundScheduler } from "../services/background-scheduler.js";

import { canonicalFactField, isProfileField, type StructuredFactStore } from "./structured-fact-store.js";
import { getMemoryComponents } from "./index.js";
import { getMemorySuppressionStore } from "./memory-suppression.js";
import {
  getMemoryLifecycleOpStore,
  type MemoryLifecycleOpStore,
} from "./memory-lifecycle-ops.js";
import type { MemoryRecord } from "./memory-record.js";

/**
 * 记忆生命周期编排（2026-12-27 收敛版）。
 *
 * 历史：曾同时驱动 6 个存储（narrative / Mem0 向量索引 / FTS / 账本 / 溯源 / 记忆图 /
 * 关系桥），并用 forget-closure 快照把删除闭合传播到各副本。
 * 现在长期记忆只有 memory-primary 一个权威 + 结构化事实库 / 理解库 / 生活模型 /
 * 抑制闸门四个显式存储，闭环动作只剩：抑制闸门 → 事实库 → 理解库 → 生活模型 →
 * 档案投影 → memory-primary 主库 → 记忆目录失效。
 */

export type MemoryLifecycleIntent = "upsert" | "supersede" | "suppress" | "forget";

export type MemoryLifecycleTarget =
  | { kind: "record"; record: MemoryRecord; text: string; source: string; options?: Record<string, unknown> }
  | { kind: "fact_field"; field: string; newValue: string; previousValues: string[] }
  | { kind: "field"; key: string }
  | { kind: "text"; key: string }
  | { kind: "keyword"; key: string }
  | { kind: "memory_ids"; ids: string[] }
  | { kind: "source_ref"; sourceRef: string };

export interface MemoryLifecycleRequest {
  opId?: string;
  actorId: string;
  intent: MemoryLifecycleIntent;
  target: MemoryLifecycleTarget;
  reason?: string;
  sourceRef?: string;
}

export type MemoryLifecycleStore =
  | "narrative"
  | "facts"
  | "understandings"
  | "life_model"
  | "suppression"
  | "primary"
  | "profile"
  | "primary_closure";

export interface MemoryLifecycleAction {
  id: string;
  store: MemoryLifecycleStore;
  operation: "upsert" | "supersede" | "suppress" | "forget" | "invalidate" | "resolve";
  payload: Record<string, unknown>;
}

export interface MemoryLifecyclePlan {
  opId: string;
  actorId: string;
  intent: MemoryLifecycleIntent;
  actions: MemoryLifecycleAction[];
  /** Durable receipts from earlier actions, including deletion closure snapshot. */
  results?: Record<string, unknown>;
}

export type MemoryLifecycleExecutor = (
  action: MemoryLifecycleAction,
  plan: MemoryLifecyclePlan,
) => Promise<unknown>;

export interface MemoryLifecycleResult {
  opId: string;
  intent: MemoryLifecycleIntent;
  actorId: string;
  status: "completed";
  actions: Record<string, unknown>;
}

/** 删除闭合快照（主库 + 结构化事实库 + 生活模型）：按来源引用精确归属，不做模糊文本匹配。 */
export interface PrimaryForgetClosure {
  actorId: string;
  sourceRefs: string[];
  factIds: string[];
  factFields: string[];
  episodeIds: string[];
  memoryIds: string[];
  limitations: string[];
}

function actionId(store: string, operation: string): string {
  return `${operation}:${store}`;
}

export function planMemoryLifecycle(input: MemoryLifecycleRequest): MemoryLifecyclePlan {
  if (!input.actorId?.trim()) throw new Error("Memory lifecycle requires an actor");
  const opId = input.opId?.trim() || randomUUID();
  const base = { opId, actorId: input.actorId, intent: input.intent };
  const target = input.target;

  if (input.intent === "upsert" && target.kind === "record") {
    return {
      ...base,
      actions: [{
        id: actionId("narrative", "upsert"),
        store: "narrative",
        operation: "upsert",
        payload: { record: target.record, text: target.text, source: target.source, options: target.options },
      }],
    };
  }

  if (input.intent === "supersede" && target.kind === "fact_field") {
    // 新值落库即由结构化事实库/主库自己完成旧值作废；这里保留动作位供幂等回执与审计。
    return {
      ...base,
      actions: [{
        id: actionId("primary", "supersede"),
        store: "primary",
        operation: "supersede",
        payload: {
          field: target.field,
          newValue: target.newValue,
          previousValues: target.previousValues,
        },
      }],
    };
  }

  if (input.intent === "suppress" && (target.kind === "field" || target.kind === "text")) {
    return {
      ...base,
      actions: [{
        id: actionId("suppression", "suppress"),
        store: "suppression",
        operation: "suppress",
        payload: { kind: target.kind, key: target.key, reason: input.reason },
      }],
    };
  }

  if (input.intent === "forget") {
    if (target.kind === "source_ref" && !target.sourceRef?.trim()) {
      throw new Error("Memory sourceRef must not be empty");
    }
    if (target.kind === "memory_ids" || target.kind === "source_ref") {
      if (target.kind === "memory_ids" && !target.ids.length) {
        throw new Error("Memory ids must not be empty");
      }
      return {
        ...base,
        actions: [
          { id: "resolve:closure", store: "primary_closure", operation: "resolve", payload: { target } },
          { id: "forget:suppression", store: "suppression", operation: "forget", payload: {} },
          { id: "forget:facts", store: "facts", operation: "forget", payload: {} },
          { id: "forget:understandings", store: "understandings", operation: "forget", payload: {} },
          { id: "forget:life_model", store: "life_model", operation: "forget", payload: {} },
          { id: "forget:profile", store: "profile", operation: "forget", payload: {} },
          { id: "forget:primary", store: "primary", operation: "forget", payload: {} },
        ],
      };
    }
    if (target.kind === "field") {
      const payload = { field: canonicalFactField(target.key) };
      return {
        ...base,
        actions: [
          { id: actionId("suppression", "forget"), store: "suppression", operation: "forget", payload },
          { id: actionId("facts", "forget"), store: "facts", operation: "forget", payload },
          { id: actionId("understandings", "forget"), store: "understandings", operation: "forget", payload },
          { id: actionId("primary", "forget"), store: "primary", operation: "forget", payload },
        ],
      };
    }
    if (target.kind === "keyword") {
      const payload = { keyword: target.key.trim().toLowerCase() };
      return {
        ...base,
        actions: [
          { id: actionId("suppression", "forget"), store: "suppression", operation: "forget", payload: { ...payload, keyword: target.key.trim() } },
          { id: actionId("facts", "forget"), store: "facts", operation: "forget", payload },
          { id: actionId("understandings", "forget"), store: "understandings", operation: "forget", payload },
          { id: actionId("life_model", "forget"), store: "life_model", operation: "forget", payload },
          { id: actionId("primary", "forget"), store: "primary", operation: "forget", payload },
        ],
      };
    }
  }

  throw new Error(`unsupported memory lifecycle request: ${input.intent}/${target.kind}`);
}

export interface MemoryLifecycleExecutionContext {
  components: ReturnType<typeof getMemoryComponents>;
  suppression: ReturnType<typeof getMemorySuppressionStore>;
}

async function resolvePrimaryClosure(
  plan: MemoryLifecyclePlan,
  target: MemoryLifecycleTarget,
  components: MemoryLifecycleExecutionContext["components"],
): Promise<PrimaryForgetClosure> {
  const actorId = plan.actorId;
  const closure: PrimaryForgetClosure = {
    actorId,
    sourceRefs: [],
    factIds: [],
    factFields: [],
    episodeIds: [],
    memoryIds: [],
    limitations: [],
  };
  const factStore = components.factStore;
  const factFields = (facts: Array<{ entity?: string; field: string }>) =>
    facts.filter((f) => (f.entity ?? "user") === "user").map((f) => canonicalFactField(f.field));

  if (target.kind === "source_ref") {
    const ref = target.sourceRef.trim();
    closure.sourceRefs = [ref];
    const primary = components.primary;
    if (primary) {
      const primaryFacts = primary.findFactsBySourceRef(actorId, ref);
      closure.factIds.push(...primaryFacts.map((f) => f.id));
      for (const episode of primary.listEpisodes(actorId, { includeExpired: true })) {
        if (episode.status === "forgotten") continue;
        const metaRef = episode.metadata && typeof episode.metadata === "object"
          ? String((episode.metadata as Record<string, unknown>).sourceRef ?? "")
          : "";
        if (metaRef === ref || episode.sourceEventIds.includes(ref)) closure.episodeIds.push(episode.id);
      }
    } else {
      closure.limitations.push("primary_unavailable");
    }
    if (factStore) {
      const facts = factStore.factsForSources(actorId, [ref]);
      closure.factIds.push(...facts.map((f) => f.id));
      closure.factFields.push(...factFields(facts));
    }
    return closure;
  }

  if (target.kind === "memory_ids") {
    closure.memoryIds = [...new Set(target.ids.map((id) => id.trim()).filter(Boolean))];
    // 记忆中心/旧调用方使用 "mem:fact:<id>" / "mem:ep:<id>" 形式的统一 ID。
    for (const id of closure.memoryIds) {
      if (id.startsWith("mem:fact:")) closure.factIds.push(id.slice("mem:fact:".length));
      else if (id.startsWith("mem:ep:")) closure.episodeIds.push(id.slice("mem:ep:".length));
      else closure.limitations.push(`unresolved_memory_id:${id}`);
    }
    if (factStore) {
      const extra: string[] = [];
      for (const factId of closure.factIds) {
        const fact = factStore.getActiveFactById(actorId, factId);
        if (fact?.field) extra.push(...factFields([{ field: fact.field, entity: fact.entity }]));
      }
      closure.factFields.push(...extra);
    }
    return closure;
  }

  throw new Error(`unsupported closure target: ${target.kind}`);
}

const closureFields = (facts: StructuredFactStore | null, actorId: string, field: string): string[] => {
  if (!facts) return [];
  const rows = [
    facts.getFact(actorId, field),
    ...(facts.getPastFacts(actorId, field) ?? []),
    ...(facts.getPlannedFacts(actorId) ?? []).filter((f) => f.field === field),
    ...(facts.getTailFacts(actorId) ?? []).filter((f) => f.field === field),
  ];
  return [...new Set(rows.filter((f) => f?.sourceRef).map((f) => f!.sourceRef as string))];
};

export async function executeMemoryLifecycleAction(
  action: MemoryLifecycleAction,
  plan: MemoryLifecyclePlan,
  context?: MemoryLifecycleExecutionContext,
): Promise<unknown> {
  const components = context ? context.components : getMemoryComponents();
  const suppression = () => (context ? context.suppression : getMemorySuppressionStore());
  const payload = action.payload;
  const closure = () => {
    const snapshot = plan.results?.["resolve:closure"] as PrimaryForgetClosure | undefined;
    if (!snapshot || snapshot.actorId !== plan.actorId) throw new Error("Missing actor-scoped deletion snapshot");
    return snapshot;
  };

  if (action.store === "primary_closure" && action.operation === "resolve") {
    return resolvePrimaryClosure(plan, payload.target as MemoryLifecycleTarget, components);
  }

  if (action.store === "suppression" && action.operation === "suppress") {
    return suppression()?.add(
      plan.actorId,
      payload.kind as "field" | "text",
      String(payload.key),
      typeof payload.reason === "string" ? payload.reason : undefined,
    ) ?? null;
  }

  if (action.store === "suppression" && action.operation === "forget") {
    const store = suppression();
    if (!store) throw new Error("Cannot persist forget barrier");
    if (payload.field !== undefined) {
      const field = String(payload.field).trim();
      if (field && isProfileField(field)) {
        store.rememberForgottenField(plan.actorId, canonicalFactField(field));
      } else if (field) {
        store.rememberForgotten(plan.actorId, field.toLowerCase());
      }
      return { remembered: true };
    }
    if (payload.keyword !== undefined) {
      store.rememberForgotten(plan.actorId, String(payload.keyword).trim());
      return { remembered: true };
    }
    // 来源级 / memory_ids：把来源引用与记忆 ID 登记为身份级遗忘闸门
    const snap = closure();
    for (const ref of snap.sourceRefs) store.rememberIdentity(plan.actorId, "source", ref);
    for (const id of snap.memoryIds) store.rememberIdentity(plan.actorId, "memory", id);
    return { remembered: true };
  }

  if (action.store === "primary" && action.operation === "supersede") {
    return { skipped: "primary_handles_supersede", archived: [] };
  }

  if (action.store === "facts" && action.operation === "forget") {
    const store = components.factStore;
    if (!store) return { facts: 0, fields: [] };
    if (payload.field !== undefined) {
      const field = String(payload.field);
      const count = store.clearFact(plan.actorId, field) ?? 0;
      return { facts: count, fields: count > 0 && isProfileField(field) ? [canonicalFactField(field)] : [] };
    }
    if (payload.keyword !== undefined) {
      const kw = String(payload.keyword).toLowerCase();
      const fields = new Set<string>();
      for (const item of [...store.getActiveFacts(plan.actorId), ...(store.getTailFacts(plan.actorId) ?? [])]) {
        if (item.entity !== "user" || !isProfileField(item.field)) continue;
        if (`${item.field} ${item.value}`.toLowerCase().includes(kw)) fields.add(canonicalFactField(item.field));
      }
      const count = store.clearMatching(plan.actorId, kw);
      return { facts: count, fields: [...fields] };
    }
    const snap = closure();
    if (!snap.sourceRefs.length) return { facts: 0, fields: [] };
    const before = store.factsForSources(plan.actorId, snap.sourceRefs);
    const count = store.forgetSources(plan.actorId, snap.sourceRefs);
    return {
      facts: count,
      fields: [...new Set(before.filter((f) => f.entity === "user").map((f) => canonicalFactField(f.field)))],
    };
  }

  if (action.store === "understandings" && action.operation === "forget") {
    const store = components.understandingStore;
    if (!store) return { understandings: 0 };
    if (payload.field !== undefined || payload.keyword !== undefined) {
      return { understandings: store.clearMatching(plan.actorId, String(payload.field ?? payload.keyword)) };
    }
    const snap = closure();
    if (!snap.sourceRefs.length) return { understandings: 0 };
    return { understandings: store.forgetSources(plan.actorId, snap.sourceRefs) };
  }

  if (action.store === "life_model" && action.operation === "forget") {
    const store = components.lifeModel;
    if (!store) return { removed: 0 };
    if (payload.keyword !== undefined) {
      // 生活模型只有来源引用维度；关键词遗忘由主库/事实库承担，生活模型靠来源级清除。
      return { removed: 0 };
    }
    const snap = closure();
    return store.forgetSources(plan.actorId, snap.sourceRefs, snap.memoryIds);
  }

  if (action.store === "primary" && action.operation === "forget") {
    const primary = components.primary;
    if (!primary) return { facts: 0, episodes: 0 };
    if (payload.field !== undefined) {
      const predicate = canonicalFactField(String(payload.field));
      const out = primary.forget(plan.actorId, { predicate, reason: "user_forget_field" });
      return { facts: out.forgottenFacts, episodes: out.forgottenEpisodes };
    }
    if (payload.keyword !== undefined) {
      const out = primary.forget(plan.actorId, { keyword: String(payload.keyword), reason: "user_forget_keyword" });
      return { facts: out.forgottenFacts, episodes: out.forgottenEpisodes };
    }
    const snap = closure();
    let facts = 0;
    let episodes = 0;
    if (snap.sourceRefs.length) {
      for (const ref of snap.sourceRefs) {
        const out = primary.forgetBySourceRef(plan.actorId, ref, {
          reason: "source_forgotten",
          factIds: snap.factIds,
          episodeIds: snap.episodeIds,
        });
        facts += out.forgottenFacts;
        episodes += out.forgottenEpisodes;
      }
      // 被闭合包含的事实即使不属于任何 sourceRef 也一并撤回
      const allFacts = primary.listFacts(plan.actorId, { status: "all", limit: 5000 });
      for (const factId of snap.factIds) {
        const existing = allFacts.find((f) => f.id === factId);
        if (existing && existing.status !== "forgotten" && !snap.sourceRefs.includes(existing.sourceRef ?? "")) {
          const out = primary.forget(plan.actorId, { factId, reason: "source_forgotten" });
          facts += out.forgottenFacts;
        }
      }
    } else {
      for (const factId of snap.factIds) {
        facts += primary.forget(plan.actorId, { factId, reason: "memory_deleted" }).forgottenFacts;
      }
      for (const episodeId of snap.episodeIds) {
        episodes += primary.forget(plan.actorId, { episodeId, reason: "memory_deleted" }).forgottenEpisodes;
      }
    }
    return { facts, episodes };
  }

  throw new Error(`no executor for ${action.operation}/${action.store}`);
}

const actionExecutors = new Map<string, MemoryLifecycleExecutor>();
const acceptanceBarriers = new Set<(request: MemoryLifecycleRequest) => void>();
const actorClearBarriers = new Set<(actorId: string) => void>();

export function registerMemoryActorClearBarrier(barrier: (actorId: string) => void): () => void {
  actorClearBarriers.add(barrier);
  return () => { actorClearBarriers.delete(barrier); };
}

/** Synchronous consumers establish durable read/commit barriers before actor-lock waits. */
export function registerMemoryLifecycleBarrier(barrier: (request: MemoryLifecycleRequest) => void): () => void {
  acceptanceBarriers.add(barrier);
  return () => { acceptanceBarriers.delete(barrier); };
}

export function registerMemoryLifecycleExecutor(
  actionId: string,
  executor: MemoryLifecycleExecutor,
): void {
  actionExecutors.set(actionId, executor);
}

async function executeRegisteredAction(
  action: MemoryLifecycleAction,
  plan: MemoryLifecyclePlan,
): Promise<unknown> {
  const executor = actionExecutors.get(action.id);
  return executor ? executor(action, plan) : executeMemoryLifecycleAction(action, plan);
}

export class MemoryLifecycleService {
  private readonly opTails = new Map<string, Promise<void>>();
  private readonly pausedActors = new Set<string>();

  async pauseActor(actorId: string): Promise<void> {
    this.pausedActors.add(actorId);
    for (const barrier of actorClearBarriers) barrier(actorId);
    await this.opTails.get(actorId);
  }

  resumeActor(actorId: string): void { this.pausedActors.delete(actorId); }

  constructor(
    private readonly store: MemoryLifecycleOpStore = getMemoryLifecycleOpStore(),
    private readonly executor: MemoryLifecycleExecutor = executeRegisteredAction,
  ) {}

  async execute(
    input: MemoryLifecycleRequest,
    executor?: MemoryLifecycleExecutor,
  ): Promise<MemoryLifecycleResult> {
    const plan = this.enqueue(input);
    return this.serialize(plan.actorId, () => this.run(plan, executor));
  }

  /** Synchronous durable acceptance, also usable by hooks inside the actor lock. */
  enqueue(input: MemoryLifecycleRequest): MemoryLifecyclePlan {
    const plan = planMemoryLifecycle(input);
    if (this.pausedActors.has(plan.actorId)) throw new Error("Memory actor is being cleared");
    // Persist before waiting for another operation (including commands emitted by
    // the current write's hooks). A crash while waiting must not lose the request.
    const request = { ...input, opId: plan.opId };
    const existing = this.store.get(plan.opId);
    const persistedRequest = JSON.parse(JSON.stringify(request)) as unknown;
    if (existing && !isDeepStrictEqual(existing.request, persistedRequest)) {
      throw new Error(`记忆生命周期 opId 已用于不同请求: ${plan.opId}`);
    }
    this.store.enqueue({ ...request, request });
    for (const barrier of acceptanceBarriers) barrier(request);
    return plan;
  }

  getRequest(opId: string): MemoryLifecycleRequest | undefined {
    return this.store.get(opId)?.request as MemoryLifecycleRequest | undefined;
  }

  async replay(opId: string, executor?: MemoryLifecycleExecutor): Promise<MemoryLifecycleResult> {
    const op = this.store.get(opId);
    if (!op) throw new Error(`memory lifecycle operation not found: ${opId}`);
    if (this.pausedActors.has(op.actorId)) throw new Error("Memory actor is being cleared");
    for (const barrier of acceptanceBarriers) barrier(op.request as MemoryLifecycleRequest);
    return this.serialize(op.actorId, () => this.run(planMemoryLifecycle(op.request as MemoryLifecycleRequest), executor));
  }

  private serialize<T>(opId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.opTails.get(opId) ?? Promise.resolve();
    const next = previous.then(task);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.opTails.set(opId, tail);
    void tail.then(() => {
      if (this.opTails.get(opId) === tail) this.opTails.delete(opId);
    });
    return next;
  }

  private async run(
    plan: MemoryLifecyclePlan,
    executor: MemoryLifecycleExecutor = this.executor,
  ): Promise<MemoryLifecycleResult> {
    const completed = this.store.completedActionIds(plan.opId);
    const results: Record<string, unknown> = this.store.actionResults(plan.opId);
    const runExecutor = executor ?? this.executor;
    this.store.markRunning(plan.opId);
    for (const action of plan.actions) {
      if (completed.has(action.id)) continue;
      try {
        results[action.id] = await runExecutor(action, { ...plan, results });
        const outcome = results[action.id];
        if (outcome && typeof outcome === "object" && "persisted" in outcome && outcome.persisted === false) {
          throw new Error(`Memory lifecycle action ${action.id} did not commit`);
        }
        this.store.completeAction({ opId: plan.opId, actionId: action.id, result: results[action.id] });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.failAction({ opId: plan.opId, actionId: action.id, error: message });
        throw err;
      }
    }
    const result: MemoryLifecycleResult = {
      opId: plan.opId,
      intent: plan.intent,
      actorId: plan.actorId,
      status: "completed",
      actions: results,
    };
    this.store.complete(plan.opId, result);
    return result;
  }
}

let singleton: MemoryLifecycleService | null = null;

export function getMemoryLifecycleService(): MemoryLifecycleService {
  singleton ??= new MemoryLifecycleService();
  return singleton;
}

/** Boot recovery runs once; subsequent retries must not reset live running jobs. */
export function startMemoryLifecycleRetryWorker(): () => void {
  return backgroundScheduler.schedule({
    name: "memory-lifecycle-retry",
    intervalMs: 60_000,
    firstDelayMs: 60_000,
    skipWhenBusy: false,
    run: async () => { await retryPendingMemoryLifecycleOperations(); },
  });
}

export async function retryPendingMemoryLifecycleOperations(recoverInterrupted = false): Promise<number> {
  const service = getMemoryLifecycleService();
  const store = getMemoryLifecycleOpStore();
  if (recoverInterrupted) store.recoverInterrupted();
  let retried = 0;
  let cursor = "";
  while (true) {
    const page = store.retryable(100, cursor);
    if (!page.length) break;
    for (const op of page) {
      cursor = op.opId;
      try {
        await service.replay(op.opId);
        retried += 1;
      } catch (err) {
        console.warn(
          `[memory-lifecycle] 重放失败 op=${op.opId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }
  return retried;
}

/** 字段级来源引用集合（供清除服务/调试用）。 */
export function fieldSourceRefs(actorId: string, field: string): string[] {
  return closureFields(getMemoryComponents().factStore, actorId, field);
}