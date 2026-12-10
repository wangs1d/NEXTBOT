// 手机授权源（短信/通话）低频兜底传感器（2026-12-10）。
//
// 统一形态：事件驱动为主 + 低频兜底。
//   主通道：手机 ContentObserver → phone.data.changed → syncKind(actorId, kind)
//           或手机桥上线 onSync → syncActor → syncKind。
//   兜底：本 sensor 24h 轮询在线且已授权的 actor，触发**同一个** syncKind 入口。
//
// 关键：本 sensor 只负责「按时触发」，不自己产 Signal。syncKind 内部把增量记录
// feed 进 SourceStore，再经 onNewRecords → smsFeeder/callLogFeeder → 内核信号桥
// → 情报链。因此兜底与事件驱动走的是完全同一条数据通路，没有旁路、没有双投。
// stream 用 "device"（状态流，不在情报桥白名单）——反正 collect 恒返回空数组。
import type { ProactiveSensor, Signal } from "./types.js";

/**
 * 兜底间隔（默认 24h，env PHONE_DATA_FALLBACK_SCAN_INTERVAL_MS >0 可覆写）。
 * 只兜底「事件丢失/进程重启/数据文件外部改动」，不恢复分钟级轮询。
 */
export const PHONE_DATA_FALLBACK_POLL_MS =
  Number(process.env.PHONE_DATA_FALLBACK_SCAN_INTERVAL_MS) > 0
    ? Number(process.env.PHONE_DATA_FALLBACK_SCAN_INTERVAL_MS)
    : 24 * 3600_000;

export type PhoneDataKind = "sms" | "call_log";

export type PhoneDataFallbackSensorOptions = {
  /** 与事件驱动共用的唯一同步入口 */
  syncKind: (actorId: string, kind: PhoneDataKind) => Promise<void>;
  /** 当前桥接在线的 actorId 列表 */
  onlineActorIds: () => string[];
  pollIntervalMs?: number;
};

export class PhoneDataFallbackSensor implements ProactiveSensor {
  readonly id = "phone_data_fallback";
  readonly stream = "device" as const;
  readonly pollIntervalMs: number;
  /** 固定间隔（非 adaptive），兜底不空转退避：24h 就是 24h */
  readonly transport = "poll" as const;

  constructor(private readonly opts: PhoneDataFallbackSensorOptions) {
    this.pollIntervalMs = opts.pollIntervalMs ?? PHONE_DATA_FALLBACK_POLL_MS;
  }

  async collect(): Promise<Signal[]> {
    for (const actorId of this.opts.onlineActorIds()) {
      for (const kind of ["sms", "call_log"] as const) {
        try {
          // 授权/在线检查在 syncKind 内部，未授权会 no-op，这里无需重复判断。
          await this.opts.syncKind(actorId, kind);
        } catch {
          // 单路失败不影响其余 actor/源，也不影响本 sensor 健康（不抛到内核）
        }
      }
    }
    // 数据全部由 syncKind → feeder → 信号桥产出，本 sensor 不重复产信号。
    return [];
  }
}
