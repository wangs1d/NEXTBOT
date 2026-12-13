/**
 * 扫描节奏（2026-12-13，改法 A：事件驱动为主 + 低频兜底）。
 *
 * 口径（计划 §4，用户已确认不变）：
 *   - 派送中 10 分钟、待取 30 分钟、运输中 60 分钟；
 *   - 签收 / 已取件 / 退回后停止；
 *   - 每单每日 ≤60 次、每用户每日 ≤200 次；
 *   - 0–6 点只扫派送中（其余状态顺延到 6 点）。
 *
 * 与计划原案的唯一差别是**谁来叫醒**：不是每分钟 tick，而是
 * ParcelTrackingSensor 的 `nextIntervalMs()` 算出「最早的 nextScanAt 还差多久」，
 * 内核单定时器到点才采（照 subscription-sensor.ts 的写法）。本文件只负责算：
 *   - `computeNextScanAt()` —— 一次查询之后，这个运单下次该在什么时候查；
 *   - `pickDueRecords()`   —— 这一轮哪些运单真的到期了；
 *   - `findEarliestDue()`  —— 全账号最早的到期时刻（传感器据此卡点唤醒）。
 */
import type { ParcelTrackingRecord } from "./parcel-record.js";
import { isParcelTrackingDone, type ParcelStatus } from "./parcel-status.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export type ParcelScanPolicy = {
  /** 派送中：10 分钟 */
  outForDeliveryMs: number;
  /** 待取件：30 分钟 */
  awaitingPickupMs: number;
  /** 运输中 / 已揽收：60 分钟 */
  inTransitMs: number;
  /** 待揽收：2 小时（还没揽收，问得再勤也没用） */
  pendingMs: number;
  /** 异常：30 分钟（柜机超时未取这类，得盯着） */
  exceptionMs: number;
  /** 每单每日上限 */
  perParcelDailyCap: number;
  /** 每用户每日上限 */
  perActorDailyCap: number;
  /** 夜间（0 点起）只扫派送中 */
  nightOnlyOutForDelivery: boolean;
  /** 夜间结束的小时（含） */
  nightEndHour: number;
  /**
   * 兜底间隔（事件丢失后的自愈）：内核在没有任何到期项时最长睡这么久。
   * 注释里写清楚它是**兜底**，不是主节奏。
   */
  fallbackMs: number;
};

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** 从 env 读一份策略（全部可调；装配层调用一次） */
export function readParcelScanPolicyFromEnv(source: NodeJS.ProcessEnv = process.env): ParcelScanPolicy {
  return {
    outForDeliveryMs: envInt("PARCEL_SCAN_OUT_FOR_DELIVERY_MIN", 10, 1, 720) * MINUTE,
    awaitingPickupMs: envInt("PARCEL_SCAN_AWAITING_PICKUP_MIN", 30, 1, 1440) * MINUTE,
    inTransitMs: envInt("PARCEL_SCAN_IN_TRANSIT_MIN", 60, 1, 1440) * MINUTE,
    pendingMs: envInt("PARCEL_SCAN_PENDING_MIN", 120, 1, 1440) * MINUTE,
    exceptionMs: envInt("PARCEL_SCAN_EXCEPTION_MIN", 30, 1, 1440) * MINUTE,
    perParcelDailyCap: envInt("PARCEL_SCAN_PER_PARCEL_DAILY_CAP", 60, 1, 2000),
    perActorDailyCap: envInt("PARCEL_SCAN_PER_ACTOR_DAILY_CAP", 200, 1, 5000),
    nightOnlyOutForDelivery: source.PARCEL_SCAN_NIGHT_OUT_FOR_DELIVERY_ONLY !== "0",
    nightEndHour: envInt("PARCEL_SCAN_NIGHT_END_HOUR", 6, 0, 12),
    // 兜底：默认 6 小时。事件（短信/通知/对话登记/页面打开）才是主路径。
    fallbackMs: envInt("PARCEL_SCAN_FALLBACK_MIN", 360, 5, 4320) * MINUTE,
  };
}

export const DEFAULT_PARCEL_SCAN_POLICY: ParcelScanPolicy = {
  outForDeliveryMs: 10 * MINUTE,
  awaitingPickupMs: 30 * MINUTE,
  inTransitMs: 60 * MINUTE,
  pendingMs: 120 * MINUTE,
  exceptionMs: 30 * MINUTE,
  perParcelDailyCap: 60,
  perActorDailyCap: 200,
  nightOnlyOutForDelivery: true,
  nightEndHour: 6,
  fallbackMs: 6 * 60 * MINUTE,
};

