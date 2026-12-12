/**
 * 飞猪 FlyAI 响应缓存（**仅在当前对话内有效**，2026-12-12 用户定调）
 *
 * 背景：flyai CLI 没有批量命令、也没有常驻服务模式，每条命令都是一次独立进程 +
 * 一次 MCP streamable_http 会话（本机实测：城市景点榜 1.5s、城市酒店池 3.9s）。
 * 同一次规划里同一份数据会被反复问：候选卡、行程核价、住宿卡、订票比价。
 *
 * 作用域边界（重要）：
 *   - 只在**当前对话（chat 轮次/线程）**内复用，key 带会话标识；
 *   - 不落盘、不跨进程、不跨重启，也不跨对话共享；
 *   - 会话外（没有会话上下文，如后台任务/HTTP 直连）一律**不缓存**，每次实时问；
 *   - TTL 到期即删（惰性清理），不做长期存储。
 * 这样「同一次规划内不重复打接口」和「换个对话必拿最新数据」两件事都不冲突。
 *
 * TTL（会话内）：
 *   - 酒店/机票/火车（价格、余票）：5 分钟
 *   - 景点检索 search-poi（门票价/简介/官图同一份响应）：10 分钟
 *   - 图文商品 keyword-search：30 分钟
 *   - 空结果：最多 1 分钟（平台瞬时抽风不能被当成长时间事实）
 *
 * 关闭：FLYAI_CACHE=0；TTL 覆盖：FLYAI_CACHE_TTL_MS（毫秒）。
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface FlyaiCacheEntry {
  stdout: string;
  expiresAt: number;
}

const TTL_BY_COMMAND: Record<string, number> = {
  "search-hotel": 5 * 60_000,
  "search-hotels": 5 * 60_000,
  "search-flight": 5 * 60_000,
  "search-train": 5 * 60_000,
  "search-poi": 10 * 60_000,
  "keyword-search": 30 * 60_000,
  "fliggy-fast-search": 30 * 60_000,
  "ai-search": 30 * 60_000,
};
const DEFAULT_TTL_MS = 5 * 60_000;
/** 空结果最多留 1 分钟：瞬时抽风不能被当成「这段时间真的没票」。 */
const EMPTY_RESULT_TTL_MS = 60_000;
/** 进程内条目上限，超出淘汰最早写入的。 */
const MAX_ENTRIES = 512;

const cache = new Map<string, FlyaiCacheEntry>();

// ── 会话作用域：缓存只在「当前对话」内可见 ──
const sessionScope = new AsyncLocalStorage<string>();

/** 在一次对话/轮次的处理链路上建立缓存作用域（key 建议：chat:<sessionId>）。 */
export function runWithFlyaiSession<T>(sessionKey: string, fn: () => T): T {
  return sessionScope.run(sessionKey, fn);
}

/** 当前对话标识；无上下文返回 undefined（此时不做任何缓存）。 */
export function currentFlyaiSession(): string | undefined {
  return sessionScope.getStore();
}

function cacheDisabled(): boolean {
  return process.env.FLYAI_CACHE === "0";
}

/** 命令级 TTL（FLYAI_CACHE_TTL_MS 可整体覆盖，排查问题用）。 */
export function flyaiCacheTtlMs(args: string[]): number {
  const override = Number(process.env.FLYAI_CACHE_TTL_MS);
  if (Number.isFinite(override) && override > 0) return override;
  return TTL_BY_COMMAND[args[0] ?? ""] ?? DEFAULT_TTL_MS;
}

function cacheKey(session: string, args: string[]): string {
  // \u0001 不会出现在命令行参数里，用它拼键避免「a b|c」与「a|b c」撞键
  return `${session}\u0002${args.join("\u0001")}`;
}

/** 响应里的真实条目数（0 = 平台没给数据，不是「真的没有」）。 */
function itemCountOf(stdout: string): number {
  try {
    const envelope = JSON.parse(stdout) as { data?: { itemList?: unknown } | null };
    const list = envelope?.data?.itemList;
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

function pruneIfDue(now: number): void {
  if (cache.size <= MAX_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  // 仍然超限：按插入顺序淘汰，直到回到上限内
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/** 读缓存；无会话上下文/未命中/已过期一律返回 null。 */
export function readCachedFlyaiStdout(args: string[]): string | null {
  if (cacheDisabled()) return null;
  const session = sessionScope.getStore();
  if (!session) return null;
  const key = cacheKey(session, args);
  const now = Date.now();
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  return hit.stdout;
}

/** 写缓存（仅会话内）。 */
export function writeCachedFlyaiStdout(args: string[], stdout: string): void {
  if (cacheDisabled() || !stdout) return;
  const session = sessionScope.getStore();
  if (!session) return;
  const baseTtl = flyaiCacheTtlMs(args);
  const ttl = itemCountOf(stdout) > 0 ? baseTtl : Math.min(baseTtl, EMPTY_RESULT_TTL_MS);
  const now = Date.now();
  cache.set(cacheKey(session, args), { stdout, expiresAt: now + ttl });
  pruneIfDue(now);
}

/** 测试/运维用：清空当前进程内的会话缓存。 */
export function clearFlyaiResponseCache(): void {
  cache.clear();
}

/** 结束会话时的显式清理（按会话前缀删，避免长对话把内存留到进程结束）。 */
export function dropFlyaiSessionCache(sessionKey: string): void {
  const prefix = `${sessionKey}\u0002`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key);
  }
}
