// 统一离线推送目录（2026-12-07 用户定调「主流方案：统一推送层 + 白名单」）：
// 所有「设备离线时仍需到达手机」的消息类型，统一在这里登记——
//   弹不弹横幅（surface）、重要度（importance）、投递语义（delivery）、一句话说明。
//
// 新类型收录的两条路径：
//  1. 主动性路径（天然自动）：新工具走管道 submitProposal / 建提醒，离线必达与
//     kind 无关，无需登记即自动走推送；本目录的 proactive 条目是这些路径的
//     「总账登记」，供诊断与策略核对。
//  2. WS 帧路径（自声明自动收录）：新内容类型的帧在 payload 携带 offlinePush
//     策略元数据（{ surface, importance?, dedupeKey? }），offline-event-pusher
//     自动镜像，无需改白名单——见 mapInlineEvent 的防滥用约束。
//  3. 协议既有类型：在下面 ws_event 区加一条登记（各推送路径查目录不自带策略）。
//
// 两条投递语义：
//  - mirror_once ：WS 离线镜像（offline-event-pusher）。单次投递 + stableKey
//    去重（10 分钟窗口），失败只留痕不重试——重发/多端 fan-out 由上层保证幂等。
//  - must_retry  ：必达类（管道/attention）。带退避重试与时效窗口，超窗口如实丢弃。
//
// 两条触达形态：
//  - banner ：弹系统级横幅通知（用户可见的「有人找你/有事发生」）。
//  - silent ：data-only 静默写穿（状态同步，App 打开时数据已是最新，不打扰）。

export type OfflinePushSource =
  | "ws_event" // WS 离线镜像：ws 在线时已送达则不推（mobileDelivered）
  | "proactive"; // 主动性管道 / attention / 灰区补推：决策后必达

export type OfflinePushSurface = "banner" | "silent";
export type OfflinePushDelivery = "mirror_once" | "must_retry";

export type OfflinePushCatalogEntry = {
  id: string;
  source: OfflinePushSource;
  surface: OfflinePushSurface;
  /** low / medium / high / critical —— 直接映射厂商推送的重要度 */
  importance: "low" | "medium" | "high" | "critical";
  delivery: OfflinePushDelivery;
  /** ws_event 类的匹配键：ServerEventType 帧类型（或自定义 "xxx" 帧名） */
  eventType?: string;
  /** proactive 类的 kind 前缀匹配（"attention:*" 表示一族） */
  kindPattern?: string;
  summary: string;
};

export const OFFLINE_PUSH_CATALOG: readonly OfflinePushCatalogEntry[] = [
  // ── WS 离线镜像（offline-event-pusher 消费）────────────────────────
  {
    id: "chat_assistant_done",
    source: "ws_event",
    surface: "banner",
    importance: "high",
    delivery: "mirror_once",
    eventType: "chat.assistant_done",
    summary: "聊天回复收口摘要（主动消息除外——必达类由管道自带推送，避免双份）",
  },
  {
    id: "evening_digest",
    source: "ws_event",
    surface: "banner",
    importance: "medium",
    delivery: "mirror_once",
    eventType: "evening.digest",
    summary: "明日速览（晚间预览，一天一次）",
  },
  {
    id: "card_update",
    source: "ws_event",
    surface: "silent",
    importance: "low",
    delivery: "mirror_once",
    eventType: "card.update",
    summary: "卡片原地更新：状态同步，静默写穿不弹横幅",
  },
  {
    id: "today_board",
    source: "ws_event",
    surface: "silent",
    importance: "low",
    delivery: "mirror_once",
    eventType: "agent.today_board",
    summary: "今日看板刷新：状态同步，静默写穿不弹横幅",
  },

  // ── 必达类（主动性管道 / attention / 灰区补推）────────────────────
  {
    id: "reminder",
    source: "proactive",
    surface: "banner",
    importance: "high",
    delivery: "must_retry",
    kindPattern: "reminder",
    summary: "到点提醒/日程（2026-11-23 定调：离线提醒全部走手机系统推送）",
  },
  {
    id: "commitment",
    source: "proactive",
    surface: "banner",
    importance: "high",
    delivery: "must_retry",
    kindPattern: "commitment",
    summary: "承诺回访（答应过用户要跟的事）",
  },
  {
    id: "followup",
    source: "proactive",
    surface: "banner",
    importance: "medium",
    delivery: "must_retry",
    kindPattern: "followup",
    summary: "对话跟进（有等待跟进/待办值得主动承接）",
  },
  {
    id: "life_reminder",
    source: "proactive",
    surface: "banner",
    importance: "medium",
    delivery: "must_retry",
    kindPattern: "life_reminder",
    summary: "生活提醒（含 watch_task 命中）",
  },
  {
    id: "attention",
    source: "proactive",
    surface: "banner",
    importance: "high",
    delivery: "must_retry",
    kindPattern: "attention:*",
    summary: "用户指定的主动关注触达（聊天/弹窗触达失败自动转推送兜底）",
  },
  {
    id: "proactive_speak",
    source: "proactive",
    surface: "banner",
    importance: "high",
    delivery: "must_retry",
    kindPattern: "proactive_speak",
    summary: "已决策必达的主动发言（brain speak / 确认回执，speakDirect 出口）",
  },
  {
    id: "gray_zone_cover",
    source: "proactive",
    surface: "banner",
    importance: "high",
    delivery: "must_retry",
    kindPattern: "gray_zone_cover",
    summary: "灰区补推：消息已发到桌面但手机不在在线设备，一次性补推防漏",
  },
] as const;

export function describeOfflinePushCatalog(): Array<Record<string, unknown>> {
  return OFFLINE_PUSH_CATALOG.map((e) => ({
    id: e.id,
    source: e.source,
    surface: e.surface,
    importance: e.importance,
    delivery: e.delivery,
    ...(e.eventType ? { eventType: e.eventType } : {}),
    ...(e.kindPattern ? { kindPattern: e.kindPattern } : {}),
    summary: e.summary,
  }));
}