/** 状态对应的基础间隔（终态返回 null = 不再扫描） */
export function intervalForStatus(status: ParcelStatus, policy: ParcelScanPolicy): number | null {
  switch (status) {
    case "out_for_delivery":
      return policy.outForDeliveryMs;
    case "awaiting_pickup":
      return policy.awaitingPickupMs;
    case "exception":
      return policy.exceptionMs;
    case "in_transit":
    case "collected":
      return policy.inTransitMs;
    case "pending":
      return policy.pendingMs;
    case "delivered":
    case "returned":
      return null;
    default:
      return policy.inTransitMs;
  }
}

/** 是否在夜间窗口（0 点 ~ nightEndHour） */
export function isNightHour(atMs: number, policy: ParcelScanPolicy): boolean {
  const h = new Date(atMs).getHours();
  return h >= 0 && h < policy.nightEndHour;
}

/** 夜间下一个结束时刻（今天/明天 6:00） */
export function nextNightEnd(atMs: number, policy: ParcelScanPolicy): number {
  const d = new Date(atMs);
  d.setHours(policy.nightEndHour, 0, 0, 0);
  if (d.getTime() <= atMs) d.setTime(d.getTime() + DAY);
  return d.getTime();
}

/** 本地日期键 YYYY-MM-DD（与台账的 dayKey 同口径，但这里自己算避免循环依赖） */
export function localDayKey(atMs: number): string {
  const d = new Date(atMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 一次查询之后算下次该查的时刻。
 *
 * @param from 刚查询的时刻
 * @param status 查询得到的（或本地已知的）状态
 * @param opts.force 查询没成功（暂无轨迹等）时给一个更短的间隔，别等到明天
 */
export function computeNextScanAt(
  from: number,
  status: ParcelStatus,
  policy: ParcelScanPolicy,
  opts: { pickedUpAt?: number | null; failed?: boolean } = {},
): number {
  if (isParcelTrackingDone({ status, pickedUpAt: opts.pickedUpAt })) {
    // 终态：给一个「远到实际不会触发」的时刻，而不是 0（0 会被当成每轮到期）
    return from + 365 * DAY;
  }
  const base = intervalForStatus(status, policy) ?? policy.inTransitMs;
  // 查询失败（暂无轨迹 / 网络）时用基础间隔的一半（不低于 5 分钟），早一点再看一眼
  let interval = opts.failed ? Math.max(5 * MINUTE, Math.floor(base / 2)) : base;
  let next = from + interval;
  // 夜间：非派送中一律顺延到夜里结束
  if (policy.nightOnlyOutForDelivery && isNightHour(next, policy) && status !== "out_for_delivery") {
    next = nextNightEnd(next, policy);
    interval = next - from;
  }
  return next;
}

/**
 * 这一轮该查的运单：已到 nextScanAt、未终态、未取件、未超每日上限。
 * 夜间只放派送中；已到每日上限的**不在这里过滤掉**（该由调用方标记失败），
 * 而是由 {@link isDailyCapReached} 单独判——这样扫描器能区分「时机没到」与「今天查够了」。
 */
export function pickDueRecords(
  records: readonly ParcelTrackingRecord[],
  now: number,
  policy: ParcelScanPolicy,
): ParcelTrackingRecord[] {
  const night = isNightHour(now, policy);
  return records.filter((r) => {
    if (isParcelTrackingDone(r)) return false;
    if (r.nextScanAt > now) return false;
    if (night && policy.nightOnlyOutForDelivery && r.status !== "out_for_delivery") return false;
    return true;
  });
}

/** 今日查询次数（跨天归零） */
export function todayQueries(record: ParcelTrackingRecord, now: number): number {
  const key = localDayKey(now);
  return record.dailyKey === key ? record.dailyQueries : 0;
}

/** 该单号今天是否已经查够 */
export function isDailyCapReached(
  record: ParcelTrackingRecord,
  now: number,
  policy: ParcelScanPolicy,
): boolean {
  return todayQueries(record, now) >= policy.perParcelDailyCap;
}

/** 该用户今天是否已经查够（按全部记录求和） */
export function actorQueriesToday(
  records: readonly ParcelTrackingRecord[],
  now: number,
): number {
  const key = localDayKey(now);
  let sum = 0;
  for (const r of records) if (r.dailyKey === key) sum += r.dailyQueries;
  return sum;
}

/**
 * 全账号里最早需要醒来的时刻（传感器 `nextIntervalMs` 的唯一输入）。
 * 没有任何在盯的运单 → null（调用方用兜底间隔）。
 */
export function findEarliestDue(
  recordsByActor: Iterable<readonly ParcelTrackingRecord[]>,
): number | null {
  let earliest: number | null = null;
  for (const records of recordsByActor) {
    for (const r of records) {
      if (isParcelTrackingDone(r)) continue;
      if (earliest === null || r.nextScanAt < earliest) earliest = r.nextScanAt;
    }
  }
  return earliest;
}
