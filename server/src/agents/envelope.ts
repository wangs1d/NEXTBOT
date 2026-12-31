/**
 * ResultEnvelope 合成：把专家私有工具的原始回执压成可进主上下文的信封
 * （digest ≤ outputDigestChars，facts 带来源，原始大块只挂 artifact ref）。
 */
import {
  clipText,
  type AgentManifest,
  type DeliveryKind,
  type EnvelopeArtifact,
  type EnvelopeFact,
  type ResultEnvelope,
  type TaskBrief,
} from "./protocol.js";

const DIGEST_FIELDS = ["digest", "summary", "displayNote", "text", "markdown", "content", "answer", "message"] as const;
const FACT_KEYS = ["action", "skill", "destination", "planId", "status", "durationText", "distanceText", "days", "date", "title", "from", "to", "provider", "count"] as const;

export type ToolOutcome = { ok: boolean; result: Record<string, unknown> };

/**
 * 工具结果双通道约定键：
 * - tool-loop 发给 LLM 的 tool message 取 `exec.result[DELEGATION_MODEL_RESULT_KEY]`（精简 envelope）；
 * - `onToolExecuted` / `allToolExecResults`（前端卡片、媒体、提醒效果）拿 `exec.result` 其余完整原始字段。
 */
export const DELEGATION_MODEL_RESULT_KEY = "__delegationModelResult";

export function deliveryFor(manifest: AgentManifest, action: string): DeliveryKind {
  return manifest.deliveryByAction?.[action] ?? manifest.delivery;
}

function scalarText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function errorText(result: Record<string, unknown>): string {
  if (typeof result.error === "string" && result.error.trim()) return result.error.trim();
  if (typeof result.message === "string" && result.message.trim()) return result.message.trim();
  return "工具执行失败";
}

const PAIR_SKIP_KEYS = new Set(["ok", "skill", "displayNote", "error", "status"]);

function collectScalarPairs(source: Record<string, unknown>, max: number, skipKeys: ReadonlySet<string>): string[] {
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(source)) {
    if (skipKeys.has(k)) continue;
    const text = scalarText(v);
    if (text) pairs.push(`${k}=${clipText(text, 60)}`);
    if (pairs.length >= max) break;
  }
  return pairs;
}

/** 飞猪发现类列表结果（酒店/机票/景点/商品）：把条目名+价格压进摘要，避免主 Agent 只看到「返回 N 条」。 */
function pickDiscoverListDigest(
  result: Record<string, unknown>,
  brief: TaskBrief | undefined,
  maxChars: number,
): string | null {
  const items = Array.isArray(result.items) ? result.items : null;
  const sceneLabel = scalarText(result.sceneLabel);
  if (!items || items.length === 0 || !sceneLabel) return null;
  const params = (brief?.params ?? {}) as Record<string, unknown>;
  const city = scalarText(params.city) || scalarText(params.to) || scalarText(params.destination);
  const keyword = scalarText(params.keyword) || scalarText(params.hotelName) || scalarText(params.from);
  const place = [city, keyword && keyword !== city ? keyword : ""].filter(Boolean).join(" ");
  const checkIn = scalarText(params.checkInDate);
  const checkOut = scalarText(params.checkOutDate);
  const dateText = checkIn && checkOut ? `（${checkIn} 至 ${checkOut}）` : "";
  const count = typeof result.count === "number" ? result.count : items.length;
  const note = scalarText(result.note);
  const lines: string[] = [];
  for (let i = 0; i < items.length && i < 8; i += 1) {
    const it = (items[i] ?? {}) as Record<string, unknown>;
    const name = clipText(scalarText(it.name) || scalarText(it.title), 32);
    if (!name) continue;
    const bits: string[] = [name];
    const price = typeof it.price === "number" && Number.isFinite(it.price) ? it.price : null;
    if (price != null) bits.push(price <= 0 ? "免费" : `¥${price} 起`);
    const rating = typeof it.rating === "number" && Number.isFinite(it.rating) ? it.rating : null;
    if (rating != null) bits.push(`${rating} 分`);
    const code = scalarText(it.code);
    if (code) bits.push(code);
    const depart = scalarText(it.departTime);
    if (depart) bits.push(depart);
    lines.push(`${i + 1}. ${bits.join(" ")}`);
  }
  if (lines.length === 0) return null;
  const head = `${place ? `${place} ` : ""}${sceneLabel}${dateText}：查到 ${count} 条${note ? `（${note}）` : ""}。`;
  return clipText(`${head}${lines.join("；")}`, maxChars);
}

function pickDigest(
  result: Record<string, unknown>,
  maxChars: number,
  brief?: TaskBrief,
): string {
  const listDigest = pickDiscoverListDigest(result, brief, maxChars);
  if (listDigest) return listDigest;
  for (const key of DIGEST_FIELDS) {
    const v = result[key];
    if (typeof v === "string" && v.trim()) return clipText(v, maxChars);
  }
  const nested = result.data ?? result.result;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const inner = nested as Record<string, unknown>;
    for (const key of DIGEST_FIELDS) {
      const v = inner[key];
      if (typeof v === "string" && v.trim()) return clipText(v, maxChars);
    }
  }
  // 结构化回执（路由/元数据等无自由文本）：优先用顶层标量；顶层标量不足 2 个时补充嵌套 result/data 的标量键值对
  const topPairs = collectScalarPairs(result, 8, PAIR_SKIP_KEYS);
  if (topPairs.length < 2 && nested && typeof nested === "object" && !Array.isArray(nested)) {
    const innerPairs = collectScalarPairs(nested as Record<string, unknown>, 10, PAIR_SKIP_KEYS);
    if (innerPairs.length) return clipText(`结果：${[...topPairs, ...innerPairs].slice(0, 10).join("；")}`, maxChars);
  }
  if (topPairs.length) return clipText(`结果：${topPairs.join("；")}`, maxChars);
  // 兜底：只给键名概览，不把整包 JSON 灌进主上下文
  const keys = Object.keys(result).filter((k) => k !== "ok").slice(0, 10);
  return clipText(`结果字段：${keys.join(",")}`, maxChars);
}

