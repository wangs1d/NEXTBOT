/**
 * 提醒触达台账（统一回执层，2026-11-30）。
 *
 * 根因背景（生产实证）：到点提醒的弹窗/推送发出后没有任何协议把「已送达」同步给
 * Agent——服务端状态推进（task→completed、commitments→fulfilled、线程
 * [后台任务记录]）只被对话轮消费，而主动推送面（AgentPulse / 晚报）读的
 * 上下文源里提醒只剩「一个没兑现的承诺」的形态，于是重复提及甚至说成"通知未完成"。
 *
 * 本模块是唯一事实源：
 *   - 写侧：所有触达通道（桌面灵动岛弹窗 / 手机对话气泡 / 手机系统推送）成功送达后
 *     在 setReminderHandler 唯一收敛点各记一条；用户点「完成」补一条确认。
 *   - 读侧：renderDeliveryReceiptBlock 渲染成统一的「提醒触达回执」块，对话 prompt
 *     与 AgentPulse 材料同源消费——"已触达"从此是一等信息，不是谁都能各自猜的隐式状态。
 *
 * 身份：实例键复用 reminderStableMessageId（taskId+runAt[:pre]，客户端去重已在用），
 * 全链路一个身份。周期提醒每次触发是独立实例，逐实例记账；提前量预告带 :pre 后缀，
 * 预告送达 ≠ 到点送达。
 *
 * 粒度口径（2026-11-30 拍板）：抑制重提以 **delivered** 为准（弹窗送达即算，
 * 不因"用户没点"而复读）；acknowledged 只做升级语义（已办结计数、对话里说"已确认"）。
 */

import { readJson, writeJson } from "../proactivity/persist-file.js";
import { reminderStableMessageId } from "./reminder-redelivery-service.js";

export type ReminderDeliveryChannel =
  | "desktop_island"
  | "mobile_bubble"
  | "mobile_push";

export interface ReminderDeliveryInput {
  actorId: string;
  taskId: string;
  /** 提醒短题（回执块展示用，≤40 字截断在渲染层做） */
  title: string;
  /** 原定触发时刻 ISO */
  runAt?: string;
  preReminder: boolean;
  /** 提前段 stageId（多段预告按段独立记账） */
  stageId?: string;
  channel: ReminderDeliveryChannel;
  at?: number;
}

export interface ReminderDeliveryRecord {
  /** reminderStableMessageId(taskId, runAt, preReminder) */
  instanceKey: string;
  actorId: string;
  taskId: string;
  title: string;
  runAt?: string;
  preReminder: boolean;
  stageId?: string;
  /** 同一实例可能多端触达（桌面弹窗+手机气泡），通道累加 */
  channels: ReminderDeliveryChannel[];
  deliveredAt: string;
  lastDeliveredAt: string;
  acknowledgedAt?: string;
  ackVia?: string;
}

export interface ReminderLedgerDeps {
  /** JSON 落盘路径；缺省纯内存（单测轻量） */
  statePath?: string;
  /** 记录保留时长 ms（默认 48h，覆盖跨天回执窗口后可清） */
  ttlMs?: number;
  now?: () => number;
  /**
   * 用户时区拉取器（actorContext.resolveClock(actorId).timezone）。
   *
   * 回执行里的 HH:mm 是给模型看的用户本地时刻，服务器跑 UTC——不接这个，
   * 15:00 的提醒会写成「07:00 已送达」，模型转述给用户就是错的点（与 11-23
   * 语音话术把 UTC ISO 当本地时刻是同一类错）。未接线时回退服务器本地时区
   * （单测/纯内存场景保持旧行为）。
   */
  timezoneFor?: (actorId: string) => string | null | undefined;
}

const DEFAULT_TTL_MS = 48 * 60 * 60_000;
/** 回执块最大行数（prompt 成本护栏） */
export const RECEIPT_MAX_LINES = 4;
/** 回执块默认回看窗口 */
export const RECEIPT_WINDOW_MS = 24 * 60 * 60_000;

