// SubscriptionSensor —— 订阅台账 → ProactiveSensor 适配器（续费临近提醒，2026-12-13）。
//
// 订阅台账（动态页「我的订阅」）此前不在传感层：续费提醒靠 SubscriptionAuditService
// 自带的每小时 setInterval 轮询（每天到点后扫一次），而且没等真正送达就先记成
// 「已提醒」——被频控/话术层拦掉的那一期就永久丢了。
//
// 本传感器把台账收编进统一采集层，**事件驱动为主、低频兜底**（与日程传感器同一套）：
//   ① 台账变更 → SubscriptionAuditService.setChangeHandler → kernel.wake() 立即采集
//      （导入/确认/改续费日/退订/删除，任何一处写入都算）；
//   ② 进入提醒窗口 → 「还有几天续费」按天计，只在跨零点时变化，所以每天卡到
//      提醒时刻精确唤醒（nextIntervalMs 算出下一时刻，内核单定时器到点才采）；
//   ③ 启动 → 注册即采（重启/时钟变化自愈）；
//   ④ 兜底 → 每日那一次本身就是兜底：事件丢了（进程被杀、外部改文件）最多晚一个
//      提醒时刻补上；pollIntervalMs=24h 是内核侧的间隔上限。
// 本模块没有任何自己的 setInterval：采集时机全部由内核的 wake / nextIntervalMs 表达。
//
// 同一期续费只提醒一次：键 = actor|订阅 id|续费日，落盘保存（重启不重复，开发期
// 反复重启也不刷屏）。对话里刚登记的那一期不提醒（日期是用户自己刚说的），直接记成
// 已提醒，从下一期起正常。可提醒时段之外（提醒时刻之前 / 静默时段）不采，顺延到下一个
// 可提醒时刻——零点跨入窗口的那批，等用户醒了再说。
//
// 信号带 payload.intelSkip：续费有自己的开口链路（续费汇报器 → 评审通道，带按钮），
// 不再进情报判断池，防同一期续费两头说。
import { readJson, writeJson } from "../../kernel/json-store.js";
import {
  daysUntil,
  periodLabel,
  type SubscriptionRecord,
} from "../../services/subscription-audit-service.js";
import { isQuietHour, nextQuietEnd } from "../quiet-hours.js";
import type { ProactiveSensor, Signal } from "./types.js";

/** 信号 payload.kind：装配层的信号桥据此把续费信号交给续费汇报器 */
export const SUBSCRIPTION_RENEWAL_SIGNAL_KIND = "subscription_renewal";

function envInt(name: string, fallback: number, max: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= 1 && n <= max ? n : fallback;
}

/**
 * 提前提醒窗口：续费日前 N 天进入（含续费当天）。
 * env SUBSCRIPTION_RENEWAL_AHEAD_DAYS 可调（1~14）。
 */
export const RENEWAL_AHEAD_DAYS = envInt("SUBSCRIPTION_RENEWAL_AHEAD_DAYS", 3, 14);

/**
 * 每日提醒时刻（本地小时，1~23）。沿用 SUBSCRIPTION_SCAN_HOUR 这个名字（已上线部署
 * 不用改 env），语义从「几点之后开始轮询」变成「几点准时提醒」。
 */
export const RENEWAL_REMIND_HOUR = envInt("SUBSCRIPTION_SCAN_HOUR", 9, 23);

/** 同一账号两笔续费提醒之间的最小间隔：同一天有好几笔到期也不连着轰炸 */
export const RENEWAL_STAGGER_MS = 2 * 60 * 60_000;

/** 已提醒记录保留时长：远大于提醒窗口即可，过期清理防止状态文件无限长 */
const ANNOUNCED_KEEP_MS = 30 * 24 * 60 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

/** nextIntervalMs 的下限：内核 tick 是 5s，这里不必比一分钟更密 */
const MIN_INTERVAL_MS = 60_000;

/** SubscriptionAuditService 的只读取数口（结构最小面） */
export interface SubscriptionReadPort {
  /** 有主动性资格的账号（登录账号，装配层按既有口径筛好） */
  actorIds(): string[];
  /** 该账号已确认的订阅 */
  listConfirmed(actorId: string): Promise<SubscriptionRecord[]>;
}

/** 一笔进入提醒窗口的续费 */
export type DueRenewal = { record: SubscriptionRecord; days: number };

/**
 * 挑出进入提醒窗口的续费：续费日距今 0~aheadDays 天（已过期的不管——台账里那笔
 * 早就扣完了）。按「越近越先、同日金额大的先」排。
 */
export function pickDueRenewals(
  records: SubscriptionRecord[],
  now: Date,
  aheadDays: number,
): DueRenewal[] {
  const due: DueRenewal[] = [];
  for (const record of records) {
    if (record.status !== "confirmed" || !record.nextRenewalDate) continue;
    const days = daysUntil(record.nextRenewalDate, now);
    if (days === null || days < 0 || days > aheadDays) continue;
    due.push({ record, days });
  }
  return due.sort((a, b) => a.days - b.days || b.record.amount - a.record.amount);
}

