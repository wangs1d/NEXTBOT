// ProactiveContextService —— 统一上下文入口（唯一读取口）。
//
// 用法：const packet = await proactiveContext.getPacket(actorId)
// 之后所有判断入口（通道 A 信息评审 / 通道 B 主动闲聊 / 情报判断）都只读这份 packet，
// 不再各自手拼字段。
//
// 主干复用既有 SharedContextSnapshot（context-snapshot.ts）：layer: "shared" 的
// provider 只贡献原始字段（presence / screenFocus / ...），由 buildSharedContext
// 统一校验/去重/算版号；扩展分区挂在 packet.extra（有数据才有 key）。
//
// 行为约定：
//   - 注册制：每次打包从注册表取 provider（或构造时显式注入的列表，测试用）；
//   - 失败隔离：单个 provider 抛错/超时只记一条 error 报告、丢该 provider 的数据，不影响整包；
//   - 新鲜度：provider 给 validUntil，过期（<= at）由框架统一丢弃；
//   - 缓存：按 actor 缓存 ttlMs（默认 30s），并发调用合并为一次打包；invalidate 可清；
//   - 版号：共享快照版号 + 扩展分区事实（剔除时钟）。

import {
  buildSharedContext,
  type SharedContextInput,
  type SharedContextSnapshot,
} from "../context-snapshot.js";
import type { EvidenceItem } from "../grounding.js";
import { listContextProviders } from "./registry.js";
import {
  CONTEXT_LAYERS,
  type ContextLayer,
  type ContextPacket,
  type ContextProvider,
  type ContextProviderLayer,
  type ContextProviderReport,
  type ContextSection,
} from "./types.js";

export type ProactiveContextServiceOptions = {
  now?: () => number;
  /** 打包结果缓存时长（ms）；默认 30s；0 = 不缓存 */
  ttlMs?: number;
  /** 显式 provider 列表（测试隔离用）；缺省读全局注册表 */
  providers?: () => ContextProvider[];
  /** provider 超时（ms）；默认 1500ms；超时按 error 记，不拖垮整包 */
  providerTimeoutMs?: number;
};

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_PROVIDER_TIMEOUT_MS = 1_500;
const MAX_EVIDENCE_ITEMS = 240;

/** 版号剔除的分钟级相对时间字段。 */
const VOLATILE_KEY_RE = /(^at$|observedAt$|sinceMinutes$|updatedMinutesAgo$|idleMinutes$|^ms$)/;

function stableProjection(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableProjection);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_KEY_RE.test(key)) continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === null || v === undefined) continue;
      out[key] = stableProjection(v);
    }
    return out;
  }
  return value;
}

/**
 * 稳定版号：SharedContextSnapshot.version + 扩展分区事实（FNV-1a → base36）。
 * 扩展分区里 now 是时钟不是事实，不参与版号。
 */
export function contextPacketVersion(
  shared: SharedContextSnapshot,
  extra: Partial<Record<ContextLayer, ContextSection>>,
): string {
  const stable = JSON.stringify([
    shared.version,
    CONTEXT_LAYERS.map((layer) => [
      layer,
      layer === "now" || !extra[layer] ? null : stableProjection(extra[layer]!.value),
    ]),
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < stable.length; i++) {
    h ^= stable.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function normalizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\s+/g, " ").slice(0, 140);
}

/** 证据不进版号/不算事实的键。 */
const EVIDENCE_SKIP_KEYS = new Set(["version", "at", "observedAt", "actorId"]);

/**
 * 把共享快照 + 扩展分区的字符串叶子平铺成证据（数组按元素、对象按键递归）。
 * 只收非空字符串：数字/布尔通常不是「可引用的事实」，日期等由 provider 自己给文本字段。
 */
function flattenEvidence(
  shared: SharedContextSnapshot,
  extra: Partial<Record<ContextLayer, ContextSection>>,
): EvidenceItem[] {
  const out: EvidenceItem[] = [];
  const walk = (path: string, value: unknown, observedAt: number): void => {
    if (out.length >= MAX_EVIDENCE_ITEMS) return;
    if (typeof value === "string") {
      const text = value.trim();
      if (text) out.push({ id: `ctx:${path}`, kind: "context", text, observedAt });
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, idx) => walk(`${path}[${idx}]`, item, observedAt));
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (EVIDENCE_SKIP_KEYS.has(k)) continue;
        walk(`${path}.${k}`, v, observedAt);
      }
    }
  };
  walk("shared", shared, shared.at);
  for (const layer of CONTEXT_LAYERS) {
    const section = extra[layer];
    if (section) walk(layer, section.value, section.observedAt);
  }
  return out;
}

function dedupeEvidence(items: readonly EvidenceItem[]): EvidenceItem[] {
  const seen = new Set<string>();
  const out: EvidenceItem[] = [];
  for (const item of items) {
    const text = item.text.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push({ ...item, text });
    if (out.length >= MAX_EVIDENCE_ITEMS) break;
  }
  return out;
}

function isValidOutcomeValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class ProactiveContextService {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly providers: () => ContextProvider[];
  private readonly providerTimeoutMs: number;
  private readonly cache = new Map<string, { packet: ContextPacket; builtAt: number }>();
  private readonly inflight = new Map<string, Promise<ContextPacket>>();

  constructor(opts: ProactiveContextServiceOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.providers = opts.providers ?? (() => listContextProviders());
    this.providerTimeoutMs = opts.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  }

  /** 清缓存（单 actor 或全量）；收到会改变上下文的信号后可主动调用。 */
  invalidate(actorId?: string): void {
    if (actorId) this.cache.delete(actorId);
    else this.cache.clear();
  }

  async getPacket(actorId: string, opts?: { fresh?: boolean }): Promise<ContextPacket> {
    const at = this.now();
    if (!opts?.fresh && this.ttlMs > 0) {
      const hit = this.cache.get(actorId);
      if (hit && at - hit.builtAt < this.ttlMs) return hit.packet;
    }
    const pending = this.inflight.get(actorId);
    if (pending) return pending;
    const flight = this.build(actorId, at)
      .then((packet) => {
        if (this.ttlMs > 0) this.cache.set(actorId, { packet, builtAt: this.now() });
        return packet;
      })
      .finally(() => {
        this.inflight.delete(actorId);
      });
    this.inflight.set(actorId, flight);
    return flight;
  }

  /** 诊断：provider 全景 + 各 actor 缓存状态。 */
  describe(): {
    providers: ReturnType<typeof listContextProviders>;
    cache: Array<{ actorId: string; builtAt: number; version: string }>;
    ttlMs: number;
  } {
    return {
      providers: this.providers(),
      cache: [...this.cache.entries()].map(([actorId, entry]) => ({
        actorId,
        builtAt: entry.builtAt,
        version: entry.packet.version,
      })),
      ttlMs: this.ttlMs,
    };
  }

  private async build(actorId: string, at: number): Promise<ContextPacket> {
    const now = new Date(at);
    const providers = this.providers();
    const sharedInput: Record<string, unknown> = {};
    const extra: Partial<Record<ContextLayer, ContextSection>> = {};
    const providerEvidence: EvidenceItem[] = [];
    const reports: ContextProviderReport[] = [];

    for (const provider of providers) {
      const startedAt = Date.now();
      let outcome: Awaited<ReturnType<ContextProvider["collect"]>> = null;
      let failure: string | null = null;
      try {
        outcome = await Promise.race([
          Promise.resolve(provider.collect({ actorId, at, now })),
          new Promise<null>((resolve) => {
            const timer = setTimeout(() => resolve(null), this.providerTimeoutMs);
            if (typeof timer.unref === "function") timer.unref();
          }),
        ]);
      } catch (err) {
        failure = normalizeError(err);
      }
      const ms = Math.max(0, Date.now() - startedAt);

      if (failure) {
        reports.push({ id: provider.id, layer: provider.layer, status: "error", ms, reason: failure });
        continue;
      }
      if (!outcome || !isValidOutcomeValue(outcome.value)) {
        reports.push({
          id: provider.id,
          layer: provider.layer,
          status: "empty",
          ms,
          ...(provider.emptyReason ? { reason: provider.emptyReason } : {}),
        });
        continue;
      }
      if (outcome.validUntil !== undefined && outcome.validUntil <= at) {
        reports.push({ id: provider.id, layer: provider.layer, status: "empty", ms, reason: "expired" });
        continue;
      }

      const observedAt = typeof outcome.observedAt === "number" ? outcome.observedAt : at;
      if (provider.layer === "shared") {
        Object.assign(sharedInput, outcome.value);
      } else {
        const existing = extra[provider.layer];
        if (existing) {
          existing.value = { ...existing.value, ...outcome.value };
          existing.observedAt = Math.max(existing.observedAt, observedAt);
          if (!existing.sources.includes(provider.id)) existing.sources.push(provider.id);
        } else {
          extra[provider.layer] = {
            value: { ...outcome.value },
            observedAt,
            sources: [provider.id],
          };
        }
      }
      if (outcome.evidence?.length) providerEvidence.push(...outcome.evidence);
      reports.push({ id: provider.id, layer: provider.layer, status: "ok", ms });
    }

    // 主干走既有纯函数：校验字段、去重、新鲜度、版号（context-snapshot.contextVersion）
    const shared = buildSharedContext({ ...(sharedInput as Partial<SharedContextInput>), actorId, at });
    const evidence = dedupeEvidence([...providerEvidence, ...flattenEvidence(shared, extra)]);
    return {
      actorId,
      at,
      version: contextPacketVersion(shared, extra),
      shared,
      extra,
      evidence,
      providers: reports,
    };
  }
}

/** 供诊断/类型引用：provider 层别名。 */
export type { ContextProviderLayer };