/**
 * 工具卡面场景：业务工具真实回执 → 注册表卡片（Tier A）。
 *
 * 这里承接原先 decide.ts 里的 decideCards 逻辑（语义不变）：
 *   媒体 → 行程(+简报) → 注册业务卡 → 视频
 * 天气已上移到独立的 weather 场景（优先级更高），此处不再建天气卡，
 * 避免同一 topic 两张卡。
 *
 * 三条硬规则（原样保留）：
 *   R1 业务卡只从真实回执产出；没有回执就不可能有业务卡。
 *   R2 网页搜索不产任何结构化卡（搜索回执只作模型上下文）。
 *   R3 结构化面在场时正文只作前导（bodyForm=plain）。
 */

import { buildToolCard, lookupToolCardBuilder } from "../../services/tool-card-registry.js";
import { isTravelPlanTool } from "../../services/travel-plan-tool-match.js";
import type { CardSpec, TurnEffect } from "../types.js";
import type { RenderScene, SceneContext, SceneMatch } from "./types.js";

const MEDIA_TOOLS = new Set(["search_images", "search_images_batch", "search_videos"]);
const SEARCH_TOOLS = new Set(["search_web"]);
const VIDEO_TOOLS = new Set(["video.grab", "video.find"]);
const WEATHER_PREFIX = "weather.";
const TRAVEL_TOOL = "travel.plan-itinerary";

// 失败空态警示卡（EMPTY_CARD_COPY，如「下单没有完成，没有生成订单」）已整体
// 退役（2026-11-06 用户定稿）：一张只有一句警告的卡在对话里既不成信息也不成
// 操作，观感最差。工具失败的原因与下一步一律由正文说明，不再出任何空态卡。

function okResults(
  effects: ReadonlyArray<TurnEffect>,
  predicate: (tool: string) => boolean,
): Array<{ tool: string; result: Record<string, unknown> }> {
  const out: Array<{ tool: string; result: Record<string, unknown> }> = [];
  for (const effect of effects) {
    if (effect.status === "ok" && effect.result && predicate(effect.tool)) {
      out.push({ tool: effect.tool, result: effect.result });
    }
  }
  return out;
}

function isRegistryBusinessTool(tool: string): boolean {
  if (!lookupToolCardBuilder(tool)) return false;
  if (SEARCH_TOOLS.has(tool) || MEDIA_TOOLS.has(tool) || VIDEO_TOOLS.has(tool)) return false;
  if (tool.startsWith(WEATHER_PREFIX) || tool === TRAVEL_TOOL) return false;
  return true;
}