/** 距续费日的人话刻度：今天 / 明天 / 后天 / N 天后 */
export function leadLabel(days: number): string {
  if (days === 0) return "今天";
  if (days === 1) return "明天";
  if (days === 2) return "后天";
  return `${days} 天后`;
}

/** `2027-01-03` → `1月3日`（坏值原样返回） */
function monthDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return iso;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

/**
 * 对话里刚登记的宽限：这段时间内不提醒它的「当前这一期」。下次扣款日是用户自己刚
 * 说出口的，几秒后再弹一条「3 天后自动续费，还要续吗」是废话；这一期直接记成已提醒，
 * 从下一期起恢复正常提醒。
 */
export const CHAT_JUST_REGISTERED_MS = 24 * 60 * 60_000;

/** 这条订阅是不是对话里刚登记的（见 CHAT_JUST_REGISTERED_MS） */
export function isJustRegisteredByChat(record: SubscriptionRecord, nowMs: number): boolean {
  if (record.source !== "chat") return false;
  const createdAt = Date.parse(record.createdAt);
  return Number.isFinite(createdAt) && nowMs >= createdAt && nowMs - createdAt < CHAT_JUST_REGISTERED_MS;
}

/** 此刻是否在可提醒时段：到了提醒时刻，且不在静默时段 */
function inRemindWindow(now: Date, remindHour: number): boolean {
  return now.getHours() >= remindHour && !isQuietHour(now.getHours());
}

/** 下一个可提醒时刻：今天的提醒时刻（已过则明天）；它本身落在静默期就顺延到静默结束 */
function nextRemindWindowOpen(now: Date, remindHour: number): number {
  const at = new Date(now);
  at.setHours(remindHour, 0, 0, 0);
  if (at.getTime() <= now.getTime()) at.setTime(at.getTime() + DAY_MS);
  return isQuietHour(at.getHours()) ? nextQuietEnd(at) : at.getTime();
}

export type SubscriptionSensorOptions = {
  port: SubscriptionReadPort;
  /** 已提醒记录的落盘路径（缺省只存内存） */
  statePath?: string;
  /** 提前提醒天数（缺省 RENEWAL_AHEAD_DAYS） */
  aheadDays?: number;
  /** 每日提醒时刻（缺省 RENEWAL_REMIND_HOUR） */
  remindHour?: number;
  /** 同账号两笔提醒的最小间隔（<=0 关闭：同账号到期的一起采） */
  staggerMs?: number;
  /** 测试注入时钟 */
  nowFn?: () => number;
};

export class SubscriptionSensor implements ProactiveSensor {
  readonly id = "subscription_renewal";
  /** 订阅是财务事实，与账本同一条流：跨源检索「提到爱奇艺的所有来源」一次命中 */
  readonly stream = "finance" as const;
  /** 兜底上限：正常由 nextIntervalMs 卡到每日提醒时刻，事件丢失时最多晚一天 */
  readonly pollIntervalMs = DAY_MS;
  readonly transport = "adaptive" as const;

  /** 已提醒的续费：actor|订阅 id|续费日 → 提醒时刻 */
  private announced = new Map<string, number>();
  /** 每个账号上一笔提醒的时刻（同账号错开用，只在内存） */
  private readonly lastEmitAtByActor = new Map<string, number>();
  /** 上次采集算出的下一个该看的时刻；null = 没有要等的事 */
  private nextWakeAt: number | null = null;
  private readonly port: SubscriptionReadPort;
  private readonly statePath: string | undefined;
  private readonly aheadDays: number;
  private readonly remindHour: number;
  private readonly staggerMs: number;
  private readonly nowFn: () => number;

  constructor(opts: SubscriptionSensorOptions) {
    this.port = opts.port;
    this.statePath = opts.statePath;
    this.aheadDays = opts.aheadDays ?? RENEWAL_AHEAD_DAYS;
    this.remindHour = opts.remindHour ?? RENEWAL_REMIND_HOUR;
    this.staggerMs = opts.staggerMs ?? RENEWAL_STAGGER_MS;
    this.nowFn = opts.nowFn ?? Date.now;
    if (this.statePath) {
      const raw = readJson<{ announced?: Record<string, number> }>(this.statePath, {});
      for (const [key, at] of Object.entries(raw.announced ?? {})) {
        if (typeof at === "number") this.announced.set(key, at);
      }
    }
  }

