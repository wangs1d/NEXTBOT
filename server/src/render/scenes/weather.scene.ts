/**
 * 天气场景：weather.* 回执 → 确定性天气卡（Tier A，零模型参与）。
 *
 * 数据源：本轮真实工具回执（effects）。没有回执就绝不出天气卡——
 * 卡只从事实来，不从正文里的数字反推。
 *
 * 2026-12-12 定稿：旅游规划轮里不再出现「当天 · 规划目的地」的天气卡——
 * 行程卡已经把目的地和日程讲清楚，再顶一张今日天气会打断阅读；用户另外
 * 问未来某天/别的城市天气时照常出卡（只剔除当天+目的地这一种组合）。
 */

import type { TurnEffect } from "../types.js";
import type { RenderScene, SceneContext, SceneMatch } from "./types.js";
import { WEATHER_CARD_BOUNDARY } from "./prompts.js";

const WEATHER_PREFIX = "weather.";
/** 行程规划工具：它的回执带本轮目的地，用于识别「规划轮」。 */
const TRAVEL_PLAN_TOOL = "travel.plan-itinerary";

function weatherEffects(ctx: SceneContext): TurnEffect[] {
  // 单工具直跑路径的 toolResult 在进入决策层前已并成 effects（见
  // tool-result-processor 的 directEffects），场景只认 effects，避免两条源。
  return (ctx.effects ?? []).filter((e) => e.tool.startsWith(WEATHER_PREFIX));
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 本轮规划目的地（行程回执带出的真实值）；非规划轮返回 null。 */
function planDestination(ctx: SceneContext): string | null {
  const plan = (ctx.effects ?? []).find(
    (e) => e.tool === TRAVEL_PLAN_TOOL && e.status === "ok" && e.result,
  );
  const dest = str(plan?.result?.destination);
  return dest || null;
}

/**
 * 新路由（2026-12-14）：`travel.plan-itinerary` 走一次飞猪 ai-search 直出成稿时，
 * 规划轮一律不出天气卡。老路由才要「目的地当天天气」补行程卡顶栏；新链路的
 * Markdown 正文自己就讲安排，再顶一张天气卡是多余打断，且 ai-search 回执不保证
 * 带 destination（老剔除规则会漏判）。这里按 source 确定性触发，不依赖地名对齐。
 */
function isAiSearchPlanTurn(ctx: SceneContext): boolean {
  return (ctx.effects ?? []).some(
    (e) =>
      e.tool === TRAVEL_PLAN_TOOL &&
      e.status === "ok" &&
      e.result != null &&
      str(e.result.source) === "flyai-ai-search",
  );
}

/** 城市名同义判定（去掉行政区后缀再比，含「三亚市」↔「三亚」这类差别）。 */
function samePlace(a: string, b: string): boolean {
  const norm = (s: string): string =>
    s
      .replace(/(特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区|自治州|地区|盟|省|市|区|县)$/u, "")
      .trim();
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/** 这条天气回执是不是「当天」口径（单日聚焦/多日预报都不算当天）。 */
function isTodayWeather(e: TurnEffect): boolean {
  const r = e.result ?? {};
  if (str(r.focusDay)) return false;
  return !Array.isArray(r.dailyForecast);
}

/**
 * 可用于出卡的天气回执：剔除「规划轮 + 目的地 + 当天」的那一条。
 * detect 与 plan 共用同一份过滤结果，避免两处口径漂移。
 */
function usableWeather(ctx: SceneContext): TurnEffect[] {
  // 新路由规划轮：天气回执一律不出卡（见 isAiSearchPlanTurn 注释）。
  if (isAiSearchPlanTurn(ctx)) return [];
  const ok = weatherEffects(ctx).filter((e) => e.status === "ok" && e.result);
  const dest = planDestination(ctx);
  if (!dest) return ok;
  return ok.filter((e) => {
    if (!isTodayWeather(e)) return true;
    const label = str(e.result?.locationLabel);
    return !label || !samePlace(label, dest);
  });
}

export const weatherScene: RenderScene = {
  id: "weather",
  label: "天气卡",
  priority: 80,
  phase: "pre",
  produces: {
    cardTypes: ["weather", "weather_forecast"],
    promptBoundary: WEATHER_CARD_BOUNDARY,
  },
  contract: "天气数值由卡片承载；正文只给口语结论与建议，不复述数值、不给坐标。",

  detect(ctx: SceneContext): SceneMatch | null {
    const ok = usableWeather(ctx);
    // 全部失败/全部按规则剔除时不再出空态警示卡（2026-11-06 用户定稿：
    // 空态卡整体退役），本场景整体让位，说明由正文承担。
    if (ok.length === 0) return null;
    return { reason: `${ok.length} 次天气回执` };
  },

  plan(ctx, match) {
    // applyCards 读 payload.executions 的 `tool` 字段（render/cards.ts 的
    // readExecutions），这里必须写 tool——写 toolName 会被过滤掉，天气卡静默丢失。
    const ok = usableWeather(ctx).map((e) => ({
      tool: e.tool,
      result: e.result as Record<string, unknown>,
    }));

    if (ok.length === 0) {
      return {
        sceneId: this.id,
        label: this.label,
        cards: [],
        bodyForm: "plain",
        promptFragment: WEATHER_CARD_BOUNDARY,
        constraints: ["失败轮不出卡：正文如实说明没拿到数据，不猜天气数值"],
        reason: match.reason,
      };
    }

    return {
      sceneId: this.id,
      label: this.label,
      cards: [{ kind: "card", topic: "weather", payload: { executions: ok } }],
      bodyForm: "plain",
      promptFragment: WEATHER_CARD_BOUNDARY,
      constraints: ["正文不复述数值", "正文不给经纬度"],
      reason: match.reason,
    };
  },
};
