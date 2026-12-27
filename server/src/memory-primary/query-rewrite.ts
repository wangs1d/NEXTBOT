/**
 * 记忆检索 Query 改写（动态、可选增强，2026-12-27）。
 *
 * 目的：用户口语提问（「我靠什么吃饭」「我是做什么工作的」）与记忆规范文本之间
 * 常缺少字面/语义桥；用该账号可用的对话 LLM 把原问句改写成 2~3 条简短的中文
 * 检索查询（保留原意、补全口语隐喻所指的规范概念），作为多路召回的额外 query
 * 路线。改写不含任何领域词表/谓词规则，由 LLM 按当前 query 动态生成。
 *
 * 防重复输入纪律：
 *   - Query 规范化（去首尾标点/空白压缩/大小写）后作为缓存键，同义标点变体共用一条结果；
 *   - 同一 actor + query 的并发请求走 single-flight，只发一次 LLM 请求，其余等待同一结果；
 *   - LLM 返回的改写句按“去空白/标点后紧凑文本”去重，且丢弃与原问句等价或彼此等价的条目；
 *   - 正向结果缓存 10 分钟、空/失败结果做 60 秒短负缓存，避免同一问题反复喂给 LLM。
 *
 * 降级纪律：无 LLM 绑定 / 超时 / 解析失败一律返回空数组，不阻塞主召回链路。
 */

import { bypassChatRequestExtras } from "../external-model/resolve-provider.js";
import { auditChatCompletion } from "../services/llm-token-audit.js";

export type MemoryQueryRewriterFn = (
  query: string,
  opts: { actorId?: string; timeoutMs?: number },
) => Promise<string[] | null>;

let rewriterOverride: MemoryQueryRewriterFn | null = null;

/** 测试注入：替换 LLM 改写器（传 null 恢复默认）。 */
export function setMemoryQueryRewriterForTest(fn: MemoryQueryRewriterFn | null): void {
  rewriterOverride = fn;
}

const SYSTEM_PROMPT = [
  "你是个人长期记忆检索的 Query 改写器。",
  "把用户问题改写成 2~3 条适合在记忆库中检索的中文短查询；",
  "口语、比喻、省略的说法要补全成它真正在问的规范概念（只补概念，不编造答案）；",
  "保留问题里的专名、数字、时间限定；每条不超过 20 个字，只输出查询本身，每行一条，",
  "不要编号、不要解释、不要回答用户问题，各条查询之间不得重复。",
].join("\n");

const CACHE_MAX = 300;
const POSITIVE_TTL_MS = 10 * 60_000;
const NEGATIVE_TTL_MS = 60_000;

interface CacheEntry {
  variants: string[];
  at: number;
  ttl: number;
}

const REWRITE_CACHE = new Map<string, CacheEntry>();
const INFLIGHT = new Map<string, Promise<string[]>>();

export function clearMemoryQueryRewriteCache(): void {
  REWRITE_CACHE.clear();
  INFLIGHT.clear();
}

/** 缓存键规范化：小写、去首尾空白与末尾标点、内部空白归一。 */
export function normalizeMemoryQuery(query: string): string {
  return String(query ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[？?。.!！~～，,、；;：:]+$/u, "")
    .trim();
}

/** 去重用的紧凑键：忽略大小写、所有空白与标点符号，专治「职业 工作」vs「职业工作」。 */
function compactQueryKey(query: string): string {
  return normalizeMemoryQuery(query).replace(/[\s\p{P}\p{S}]+/gu, "");
}

function getCached(key: string): string[] | null {
  const entry = REWRITE_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > entry.ttl) {
    REWRITE_CACHE.delete(key);
    return null;
  }
  return entry.variants;
}

function setCached(key: string, variants: string[]): void {
  if (REWRITE_CACHE.size >= CACHE_MAX) {
    const oldest = REWRITE_CACHE.keys().next().value;
    if (oldest != null) REWRITE_CACHE.delete(oldest);
  }
  REWRITE_CACHE.set(key, {
    variants,
    at: Date.now(),
    ttl: variants.length > 0 ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS,
  });
}

/** 解析 LLM 行输出：去编号/项目符号/引号、按紧凑键去重、过滤与原句等价及超长条目。 */
export function parseQueryRewrites(output: string, originalQuery: string): string[] {
  const originalCompact = compactQueryKey(originalQuery);
  const seen = new Set<string>();
  if (originalCompact) seen.add(originalCompact);
  const out: string[] = [];
  for (const rawLine of String(output ?? "").split(/\r?\n/)) {
    let line = rawLine.trim();
    line = line.replace(/^(?:[-*•·]|\d+[.、)）])\s*/, "").trim();
    line = line.replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").trim();
    if (!line || line.length > 60) continue;
    const key = compactQueryKey(line);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= 3) break;
  }
  return out;
}

export async function rewriteMemoryQuery(
  query: string,
  opts: { actorId?: string; timeoutMs?: number } = {},
): Promise<string[]> {
  const q = String(query ?? "").trim();
  if (q.length < 2) return [];
  if (process.env.AGENT_MEMORY_QUERY_REWRITE?.trim().toLowerCase() === "off") return [];

  const key = `${opts.actorId ?? "platform"}::${compactQueryKey(q) || normalizeMemoryQuery(q)}`;
  const cached = getCached(key);
  if (cached) return cached;
  const inflight = INFLIGHT.get(key);
  if (inflight) return inflight;

  const timeoutMs = Math.max(300, opts.timeoutMs ?? 1500);
  const run = async (): Promise<string[]> => {
    let variants: string[] = [];
    try {
      if (rewriterOverride) {
        const res = await rewriterOverride(q, opts);
        if (Array.isArray(res)) variants = parseQueryRewrites(res.join("\n"), q);
      } else {
        const { unifiedLlmClient } = await import("../external-model/unified-llm.js");
        const resolved = unifiedLlmClient(opts.actorId);
        if (!resolved) return [];
        const messages = [
          { role: "system" as const, content: SYSTEM_PROMPT },
          { role: "user" as const, content: `用户问题：${q}` },
        ];
        const response = await resolved.client.chat.completions.create({
          model: resolved.config.model,
          temperature: 0,
          max_tokens: 120,
          ...bypassChatRequestExtras(),
          messages,
        });
        auditChatCompletion({ stage: "memory_query_rewrite", messages, completion: response, model: resolved.config.model });
        const output = response.choices?.[0]?.message?.content?.trim() ?? "";
        if (output) variants = parseQueryRewrites(output, q);
      }
    } catch {
      variants = [];
    } finally {
      // 正/负结果都进缓存（负缓存 60s），同一问题不会在短时间内重复请求 LLM。
      setCached(key, variants);
    }
    return variants;
  };

  let flight!: Promise<string[]>;
  const guarded = run()
    .then((variants) => variants)
    .catch(() => [])
    .finally(() => {
      if (INFLIGHT.get(key) === flight) INFLIGHT.delete(key);
    });
  flight = guarded;
  INFLIGHT.set(key, flight);
  // 超时只影响当前调用方：返回空数组降级；共享飞行中的请求仍会在后台完成并填充缓存。
  try {
    const result = await Promise.race([
      flight,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    return result ?? [];
  } catch {
    return [];
  }
}