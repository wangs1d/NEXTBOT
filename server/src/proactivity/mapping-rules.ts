// 映射规则表（mapping-rules）—— 主动性场景的声明式清单（一条规则 = 一个场景）。
//
// 设计定稿（2026-09-24 用户拍板）：决策=程序对号入座。每条规则每分钟读一次
// 世界状态板（分层"现在"），状态条件命中 → 模板直出正文（voice-templates，
// 零 LLM）→ 产出事件交仲裁层。加场景=在 buildBoardRules 数组里加一行，不改执行器。
//
// 2026-12-11：规则只读状态板，不再消费 RuleServices（最后一个消费点 recallMemory
// 已移除）。数据源装配保留在 module-factory，供 AgentPulse 聚合复用。
//
// 规则来源：原 builtin-evaluators 确定性场景整体迁移（语义一一对应，
// 数据源从"信号缓冲窗口"换成"状态板字段"）：
//   meeting_soon / digest_beat / goal_ready / sleep_boundary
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
/** 日程板值 */
type NextEvent = { title: string; runAt: number; updatedAt: number };

/**
 * 构建全部映射规则。services 全部可选——缺哪个数据源就自动跳过对应段，
 * 系统在最小依赖下也能运行（真实使用的鲁棒性要求）。
 */
export function buildBoardRules(): BoardRule[] {
  return [
    // 1. meeting_soon：临近日程双提前量（60min normal / 15min alert）
    {
      id: "meeting_soon",
      layers: ["obligations"],
      async eval(ctx) {
        const st = ctx.state;
        const announced = (st.get("announced") as Map<string, number>) ?? new Map();
        st.set("announced", announced);
        const out: ReturnType<BoardRule["eval"]> = [];
        const next = readField<NextEvent>(ctx.board, "obligations", "nextEvent");
        if (!next) return out;
        // 距会分钟数现场推导：板上是任务集合变化时刻的快照，以 runAt 为基准
        // 换算当前剩余分钟才是活值
        const min = Math.round((next.runAt - ctx.nowMs) / 60_000);
        const title = next.title || "下一个安排";
        if (min <= 0) return out;
        // 过期清理（runAt 已过/已提醒超过一天的键）
        for (const [k, v] of announced) if (next.runAt - v > 24 * 3600_000) announced.delete(k);

        const briefMin = 15;
        const earlyMin = 60;
        if (min <= briefMin && !announced.has(`brief:${next.runAt}`)) {
          announced.set(`brief:${next.runAt}`, Date.now());
          out.push({
            kind: "meeting_soon",
            urgency: "alert",
            proposalKind: "schedule_upcoming",
            // must 层：临会提醒是用户点名要的事，必达且不占社交预算
            tier: "must",
            importance: "high",
            title: `「${title}」${min} 分钟后开始`,
            // summary 在无成稿时会直接作为离线推送正文发给用户（attemptOfflinePush /
            // 灰区补推都用 `directText ?? summary`），所以这里只能写用户能看的话。
            // 长期记忆曾以「相关记忆：…」塞进 summary，被原样弹到用户手机上（2026-12 实证）；
            // 记忆背景由评审/话术层按权威记忆自行召回，不再借这条素材字段透传。
            summary: `「${title}」${min} 分钟后开始。`,
            body: "",
            dedupKey: `meeting_brief:${next.runAt}`,
            salience: "high",
            expiresAt: next.runAt,
          });
          return out;
        }
        if (min > briefMin && min <= earlyMin && !announced.has(`early:${next.runAt}`)) {
          announced.set(`early:${next.runAt}`, Date.now());
          out.push({
            kind: "meeting_soon_early",
            urgency: "normal",
            proposalKind: "meeting_early",
            tier: "social",
            importance: "low",
            title: `「${title}」1 小时内开始`,
            // body 留空 → 提案无 directText → 管道 speak 兜底（LLM 话术）
            body: "",
            dedupKey: `meeting_early:${next.runAt}`,
            salience: "low",
          });
        }
        return out;
      },
    },

    // 2. goal_ready：预执行目标就绪 —— "哇"时刻的投递触发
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
