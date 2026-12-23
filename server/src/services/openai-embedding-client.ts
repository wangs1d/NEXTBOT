/**
 * OpenAI 兼容 Embedding API（`/v1/embeddings`），可用于 Qdrant 向量写入。
 *
 * 内置共享设施（供 hybrid 召回 / forgotten 补捞 / 知识缺口等所有调用方复用）：
 * - 进程内 TTL 缓存：同一轮里预筛、hybrid、forgotten 常对同一 query 重复嵌入，
 *   缓存（key = model + 文本 hash）直接消除这部分重复 API 调用；
 * - 并发去重：同 key 在飞请求共享同一个 Promise，不重复打 API；
 * - 批量接口：一次 API 往返嵌入多条输入（ingest 分块、多子意图场景）。
 */

import { createHash } from "node:crypto";

import { isPlaceholderApiKey } from "../config/api-key-validator.js";

export type EmbeddingEndpoint = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

/** 缓存条目上限（约 1000 × 1536 floats ≈ 12MB，防止长驻进程无界增长） */
const EMBEDDING_CACHE_MAX_ENTRIES = 1000;
const EMBEDDING_CACHE_TTL_MS = 30 * 60 * 1000;

const embeddingCache = new Map<string, { vector: number[]; ts: number }>();
const embeddingInflight = new Map<string, Promise<number[]>>();

function cacheKey(model: string, text: string): string {
  return `${model}:${createHash("sha256").update(text).digest("hex")}`;
}

function cacheGet(key: string): number[] | null {
  const hit = embeddingCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > EMBEDDING_CACHE_TTL_MS) {
    embeddingCache.delete(key);
    return null;
  }
  return hit.vector;
}

function cacheSet(key: string, vector: number[]): void {
  // 简单防膨胀：超限时按插入序淘汰最旧的一半
  if (embeddingCache.size >= EMBEDDING_CACHE_MAX_ENTRIES) {
    let drop = Math.ceil(embeddingCache.size / 2);
    for (const k of embeddingCache.keys()) {
      if (drop-- <= 0) break;
      embeddingCache.delete(k);
    }
  }
  embeddingCache.set(key, { vector, ts: Date.now() });
}

/**
 * 全链路统一的嵌入模型解析（2026-12-23 统一升级到 BAAI/bge-m3）：
 * AGENT_EMBEDDING_MODEL → AGENT_TOOL_SEARCH_EMBEDDING_MODEL → BAAI/bge-m3。
 * 记忆、画像语义召回、工具检索共用同一向量空间，分数阈值才可比。
 */
export function resolveEmbeddingModel(): string {
  return (
    process.env.AGENT_EMBEDDING_MODEL?.trim() ||
    process.env.AGENT_TOOL_SEARCH_EMBEDDING_MODEL?.trim() ||
    "BAAI/bge-m3"
  );
}

/**
 * 解析当前可用的 Embedding 端点（OpenAI 兼容 /v1/embeddings）。
 *
 * 2026-12-23：本地 bge-small-zh-v1.5（512 维）已下线删除，统一走更高质量的
 * 远端 BAAI/bge-m3（1024 维，SiliconFlow 等 OpenAI 兼容端点）。
 *   - 显式 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY 优先；
 *   - 兼容旧环境：OPENAI_EMBEDDINGS_URL 作为 baseUrl 兜底，key 回落到
 *     AGENT_TOOL_SEARCH_EMBEDDING_API_KEY；
 *   - 刻意【不】拿 OPENAI_BASE_URL 兜底（对话网关未必提供 /embeddings）。
 */
export function resolveEmbeddingEndpoint(): EmbeddingEndpoint | null {
  const apiKey =
    process.env.AGENT_EMBEDDING_API_KEY?.trim() ||
    process.env.AGENT_TOOL_SEARCH_EMBEDDING_API_KEY?.trim() ||
    "";
  const validKey = apiKey && !isPlaceholderApiKey(apiKey);
  if (!validKey) return null;
  const model = resolveEmbeddingModel();

  const explicit = process.env.AGENT_EMBEDDING_BASE_URL?.trim();
  if (explicit) {
    return { baseUrl: explicit.replace(/\/+$/, "").replace(/\/embeddings$/, ""), apiKey, model };
  }

  const embeddingsUrl = process.env.OPENAI_EMBEDDINGS_URL?.trim();
  if (embeddingsUrl) {
    return { baseUrl: embeddingsUrl.replace(/\/+$/, "").replace(/\/embeddings$/, ""), apiKey, model };
  }

  return null;
}

