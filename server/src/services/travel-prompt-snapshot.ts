/**
 * 行程状态热层快照（纯规则，无 LLM）。
 *
 * 分层架构（详见 travel-plan-store.ts 头注释）：
 *   - 完整行程明细落盘（travel-plan-store），永远不进对话上下文；
 *   - 本模块只在模型判定本轮在问行程/旅行（L1 路由 understanding.travel_query）
 *     时，往 system prompt 注入一行轻量状态（出发地/目的地/日期/planId），
 *     让 Agent「知道用户要去哪」而不携带任何明细；
 *   - 追问明细由 travel.get-itinerary 工具按需回查。
 *
 * 2026-12-11：出发地/目的地在对话车道有单一事实源（travel-context），这里把
 * 它作为**状态**注入，模型不再每轮从定位、记忆、原话里各挑一个——兴义↔新沂
 * 前后改口的事故就是多源各自生效造成的。
 *
 * 注入门控由调用方（prompt-context-builder）按 understanding 裁决——
 * 原 TRAVEL_RECALL_RE 关键词词表已退役（词面命中 ≠ 本轮在问行程）。
 */
import { travelPlanStore } from "../skills/travel-planning/travel-plan-store.js";
import { loadTravelContext } from "../skills/travel-planning/travel-context.js";

/** 当前车道已确认的行程状态（没有则 undefined）。 */
function buildLaneStateLine(actorId: string, sessionId?: string): string | undefined {
  const ctx = loadTravelContext(actorId, sessionId);
  if (!ctx || (!ctx.origin && !ctx.destination)) return undefined;
  const parts: string[] = [];
  if (ctx.destination) parts.push(`目的地 ${ctx.destination}`);
  if (ctx.origin) {
    parts.push(`出发地 ${ctx.origin}${ctx.originSource === "located" ? "（按设备定位）" : "（已确认）"}`);
  }
  if (ctx.startDate) {
    parts.push(ctx.endDate ? `${ctx.startDate}~${ctx.endDate}` : ctx.startDate);
  } else if (ctx.days) {
    parts.push(`${ctx.days}天`);
  }
  return `当前行程状态：${parts.join("｜")}`;
}

/**
 * 构建行程状态快照（≤5 行 + 使用提示）。
 * 无任何已存行程、也没有本车道行程状态时返回 undefined（不注入空块）。
 */
export function buildTravelStatePrompt(actorId: string, sessionId?: string): string | undefined {
  const laneState = buildLaneStateLine(actorId, sessionId);
  const plans = travelPlanStore.listSummariesForActor(actorId, 5);
  if (plans.length === 0 && !laneState) return undefined;
  const lines = plans.map((p) =>
    `${p.destination || p.title}｜${p.startDate && p.endDate ? `${p.startDate}~${p.endDate.slice(5)}` : p.startDate || "日期未定"}｜${p.dayCount}天${p.totalCost ? `｜预算约¥${Math.round(p.totalCost)}` : ""}｜${p.planId}`,
  );
  return [
    ...(laneState ? [laneState] : []),
    ...(plans.length > 0
      ? [
          `TRIP|count=${plans.length}`,
          ...lines,
          "（以上是用户已生成的行程回执；明细不在对话里，追问细节或调整安排时调用 travel.get-itinerary 按 planId/day 回查）",
        ]
      : []),
  ].join("\n");
}
