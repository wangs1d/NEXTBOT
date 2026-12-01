/**
 * 延迟目录召回评测（2026-12-01）。
 *
 * 回答一个问题：**延迟目录里的每一个工具，用最自然的中文说法能不能被 tool_discover 召回？**
 *
 * 做法：把全量工具按「常驻 vs 延迟」切开，对每个延迟工具用它自己的意图元数据
 * （aliases → examples → 名称/描述兜底）造 query，走真实的 discover 链路，统计
 * 自召回 rank 分布与零召回清单。
 *
 * 口径说明：
 *   - 这测的是"检索面"而不是"模型能力"：query 来自工具自己的别名/例句，属于上界估计；
 *   - 别名/例句是人写的，天然偏袒 BM25 词面命中；用真实用户 query 评测需要线上样本；
 *   - 目的不是给绝对分数，而是**保证瘦身 schema 前后召回不下降**、并找出结构盲区。
 *
 * 运行：
 *   node --import tsx scripts/eval-tool-recall.ts            # 默认（自适应管线）
 *   AGENT_TOOL_SEARCH_DISCOVER=legacy ...                    # 仅 BM25 对照
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 漏报样本会写到 data 目录：评测改到临时目录，别污染真实数据。
process.env.PA_DATA_DIR = process.env.PA_DATA_DIR || mkdtempSync(join(tmpdir(), "nextbot-eval-"));

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { getBuiltinAgentChatTools } from "../server/src/external-model/openai-compatible-tool-loop.js";
import { COMPOSITE_CHAT_TOOLS } from "../server/src/external-model/composite-chat-tools.js";
import { AGENT_BROWSER_CHAT_TOOLS } from "../server/src/tools/capability-modules/agent-browser/chat-tools.js";
import { CODE_SANDBOX_CHAT_TOOLS } from "../server/src/tools/capability-modules/code-sandbox/chat-tools.js";
import { EMAIL_SMS_CHAT_TOOLS } from "../server/src/tools/capability-modules/email-sms/chat-tools.js";
import { FILE_DOC_CHAT_TOOLS } from "../server/src/tools/capability-modules/file-doc/chat-tools.js";
import { FINANCE_DEEP_CHAT_TOOLS } from "../server/src/tools/capability-modules/finance-deep/chat-tools.js";
import { GOAL_PLANNING_CHAT_TOOLS } from "../server/src/tools/capability-modules/goal-planning/chat-tools.js";
import { HOME_SERVICES_CHAT_TOOLS } from "../server/src/tools/capability-modules/home-services/chat-tools.js";
import { IMAGE_GEN_CHAT_TOOLS } from "../server/src/tools/capability-modules/image-gen/chat-tools.js";
import { MEDIA_MUSIC_CHAT_TOOLS } from "../server/src/tools/capability-modules/media-music/chat-tools.js";
import { MEMORY_GOVERNANCE_CHAT_TOOLS } from "../server/src/tools/capability-modules/memory-governance/chat-tools.js";
import { PHONE_CALL_CHAT_TOOLS } from "../server/src/tools/capability-modules/phone-call/chat-tools.js";
import { RESTAURANT_BOOKING_CHAT_TOOLS } from "../server/src/tools/capability-modules/restaurant-booking/chat-tools.js";
import { RIDE_HAILING_CHAT_TOOLS } from "../server/src/tools/capability-modules/ride-hailing/chat-tools.js";
import { SHARED_BROWSER_CHAT_TOOLS } from "../server/src/tools/capability-modules/shared-browser/chat-tools.js";
import { SHOPPING_COMPARE_CHAT_TOOLS } from "../server/src/tools/capability-modules/shopping-compare/chat-tools.js";
import { SHOPPING_ORDER_CHAT_TOOLS } from "../server/src/tools/capability-modules/shopping-order/chat-tools.js";
import { SOCIAL_OUTREACH_CHAT_TOOLS } from "../server/src/tools/capability-modules/social-outreach/chat-tools.js";
import { TASK_PLAN_CHAT_TOOLS } from "../server/src/tools/capability-modules/task-plan/chat-tools.js";
import { TRAVEL_BOOKING_CHAT_TOOLS } from "../server/src/tools/capability-modules/travel-booking/chat-tools.js";
import { AGENT_TASKS_CHAT_TOOLS } from "../server/src/tools/agent-tasks-tools.js";
import { BILL_PARCEL_CHAT_TOOLS } from "../server/src/tools/bill-parcel-tools.js";
import { BODY_CHAT_TOOLS } from "../server/src/tools/body-tools.js";
import { BROWSER_SESSION_CHAT_TOOLS } from "../server/src/tools/browser-session-chat-tools.js";
import { DEVICE_CHAT_TOOLS } from "../server/src/tools/device-tools.js";
import { GEO_CHAT_TOOLS } from "../server/src/tools/geo-tools.js";
import { GEOFENCE_CHAT_TOOLS } from "../server/src/tools/geofence-tools.js";
import { INTEREST_WATCH_CHAT_TOOLS } from "../server/src/tools/interest-watch-tools.js";
import { LIFE_MANAGE_CHAT_TOOLS } from "../server/src/tools/life-manage-tools.js";
import { MAIL_WATCH_CHAT_TOOLS } from "../server/src/tools/mail-watch-chat-tools.js";
import { MEMORY_INVALIDATION_CHAT_TOOLS } from "../server/src/tools/memory-invalidation-tools.js";
import { MEMORY_RECALL_CHAT_TOOLS } from "../server/src/tools/memory-recall-tools.js";
import { PLACE_CHAT_TOOLS } from "../server/src/tools/place-tools.js";
import { PROACTIVITY_CONFIRM_CHAT_TOOLS, PROACTIVITY_FEEDBACK_CHAT_TOOLS } from "../server/src/tools/proactivity-feedback-tools.js";
import { PROFILE_QUERY_CHAT_TOOLS } from "../server/src/tools/profile-query-tool.js";
import { SKILL_MANAGE_CHAT_TOOLS } from "../server/src/tools/skill-manage-tools.js";
import { WATCH_TRACK_CHAT_TOOLS } from "../server/src/tools/watch-board-tools.js";
import { buildDeferredCatalog } from "../server/src/tools/tool-search/catalog.js";
import { executeToolSearchBridge, type ResidentToolInfo } from "../server/src/tools/tool-search/handlers.js";
import { getToolIntentMetadata } from "../server/src/tools/tool-search/intent-metadata.js";
import { residentNamesForLane } from "../server/src/tools/exposure/residency.js";
import { buildToolSearchBridgeTools } from "../server/src/tools/tool-search/bridge-tools.js";
import { estimateToolSchemaTokens, slimToolForModel } from "../server/src/tools/tool-search/schema-slimmer.js";

const INVENTORY: ChatCompletionTool[] = [
  ...COMPOSITE_CHAT_TOOLS,
  ...getBuiltinAgentChatTools(),
  ...AGENT_BROWSER_CHAT_TOOLS, ...CODE_SANDBOX_CHAT_TOOLS, ...EMAIL_SMS_CHAT_TOOLS, ...FILE_DOC_CHAT_TOOLS,
  ...FINANCE_DEEP_CHAT_TOOLS, ...GOAL_PLANNING_CHAT_TOOLS, ...HOME_SERVICES_CHAT_TOOLS, ...IMAGE_GEN_CHAT_TOOLS,
  ...MEDIA_MUSIC_CHAT_TOOLS, ...MEMORY_GOVERNANCE_CHAT_TOOLS, ...PHONE_CALL_CHAT_TOOLS, ...RESTAURANT_BOOKING_CHAT_TOOLS,
  ...RIDE_HAILING_CHAT_TOOLS, ...SHARED_BROWSER_CHAT_TOOLS, ...SHOPPING_COMPARE_CHAT_TOOLS, ...SHOPPING_ORDER_CHAT_TOOLS,
  ...SOCIAL_OUTREACH_CHAT_TOOLS, ...TASK_PLAN_CHAT_TOOLS, ...TRAVEL_BOOKING_CHAT_TOOLS,
  ...AGENT_TASKS_CHAT_TOOLS, ...BILL_PARCEL_CHAT_TOOLS, ...BODY_CHAT_TOOLS, ...BROWSER_SESSION_CHAT_TOOLS,
  ...DEVICE_CHAT_TOOLS, ...GEO_CHAT_TOOLS, ...GEOFENCE_CHAT_TOOLS, ...INTEREST_WATCH_CHAT_TOOLS,
  ...LIFE_MANAGE_CHAT_TOOLS, ...MAIL_WATCH_CHAT_TOOLS, ...MEMORY_INVALIDATION_CHAT_TOOLS, ...MEMORY_RECALL_CHAT_TOOLS,
  ...PLACE_CHAT_TOOLS, ...PROACTIVITY_FEEDBACK_CHAT_TOOLS, ...PROACTIVITY_CONFIRM_CHAT_TOOLS, ...PROFILE_QUERY_CHAT_TOOLS,
  ...SKILL_MANAGE_CHAT_TOOLS, ...WATCH_TRACK_CHAT_TOOLS,
];

function dedupe(tools: ChatCompletionTool[]): ChatCompletionTool[] {
  const seen = new Set<string>();
  return tools.filter((tool) => {
    const name = tool.type === "function" ? tool.function?.name ?? "" : "";
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

const ALL = dedupe(INVENTORY);
const RESIDENT = new Set(residentNamesForLane("chat"));
const META = new Set(buildToolSearchBridgeTools(0).map((tool) => tool.function.name));

const visible = ALL.filter((tool) => RESIDENT.has(tool.function.name) || META.has(tool.function.name));
const deferred = ALL.filter((tool) => !RESIDENT.has(tool.function.name) && !META.has(tool.function.name));

const residentInfo: ResidentToolInfo[] = visible.map((tool) => ({
  name: tool.function.name,
  alias: tool.function.name.replace(/\./g, "_"),
  description: tool.function.description ?? "",
  parameters: tool.function.parameters as Record<string, unknown> | undefined,
}));

/** 给一个工具造 query：别名 → 例句 → 名称/描述兜底。 */
function queriesFor(name: string): Array<{ query: string; source: string }> {
  const meta = getToolIntentMetadata(name);
  const out: Array<{ query: string; source: string }> = [];
  for (const alias of (meta.aliases ?? []).slice(0, 3)) out.push({ query: alias, source: "alias" });
  for (const example of (meta.examples ?? []).slice(0, 2)) out.push({ query: example, source: "example" });
  if (out.length === 0) {
    out.push({ query: name.replace(/[._]/g, " "), source: "name" });
  }
  return out;
}

