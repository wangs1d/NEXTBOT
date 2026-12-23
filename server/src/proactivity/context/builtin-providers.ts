// 内置上下文 Provider 注册（2026-12-22）。
//
// 范围（用户定调）：先把「统一入口」这一层框架搭好——
//   - 已有数据（时间 / 此刻状态 / 对话 / 发现）真正接进来；
//   - 需要物理设备或尚未产出的层（rhythm 睡眠/起床/专注/通勤/加班/接受度、
//     agentSelf 自身状态）只登记留位，返回 null + emptyReason，不造数据。
// 以后接一个新数据源 = 写一个 provider 并在这里加一行。

import { isQuietHour } from "../quiet-hours.js";
import type { SharedContextSnapshot } from "../context-snapshot.js";
import { registerContextProvider } from "./registry.js";

export type BuiltinContextProviderDeps = {
  /** 现有共享快照读取口（bootstrap 的 readSharedContext；晚绑定闭包） */
  readShared: (actorId: string) => SharedContextSnapshot;
  now?: () => number;
};

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

function daypartOf(hour: number): string {
  if (hour < 5) return "凌晨";
  if (hour < 8) return "清晨";
  if (hour < 12) return "上午";
  if (hour < 14) return "中午";
  if (hour < 18) return "下午";
  if (hour < 22) return "晚上";
  return "深夜";
}

export function clockContextValue(d: Date): Record<string, unknown> {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const weekday = `周${WEEKDAYS[d.getDay()]}`;
  const daypart = daypartOf(d.getHours());
  const quietHours = isQuietHour(d.getHours());
  return {
    iso: `${ymd} ${hhmm}`,
    weekday,
    hour: d.getHours(),
    daypart,
    isWeekend: d.getDay() === 0 || d.getDay() === 6,
    quietHours,
    text: `${ymd} ${weekday} ${hhmm}（${daypart}${quietHours ? "，静默时段" : ""}）`,
  };
}

/** 共享快照里的相对时间（sinceMinutes）→ 共享快照输入要的绝对时间（since）。 */
function restoreSince(sinceMinutes: number | undefined, at: number): number | undefined {
  return typeof sinceMinutes === "number" ? at - sinceMinutes * 60_000 : undefined;
}

export function registerBuiltinContextProviders(deps: BuiltinContextProviderDeps): void {
  registerContextProvider({
    id: "now.clock",
    layer: "now",
    description: "当前时间 / 时段 / 静默窗口（程序时钟，零采集）",
    order: 10,
    collect: ({ at }) => ({ value: clockContextValue(new Date(at)), observedAt: at }),
  });

  // ── 主干（shared）：填 SharedContextInput 的字段，由 buildSharedContext 统一校验 ──
  registerContextProvider({
    id: "user.shared",
    layer: "shared",
    description: "用户此刻：在线 / 屏幕焦点 / 位置 / 活动 / 情绪（共享快照）",
    order: 20,
    collect: ({ actorId, at }) => {
      const s = deps.readShared(actorId);
      if (!s.presence && !s.screenFocus && !s.place && !s.activity && !s.mood) return null;
      return {
        value: {
          ...(s.presence
            ? { presence: { state: s.presence.state, since: restoreSince(s.presence.sinceMinutes, at) } }
            : {}),
          ...(s.screenFocus
            ? { screenFocus: { kind: s.screenFocus.kind, since: restoreSince(s.screenFocus.sinceMinutes, at) } }
            : {}),
          ...(s.place ? { place: s.place } : {}),
          ...(s.activity ? { activity: s.activity } : {}),
          ...(s.mood ? { mood: s.mood } : {}),
        },
        observedAt: at,
      };
    },
  });

  registerContextProvider({
    id: "conversation.shared",
    layer: "shared",
    description: "距上次对话 / 最近对话 / 没聊完的事 / 关注话题（共享快照）",
    order: 30,
    collect: ({ actorId, at }) => {
      const s = deps.readShared(actorId);
      return {
        value: {
          idleMinutes: s.idleMinutes,
          recentTurns: s.recentTurns,
          openLoops: s.openLoops,
          interests: s.interests,
        },
        observedAt: at,
      };
    },
  });

  registerContextProvider({
    id: "signals.discovery",
    layer: "shared",
    description: "发现层还没跟用户说过的新发现（共享快照）",
    order: 40,
    collect: ({ actorId, at }) => {
      const s = deps.readShared(actorId);
      if (s.findings.length === 0) return null;
      return { value: { findings: s.findings }, observedAt: at };
    },
  });

  // ── 扩展分区留位：数据源尚未接入，只登记不产出（不造数据、不假装有观测）──
  registerContextProvider({
    id: "rhythm.window",
    layer: "rhythm",
    description: "作息节律：睡眠 / 起床 / 专注 / 通勤 / 加班 / 触达接受度（待接物理设备）",
    order: 50,
    emptyReason: "物理设备未接入：睡眠/起床/专注/通勤/加班暂无真实观测（框架已留位）",
    collect: () => null,
  });

  // 后续要接、但还没有真实观测的数据源：只登记留位（2026-12-22 用户点名的场景：
  // 「他现在在干什么 / 是否空闲 / 现在找他会不会打扰 / 在旅游的话人在哪」）
  registerContextProvider({
    id: "user.availability",
    layer: "rhythm",
    description: "是否空闲 / 此刻适不适合找他聊（待接：专注状态、日程占用、设备使用、触达接受度）",
    order: 52,
    emptyReason: "空闲/可打扰度暂无真实观测：专注状态、日程占用与设备使用数据源未接入（框架已留位）",
    collect: () => null,
  });

  registerContextProvider({
    id: "user.travel",
    layer: "where",
    description: "是否在旅游/出行及所在位置、行程阶段（待接：行程与异地定位）",
    order: 55,
    emptyReason: "出行/旅游状态尚未接入：还没有行程与异地定位的真实观测（框架已留位）",
    collect: () => null,
  });

  registerContextProvider({
    id: "agentSelf.state",
    layer: "agentSelf",
    description: "Agent 自身状态：负载 / 今日经历 / 自己想说的话头（待接）",
    order: 60,
    emptyReason: "自身状态聚合尚未接入（框架已留位）",
    collect: () => null,
  });
}