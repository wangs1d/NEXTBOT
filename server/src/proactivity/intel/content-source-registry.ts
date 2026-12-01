// 内容源动态接入层（2026-12-01，对标 Muse「多源背景梳理 → 主动通知」）：
//
//   ① 信号桥（push 型）：SensorKernel.onSignal → 情报面板。所有传感器/feeder
//      注册即自动接入——内容类信号（finance/schedule/file/…）带自然语言 delta
//      直送 intelService.ingest()，走「入口闸 → 面板 → 模型判断 → 成稿 → 统一管道」。
//      以后新增任何传感器，不需要再写一条开口旁路。
//   ② 轮询注册表（poll 型）：无传感器的内容源（RSS/订阅页/外部 API…）运行时
//      registerSource({ id, cadenceMs, poll }) 即接入，同一套闸口与判断。
//
// 已有自己开口链路的流**不进桥**（否则双投）：mail(MailWatch→ingestMail)、
// bill_parcel(billParcelIngest)、interest(InterestWatcher)、message(message-watch-
// trigger)、finding(共享发现层)。桥的默认白名单只收"只进库不开口"的内容流。
// 高频状态流（screen/rhythm/presence/conversation/clipboard/device/location）是
// 状态不是内容，也不进桥。
//
// 防洪：桥侧不设判断（判断是 intel 的职责），只设每流每小时入板上限——传感器
// 故障刷屏时面板不至于被灌爆。去重与墓碑由 intelService 的 eventKey/指纹承担。
import { readJson, writeJson } from "../persist-file.js";
import type { Signal } from "../sensors/types.js";
import type { IntelIngestInput } from "./intel-types.js";

// ─── ① SensorKernel → 情报面板 信号桥 ───────────────────────────────

/** 默认桥接流：只收"只进库不开口"的内容流（排他理由见文件头） */
export const DEFAULT_BRIDGE_STREAMS: readonly string[] = [
  "finance",
  "schedule",
  "file",
  "shopping",
  "weather",
  "call_log",
];

/** 单流每小时入板上限：传感器故障刷屏时保护判断池 */
const DEFAULT_HOURLY_CAP_PER_STREAM = 20;

export type IntelBridgeStats = {
  bridged: number;
  skippedStream: number;
  skippedLowSalience: number;
  skippedNoDelta: number;
  skippedNoActor: number;
  capped: number;
  failed: number;
  lastBridgedAt: number | null;
};

export type IntelBridgeHandle = {
  /** 取消桥接 */
  unsubscribe(): void;
  stats(): IntelBridgeStats;
};

export function bridgeSensorKernelToIntel(
  kernel: { onSignal(listener: (signal: Signal) => void): () => void },
  opts: {
    /** 通常是 intelService.ingest */
    ingest: (input: IntelIngestInput) => unknown;
    streams?: readonly string[];
    hourlyCapPerStream?: number;
  },
): IntelBridgeHandle {
  const streams = new Set(opts.streams ?? DEFAULT_BRIDGE_STREAMS);
  const cap = opts.hourlyCapPerStream ?? DEFAULT_HOURLY_CAP_PER_STREAM;
  const stats: IntelBridgeStats = {
    bridged: 0,
    skippedStream: 0,
    skippedLowSalience: 0,
    skippedNoDelta: 0,
    skippedNoActor: 0,
    capped: 0,
    failed: 0,
    lastBridgedAt: null,
  };
  /** stream → 最近入板的时刻窗口（滚动 1h 计数） */
  const recent = new Map<string, number[]>();

  const unsubscribe = kernel.onSignal((signal) => {
    if (!streams.has(signal.stream)) {
      stats.skippedStream += 1;
      return;
    }
    if (signal.salience === "low") {
      stats.skippedLowSalience += 1;
      return;
    }
    const delta = signal.delta?.trim();
    if (!delta) {
      stats.skippedNoDelta += 1;
      return;
    }
    if (!signal.actorId?.trim()) {
      stats.skippedNoActor += 1;
      return;
    }
    // 每流每小时上限（滚动窗口）
    const now = signal.at || Date.now();
    const window = (recent.get(signal.stream) ?? []).filter((t) => now - t < 3600_000);
    if (window.length >= cap) {
      recent.set(signal.stream, window);
      stats.capped += 1;
      return;
    }
    window.push(now);
    recent.set(signal.stream, window);

    const payload = signal.payload ?? {};
    const title =
      (typeof payload.title === "string" && payload.title.trim()) ||
      delta.slice(0, 60);
    const input: IntelIngestInput = {
      actorId: signal.actorId,
      source: `sensor:${signal.stream}`,
      title,
      text: delta,
      externalId: `sig:${signal.fingerprint}`,
      ...(signal.eventKey ? { eventKey: signal.eventKey } : {}),
      ...(typeof payload.from === "string" && payload.from.trim()
        ? { from: payload.from.trim() }
        : {}),
      ...(Number.isFinite(signal.at) ? { date: new Date(signal.at).toISOString() } : {}),
    };
    try {
      opts.ingest(input);
      stats.bridged += 1;
      stats.lastBridgedAt = now;
    } catch {
      stats.failed += 1;
    }
  });

  return { unsubscribe, stats: () => ({ ...stats }) };
}