/** 卡取舍顺序即优先级：媒体 → 行程(+简报) → 注册业务卡 → 视频 */
export function decideToolCards(
  effects: ReadonlyArray<TurnEffect>,
  mediaCardCount: number,
): CardSpec[] {
  const cards: CardSpec[] = [];
  if (mediaCardCount > 0) cards.push({ kind: "media", topic: "media" });

  // 行程规划回执：原细分名与复合工具（travel + action=plan）同口径识别
  // （2026-12-15：复合工具跑完 plan 若仍按名字硬比，行程卡会整轮缺席）
  const travelEffect = effects.find(
    (e) => e.status === "ok" && e.result && isTravelPlanTool(e.tool, e.result as Record<string, unknown>),
  );
  const travel = travelEffect
    ? { tool: travelEffect.tool, result: travelEffect.result as Record<string, unknown> }
    : undefined;
  // 2026-12-14 新主链路：一次飞猪 ai-search 的 Markdown 成稿直接当正文，
  // 不产出含 POI 的结构化行程 → 不出 travel_itinerary / travel_brief 旅游总卡。
  // 判断信号：source=flyai-ai-search 且无结构化 days[]。老引擎结果照旧出卡。
  const aiSearchDraft =
    travel &&
    (travel.result as Record<string, unknown>)?.source === "flyai-ai-search" &&
    !Array.isArray((travel.result as Record<string, unknown>)?.days);
  if (travel && !aiSearchDraft) {
    cards.push({ kind: "card", topic: "travel_itinerary", payload: travel.result });
    cards.push({ kind: "card", topic: "travel_brief", payload: travel.result });
  }

  // 工具声明了信息缺口（如缺天数）：出「需求确认卡」，由用户点选补齐。
  //
  // 这是追问能力的载体：工具自己声明缺什么（needInput），不需要在代码里
  // 判定「用户这句话是不是开放意图」。模型把卡给用户，用户点选后带着
  // 明确的参数再调一次工具即可。
  const needInputResult = effects.find(
    (e) =>
      isTravelPlanTool(e.tool, e.result as Record<string, unknown> | undefined) &&
      e.result &&
      Array.isArray((e.result as Record<string, unknown>).needInput) &&
      ((e.result as Record<string, unknown>).needInput as unknown[]).length > 0,
  );
  if (needInputResult) {
    const questions = (
      (needInputResult.result as Record<string, unknown>).needInput as Array<{
        key?: string;
        title?: string;
        hint?: string;
        options?: Array<{ value: string; label: string }>;
      }>
    ).filter((q) => q && typeof q === "object");
    if (questions.length > 0) {
      const keyOf = (q: { key?: string }) => (typeof q.key === "string" && q.key ? q.key : "info");
      cards.push({
        kind: "card",
        topic: "travel_requirement",
        payload: {
          cardType: "travel_requirement",
          // 卡身份按缺口集合生成：同一组缺口不重复出卡，不同缺口可并列
          cardId: `req_${questions.map(keyOf).join("_")}`,
          title: "还差几件事就能开工",
          items: questions.map((q) => ({
            type: "choice" as const,
            text: typeof q.title === "string" && q.title ? q.title : keyOf(q),
            side: keyOf(q),
            sideLabel: typeof q.hint === "string" ? q.hint : "",
          })),
          footer: "选好之后我按你的实际需求排，不替你猜",
          extra: { questions },
        },
      });
    }
  }

  // 同轮允许多张同类卡：指纹去重只拦「完全同一张」（同工具多波重复回执），
  // 不再按 cardType 一刀切——那样同轮两张不同的选择卡只会剩一张。
  const seenTopics = new Set<string>();
  // 删除/改期轮不回流「日程安排」列表卡：模型为了拿 taskId 必先 list_tasks，
  // 那张卡只是查找副产物；用户这轮要的是「删掉」，弹一屏列表等于答非所问，
  // 卡里的时刻还会被当成"又新建了两条"。改动结果由正文 + 提醒确认卡原地刷新承担。
  const mutatedScheduleThisTurn = effects.some((effect) => {
    if (effect.tool !== "calendar" || effect.status !== "ok") return false;
    const action = (effect.result as Record<string, unknown> | undefined)?.action;
    return action === "delete_task" || action === "update_task";
  });
  for (const effect of effects) {
    if (!isRegistryBusinessTool(effect.tool)) continue;
    if (effect.status === "ok" && effect.result) {
      const payload = buildToolCard(effect.tool, effect.result);
      if (!payload || payload.items.length === 0) continue;
      if (payload.cardType === "schedule" && mutatedScheduleThisTurn) continue;
      const fingerprint = `${payload.cardType}|${payload.title}|${payload.items[0]?.text ?? ""}`;
      if (seenTopics.has(fingerprint)) continue;
      seenTopics.add(fingerprint);
      cards.push({
        kind: "card",
        // 2026-12-29 跨域并行修复：此前 topic 直接取 payload.cardType，通用列表卡
        // cardType 为空串 → 场景注册表按 `kind:topic` 去重时，同轮多域（如机酒+叫车）
        // 的卡片全部撞成 `card:`，只剩第一张。通用卡改用「标题+首条」做唯一 topic。
        topic: payload.cardType || `generic:${payload.title}#${payload.items[0]?.text ?? ""}`,
        payload: payload as unknown as Record<string, unknown>,
      });
    }
    // 失败回执不产卡：失败说明由正文承担（2026-11-06 空态卡整体退役）。
  }

  const video = okResults(effects, (t) => VIDEO_TOOLS.has(t));
  const lastVideo = video[video.length - 1];
  if (lastVideo) {
    cards.push({ kind: "card", topic: "video", payload: { executions: [lastVideo] } });
  }

  // 网页搜索刻意不留兜底分支：不要为了「搜索轮至少有个卡」再加回来。
  return cards;
}

export const toolCardsScene: RenderScene = {
  id: "tool_cards",
  label: "工具卡面",
  priority: 70,
  phase: "pre",
  // cardTypes 由 tool-card-registry 依回执动态决定，不在此静态枚举；
  // 双端漂移门（render-scenes.test.ts）覆盖全量注册卡型。
  produces: { cardTypes: [] },
  contract: "业务卡只从真实回执产出；失败轮不出卡（空态卡已退役），失败说明由正文承担。",

  detect(ctx: SceneContext): SceneMatch | null {
    const cards = decideToolCards(ctx.effects ?? [], ctx.mediaCardCount ?? 0);
    if (cards.length === 0) return null;
    const attempted = (ctx.effects ?? []).filter((e) => e.status !== "ok").length;
    return {
      reason: `${cards.length} 张卡（${cards.map((c) => `${c.kind}:${c.topic}`).join(",")}${attempted > 0 ? `，${attempted} 个失败回执` : ""}）`,
    };
  },

  plan(ctx, match) {
    const cards = decideToolCards(ctx.effects ?? [], ctx.mediaCardCount ?? 0);
    return {
      sceneId: this.id,
      label: this.label,
      cards,
      bodyForm: "plain",
      constraints: ["正文只作前导", "正文不复述卡内条目"],
      reason: match.reason,
    };
  },
};