const catalog = buildDeferredCatalog(deferred);

type Row = {
  tool: string;
  query: string;
  source: string;
  rank: number; // 1-based；-1 = 未召回
};

const rows: Row[] = [];
for (const tool of deferred) {
  for (const { query, source } of queriesFor(tool.function.name)) {
    const result = await executeToolSearchBridge("tool_discover", { query, limit: 5 }, catalog, residentInfo);
    const matches = (result.result.matches as Array<{ name?: string }> | undefined) ?? [];
    const index = matches.findIndex((m) => m.name === tool.function.name);
    rows.push({ tool: tool.function.name, query, source, rank: index < 0 ? -1 : index + 1 });
  }
}

const total = rows.length;
const at1 = rows.filter((row) => row.rank === 1).length;
const at3 = rows.filter((row) => row.rank > 0 && row.rank <= 3).length;
const at5 = rows.filter((row) => row.rank > 0).length;

const perTool = new Map<string, number>();
for (const row of rows) {
  const best = perTool.get(row.tool);
  const candidate = row.rank === -1 ? 99 : row.rank;
  perTool.set(row.tool, Math.min(best ?? 99, candidate));
}

const zeroRecall = [...perTool.entries()].filter(([, rank]) => rank === 99).map(([tool]) => tool);
const zeroDetail = zeroRecall.map((tool) => ({
  tool,
  probes: rows.filter((row) => row.tool === tool).map((row) => ({ query: row.query, source: row.source })),
}));
const notTop1 = [...perTool.entries()].filter(([, rank]) => rank > 1 && rank !== 99)
  .sort((a, b) => a[1] - b[1])
  .map(([tool, rank]) => ({ tool, best_rank: rank }));

