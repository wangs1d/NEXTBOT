import { createClient, type RedisClientType } from "redis";
import { createHash, randomUUID } from "node:crypto";
import { Semaphore } from "../../../runtime/semaphore.js";

import type { Level3Schema, ResourceRecord } from "../registry/models.js";
import type { RecordStamp, ToolRegistryStore } from "../registry/store.js";
import type { ToolKnowledgeGraphService } from "../knowledge-graph/neo4j-client.js";

export type LazyLoadResult = {
  ok: boolean;
  resource_id: string;
  schema: Level3Schema | null;
  cache_hit: boolean;
  dependency_substitutions: Array<{
    dependency_resource_id: string;
    alternative_resource_id: string;
  }>;
  error_code?: string;
  error_message?: string;
};

export type LazyLoaderOptions = {
  redisUrl?: string;
  cacheTtlMs?: number;
  memoryMaxEntries?: number;
  maxConcurrent?: number;
  maxQueued?: number;
};

export type LazyLoadContext = {
  tenantId?: string;
  accessScope?: string;
  schemaVersion?: string;
  canAccess?: (record: ResourceRecord) => boolean | Promise<boolean>;
};

const CACHE_PREFIX = "tool:l3-schema:";
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export class ResourceLazyLoader {
  private readonly redisUrl: string | undefined;
  private readonly cacheTtlMs: number;
  private readonly memoryMaxEntries: number;
  private readonly memory = new Map<string, { schema: Level3Schema; expiresAt: number }>();
  private redis: RedisClientType | null = null;
  private redisConnectPromise: Promise<void> | null = null;
  private redisRetryAt = 0;
  private hits = 0;
  private misses = 0;
  private coalesced = 0;
  /** 存储读取次数（含回落 getRecord）：用于验证热路径没有多余的同步 IO。 */
  private storeReads = 0;
  private readonly inflight = new Map<string, Promise<LazyLoadResult>>();
  private readonly negative = new Map<string, { result: LazyLoadResult; expiresAt: number }>();
  private readonly cacheKeys = new Map<string, Set<string>>();
  private readonly generations = new Map<string, string>();
  // accessScope describes the cache namespace, not the identity of an authorization decision.
  private readonly authorizers = new WeakMap<NonNullable<LazyLoadContext["canAccess"]>, string>();
  private readonly loading: Semaphore;

  constructor(
    private readonly store: ToolRegistryStore,
    private readonly graph: ToolKnowledgeGraphService,
    options?: LazyLoaderOptions,
  ) {
    this.redisUrl =
      (options?.redisUrl ?? process.env.AGENT_REDIS_URL?.trim()) || undefined;
    this.cacheTtlMs = Math.max(1000, options?.cacheTtlMs ?? DEFAULT_TTL_MS);
    this.memoryMaxEntries = Math.max(10, options?.memoryMaxEntries ?? 500);
    this.loading = new Semaphore(options?.maxConcurrent ?? 32, "resource-loader", options?.maxQueued ?? 128);
  }

  async load(resourceId: string, context: LazyLoadContext = {}): Promise<LazyLoadResult> {
    if (context.canAccess && !context.accessScope) return fail(resourceId, "ACCESS_SCOPE_REQUIRED", "authorization callbacks require a stable accessScope");
    const epoch = this.generations.get(resourceId) ?? randomUUID();
    this.generations.delete(resourceId);
    this.generations.set(resourceId, epoch);
    while (this.generations.size > this.memoryMaxEntries * 2) this.generations.delete(this.generations.keys().next().value!);
    let authorizerId: string | undefined;
    if (context.canAccess) {
      authorizerId = this.authorizers.get(context.canAccess) ?? randomUUID();
      this.authorizers.set(context.canAccess, authorizerId);
    }
    const flightKey = JSON.stringify([resourceId, context.tenantId, context.accessScope, context.schemaVersion, epoch, authorizerId]);
    const negative = this.negative.get(flightKey);
    if (negative && negative.expiresAt > Date.now()) return structuredClone(negative.result);
    const pending = this.inflight.get(flightKey);
    if (pending) { this.coalesced++; return structuredClone(await pending); }
    const task = this.loading.withLimit(() => this.loadValidated(resourceId, context, epoch), 5000)
      .catch((error) => fail(resourceId, (error as { code?: string }).code ?? "LOAD_FAILED", "resource loading failed or overloaded"));
    this.inflight.set(flightKey, task);
    try {
      const result = await task;
      if (result.error_code === "RESOURCE_NOT_FOUND" && epoch === this.generations.get(resourceId)) {
        this.negative.set(flightKey, { result, expiresAt: Date.now() + 1000 });
        while (this.negative.size > this.memoryMaxEntries) this.negative.delete(this.negative.keys().next().value!);
      }
      return structuredClone(result);
    } finally { if (this.inflight.get(flightKey) === task) this.inflight.delete(flightKey); }
  }

  private async loadValidated(resourceId: string, context: LazyLoadContext, epoch: string): Promise<LazyLoadResult> {
    // Check live status/authorization before reading schema cache, including warm hits.
    this.storeReads += 1;
    const record = await this.store.getRecord(resourceId);
    if (!record) return fail(resourceId, "RESOURCE_NOT_FOUND", `resource ${resourceId} not found`);
    if ((context.tenantId && record.tenant_id !== context.tenantId) || (context.canAccess && !await context.canAccess(record))) {
      return fail(resourceId, "RESOURCE_DENIED", "resource not available in this access context");
    }
    if (record.level1.status !== "online") return fail(resourceId, "RESOURCE_NOT_ONLINE", `resource ${resourceId} status=${record.level1.status}`);
    if (context.schemaVersion && context.schemaVersion !== record.level1.version) return fail(resourceId, "SCHEMA_VERSION_MISMATCH", "requested schema version is not active");
    const cacheKey = createHash("sha256").update(JSON.stringify([resourceId, record.tenant_id, context.accessScope ?? "system", record.level1.version, record.updated_at, record.level3_pointer, epoch])).digest("hex");
    const substitutions = await this.resolveDependencySubstitutions(record.level2.dependencies, context);
    if (!substitutions) return fail(resourceId, "DEPENDENCY_UNAVAILABLE", "required dependency missing or no compatible authorized alternative");
    const cached = await this.getCached(cacheKey);
    if (cached && cached.resource_id === resourceId) {
      if (!await this.isCurrent(record, context, epoch)) return fail(resourceId, "RESOURCE_CHANGED", "resource changed while loading cache");
      this.hits += 1;
      return {
        ok: true,
        resource_id: resourceId,
        schema: cached,
        cache_hit: true,
        dependency_substitutions: substitutions,
      };
    }
    this.misses += 1;

    const schema = await this.store.getLevel3(record.level3_pointer);
    if (!schema) {
      return fail(resourceId, "SCHEMA_NOT_FOUND", `Level-3 schema missing for ${resourceId}`);
    }
    if (schema.resource_id !== resourceId) return fail(resourceId, "SCHEMA_ID_MISMATCH", "schema resource identity does not match record");
    if (!await this.isCurrent(record, context, epoch)) {
      return fail(resourceId, "RESOURCE_CHANGED", "resource changed during schema loading; rediscover before retry");
    }
    if (epoch === this.generations.get(resourceId)) {
      const keys = this.cacheKeys.get(resourceId) ?? new Set<string>();
      keys.add(cacheKey);
      while (keys.size > 32) keys.delete(keys.values().next().value!);
      this.cacheKeys.set(resourceId, keys);
      while (this.cacheKeys.size > this.memoryMaxEntries) this.cacheKeys.delete(this.cacheKeys.keys().next().value!);
      await this.setCached(cacheKey, schema);
    }
    // Redis writes may yield while a publication/revocation invalidates this resource.
    // The epoch-keyed cache cannot be reused, but this caller must not receive it either.
    if (epoch !== this.generations.get(resourceId)) {
      return fail(resourceId, "RESOURCE_CHANGED", "resource changed while publishing schema cache; rediscover before retry");
    }
    return {
      ok: true,
      resource_id: resourceId,
      schema,
      cache_hit: false,
      dependency_substitutions: substitutions,
    };
  }

  async invalidate(resourceId: string): Promise<void> {
    this.generations.delete(resourceId);
    // 只清该资源的负缓存（此前 clear() 全表：一个热点资源发布就会把"不存在"的
    // 探测结果全部丢掉，紧凑发布期等于负缓存失效）。
    const prefix = `[${JSON.stringify(resourceId)},`;
    for (const key of [...this.negative.keys()]) {
      if (key.startsWith(prefix)) this.negative.delete(key);
    }
    const keys = [...(this.cacheKeys.get(resourceId) ?? [])];
    for (const key of keys) this.memory.delete(key);
    this.cacheKeys.delete(resourceId);
    const redis = await this.getRedis();
    if (!redis) return;
    try {
      if (keys.length) await redis.del(keys.map((key) => CACHE_PREFIX + key));
    } catch (e) {
      console.warn("[tool-search:lazy-loader] redis invalidate failed", e);
    }
  }

  private async isCurrent(record: ResourceRecord, context: LazyLoadContext, generation: string): Promise<boolean> {
    const id = record.level1.resource_id;
    if (generation !== this.generations.get(id)) return false;
    // 无授权回调时只需要一致性戳：不 join level-2、不构造完整记录。
    // 有 canAccess 必须拿完整记录再判一次——用戳代替会让权限复核失去依据。
    if (!context.canAccess) {
      const stamp = await this.readStamp(id);
      return generation === this.generations.get(id) && Boolean(stamp && stamp.updated_at === record.updated_at &&
        stamp.version === record.level1.version && stamp.level3_pointer === record.level3_pointer &&
        stamp.status === "online" && stamp.tenant_id === record.tenant_id &&
        (!context.tenantId || stamp.tenant_id === context.tenantId));
    }
    this.storeReads += 1;
    const current = await this.store.getRecord(id);
    const allowed = Boolean(current && current.updated_at === record.updated_at &&
      current.level1.version === record.level1.version && current.level3_pointer === record.level3_pointer &&
      current.level1.status === "online" && current.tenant_id === record.tenant_id &&
      (!context.tenantId || current.tenant_id === context.tenantId) && await context.canAccess(current));
    return allowed && generation === this.generations.get(id);
  }

  /**
   * 一致性戳读取：优先用 store 的轻量查询（单表单行，不 join level-2）。
   * 测试夹具/第三方适配器没实现时回落到 getRecord，语义不变。
   */
  private async readStamp(resourceId: string): Promise<RecordStamp | null> {
    this.storeReads += 1;
    const store = this.store as ToolRegistryStore & {
      getRecordStamp?: (id: string) => Promise<RecordStamp | null>;
    };
    if (typeof store.getRecordStamp === "function") return store.getRecordStamp(resourceId);
    const record = await this.store.getRecord(resourceId);
    return record ? {
      resource_id: record.level1.resource_id,
      tenant_id: record.tenant_id,
      updated_at: record.updated_at,
      level3_pointer: record.level3_pointer,
      version: String(record.level1.version ?? ""),
      status: String(record.level1.status ?? ""),
    } : null;
  }

  cacheStats(): { hits: number; misses: number; hit_rate: number; memory_entries: number; coalesced: number; inflight: number; store_reads: number } {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      hit_rate: total > 0 ? this.hits / total : 0,
      memory_entries: this.memory.size,
      coalesced: this.coalesced,
      inflight: this.inflight.size,
      store_reads: this.storeReads,
    };
  }

  private async resolveDependencySubstitutions(
    dependencyIds: string[],
    context: LazyLoadContext,
  ): Promise<LazyLoadResult["dependency_substitutions"] | null> {
    if (dependencyIds.length > 64) return null;
    const substitutions: LazyLoadResult["dependency_substitutions"] = [];
    for (let offset = 0; offset < dependencyIds.length; offset += 8) {
      const chunk = await Promise.all(dependencyIds.slice(offset, offset + 8).map(async (dependencyId) => {
        const dep = await this.store.getRecord(dependencyId);
        if (!dep) return null;
        const authorized = async (r: ResourceRecord) => (!context.tenantId || r.tenant_id === context.tenantId) && (!context.canAccess || await context.canAccess(r));
        if (dep.level1.status === "online" && await authorized(dep)) return [];
        if (!await authorized(dep)) return null;
        const alternatives = await this.graph.getAlternatives(dependencyId, 3);
        for (const alternative of alternatives) {
          if (alternative.level1.status === "online" && await authorized(alternative) && alternative.level2.input_type === dep.level2.input_type && alternative.level2.output_type === dep.level2.output_type) {
            return [{ dependency_resource_id: dependencyId, alternative_resource_id: alternative.level1.resource_id }];
          }
        }
        return null;
      }));
      if (chunk.some((result) => result === null)) return null;
      for (const result of chunk) substitutions.push(...result!);
      }
    return substitutions;
  }

  private async getCached(resourceId: string): Promise<Level3Schema | null> {
    const now = Date.now();
    const mem = this.memory.get(resourceId);
    if (mem && mem.expiresAt > now) {
      // refresh LRU order
      this.memory.delete(resourceId);
      this.memory.set(resourceId, mem);
      return mem.schema;
    }
    if (mem) this.memory.delete(resourceId);

    const redis = await this.getRedis();
    if (!redis) return null;
    try {
      const raw = await redis.get(CACHE_PREFIX + resourceId);
      if (!raw) return null;
      const schema = JSON.parse(raw) as Level3Schema;
      this.setMemory(resourceId, schema);
      return schema;
    } catch (e) {
      console.warn("[tool-search:lazy-loader] redis read failed", e);
      return null;
    }
  }

  private async setCached(resourceId: string, schema: Level3Schema): Promise<void> {
    this.setMemory(resourceId, schema);
    const redis = await this.getRedis();
    if (!redis) return;
    try {
      await redis.set(CACHE_PREFIX + resourceId, JSON.stringify(schema), {
        PX: this.cacheTtlMs,
      });
    } catch (e) {
      console.warn("[tool-search:lazy-loader] redis write failed", e);
    }
  }

  private setMemory(resourceId: string, schema: Level3Schema): void {
    if (this.memory.size >= this.memoryMaxEntries) {
      const first = this.memory.keys().next().value;
      if (first !== undefined) this.memory.delete(first);
    }
    this.memory.set(resourceId, {
      schema,
      expiresAt: Date.now() + Math.round(this.cacheTtlMs * (0.85 + Math.random() * 0.15)),
    });
  }

  private async getRedis(): Promise<RedisClientType | null> {
    if (!this.redisUrl) return null;
    if (this.redis?.isOpen) return this.redis;
    if (!this.redisConnectPromise) {
      if (Date.now() < this.redisRetryAt) return null;
      const client = createClient({ url: this.redisUrl, disableOfflineQueue: true, commandsQueueMaxLength: 32,
        socket: { connectTimeout: 1000, reconnectStrategy: false } });
      client.on("error", (err) =>
        console.warn("[tool-search:lazy-loader] redis error", err),
      );
      this.redis = client as RedisClientType;
      this.redisConnectPromise = client.connect().then(
        () => undefined,
        (e) => {
          console.warn("[tool-search:lazy-loader] redis connect failed", e);
          this.redis = null;
          this.redisRetryAt = Date.now() + 5000;
        },
      ).finally(() => { this.redisConnectPromise = null; });
    }
    await this.redisConnectPromise;
    return this.redis?.isOpen ? this.redis : null;
  }
}

function fail(
  resourceId: string,
  errorCode: string,
  errorMessage: string,
): LazyLoadResult {
  return {
    ok: false,
    resource_id: resourceId,
    schema: null,
    cache_hit: false,
    dependency_substitutions: [],
    error_code: errorCode,
    error_message: errorMessage,
  };
}
