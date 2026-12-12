// 映射规则表（mapping-rules）—— 主动性场景的声明式清单（一条规则 = 一个场景）。
//
// 设计定稿（2026-09-24 用户拍板）：决策=程序对号入座。每条规则读一次
// 世界状态板（分层"现在"），状态条件命中 → 产出事件交仲裁层。
//
// 2026-12-11：规则只读状态板，不再消费 RuleServices（最后一个消费点 recallMemory
// 已移除）。数据源装配保留在 module-factory，供 AgentPulse 聚合复用。
//
// 2026-12-12：meeting_soon 规则整体删除。日程预告不再由硬规则产出模板话术
// （「X」N 分钟后开始），改为日程原始事实（标题 + 计划时刻）进 AgentPulse 材料，
// 由 Prompt 引导 Agent 自己判断何时开口、怎么措辞。到点提醒走 ScheduleTaskService。
//
// 规则来源：原 builtin-evaluators 确定性场景整体迁移（语义一一对应，
// 数据源从"信号缓冲窗口"换成"状态板字段"）：
//   goal_ready / sleep_boundary
//   （away_return / work_marathon / unread_burst / spend_alert 已于 2026-11-19
//    按用户拍板整体下线，见 proactivity/module.ts 的模块层说明；
//    morning_brief 晨报已随早安卡下线删除，2026-12-02）
import type { BoardRule } from "./mapping-executor.js";

type BoardView = Parameters<BoardRule["eval"]>[0]["board"];

function readField<T>(board: BoardView, layer: "obligations" | "current" | "session" | "background", key: string): T | undefined {
  return board[layer]?.[key] as T | undefined;
}

/** 屏幕焦点板值 */
type ScreenFocus = { kind: string; since: number; lastSeenAt: number };

/**
 * 构建全部映射规则。services 全部可选——缺哪个数据源就自动跳过对应段，
 * 系统在最小依赖下也能运行（真实使用的鲁棒性要求）。
 */
export function buildBoardRules(): BoardRule[] {
  return [
    // goal_ready：预执行目标就绪 —— "哇"时刻的投递触发
    {
      id: "goal_ready",
      layers: ["obligations"],
      eval(ctx) {
        const st = ctx.state;
        const out: ReturnType<BoardRule["eval"]> = [];
        const recent = readField<Array<{ at: number; goalId: string; title: string; body: string }>>(
          ctx.board,
          "obligations",
          "recentGoals",
        );
        for (const g of recent ?? []) {
          if (!g.goalId || st.has(`fired:${g.goalId}`)) continue;
          st.set(`fired:${g.goalId}`, true);
          out.push({
            kind: "goal_ready",
            urgency: "normal",
            proposalKind: "life_reminder",
            tier: "social",
            importance: "medium",
            title: g.title || "有结果了",
            // 生产者成稿优先；无成稿 body 留空 → 管道 speak 兜底（LLM 话术）
            body: g.body || "",
            dedupKey: `goal_ready:${g.goalId}`,
            salience: "medium",
          });
        }
        return out;
      },
    },

    // 6. sleep_boundary：23 点屏幕仍活跃 —— 节律关怀
    {
      id: "sleep_boundary",
      layers: ["current"],
      tickEveryMs: 15 * 60_000,
      eval(ctx) {
        if (ctx.now.getHours() !== 23) return [];
        const dayKey = ctx.now.toISOString().slice(0, 10);
        if (ctx.state.has(dayKey)) return [];
        const focus = readField<ScreenFocus>(ctx.board, "current", "screenFocus");
        const kind = focus?.kind ?? "";
        const activeKinds = ["coding", "terminal", "browsing", "video", "game", "office", "chat"];
        if (!activeKinds.includes(kind)) return [];
        ctx.state.set(dayKey, true);
        return [
          {
            kind: "sleep_boundary",
            urgency: "normal",
            proposalKind: "sleep_care",
            tier: "social",
            importance: "low",
            title: "深夜还在屏幕前",
            // body 留空 → 提案无 directText → 管道 speak 兜底（LLM 话术）
            body: "",
            dedupKey: `sleep_boundary:${dayKey}`,
            salience: "low",
            // 过了当晚就失去意义：早晨说「昨晚该睡了」是噪音，最多保留到凌晨 1 点
            expiresAt: ctx.nowMs + (60 - ctx.now.getMinutes()) * 60_000 + 60 * 60_000,
          },
        ];
      },
    },
  ];
}