// ─── ② 轮询型内容源注册表 ──────────────────────────────────────────

export type PollableContentSource = {
  /** 唯一 id（也用于环境开关 INTEL_SOURCE_<ID大写>=0） */
  id: string;
  label: string;
  /** 轮询间隔；下限 60s */
  cadenceMs: number;
  enabled?: () => boolean;
  /**
   * 拉取自 since 以来的新内容。返回的 input 里 actorId/source 由注册表强制
   * 回填（actorId=当前用户，source=`custom:${id}`），条目不必自带。
   */
  poll(ctx: { actorId: string; since: number; now: number }):
    | Promise<Omit<IntelIngestInput, "actorId" | "source">[]>
    | Omit<IntelIngestInput, "actorId" | "source">[];
};

export type ContentSourceStatus = {
  id: string;
  label: string;
  cadenceMs: number;
  enabled: boolean;
  /** 各用户的游标（since/lastRunAt/入板条数） */
  cursors: Array<{ actorId: string; since: number; lastRunAt: number; ingested: number; lastError?: string }>;
};

type CursorState = { since: number; lastRunAt: number; ingested: number; lastError?: string };

type PersistedShape = { cursors?: Record<string, CursorState> };

const MIN_CADENCE_MS = 60_000;
const DEFAULT_TICK_MS = 60_000;

export class ContentSourceRegistry {
  private sources = new Map<string, PollableContentSource>();
  private cursors = new Map<string, CursorState>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private readonly nowFn: () => number;
  private readonly path: string | null;
  private readonly ingest: (input: IntelIngestInput) => unknown;
  private readonly actors: () => string[];
  private readonly tickMs: number;

  constructor(opts: {
    dataPath?: string;
    nowFn?: () => number;
    ingest: (input: IntelIngestInput) => unknown;
    actors: () => string[];
    tickMs?: number;
  }) {
    this.nowFn = opts.nowFn ?? Date.now;
    this.path = opts.dataPath ? `${opts.dataPath}/content-sources.json` : null;
    this.ingest = opts.ingest;
    this.actors = opts.actors;
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
    const raw = this.path ? readJson<PersistedShape | null>(this.path, null) : null;
    if (raw?.cursors) {
      for (const [k, v] of Object.entries(raw.cursors)) {
        if (v && typeof v.since === "number") this.cursors.set(k, v);
      }
    }
  }

  /** 动态接入（同 id 覆盖）；cadence 下限 60s */
  registerSource(def: PollableContentSource): void {
    this.sources.set(def.id, { ...def, cadenceMs: Math.max(def.cadenceMs, MIN_CADENCE_MS) });
  }

  removeSource(id: string): boolean {
    return this.sources.delete(id);
  }

  list(): ContentSourceStatus[] {
    return [...this.sources.values()].map((s) => ({
      id: s.id,
      label: s.label,
      cadenceMs: s.cadenceMs,
      enabled: this.isEnabled(s),
      cursors: this.actorCursors(s.id),
    }));
  }

  private actorCursors(sourceId: string): ContentSourceStatus["cursors"] {
    const out: ContentSourceStatus["cursors"] = [];
    for (const actorId of this.actors()) {
      const c = this.cursors.get(`${sourceId}:${actorId}`);
      out.push({
        actorId,
        since: c?.since ?? 0,
        lastRunAt: c?.lastRunAt ?? 0,
        ingested: c?.ingested ?? 0,
        ...(c?.lastError ? { lastError: c.lastError } : {}),
      });
    }
    return out;
  }

  private isEnabled(s: PollableContentSource): boolean {
    const key = `INTEL_SOURCE_${s.id.toUpperCase()}`;
    if (process.env[key] === "0") return false;
    return s.enabled ? s.enabled() : true;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.persist();
  }

  /** 一轮巡检：所有 用户×源 里到期的拉一遍。手动触发也走这里（诊断/测试）。 */
  async tick(): Promise<number> {
    if (this.busy || this.sources.size === 0) return 0;
    this.busy = true;
    let total = 0;
    try {
      const now = this.nowFn();
      for (const actorId of this.actors()) {
        for (const source of this.sources.values()) {
          if (!this.isEnabled(source)) continue;
          const key = `${source.id}:${actorId}`;
          const cursor = this.cursors.get(key) ?? { since: 0, lastRunAt: 0, ingested: 0 };
          if (now - cursor.lastRunAt < source.cadenceMs) continue;
          try {
            const items = await source.poll({ actorId, since: cursor.since, now });
            for (const item of items) {
              this.ingest({
                ...item,
                actorId,
                source: `custom:${source.id}`,
              });
            }
            cursor.since = now;
            cursor.lastRunAt = now;
            cursor.ingested += items.length;
            cursor.lastError = undefined;
            total += items.length;
          } catch (e) {
            // 失败也推进 lastRunAt（按 cadence 退避重试），但 since 不动——下轮重拉同一段
            cursor.lastRunAt = now;
            cursor.lastError = e instanceof Error ? e.message : String(e);
          }
          this.cursors.set(key, cursor);
        }
      }
    } finally {
      this.busy = false;
      this.persist();
    }
    return total;
  }

  private persist(): void {
    if (!this.path) return;
    writeJson(this.path, { cursors: Object.fromEntries(this.cursors) });
  }
}
