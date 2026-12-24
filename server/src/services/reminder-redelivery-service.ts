/**
 * 到点提醒的手机系统推送出口（2026-11-24 定稿：删除全部落流补投兜底）。
 *
 * 历史：到点提醒曾走「入队 missed-reminders.json → 手机 WS 重连补投落流」，
 * 并先记账再升级系统推送，理由是「华为受理≠送达，推送丢了补投是唯一形态」。
 * 实测副作用：手机 WS 频繁重连（code 1006）时，24h 内的历史提醒被反复补进
 * 对话流，用户看到的全是「已经发过的兜底」。
 *
 * 现在：手机系统推送已接入并作为**唯一**送达通道。到点手机不在线 → 直接推，
 * 成功即完成，失败即丢弃——不入队、不重连补投、不重试。
 * 2026-12-09 修订：触发时已在同一处理点做 write-ahead（turn WAL），所以推送失败
 * 只影响「横幅是否弹出」，提醒正文仍在对话历史里，客户端回前台/点通知可按
 * messageId 从 WAL 回填——不再是「横幅和对话流都没有」。
 *
 * 保留 reminderStableMessageId：手机在线直投的消息仍需要稳定 id，客户端按
 * (sessionId, messageId) upsert 本地历史（在线直投本身只到一次，不需要补投）。
 *
 * 2026-12-13：对话历史统一由触发点先落库（history-landing 管线），本函数只负责
 * 系统推送这个「通知外壳」——推送成功与否都不影响消息已经存在于聊天记录里。
 */

export type ReminderPushInput = {
  actorId: string;
  taskId: string;
  title: string;
  message: string;
  /** 到点触发时刻 ISO，仅用于日志/追踪，系统推送不展示原时间 */
  runAt: string;
  preReminder: boolean;
  /** 提前段 stageId（ReminderPlan 段身份）；多段预告靠它区分 messageId，互不覆盖 */
  stageId?: string;
};

export type ReminderPushDeps = {
  push: (input: {
    actorId: string;
    title: string;
    body: string;
    importance: string;
    kind: string;
    deliveryId: string;
    /** 透传写穿本地对话的稳定 id（同一条提醒多次尝试只落一条） */
    stableKey?: string;
    /** 这条提醒在对话历史里的 messageId，客户端落泡与删除同步都认它 */
    messageId?: string;
    /** 触发时已 write-ahead 留痕时置 true，避免推送出口重复写 WAL */
    skipChatMirror?: boolean;
  }) => Promise<{ ok: boolean; provider?: string; reason?: string }>;
  /** 该账号是否有手机推送通道（只用于日志与诊断；消息历史由触发点 write-ahead 负责） */
  hasChannel?: (actorId: string) => boolean;
  now?: () => number;
};

/**
 * 提醒消息的稳定 messageId（与触发身份 taskId+occurrenceAt+stageId 绑定，跨通道一致）。
 * 多段预告必须带 stageId（如 depart-60 / night_before-780），否则会共用 `:pre`
 * 导致 WAL / 台账 / 推送 stableKey 互撞（后一段覆盖前一段）。
 */
export function reminderStableMessageId(
  taskId: string,
  runAt: string,
  preReminder: boolean,
  stageId?: string,
): string {
  if (preReminder) {
    const suffix = stageId?.trim() ? `:${stageId.trim()}` : ":pre";
    return `reminder-${taskId}:${runAt}${suffix}`;
  }
  return `reminder-${taskId}:${runAt}`;
}

/**
 * 到点手机不在场 → 直接走系统推送，失败即丢弃。无队列、无重连补投。
 * 返回是否推送受理成功（仅供日志，调用方不据此做二次投递）。
 */
export async function pushReminderDirectly(
  deps: ReminderPushDeps,
  input: ReminderPushInput,
): Promise<boolean> {
  const clock = deps.now ?? (() => Date.now());
  const deliveryId = `dp_${clock().toString(36)}_rr_${input.taskId.slice(-6)}`;
  const result = await deps.push({
    actorId: input.actorId,
    title: input.title || "提醒",
    body: input.message,
    importance: input.preReminder ? "medium" : "high",
    kind: "schedule_reminder",
    deliveryId,
    // 透传写穿本地对话的稳定 id：同一条提醒只落一条（与落流那条消息同一口径）
    stableKey: reminderStableMessageId(input.taskId, input.runAt, input.preReminder, input.stageId),
    messageId: reminderStableMessageId(input.taskId, input.runAt, input.preReminder, input.stageId),
    // 对话留痕不在这里写：提醒触发时已在同一处理点做过 write-ahead（turn WAL）。
    // 这里只是「手机不在场」的推送渠道，再写一次会留下两条 WAL 同一提醒。
    skipChatMirror: true,
  });
  if (!result.ok) {
    console.log(
      `[ReminderPush] 系统推送失败（丢弃，不补投）taskId=${input.taskId} reason=${result.reason ?? "unknown"}`,
    );
  }
  return result.ok;
}