const bySource = ["alias", "example", "name"].map((source) => {
  const subset = rows.filter((row) => row.source === source);
  return {
    source,
    queries: subset.length,
    recall_at_1: subset.length ? Math.round((subset.filter((r) => r.rank === 1).length / subset.length) * 1000) / 10 : null,
    recall_at_5: subset.length ? Math.round((subset.filter((r) => r.rank > 0).length / subset.length) * 1000) / 10 : null,
  };
});

console.log(JSON.stringify({
  inventory: ALL.length,
  visible: visible.length,
  deferred: deferred.length,
  tokens: (() => {
    const raw = estimateToolSchemaTokens(ALL);
    const slim = estimateToolSchemaTokens(ALL.map((tool) => slimToolForModel(tool)));
    return {
      raw_total: raw,
      slim_total: slim,
      saved_pct: Math.round(((raw - slim) / Math.max(raw, 1)) * 1000) / 10,
      raw_avg: Math.round(raw / ALL.length),
      slim_avg: Math.round(slim / ALL.length),
    };
  })(),
  queries: total,
  recall_at_1_pct: Math.round((at1 / total) * 1000) / 10,
  recall_at_3_pct: Math.round((at3 / total) * 1000) / 10,
  recall_at_5_pct: Math.round((at5 / total) * 1000) / 10,
  tools_zero_recall: zeroRecall.length,
  zero_recall_list: zeroRecall,
  zero_recall_probes: zeroDetail,
  tools_not_top1: notTop1.slice(0, 25),
  by_source: bySource,
}, null, 1));