export function reminderInstanceKey(
  taskId: string,
  runAt: string,
  preReminder: boolean,
  stageId?: string,
): string {
  return reminderStableMessageId(taskId, runAt, preReminder, stageId);
}

export class ReminderDeliveryLedger {
  private readonly records = new Map<string, ReminderDeliveryRecord>();
  private readonly deps: Required<Pick<ReminderLedgerDeps, "ttlMs">> & ReminderLedgerDeps;
  private loaded = false;

  constructor(deps: ReminderLedgerDeps = {}) {
    this.deps = { ...deps, ttlMs: deps.ttlMs ?? DEFAULT_TTL_MS };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * 记一次送达。幂等：同 (instanceKey, channel) 只记一次（重复推送/重连重放不翻账）；
   * 不同通道累加到同一实例。首记时间即 deliveredAt。
   */
  recordDelivered(input: ReminderDeliveryInput): ReminderDeliveryRecord {
    this.ensureLoaded();
    const at = input.at ?? this.now();
    const instanceKey = reminderInstanceKey(input.taskId, input.runAt ?? "", input.preReminder, input.stageId);
    const existing = this.records.get(instanceKey);
    if (existing) {
      if (!existing.channels.includes(input.channel)) existing.channels.push(input.channel);
      existing.lastDeliveredAt = new Date(at).toISOString();
      this.persist();
      return existing;
    }
    const iso = new Date(at).toISOString();
    const record: ReminderDeliveryRecord = {
      instanceKey,
      actorId: input.actorId,
      taskId: input.taskId,
      title: input.title,
      ...(input.runAt ? { runAt: input.runAt } : {}),
      preReminder: input.preReminder,
      ...(input.stageId ? { stageId: input.stageId } : {}),
      channels: [input.channel],
      deliveredAt: iso,
      lastDeliveredAt: iso,
    };
    this.records.set(instanceKey, record);
    this.persist();
    return record;
  }

  /**
   * 用户确认（点「完成」等）。按 taskId 结账：该任务所有已送达未确认的实例一并
   * 置 acknowledged（过去实例确实办完了；未来实例尚未送达不受影响）。
   * 返回结账条数（0 = 没有可确认的送达记录，如对话工具路径先到）。
   */
  recordAcknowledgedByTask(taskId: string, via: string, at?: number): number {
    this.ensureLoaded();
    const iso = new Date(at ?? this.now()).toISOString();
    let changed = 0;
    for (const record of this.records.values()) {
      if (record.taskId !== taskId || record.acknowledgedAt) continue;
      record.acknowledgedAt = iso;
      record.ackVia = via;
      changed += 1;
    }
    if (changed > 0) this.persist();
    return changed;
  }

  wasDelivered(instanceKey: string): boolean {
    this.ensureLoaded();
    return this.records.has(instanceKey);
  }

  /** 某 actor 近窗口内的送达记录，最新在前。读前先做 TTL 清理（记录量极小，代价可忽略）。 */
  recentDelivered(
    actorId: string,
    opts?: { windowMs?: number; max?: number },
  ): ReminderDeliveryRecord[] {
    this.ensureLoaded();
    this.prune();
    const now = this.now();
    const windowMs = opts?.windowMs ?? RECEIPT_WINDOW_MS;
    const max = opts?.max ?? RECEIPT_MAX_LINES;
    return [...this.records.values()]
      .filter(
        (r) =>
          r.actorId === actorId &&
          now - Date.parse(r.lastDeliveredAt) <= windowMs,
      )
      .sort((a, b) => Date.parse(b.lastDeliveredAt) - Date.parse(a.lastDeliveredAt))
      .slice(0, max);
  }

  /** 近窗口送达行（回执块/材料直接可用）：`HH:mm 已弹窗送达「X」（原定 HH:mm）[并已确认]` */
  recentDeliveredLines(actorId: string, opts?: { windowMs?: number; max?: number }): string[] {
    const nowMs = this.now();
    const hhmm = (iso: string): string => this.formatHhmm(iso, actorId);
    return this.recentDelivered(actorId, opts).map((r) => {
      const at = hhmm(r.lastDeliveredAt);
      const channelLabel = r.channels.includes("mobile_push") ? "系统推送" : "弹窗";
      let line = `${at} 已${channelLabel}送达「${r.title.slice(0, 40)}」`;
      if (r.runAt && !r.preReminder) {
        const run = Date.parse(r.runAt);
        if (Number.isFinite(run)) {
          line += `（原定 ${hhmm(r.runAt)}）`;
        }
      } else if (r.preReminder) {
        line += "（提前预告）";
      }
      if (r.acknowledgedAt && nowMs - Date.parse(r.acknowledgedAt) <= (opts?.windowMs ?? RECEIPT_WINDOW_MS)) {
        line += "，用户已确认";
      }
      return line;
    });
  }

  /**
   * ISO → 用户本地 HH:mm。时区来自 timezoneFor（设备时区，永不猜）；未接线
   * 或时区非法时回退服务器本地时区，保证单测/纯内存场景行为不变。
   */
  private formatHhmm(iso: string, actorId: string): string {
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "";
    let tz: string | null | undefined;
    try {
      tz = this.deps.timezoneFor?.(actorId);
    } catch {
      tz = null;
    }
    if (tz) {
      try {
        return new Intl.DateTimeFormat("zh-CN", {
          timeZone: tz,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(new Date(ts));
      } catch {
        /* 非法 IANA 时区 → 回退服务器本地时区 */
      }
    }
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  /** 重启恢复；返回恢复条数。损坏行跳过。无落盘路径时仅标记已初始化。 */
  load(): number {
    if (!this.deps.statePath) {
      this.loaded = true;
      return 0;
    }
    const raw = readJson<{ version?: number; records?: ReminderDeliveryRecord[] }>(
      this.deps.statePath,
      {},
    );
    let restored = 0;
    for (const item of raw.records ?? []) {
      try {
        if (
          typeof item?.instanceKey !== "string" ||
          typeof item?.actorId !== "string" ||
          typeof item?.taskId !== "string" ||
          !Array.isArray(item.channels) ||
          item.channels.length === 0
        ) {
          continue;
        }
        if (!this.records.has(item.instanceKey)) {
          this.records.set(item.instanceKey, item);
          restored += 1;
        }
      } catch {
        /* 单条损坏跳过 */
      }
    }
    this.loaded = true;
    this.prune();
    return restored;
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load();
  }

  /** 过期清理（lastDeliveredAt 或 acknowledgedAt 超 TTL 即弃）。返回清理条数。 */
  private prune(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, record] of this.records) {
      const newest = Math.max(
        Date.parse(record.lastDeliveredAt),
        record.acknowledgedAt ? Date.parse(record.acknowledgedAt) : 0,
      );
      if (Number.isFinite(newest) && now - newest > this.deps.ttlMs) {
        this.records.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private persist(): void {
    if (!this.deps.statePath) return;
    this.prune();
    writeJson(this.deps.statePath, {
      version: 1,
      savedAt: new Date().toISOString(),
      records: [...this.records.values()],
    });
  }
}

/**
 * 回执块渲染（读侧唯一出口）：近窗口已触达提醒 + 纪律行。
 * 纪律行是本块的语义核心——没有它，回执行只是又一份"提到过"的素材。
 */
export function renderDeliveryReceiptBlock(lines: string[]): string | undefined {
  if (lines.length === 0) return undefined;
  return [
    "以下提醒已经通过弹窗/通知送达用户（触达事实，权威口径）：",
    ...lines.map((line) => `- ${line}`),
    "（以上提醒均已触达过用户：禁止再当作未完成事项提起、禁止重新提醒或追问办完没有；除非有新进展或用户主动问起。）",
  ].join("\n");
}
