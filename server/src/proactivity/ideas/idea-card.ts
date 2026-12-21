// 想法建议卡（cardType = idea_suggestion）——2026-12-20 用户定调：
// 想法从动态页撤出，改由主界面「主动消息 + 卡片」为载体发放。
//
// 一个形状、两个出口：
//   · 生成时由装配层放进 ProactiveProposal.card → done 帧 pushedCards / WAL pushedCards；
//   · 用户在卡上点「让它去办」后，card.action('idea.delegate') 用同一个 builder
//     原地换卡（去掉按钮、改成「已接下」），历史回放与当轮渲染同一份 JSON。
//
// 正文（directText）仍是想法那句话本身：离线推送通知的 title/body、老客户端回退、
// 文案去重都靠它；手机端渲染层认出 cardType=idea_suggestion 时把气泡正文收起，
// 只画这一张卡（避免同一句话气泡 + 卡片重复两遍）。
import type { IdeaSuggestion } from "./ideas-service.js";

export type IdeaCardState = "pending" | "acted";

export type IdeaCardInput = Pick<IdeaSuggestion, "id" | "text" | "topic" | "createdAt">;

/** 卡内动作：卡上「让它去办」按钮 → card.action 通道（不产生用户消息、不跑 LLM） */
export const IDEA_CARD_ACTION_DELEGATE = "idea.delegate";

export function buildIdeaCard(
  idea: IdeaCardInput,
  opts: { state?: IdeaCardState; taskId?: string } = {},
): Record<string, unknown> {
  const acted = opts.state === "acted";
  return {
    cardId: idea.id,
    cardType: "idea_suggestion",
    // 通用卡回退展示（桌面 / 不认识专用 widget 的老客户端至少能把建议读出来）
    title: idea.text,
    items: [],
    footer: acted ? "已接下，办好会告诉你" : "",
    ...(acted
      ? {}
      : {
          actions: [
            {
              id: "idea_delegate",
              label: "让它去办",
              variant: "primary",
              payload: {
                cardAction: IDEA_CARD_ACTION_DELEGATE,
                text: idea.text,
                ideaId: idea.id,
                topic: idea.topic,
                createdAt: idea.createdAt,
              },
            },
          ],
        }),
    extra: {
      idea: {
        id: idea.id,
        text: idea.text,
        topic: idea.topic,
        createdAt: idea.createdAt,
        acted,
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
      },
    },
  };
}