/**
 * 离线词法哈希向量（确定性、无模型、无网络；2026-12-23）：
 * 本地 bge-small-zh-v1.5 已删除后，在「未配置远端端点」的纯离线场景（单测 / 显式
 * AGENT_EMBEDDING_OFFLINE_HASH=1）作为降级投影：按中文 bigram 与英文词哈希到固定维度，
 * 只保证「字面重叠越多的文本余弦越高」，不具备语义泛化能力，绝不冒充远端 bge-m3。
 */
export const LEXICAL_FALLBACK_DIM = 1024;

export function isLexicalFallbackContext(): boolean {
  if (process.env.AGENT_EMBEDDING_OFFLINE_HASH?.trim() === "1") return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  const argv = process.argv ?? [];
  return argv.some((a) => a === "--test" || /\.test\.(?:ts|js|mjs)$/.test(a));
}

export function lexicalHashEmbedding(text: string, dim: number = LEXICAL_FALLBACK_DIM): number[] {
  const vec = new Float64Array(dim);
  const t = (text ?? "").toLowerCase();
  const grams: string[] = [];
  // 只用中文 bigram + 英文/数字词：避免「我/的/了」等高频单字制造无关文本的伪重叠
  const cjk = t.replace(/[^\u4e00-\u9fff]+/g, " ").trim();
  for (const seg of cjk ? cjk.split(/\s+/) : []) {
    if (seg.length === 1) grams.push(`u:${seg}`);
    for (let i = 0; i < seg.length - 1; i++) grams.push(`b:${seg.slice(i, i + 2)}`);
  }
  for (const w of t.split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 2 && !/^[\u4e00-\u9fff]+$/.test(w)) grams.push(`w:${w}`);
  }
  if (grams.length === 0) grams.push(`z:${t}`);
  for (const g of grams) {
    const h = createHash("sha1").update(g).digest();
    const idx = ((h[0]! << 8) | h[1]!) % dim;
    const sign = h[2]! & 1 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm) || 1;
  const out = new Array<number>(dim);
  for (let i = 0; i < dim; i++) out[i] = vec[i]! / norm;
  return out;
}

let lexicalFallbackWarned = false;

/** 当前端点标识（缓存命名空间、画像 packet 失效判断用；无端点返回 null）。 */
export function embeddingEndpointIdentity(): { baseUrl: string; model: string } | null {
  const ep = resolveEmbeddingEndpoint();
  return ep ? { baseUrl: ep.baseUrl, model: ep.model } : null;
}

/**
 * 统一批量嵌入入口（异步，供画像召回 / 兴趣追踪 / 记忆主库使用）：
 * 失败返回 null 降级，绝不抛错阻塞调用方；空串回填零向量保持下标对齐。
 */
export async function embedTexts(
  inputs: string[],
  opts?: { model?: string; timeoutMs?: number; batchSize?: number },
): Promise<number[][] | null> {
  const ep = resolveEmbeddingEndpoint();
  if (!ep) {
    if (isLexicalFallbackContext()) return inputs.map((t) => lexicalHashEmbedding(t ?? ""));
    return null;
  }
  if (inputs.length === 0) return [];
  try {
    const batchSize = Math.max(1, opts?.batchSize ?? 32);
    const nonEmpty = inputs.map((t, i) => ({ t: (t ?? "").trim(), i })).filter((x) => x.t.length > 0);
    if (nonEmpty.length === 0) return inputs.map(() => []);
    const vectors: number[][] = [];
    for (let i = 0; i < nonEmpty.length; i += batchSize) {
      const chunk = nonEmpty.slice(i, i + batchSize);
      const res = await fetchOpenAiCompatibleEmbeddings({
        baseUrl: ep.baseUrl,
        apiKey: ep.apiKey,
        model: opts?.model ?? ep.model,
        inputs: chunk.map((x) => x.t),
        timeoutMs: opts?.timeoutMs ?? 15_000,
      });
      if (res.vectors.length !== chunk.length) return null;
      vectors.push(...res.vectors);
    }
    const out: number[][] = new Array(inputs.length);
    for (let j = 0; j < nonEmpty.length; j++) out[nonEmpty[j]!.i] = vectors[j]!;
    const zero = new Array(vectors[0]?.length ?? 1024).fill(0);
    for (let i = 0; i < out.length; i++) if (!out[i]) out[i] = [...zero];
    return out;
  } catch {
    return null;
  }
}

