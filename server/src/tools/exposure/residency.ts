/**
 * 工具常驻声明 —— **单一事实源（SOT）**（2026-12-14 车道架构拆除后归一）。
 *
 * 此前本表带 lanes 字段维护 chat/task 两条常驻集合（CHAT_LANE_CORE_NAMES /
 * TASK_LANE_CORE_NAMES），配合前置路由判断选车道。车道架构已拆除：工具暴露
 * 只有「统一常驻面 + 延迟目录」两层——本表列出的工具每轮可见；未列出者一律
 * 进延迟目录（deferred catalog），由 tool_discover / 域预载 / 高频晋升按需到达。
 *
 * 后台持续工作能力由 background_task 复合入口承担（start/status/cancel），
 * 后台任务执行器复用同一常驻面 + 延迟目录，不再有独立的 task 常驻集合
 * （原 task 专有的 code.* / browser.session.list 归入延迟目录，按需召回）。
 *
 * 准入规则（沿用既有安全边界，勿放宽）：
 *   - 感知类（只读）可常驻；
 *   - 单步轻动作（低副作用）可常驻；
 *   - 写操作（转账/下单/智能家居控制）与多步流程（浏览器/代码/桌面）
 *     默认不常驻，走 discover；
 *   - **例外**：时点性刚需（打车两阶段确认）即使含写操作也必须常驻，
 *     否则错过 1-2 轮窗口即失效（2026-10-18 live e2e 实证）。
 *
 * 变更流程：只改本表 + 跑 `test/exposure-guard.test.ts`；禁止在别处新增
 * 常驻名单。
 */

export interface ResidentTool {
  name: string;
  /** 为什么常驻（缺省说明为什么必须每轮可见，写清楚原因再合并） */
  note?: string;
  /**
   * 确定性轻量常驻子集标记（2026-10-10 ②）：后台执行轮的 deferred-primary
   * 可见集里，短口语动作（「提醒」「记一下」）的 BM25 词面召回天然弱——
   * 通词被 IDF 闸杀掉，强票位被描述更长更具体的族占走。标记本字段的工具
   * 以瘦身 schema 确定性常驻，不赌词面召回。
   */
  slim?: boolean;
}

/**
 * 顺序无关（可见面按注册表序解析）；表内按「基础设施 → 对话高频 →
 * 时点性刚需 → 桥工具」分组，便于审阅。
 */
export const RESIDENT_TOOLS: readonly ResidentTool[] = [
  // ── 会话基础设施（感知只读）──
  { name: "clock.get_user_location", note: "时间/定位感知，几乎每轮" },
  { name: "web_search", note: "复合检索（天气/行情/图片/视频/热搜/深搜 action 合一）" },
  { name: "web_fetch", note: "网页正文抓取" },
  {
    name: "browser_task",
    note:
      "浏览器委派唯一入口（2026-12-01 执行与推理解耦）：模型给目标，浏览器子 Agent 自己找元素/自纠错。"
      + "必须常驻——它替代了原先靠关键词召回 agent_browser 的硬编码触发，"
      + "进延迟目录会让模型在「需要动手」时看不见能力、退回用搜索凑",
  },
  { name: "agent", note: "子 Agent 委派" },
  { name: "brain.recall", note: "记忆回溯" },
  { name: "obs_recall", note: "压缩结果的原文读回（服务每轮被折叠的工具输出）" },

  // ── 对话高频单步动作 ──
  { name: "calendar", note: "日程/提醒唯一入口", slim: true },
  {
    name: "travel",
    note:
      "出行复合入口（plan/route/depart/navigate/poi/destination/itinerary/edit/approve/pickup/ticket/tickets/packing）。"
      + "必须常驻（2026-12-15 用户定稿）：会话工具面 lock 冻结后，域预载在会话中途进不了可见集——"
      + "用户问「我这里到重庆有多远」，模型手上只剩 web_search，于是上网搜、搜不到又凭印象编公里数（真机事故）。"
      + "出行是高频口语能力，不能赌概率召回；只读为主，符合常驻准入。",
  },
  {
    name: "travel.navigate",
    note:
      "专门导航入口（2026-12-15 用户定稿）：用户说「导航去X」必须本轮直达——"
      + "它下发 2D 路线导航卡（真实路网折线 + 全程距离/耗时 + 到达时刻），点卡片可看路线详情或用地图 App/轻应用导航。"
      + "导航是时点性刚需（出发前几秒内要看到路），进延迟目录会错过窗口。",
  },
  {
    name: "voice.speak",
    note:
      "语音播报（TTS 合成后即时推给用户，单步轻动作、无外部写副作用）。"
      + "「说」是 Agent 底层元能力，进延迟目录后 BM25 对「说话/语音」这类通词召回弱，"
      + "会漏掉「用语音告诉我」——必须每轮可见（2026-12-14 用户裁决）",
  },
  {
    name: "voice.send_message",
    note:
      "语音消息（TTS 合成后落地可重播语音气泡，单步轻动作、无外部写副作用）。"
      + "与 voice.speak 同族常驻：用户要求「发语音/语音条」时必须本轮直达，"
      + "不能赌延迟目录召回（2026-12-14 用户裁决）",
  },

  // ── 时点性刚需（写操作例外）──
  {
    name: "ride_hailing",
    note: "打车单入口（quote/book/status/cancel 合一）：选点卡续报价与两阶段确认都必须在本轮窗口内完成",
  },

  // ── 后台持续工作唯一入口 ──
  {
    name: "background_task",
    note: "后台任务统一入口（start/status/cancel）：长任务派发与完成回灌的唯一对话面出口",
  },

  // ── 桥（延迟目录入口，必须在可见面）──
  { name: "tool_discover", note: "延迟目录发现桥（prepareTools 每轮自动注入）" },
  { name: "tool_invoke", note: "延迟工具执行调度器（prepareTools 每轮自动注入）；tools 数组因此可整轮不变" },
];

/** 统一常驻名单（派生，勿在别处硬编码）。 */
export function residentToolNames(): readonly string[] {
  return RESIDENT_TOOLS.map((t) => t.name);
}

/** 确定性轻量常驻子集（slim 标记派生，后台执行轮用）。 */
export function residentSlimNames(): readonly string[] {
  return RESIDENT_TOOLS.filter((t) => t.slim).map((t) => t.name);
}

/** 判断某工具是否常驻（供观测/断言用）。 */
export function isResident(name: string): boolean {
  return RESIDENT_TOOLS.some((t) => t.name === name);
}
