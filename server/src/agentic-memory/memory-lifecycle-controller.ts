import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { backgroundScheduler } from "../services/background-scheduler.js";

import { actorIdVariants } from "./actor-key.js";
import { canonicalFactField } from "./structured-fact-store.js";
import { getMemoryComponents, getAgenticMemoryRuntime } from "./index.js";
import { retireMemoriesForFactChange } from "./fact-supersede.js";
import { getMemorySuppressionStore } from "./memory-suppression.js";
import { getMemoryReinforcementStore } from "./memory-reinforcement.js";
import {
  getMemoryLifecycleOpStore,
  type MemoryLifecycleOpStore,
} from "./memory-lifecycle-ops.js";
import type { MemoryRecord } from "./memory-record.js";
import { getHumanLikeMemoryService } from "../services/human-like-memory-service.js";
import { getGlobalMemoryInventory } from "../brain/memory-inventory.js";
import { listActorIndex, resolveForgetClosure, type ForgetClosure } from "./memory-forget-closure.js";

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

export interface MemoryLifecycleAction {
  id: string;
  store: "narrative" | "vector" | "facts" | "understandings" | "graph" | "suppression" | "provenance" | "bridge" | "inventory" | "closure" | "life_model" | "profile";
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
    return {
      ...base,
      actions: [{
        id: actionId("vector", "supersede"),
        store: "vector",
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
    if (target.kind === "memory_ids" || target.kind === "source_ref") {
      if (target.kind === "source_ref" && !target.sourceRef?.trim()) throw new Error("Memory sourceRef must not be empty");
      const payload = { closure: true };
      return {
        ...base,
        actions: [
          { id: "resolve:closure", store: "closure", operation: "resolve", payload: { target } },
          { id: "forget:suppression", store: "suppression", operation: "forget", payload },
          { id: "forget:facts", store: "facts", operation: "forget", payload },
          { id: "forget:understandings", store: "understandings", operation: "forget", payload },
          { id: "forget:life_model", store: "life_model", operation: "forget", payload },
          { id: "forget:profile", store: "profile", operation: "forget", payload },
          { id: "forget:graph", store: "graph", operation: "forget", payload },
          { id: "forget:vector", store: "vector", operation: "forget", payload },
          { id: "invalidate:provenance", store: "provenance", operation: "invalidate", payload: { ...payload, reason: input.reason } },
          { id: "forget:bridge", store: "bridge", operation: "forget", payload },
          { id: "invalidate:inventory", store: "inventory", operation: "invalidate", payload: {} },
        ],
      };
    }
    if (target.kind === "field") {
      const payload = { field: canonicalFactField(target.key) };
      return {
        ...base,
        actions: [
          { id: actionId("suppression", "forget"), store: "suppression", operation: "forget", payload },
          { id: actionId("graph", "forget"), store: "graph", operation: "forget", payload },
          { id: actionId("vector", "forget"), store: "vector", operation: "forget", payload },
          { id: actionId("bridge", "forget"), store: "bridge", operation: "forget", payload },
          { id: actionId("facts", "forget"), store: "facts", operation: "forget", payload },
          { id: actionId("understandings", "forget"), store: "understandings", operation: "forget", payload },
          { id: actionId("inventory", "invalidate"), store: "inventory", operation: "invalidate", payload: {} },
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
          { id: actionId("graph", "forget"), store: "graph", operation: "forget", payload },
          { id: actionId("vector", "forget"), store: "vector", operation: "forget", payload },
          { id: actionId("bridge", "forget"), store: "bridge", operation: "forget", payload },
          { id: actionId("inventory", "invalidate"), store: "inventory", operation: "invalidate", payload: {} },
        ],
      };
    }
  }

  throw new Error(`unsupported memory lifecycle request: ${input.intent}/${target.kind}`);
}

export interface MemoryLifecycleExecutionContext {
  components: ReturnType<typeof getMemoryComponents>;
  runtime: Pick<NonNullable<ReturnType<typeof getAgenticMemoryRuntime>>, "memory" | "lifecycle"> | null;
  graph: Pick<NonNullable<ReturnType<typeof getHumanLikeMemoryService>>, "getAllNodes" | "forgetNodeClosure" | "flushPersistence" | "forgetField" | "forgetMatching"> | null;
  suppression: ReturnType<typeof getMemorySuppressionStore>;
}

async function deleteVectorMemories(ids: string[], actorId: string, runtime: MemoryLifecycleExecutionContext["runtime"], components: MemoryLifecycleExecutionContext["components"]): Promise<{ memories: number; alreadyAbsent?: number }> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return { memories: 0 };
  if (!runtime?.memory) throw new Error("Memory index unavailable; deletion remains pending");
  const owned = new Set<string>();
  for (const variant of actorIdVariants(actorId)) for (const item of await listActorIndex(runtime.memory, variant)) owned.add(item.id);
  // Replaying after a partial delete/crash must not retry an already absent ID
  // against providers whose delete returns 404, or touch another actor's ID.
  const present = unique.filter((id) => owned.has(id));
  const deleted = runtime.lifecycle
    ? await runtime.lifecycle.deleteByIds(present)
    : await (async () => {
        const confirmed: string[] = [];
        for (const id of present) {
          await runtime.memory.delete(id);
          confirmed.push(id);
        }
        return confirmed;
      })();
  components.fts?.removeForActor(actorId, unique);
  if (deleted.length !== present.length) throw new Error("Memory index deletion incomplete; retry required");
  return { memories: deleted.length, alreadyAbsent: unique.length - present.length };
}

export async function executeMemoryLifecycleAction(
  action: MemoryLifecycleAction,
  plan: MemoryLifecyclePlan,
  context?: MemoryLifecycleExecutionContext,
): Promise<unknown> {
  const components = context ? context.components : getMemoryComponents();
  const runtime = context ? context.runtime : getAgenticMemoryRuntime();
  const graph = context ? context.graph : getHumanLikeMemoryService();
  const suppression = () => context ? context.suppression : getMemorySuppressionStore();
  const payload = action.payload;

  if (action.store === "closure" && action.operation === "resolve") {
    const memory = runtime?.memory;
    if (!memory) throw new Error("Cannot snapshot deletion closure: memory index unavailable");
    const nodes = graph?.getAllNodes(plan.actorId) ?? [];
    const input = { actorId: plan.actorId,
      target: payload.target as { ids: string[] } | { sourceRef: string },
      items: await listActorIndex(memory, plan.actorId),
      nodes,
      sourcesOf: (id: string) => components.provenance?.findSourcesOf("mem0", id) ?? [],
      derivations: (ref: string) => components.provenance?.getDerivations(ref, { includeInvalidated: true }) ?? [],
    };
    const initial = resolveForgetClosure(input);
    const facts = components.factStore?.factsForSources(plan.actorId, initial.sourceRefs) ?? [];
    const closure = resolveForgetClosure({ ...input, nodes: nodes.map((node) => {
      const fact = facts.find((fact) => fact.id === node.metadata?.tailFactId);
      return fact ? { ...node, metadata: { ...node.metadata, sourceRef: fact.sourceRef } } : node;
    }) });
    return { ...closure, factIds: facts.map((fact) => fact.id),
      factFields: [...new Set(facts.filter((fact) => fact.entity === "user").map((fact) => fact.field))] };
  }

  if (payload.closure === true) {
    const closure = plan.results?.["resolve:closure"] as ForgetClosure | undefined;
    if (!closure || closure.actorId !== plan.actorId) throw new Error("Missing actor-scoped deletion snapshot");
    if (action.store === "suppression") {
      const store = suppression();
      if (!store) throw new Error("Cannot persist identity forget barriers");
      for (const ref of closure.sourceRefs) store.rememberIdentity(plan.actorId, "source", ref);
      for (const id of closure.memoryIds) store.rememberIdentity(plan.actorId, "memory", id);
      return { remembered: true };
    }
    if (action.store === "graph") {
      const graphNodes = graph?.forgetNodeClosure(plan.actorId, closure.graphNodeIds) ?? 0;
      if (!graph && closure.graphNodeIds.length) throw new Error("Graph unavailable; closure deletion pending");
      await graph?.flushPersistence();
      const requeued = components.factStore?.requeueFactProjections(plan.actorId, closure.factIds ?? []) ?? 0;
      return { graphNodes, requeued };
    }
    if (action.store === "vector") return deleteVectorMemories(closure.memoryIds, plan.actorId, runtime, components);
    if (action.store === "facts") {
      const facts = components.factStore;
      await facts?.projections.pauseActor(plan.actorId);
      try { return { facts: facts?.forgetSources(plan.actorId, closure.sourceRefs) ?? 0 }; }
      finally { facts?.projections.resumeActor(plan.actorId); }
    }
    if (action.store === "understandings") return { understandings: components.understandingStore?.forgetSources(plan.actorId, closure.sourceRefs) ?? 0 };
    if (action.store === "life_model") return components.lifeModel?.forgetSources(plan.actorId, closure.sourceRefs, [...closure.memoryIds, ...closure.graphNodeIds]) ?? { removed: 0 };
    if (action.store === "provenance") {
      const reports = [];
      for (const ref of closure.sourceRefs) {
        const report = await components.provenance?.invalidateSource(ref, String(payload.reason ?? "source_forgotten"), plan.actorId, { indexAlreadyDeleted: true });
        if (report?.mem0DeleteErrors.length) throw new Error(`Provenance cleanup incomplete: ${report.mem0DeleteErrors.join("; ")}`);
        reports.push(report);
      }
      return { reports, limitations: closure.limitations };
    }
    // bridge/inventory use their existing actor-scoped reconciliation below.
  }

  if (action.store === "suppression" && action.operation === "suppress") {
    return suppression()?.add(
      plan.actorId,
      payload.kind as "field" | "text",
      String(payload.key),
      typeof payload.reason === "string" ? payload.reason : undefined,
    ) ?? null;
  }

  if (action.store === "vector" && action.operation === "supersede") {
    const current = components.factStore?.getFact(plan.actorId, String(payload.field));
    if (components.factStore && (!current || current.value !== String(payload.newValue))) {
      return { skipped: "stale_authority", archived: [] };
    }
    return retireMemoriesForFactChange({
      memory: runtime?.memory ?? null,
      reinforcement: getMemoryReinforcementStore() ?? null,
      actorId: plan.actorId,
      field: String(payload.field),
      newValue: String(payload.newValue),
      previousValues: Array.isArray(payload.previousValues) ? payload.previousValues.map(String) : [],
    });
  }

  if (action.store === "facts" && action.operation === "forget") {
    if (typeof payload.field === "string") {
      return { facts: components.factStore?.clearFact(plan.actorId, payload.field) ?? 0 };
    }
    return { facts: components.factStore?.clearMatching(plan.actorId, String(payload.keyword)) ?? 0 };
  }

  if (action.store === "understandings" && action.operation === "forget") {
    return {
      understandings: components.understandingStore?.clearMatching(plan.actorId, String(payload.field ?? payload.keyword)) ?? 0,
    };
  }

  if (action.store === "graph" && action.operation === "forget") {
    const graphNodes = typeof payload.field === "string"
      ? graph?.forgetField(plan.actorId, payload.field, fieldSourceRefs(plan.actorId, payload.field)) ?? 0
      : graph?.forgetMatching(plan.actorId, String(payload.keyword)) ?? 0;
    await graph?.flushPersistence();
    return { graphNodes };
  }

  if (action.store === "vector" && action.operation === "forget") {
    if (Array.isArray(payload.ids)) return deleteVectorMemories(payload.ids.map(String), plan.actorId, runtime, components);
    const keyword = String(payload.keyword ?? payload.field).toLowerCase();
    const field = typeof payload.field === "string" ? payload.field : undefined;
    const sourceRefs = field ? fieldSourceRefs(plan.actorId, field) : [];
    const ids = new Set<string>();
    for (const node of graph?.getAllNodes(plan.actorId) ?? []) {
      if (!node.summary.toLowerCase().includes(keyword)) continue;
      for (const id of Array.isArray(node.metadata?.mem0Ids) ? node.metadata.mem0Ids : []) {
        if (typeof id === "string") ids.add(id);
      }
    }
    if (runtime?.memory) {
      for (const variant of actorIdVariants(plan.actorId)) {
        const all = await listActorIndex(runtime.memory, variant);
        for (const item of all) {
          if ((item.metadata?.actorId ?? plan.actorId) !== plan.actorId) continue;
          if (field ? matchesField(item.metadata, field, sourceRefs)
            : String(item.memory ?? "").toLowerCase().includes(keyword)) ids.add(item.id);
        }
      }
    }
    return deleteVectorMemories([...ids], plan.actorId, runtime, components);
  }

  if (action.store === "bridge" && action.operation === "forget") {
    const report = await components.bridge?.syncForgetting(plan.actorId);
    if (report?.failedDeletes) throw new Error("Linked memory deletion incomplete; retry required");
    return { synced: true };
  }

  if (action.store === "suppression" && action.operation === "forget") {
    const store = suppression();
    if (!store) throw new Error("Cannot persist forget barrier");
    if (typeof payload.field === "string") store.rememberForgottenField(plan.actorId, payload.field);
    else store.rememberForgotten(plan.actorId, String(payload.keyword));
    return { remembered: true };
  }

  if (action.store === "inventory" && action.operation === "invalidate") {
    getGlobalMemoryInventory()?.invalidate(plan.actorId);
    return { invalidated: true };
  }

  if (action.store === "provenance" && action.operation === "invalidate") {
    const report = await components.provenance?.invalidateSource(
      String(payload.sourceRef),
      String(payload.reason ?? "source_invalidated"),
      plan.actorId,
    );
    if (report?.mem0DeleteErrors.length) throw new Error("Provenance cleanup incomplete; retry required");
    return report ?? null;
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

function fieldSourceRefs(actorId: string, field: string): string[] {
  const store = getMemoryComponents().factStore;
  const facts = [store?.getFact(actorId, field), ...(store?.getPastFacts(actorId, field) ?? []),
    ...(store?.getPlannedFacts(actorId) ?? []).filter((f) => f.field === field),
    ...(store?.getTailFacts(actorId) ?? []).filter((f) => f.field === field)];
  return [...new Set(facts.flatMap((f) => f?.sourceRef ? [f.sourceRef] : []))];
}

function matchesField(metadata: unknown, field: string, sourceRefs: string[]): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const m = metadata as Record<string, unknown>;
  const fields = Array.isArray(m.factFields) ? m.factFields : String(m.factFields ?? "").split(",");
  return fields.includes(field) || sourceRefs.includes(String(m.sourceRef ?? ""));
}