async function requestEmbeddings(
  endpoint: string,
  apiKey: string,
  model: string,
  inputs: string[],
  timeoutMs: number,
): Promise<number[][]> {
  const r = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      input: inputs.map((t) => t.slice(0, 32_000)),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => "");
    throw new Error(`embeddings HTTP ${r.status}: ${txt.slice(0, 400)}`);
  }
  const data = (await r.json()) as {
    data?: Array<{ index?: number; embedding?: number[] }>;
  };
  const rows = data.data ?? [];
  if (rows.length !== inputs.length || rows.some((x) => !x.embedding?.length)) {
    throw new Error("embeddings: response count/dimension mismatch");
  }
  // 兼容不保证按输入序返回的服务端：有 index 按 index 归位，否则按返回序
  const out: number[][] = new Array(inputs.length);
  const hasIndex = rows.every((x) => typeof x.index === "number");
  rows.forEach((row, i) => {
    const idx = hasIndex ? row.index! : i;
    out[idx] = row.embedding!;
  });
  return out;
}

async function embedThroughCache(
  model: string,
  inputs: string[],
  doFetch: (inputs: string[]) => Promise<number[][]>,
): Promise<number[]> {
  const key = cacheKey(model, inputs[0]!);
  const cached = cacheGet(key);
  if (cached) return cached;

  const inflight = embeddingInflight.get(key);
  if (inflight) return inflight;

  const p = doFetch(inputs)
    .then((vectors) => {
      const vec = vectors[0]!;
      cacheSet(key, vec);
      return vec;
    })
    .finally(() => {
      embeddingInflight.delete(key);
    });
  embeddingInflight.set(key, p);
  return p;
}

export async function fetchOpenAiCompatibleEmbedding(opts: {
  apiKey?: string;
  /** 默认 AGENT_EMBEDDING_BASE_URL → OPENAI_EMBEDDINGS_URL → 可用的 OPENAI_BASE_URL */
  baseUrl?: string;
  model?: string;
  input: string;
  /** 请求超时毫秒；默认 60s（兼容既有调用方，如 Qdrant 批量写入） */
  timeoutMs?: number;
}): Promise<{ vector: number[]; dimension: number }> {
  const ep = resolveEmbeddingEndpoint();

  // 未显式传 baseUrl 且没有可用的 Embedding 端点：直接抛错，避免拿聊天 Key 去打
  // api.openai.com 直连（已于 2026-11-20 删除该兜底）。纯离线单测/显式降级模式下用词法哈希向量。
  if (!opts.baseUrl && !ep) {
    if (isLexicalFallbackContext()) {
      if (process.env.NODE_TEST_CONTEXT === undefined && !lexicalFallbackWarned) {
        lexicalFallbackWarned = true;
        console.warn("[embedding] 未配置远端向量端点，使用离线词法哈希向量降级（仅字面重叠，无语义泛化）");
      }
      const vector = lexicalHashEmbedding(opts.input);
      return { vector, dimension: vector.length };
    }
    throw new Error(
      "embeddings: no compatible endpoint; 可配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY " +
        "走远端：配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY（模型默认 BAAI/bge-m3）",
    );
  }

  const base =
    opts.baseUrl?.replace(/\/$/, "") ??
    ep?.baseUrl ??
    process.env.OPENAI_EMBEDDINGS_URL?.replace(/\/$/, "");
  if (!base) {
    throw new Error(
      "embeddings: 未配置远端端点（OpenAI 官方兜底已于 2026-11-20 删除）；" +
        "请配置 AGENT_EMBEDDING_BASE_URL（如 https://api.siliconflow.cn/v1）+ AGENT_EMBEDDING_API_KEY，" +
        "请配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY（模型默认 BAAI/bge-m3）",
    );
  }
  const apiKey = opts.apiKey ?? ep?.apiKey ?? "";
  if (!apiKey) {
    throw new Error("embeddings: no API key configured");
  }
  const model = opts.model ?? ep?.model ?? resolveEmbeddingModel();

  // baseUrl 约定为"纯 base"（如 https://api.deepseek.com/v1，来自 AGENT_EMBEDDING_BASE_URL），
  // 需补 /embeddings 路径；默认值已含 /embeddings，直接跳过拼接。
  const endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;

  const vector = await embedThroughCache(model, [opts.input], async (inputs) => {
    return requestEmbeddings(endpoint, apiKey, model, inputs, opts.timeoutMs ?? 60_000);
  });
  return { vector, dimension: vector.length };
}