function pickFacts(result: Record<string, unknown>, toolName: string): EnvelopeFact[] {
  const facts: EnvelopeFact[] = [];
  const provided = result.facts;
  if (Array.isArray(provided)) {
    for (const item of provided.slice(0, 10)) {
      if (!item || typeof item !== "object") continue;
      const f = item as { key?: unknown; value?: unknown; source?: unknown };
      if (typeof f.key !== "string" || !f.key.trim()) continue;
      facts.push({
        key: f.key.trim(),
        value: clipText(scalarText(f.value), 120),
        source: typeof f.source === "string" && f.source ? f.source : `tool:${toolName}`,
      });
    }
    if (facts.length) return facts;
  }
  const nested = result.data ?? result.result;
  const inner = nested && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>) : {};
  const seen = new Set<string>();
  for (const key of FACT_KEYS) {
    const text = scalarText(result[key]) || scalarText(inner[key]);
    if (text && !seen.has(key)) {
      facts.push({ key, value: clipText(text, 120), source: `tool:${toolName}` });
      seen.add(key);
    }
    if (facts.length >= 8) break;
  }
  // 补充嵌套结果里的标量键（如元数据 format/width/height/fileSize 等），让主模型拿到关键结构化事实
  if (facts.length < 10 && Object.keys(inner).length) {
    for (const [k, v] of Object.entries(inner)) {
      const text = scalarText(v);
      if (!text || seen.has(k) || k === "ok" || k.length > 28) continue;
      facts.push({ key: k, value: clipText(text, 80), source: `tool:${toolName}` });
      seen.add(k);
      if (facts.length >= 10) break;
    }
  }
  return facts;
}

function artifactTypeFor(action: string, result: Record<string, unknown>): EnvelopeArtifact["type"] {
  if (action === "navigate" || action === "route" || action === "depart") return "route";
  if (action === "plan" || action === "edit" || action === "itinerary" || action === "approve") return "itinerary";
  if (action === "poi" || action === "search_hotel" || action === "search_flight" || action === "search_train" || action === "prices") return "product_list";
  if (typeof result.orderId === "string" || action === "order_place" || action === "pay_submit") return "order_summary";
  return "file";
}

const ARTIFACT_HINT_KEYS = ["cards", "card", "uiCard", "display", "displayNote", "itinerary", "plan", "markdown", "text", "content", "results", "items", "options", "render"];

function pickArtifacts(action: string, result: Record<string, unknown>, jobId: string): EnvelopeArtifact[] {
  if (!ARTIFACT_HINT_KEYS.some((k) => result[k] !== undefined && result[k] !== null)) return [];
  return [{ type: artifactTypeFor(action, result), ref: `job:${jobId}:main`, render: "legacy_tool_result" }];
}

function pickCitations(result: Record<string, unknown>): string[] | undefined {
  const raw = Array.isArray(result.citations) ? result.citations : undefined;
  if (!raw) return undefined;
  const urls = raw.filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u)).slice(0, 5);
  return urls.length ? urls : undefined;
}

/** 把一次私有工具回执压成 ResultEnvelope（单发专家与多步专家收尾共用）。 */
export function synthesizeEnvelopeFromToolResult(input: {
  manifest: AgentManifest;
  brief: TaskBrief;
  jobId: string;
  traceId: string;
  toolName: string;
  outcome: ToolOutcome;
  ms: number;
}): ResultEnvelope {
  const { manifest, brief, jobId, traceId, toolName, outcome, ms } = input;
  const result = outcome.result ?? {};
  const delivery = deliveryFor(manifest, brief.action);
  const failed = !outcome.ok || result.ok === false;
  if (failed) {
    const message = errorText(result);
    return {
      jobId,
      agent: manifest.id,
      manifestVersion: manifest.version,
      status: "failed",
      delivery: "data",
      digest: clipText(`执行失败：${message}`, manifest.limits.outputDigestChars),
      facts: [],
      artifacts: [],
      error: { code: "TOOL_ERROR", message: clipText(message, 300), retryable: result.retryable !== false },
      cost: { ms, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 1 },
      traceId,
    };
  }
  const digest = pickDigest(result, manifest.limits.outputDigestChars, brief);
  return {
    jobId,
    agent: manifest.id,
    manifestVersion: manifest.version,
    status: "completed",
    delivery,
    digest,
    facts: pickFacts(result, toolName),
    artifacts: pickArtifacts(brief.action, result, jobId),
    ...(pickCitations(result) ? { citations: pickCitations(result) } : {}),
    cost: { ms, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 1 },
    traceId,
  };
}