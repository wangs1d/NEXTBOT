/**
 * 工具常驻声明 —— **单一事实源（SOT）**（2026-12-23 全量收编 · 24 槽定型）。
 *
 * 两层结构（AGENT_SUBAGENT=on 全量收编后）：
 *   - **常驻面（本表 24 槽）**：主 Agent 每轮可见的全部工具；未列出者不进模型可见面
 *     （专家私有工具只在所属专家内部可见，由 experts 私有 allowlist 管，不进本表）；
 *   - **延迟目录**：动态/未收编工具（如用户自建过程式技能）的兜底通道，目录非空时
 *     prepareTools 自动注入 tool_discover / tool_invoke 桥（桥是循环元工具，不占 24 槽）；
 *     obs_recall 同样属循环元工具，由 agent-core / loop 固定钉住，不占 24 槽。
 *
 * 24 槽构成（2026-12-23 设计定稿）：
 *   ① 基础设施/直接工具 9：clock.get_user_location、web_search、web_fetch、browser_task、
 *      agent、brain.recall、calendar、voice.send_message、background_task
 *   ② 专家复合槽位 15：
 *      - 现役复合入口 9：travel、travel.navigate（导航时点刚需单独暴露）、ride_hailing、shopping、
 *        flyai、bluetooth、home、alarm、finance、payment —— 其中 travel/travel.navigate/ride_hailing/
 *        shopping 原本即常驻；flyai/bluetooth/home/alarm/finance/payment 从延迟目录升为常驻专家槽；
 *      - 新建专家入口 5：code（代码+共用浏览器执行）、picture（图库/图片处理）、memory（记忆/技能/认知内核）、
 *        plan（会话计划+长期目标）、local_service（餐厅订座+家政上门）。
 *
 * 准入规则（沿用既有安全边界，勿放宽）：写操作与多步流程的放行由「专家单发 + 底层工具
 * 自带的两阶段确认/安全闸」把守，常驻只决定「模型看得见哪个入口」，不等放开写操作。
 *
 * 变更流程：只改本表 + 跑 `test/exposure-guard.test.ts`；禁止在别处新增常驻名单。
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
 * 顺序无关（可见面按注册表/语料序解析）；表内按「基础设施 → 对话高频 →
 * 时点性刚需 → 专家复合槽位」分组，便于审阅。**共 24 项**。
 */
export const RESIDENT_TOOLS: readonly ResidentTool[] = [
  // ── ① 会话基础设施（感知只读）──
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
  { name: "agent", note: "Agent 自身与用户档案（能力边界/任务进度/身份/画像）复合入口" },
  { name: "brain.recall", note: "长期记忆主召回（认知核心，不交给记忆专家）" },

  // ── 对话高频单步动作 ──
  { name: "calendar", note: "日程/提醒唯一入口", slim: true },
  {
    name: "voice.send_message",
    note:
      "语音消息（TTS 合成后落地可重播语音气泡，单步轻动作、无外部写副作用）。"
      + "「说」是 Agent 底层元能力：用户要求「发语音/语音条/用语音说/念给我听」时必须本轮直达，"
      + "不能赌延迟目录召回（2026-12-14 用户裁决）。"
      + "2026-12-16：Agent 的语音输出只走这一条入口——不存在「只出声、不落语音条」的播报路径。",
  },

  // ── 后台持续工作唯一入口 ──
  {
    name: "background_task",
    note: "后台任务统一入口（start/status/cancel）：长任务派发与完成回灌的唯一对话面出口",
  },

  // ── ② 专家复合槽位 · 时点性刚需（出行/叫车/购物）──
  {
    name: "travel",
    note:
      "出行专家槽（plan/route/depart/navigate/poi/destination/itinerary/edit/approve/pickup/ticket/tickets/packing）。"
      + "必须常驻（2026-12-15 用户定稿）：会话工具面 lock 冻结后，域预载在会话中途进不了可见集——"
      + "用户问「我这里到重庆有多远」，模型手上只剩 web_search，于是上网搜、搜不到又凭印象编公里数（真机事故）。",
  },
  {
    name: "travel.navigate",
    note:
      "专家槽别名（travel.navigate → travel 专家 navigate 动作）：用户说「导航去X」必须本轮直达——"
      + "下发 2D 路线导航卡（真实路网折线 + 全程距离/耗时 + 到达时刻）。导航是时点性刚需，进延迟目录会错过窗口。",
  },
  {
    name: "ride_hailing",
    note: "叫车专家槽（quote/book/status/cancel 合一）：选点卡续报价与两阶段确认都必须在本轮窗口内完成",
  },
  {
    name: "shopping",
    note:
      "购物专家槽（prices/research/watch_*/order_*/pay_*）。必须常驻（2026-12-23 用户定稿）：比价找货是高频口语能力；"
      + "卡片点击后的续跑（候选卡→商品页→确认卡→异步下单→汇总卡）与两阶段确认必须在同一轮窗口内完成。"
      + "money 级写分支由复合能力清单逐 action 分级与幂等闸把守，常驻不等于放开写操作。",
  },

  // ── ② 专家复合槽位 · 原延迟目录重域升常驻（全量收编 2026-12-23）──
  {
    name: "flyai",
    note: "机酒票务专家槽（飞猪全品类实时检索：酒店/机票/火车票/门票/玩乐/万豪）",
  },
  { name: "bluetooth", note: "蓝牙专家槽（扫描/配对/BLE GATT/RFCOMM/别名与预设）" },
  { name: "home", note: "智能家居专家槽（Home Assistant：状态/控制/场景）" },
  { name: "alarm", note: "闹钟专家槽（本应用本地闹钟：list/create/update/cancel/snooze/dismiss）" },
  { name: "finance", note: "财务专家槽（账本/账单/预算/订阅/对账统一入口）" },
  { name: "payment", note: "支付专家槽（授权/支付/确认/退款/记录/商户通道）" },

  // ── ② 专家复合槽位 · 新建入口（无现役复合工具的域，actionTools 路由私有工具）──
  { name: "code", note: "代码与浏览器执行专家槽（code.* 沙箱 + shared_browser.* 共用浏览器 + 登录态会话）" },
  { name: "picture", note: "图片图库专家槽（picture.* 全族：图库/处理/解析/评估/入库/风格化/清理/回忆）" },
  { name: "memory", note: "记忆与自我内核专家槽（memory.*/activity.timeline/skill.*/brain.*/body.*）" },
  { name: "plan", note: "计划专家槽（plan.* 会话任务计划 + goal.plan.* 长期目标）" },
  { name: "local_service", note: "本地生活预订专家槽（restaurant.* 订座 + home_service.* 家政上门）" },
];

/**
 * 循环元工具：固定钉在可见面，但不计入 24 常驻槽（由工具循环/agent-core 直接钉住）。
 *  - obs_recall：压缩结果的原文读回（OBS_PACK_ENABLED 时）；
 *  - tool_discover / tool_invoke：延迟目录非空（当前只剩动态技能等未收编工具）时由 prepareTools 注入。
 */
export const LOOP_META_TOOL_NAMES: readonly string[] = ["obs_recall"];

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