  async collect(): Promise<Signal[]> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs);
    this.nextWakeAt = null;
    if (!inRemindWindow(now, this.remindHour)) {
      // 不在可提醒时段：什么都不采，等下一个提醒时刻
      this.nextWakeAt = nextRemindWindowOpen(now, this.remindHour);
      return [];
    }
    const out: Signal[] = [];
    let markedJustRegistered = false;
    for (const actorId of this.port.actorIds()) {
      let due: DueRenewal[];
      try {
        due = pickDueRenewals(await this.port.listConfirmed(actorId), now, this.aheadDays);
      } catch (err) {
        // 单个账号的台账坏了不该让整个传感器熔断（其余账号照常提醒）
        console.log(`[SubscriptionSensor] 读订阅台账失败（忽略）actor=${actorId}: ${err}`);
        continue;
      }
      // 对话里刚登记的那一期：用户自己刚说的日期，不再重复提醒（记成已提醒，下一期起正常）
      for (const item of due) {
        if (!this.announced.has(this.keyOf(actorId, item.record)) && isJustRegisteredByChat(item.record, nowMs)) {
          this.announced.set(this.keyOf(actorId, item.record), nowMs);
          markedJustRegistered = true;
        }
      }
      const pending = due.filter((d) => !this.announced.has(this.keyOf(actorId, d.record)));
      if (pending.length === 0) continue;
      const last = this.lastEmitAtByActor.get(actorId);
      const held = this.staggerMs > 0 && last !== undefined && nowMs - last < this.staggerMs;
      // 同账号一次只提醒一笔（staggerMs<=0 时全部一起采）；这个账号刚提醒过就先都不采
      const batch = held ? [] : this.staggerMs > 0 ? pending.slice(0, 1) : pending;
      for (const item of batch) {
        out.push(this.buildSignal(actorId, item, nowMs));
        this.announced.set(this.keyOf(actorId, item.record), nowMs);
      }
      if (batch.length > 0) this.lastEmitAtByActor.set(actorId, nowMs);
      if (pending.length > batch.length) {
        // 余下的等错开间隔到了再说
        const waitUntil = held ? last! + this.staggerMs : nowMs + this.staggerMs;
        this.nextWakeAt = Math.min(this.nextWakeAt ?? Infinity, waitUntil);
      }
    }
    // 明天提醒时刻那一批（跨零点新进入窗口的）靠这里排上，不必等 24h 兜底
    this.nextWakeAt = Math.min(this.nextWakeAt ?? Infinity, nextRemindWindowOpen(now, this.remindHour));
    if (out.length > 0 || markedJustRegistered) this.persistAnnounced(nowMs);
    return out;
  }

  /**
   * 下一次采集：有要等的时刻（错开间隔 / 明天提醒时刻）就卡到那一刻，
   * 否则按 pollIntervalMs 兜底。
   */
  nextIntervalMs(): number {
    const now = this.nowFn();
    if (this.nextWakeAt === null || this.nextWakeAt <= now) return this.pollIntervalMs;
    return Math.max(MIN_INTERVAL_MS, Math.min(this.pollIntervalMs, this.nextWakeAt - now));
  }

  /**
   * 撤回一次「已提醒」：信号没能交到管道（管道未就绪等）时由汇报器回调，
   * 下一次采集（台账变更 / 下一个提醒时刻）会重新产出这条信号。
   */
  release(actorId: string, subscriptionId: string, nextRenewalDate: string): void {
    this.lastEmitAtByActor.delete(actorId);
    if (this.announced.delete(`${actorId}|${subscriptionId}|${nextRenewalDate}`) && this.statePath) {
      this.persistAnnounced(this.nowFn());
    }
  }

  private keyOf(actorId: string, record: SubscriptionRecord): string {
    return `${actorId}|${record.id}|${record.nextRenewalDate}`;
  }

  private buildSignal(actorId: string, due: DueRenewal, at: number): Signal {
    const { record, days } = due;
    return {
      stream: this.stream,
      actorId,
      at,
      fingerprint: `sub_renewal:${actorId}:${record.id}:${record.nextRenewalDate}`,
      salience: days <= 1 ? "high" : "medium",
      delta:
        `${record.merchant} 将于 ${monthDay(record.nextRenewalDate!)}（${leadLabel(days)}）` +
        `自动续费 ¥${record.amount.toFixed(2)}/${periodLabel(record.periodDays)}`,
      payload: {
        kind: SUBSCRIPTION_RENEWAL_SIGNAL_KIND,
        subscriptionId: record.id,
        merchant: record.merchant,
        amount: record.amount,
        periodDays: record.periodDays,
        nextRenewalDate: record.nextRenewalDate,
        daysUntil: days,
        intelSkip: true,
      },
    };
  }

  private persistAnnounced(nowMs: number): void {
    if (!this.statePath) return;
    const cutoff = nowMs - ANNOUNCED_KEEP_MS;
    const announced: Record<string, number> = {};
    for (const [key, at] of this.announced) {
      if (at >= cutoff) announced[key] = at;
      else this.announced.delete(key);
    }
    writeJson(this.statePath, { announced });
  }
}
