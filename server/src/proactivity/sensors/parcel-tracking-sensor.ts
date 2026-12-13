/**
 * ParcelTrackingSensor —— 快递追踪 → ProactiveSensor 适配器（2026-12-13）。
 *
 * **事件驱动为主 + 低频兜底**（改法 A，用户 2026-12-13 拍板；写法照
 * subscription-sensor.ts / schedule-sensor.ts）：
 *   ① 事件主路径：短信/邮件/通知里识别到快递 → 装配层调 `kernel.wake()`，立即采；
 *      对话里登记单号（parcel.track）→ 立刻查一次（那一步在服务层完成）；
 *      手机打开动态页 → 路由层 wake（对已超过间隔的运单顺手查一次）；
 *   ② 精确定时：`nextIntervalMs()` 返回「最早的 nextScanAt 距现在还有多久」，
 *      内核的单定时器到点才采——**没有每分钟 tick，也没有自己的 setInterval**；
 *   ③ 兜底：没有任何在盯的运单、或事件丢了（进程被杀 / 外部改文件）时，
 *      按 `policy.fallbackMs`（默认 6 小时）醒来一次自愈；
 *   ④ 口径不变：派送中 10 分钟、待取 30 分钟、运输中 60 分钟；每单每日 ≤60、
 *      每用户每日 ≤200；0–6 点只扫派送中；签收/已取件/退回后停止。
 *
 * 产出：状态发生变化时发一条信号（`payload.kind = parcel_status`），由
 * ParcelStatusReporter 转成提案；「每个状态只推一次」由服务层的 pushedStatuses
 * 把关（汇报器在推送成功后调用 markPushed）。
 */
import type { ProactiveSensor, Signal } from "./types.js";
import type { ParcelTrackingService } from "../../services/parcel-tracking/parcel-tracking-service.js";
import { PARCEL_STATUS_LABEL, type ParcelStatus } from "../../services/parcel-tracking/parcel-status.js";

/** 信号 payload.kind：装配层的信号桥据此把快递信号交给 ParcelStatusReporter */
export const PARCEL_STATUS_SIGNAL_KIND = "parcel_status";

/** nextIntervalMs 的下限：与订阅传感器一致（内核 tick 5s，不必更密） */
const MIN_INTERVAL_MS = 60_000;

/** 采集到的「状态变化」候选（服务层的改变 + 未推送判定的产物） */
export type ParcelStatusChange = {
  actorId: string;
  previousStatus: ParcelStatus;
  record: import("../../services/parcel-tracking/parcel-record.js").ParcelTrackingRecord;
  /** 服务层在写盘之后判定的「该状态是否已推送」（避免用过期快照判重） */
  pushed: boolean;
};

export type ParcelTrackingSensorOptions = {
  tracking: ParcelTrackingService;
  /** 有资格自动盯的账号（装配层按既有口径筛：登录账号 + 主账号） */
  actorIds?: () => string[];
  nowFn?: () => number;
};

export class ParcelTrackingSensor implements ProactiveSensor {
  readonly id = "parcel_tracking";
  /** 与账单/快递同一条流：跨源检索「提到这个单号的所有来源」一次命中 */
  readonly stream = "bill_parcel" as const;
  /**
   * 兜底上限（不是主节奏）：正常情况下由 nextIntervalMs 卡到最早的 nextScanAt。
   * 事件丢了最多晚这么久补上——注释写明它是兜底，免得以后有人把它当扫描周期调小。
   */
  readonly pollIntervalMs: number;
  readonly transport = "adaptive" as const;

  private readonly tracking: ParcelTrackingService;
  private readonly actorIdsFn: (() => string[]) | undefined;
  private readonly nowFn: () => number;
  /** 上次采集算出的「下一个该看的时刻」；null = 没有要等的事 */
  private nextWakeAt: number | null = null;

  constructor(opts: ParcelTrackingSensorOptions) {
    this.tracking = opts.tracking;
    this.actorIdsFn = opts.actorIds;
    this.nowFn = opts.nowFn ?? Date.now;
    this.pollIntervalMs = this.tracking.policy.fallbackMs;
  }

  /** 有追踪数据的账号：显式给的主动资格账号 ∪ 存储里有记录的账号（去重保序） */
  pool(): string[] {
    const ids = new Set<string>();
    for (const id of this.actorIdsFn?.() ?? []) ids.add(id);
    for (const id of this.tracking.actorIds()) ids.add(id);
    return [...ids];
  }

  async collect(): Promise<Signal[]> {
    const now = this.nowFn();
    this.nextWakeAt = null;
    const pool = this.pool();
    if (pool.length === 0 || !this.tracking.enabled) {
      // 没有在盯的运单 / 追踪没配数据源：什么都不采，等事件或兜底醒来
      return [];
    }
    const changes = await this.tracking.scanDue(pool);
    const out: Signal[] = [];
    for (const change of changes) {
      // 「每个状态只推一次」：服务层已经推过的状态不再产出信号
      if (this.tracking.hasPushed(change.record, change.record.status)) continue;
      out.push(this.buildSignal(change, now));
    }
    // 剩下的运单：卡到最早的那个 nextScanAt（精确定时；没有才交给兜底）
    this.nextWakeAt = this.tracking.earliestDueAt();
    return out;
  }

  /**
   * 下一次采集：有要等的时刻就卡到那一刻，否则按兜底间隔。
   * 注意：内核在「本轮没有信号」时才会问这里——有信号说明有事发生，回到快节奏。
   */
  nextIntervalMs(): number {
    const now = this.nowFn();
    const earliest = this.nextWakeAt ?? this.tracking.earliestDueAt();
    if (earliest === null || earliest <= now) {
      // 没有到期项：兜底间隔（事件丢了最多晚这么久自愈）
      return this.pollIntervalMs;
    }
    return Math.max(MIN_INTERVAL_MS, Math.min(this.pollIntervalMs, earliest - now));
  }

  private buildSignal(change: ParcelStatusChange, at: number): Signal {
    const { record } = change;
    // 诊断与评估器可读的轻量投影（时间轴 3 条）；完整数据在服务层
    const view = this.tracking.toView(record, { timeline: 3 });
    return {
      stream: this.stream,
      actorId: change.actorId,
      at,
      fingerprint: `parcel_status:${change.actorId}:${record.trackingNo}:${record.status}`,
      salience:
        record.status === "awaiting_pickup" || record.status === "out_for_delivery" || record.status === "exception"
          ? "high"
          : "medium",
      // 自然语言一句话（零 LLM 模板）：评估器/观察流/诊断都直接可读
      delta:
        `${record.carrierName ?? "快递"} ${record.displayNo}：` +
        `${PARCEL_STATUS_LABEL[change.previousStatus]} → ${PARCEL_STATUS_LABEL[record.status]}` +
        (record.pickupCode ? `（取件码 ${record.pickupCode}）` : ""),
      payload: {
        kind: PARCEL_STATUS_SIGNAL_KIND,
        trackingNo: record.trackingNo,
        status: record.status,
        previousStatus: change.previousStatus,
        // 是否已推送（服务层在写盘之后判定）：回报器据此判重，不依赖过期快照
        pushed: change.pushed,
        carrierCode: record.carrierCode,
        carrierName: record.carrierName,
        pickupCode: record.pickupCode ?? null,
        locker: record.locker ?? null,
        courier: record.courier ?? null,
        parcel: view,
        // 情报池不收：快递开口走自己的链路（带卡片与按钮），与订阅续费同一口径
        intelSkip: true,
      },
    };
  }
}
