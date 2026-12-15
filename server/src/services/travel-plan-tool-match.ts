/**
 * 行程规划回执的工具名判定（2026-12-15 出行复合工具引入后的唯一判据）。
 *
 * 背景：`travel` 复合工具把 plan 动作收编进来后，「这一轮到底跑没跑行程规划」
 * 不能再用 `toolName === "travel.plan-itinerary"` 硬比——复合调用只带 action。
 * 行程卡的附卡、ai-search 成稿直出、失败恢复提示、超时档都依赖这个判定，
 * 分散写会漏（已经漏过一次：复合工具跑完行程卡整轮缺席）。
 *
 * 判定口径：
 *   - 原细分名（含历史 `travel.plan-itinerary.*` 前缀）→ 真
 *   - 复合名 `travel` + result.action=plan 或 result.skill=travel.plan-itinerary → 真
 *   - 其余一律假（不要把 `travel` 的 route/ticket 等误判成规划）
 */
export function isTravelPlanTool(
  toolName?: string | null,
  result?: Record<string, unknown> | null,
): boolean {
  const name = (toolName ?? "").trim();
  if (!name) return false;
  if (name === "travel.plan-itinerary" || name.startsWith("travel.plan-itinerary")) return true;
  if (name !== "travel") return false;
  const action = typeof result?.action === "string" ? result.action : "";
  const skill = typeof result?.skill === "string" ? result.skill : "";
  return action === "plan" || skill === "travel.plan-itinerary";
}