/**
 * 批量嵌入：多条输入合并为一次 API 往返；命中缓存的输入不打 API。
 * 返回向量数组与 inputs 一一对应；整个请求失败时抛错（由调用方降级）。
 */
export async function fetchOpenAiCompatibleEmbeddings(opts: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  inputs: string[];
  timeoutMs?: number;
}): Promise<{ vectors: number[][]; dimension: number | null }> {
  const inputs = opts.inputs.map((t) => t.trim()).filter((t) => t.length > 0);
  if (inputs.length === 0) return { vectors: [], dimension: null };

  const ep = resolveEmbeddingEndpoint();
  if (!opts.baseUrl && !ep) {
    if (isLexicalFallbackContext()) {
      const vectors = inputs.map((t) => lexicalHashEmbedding(t));
      return { vectors, dimension: vectors[0]?.length ?? null };
    }
    throw new Error(
      "embeddings: no compatible endpoint; 可配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY " +
        "走远端：配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY（模型默认 BAAI/bge-m3）",
    );
  }
  const base =
    opts.baseUrl?.replace(/\/$/, "") ??
    ep?.baseUrl ??
    process.env.OPENAI_EMBEDDINGS_URL?.replace(/\/$/, "");
  if (!base) {
    throw new Error(
      "embeddings: 未配置远端端点（OpenAI 官方兜底已于 2026-11-20 删除）；" +
        "请配置 AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY（模型默认 BAAI/bge-m3）",
    );
  }
  const apiKey = opts.apiKey ?? ep?.apiKey ?? "";
  if (!apiKey) {
    throw new Error("embeddings: no API key configured");
  }
  const model = opts.model ?? ep?.model ?? resolveEmbeddingModel();
  const endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;

  // 去重后只请求缺失项，结果按原输入序回填
  const unique = [...new Set(inputs)];
  const byKey = new Map<string, string>(); // cacheKey -> 原文
  const missing: string[] = [];
  for (const text of unique) {
    const key = cacheKey(model, text);
    byKey.set(key, text);
    if (!cacheGet(key)) missing.push(text);
  }

  const fetched = new Map<string, number[]>();
  if (missing.length > 0) {
    const vectors = await requestEmbeddings(
      endpoint,
      apiKey,
      model,
      missing,
      opts.timeoutMs ?? 60_000,
    );
    for (let i = 0; i < missing.length; i++) {
      const text = missing[i]!;
      const vec = vectors[i]!;
      cacheSet(cacheKey(model, text), vec);
      fetched.set(text, vec);
    }
  }

  const vectors = inputs.map((text) => {
    const key = cacheKey(model, text);
    const cached = cacheGet(key);
    if (cached) return cached;
    const direct = fetched.get(text);
    if (direct) return direct;
    throw new Error("embeddings: missing vector for input");
  });
  return { vectors, dimension: vectors[0]?.length ?? null };
}
