import { backgroundRuntime } from "../../services/background-scheduler.js";
// 内容源动态接入层（2026-12-01，对标 Muse「多源背景梳理 → 主动通知」）：
//
//   ① 信号桥（push 型）：SensorKernel.onSignal → 情报面板。所有传感器/feeder
//      注册即自动接入——内容类信号（finance/schedule/file/…）带自然语言 delta
//      直送 intelService.ingest()，走「入口闸 → 面板 → 模型判断 → 成稿 → 统一管道」。
//      以后新增任何传感器，不需要再写一条开口旁路。
//   ② 内容源接入（事件/hook 为主 + 轮询兜底）：新内容源首选 hook 即时推送
//      （上游 webhook/IMAP 回调/SensorKernel feeder → registry.notify() 立刻入板）；
//      只有上游确实无推送能力时才注册 poll 型源（RSS/订阅页/外部 API…），且必须
//      声明 fallbackReason 或提供 probe 条件预检；统一走空转指数退避兜底。
//
// 已有自己开口链路的流**不进桥**（否则双投）：bill_parcel(billParcelIngest)、
// interest(InterestWatcher)、message(message-watch-trigger)、finding(共享发现层)。
// 桥的默认白名单只收"只进库不开口"的内容流。
// 高频状态流（screen/rhythm/presence/conversation/clipboard/device/location）是
// 状态不是内容，也不进桥。
// 2026-12-10 邮件统一收编：mail 不再是排他流——MailSensor 轮询回放与
// ingestMail 直调均已删除，MailWatch onNewMessage 经 mail_watch feeder 进桥，
// 与短信/通话同一条链路；票务/日程类邮件带 payload.intelSkip 免进情报判断。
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
  // 高价值短信（2026-12-08）：账单/快递走 bill_parcel 直报、票务/预约走日程桥，
  // 只有「有用但提取不出结构化条目」的短信才从这里进判断池，因此不会双投。
  "sms",
  // 邮件（2026-12-10 统一收编）：MailWatch onNewMessage（IDLE 实时 + IMAP 轮询
  // 补拉共用 handleIncoming，每封恰好一次）→ mail_watch feeder 进桥。票务/日程
  // 类邮件由日程桥接管，信号带 payload.intelSkip 免进情报判断（防双投）。
  "mail",
];

/** 单流每小时入板上限：传感器故障刷屏时保护判断池 */
const DEFAULT_HOURLY_CAP_PER_STREAM = 20;

export type IntelBridgeStats = {
  bridged: number;
  skippedStream: number;
  skippedLowSalience: number;
  skippedNoDelta: number;
  skippedNoActor: number;
  skippedIntelSkip: number;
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
    skippedIntelSkip: 0,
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
    // 2026-12-05 用户定调：扫到的东西都要交给评审模型判断，不再按显著度
    // 预先丢弃（low 也可能包含值得说的信息）。真正无用的由来源黑名单挡住。
    const delta = signal.delta?.trim();
    if (!delta) {
      stats.skippedNoDelta += 1;
      return;
    }
    if (!signal.actorId?.trim()) {
      stats.skippedNoActor += 1;
      return;
    }
    const payload = signal.payload ?? {};
    // intelSkip（2026-12-10）：信号仍进 SourceStore 检索，但免进情报判断——
    // 票务/日程类邮件已由日程桥接管（提醒按事件时间排），防同一件事两头说。
    if (payload.intelSkip === true) {
      stats.skippedIntelSkip += 1;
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

// ─── ② 内容源接入（事件/hook 为主 + 轮询兜底）──────────────────────

export type ContentSourceTransport = "hook" | "poll";

export type PollableContentSource = {
  /** 唯一 id（也用于环境开关 INTEL_SOURCE_<ID大写>=0） */
  id: string;
  label: string;
  /**
   * 接入方式：hook = 事件推送（上游回调调用 registry.notify(id, items) 即时入板）；
   * poll = 轮询兜底（仅上游无推送能力时使用，仍需 probe/退避）。缺省按是否提供 poll 推导。
   */
  transport?: ContentSourceTransport;
  /**
   * 轮询源必填其一：为什么不能 hook（上游无 webhook/推送能力）；与 probe 二者至少
   * 提供一个，否则 registerSource 拒绝注册（防「能 hook 却偷懒纯轮询」回退）。
   */
  fallbackReason?: string;
  /** 轮询间隔；下限 60s（hook 型不需要） */
  cadenceMs?: number;
  enabled?: () => boolean;
  /**
   * 拉取自 since 以来的新内容（poll 型必需）。返回的 input 里 actorId/source 由注册表强制
   * 回填（actorId=当前用户，source=`custom:${id}`），条目不必自带。
   */
  poll?(ctx: { actorId: string; since: number; now: number }):
    | Promise<Omit<IntelIngestInput, "actorId" | "source">[]>
    | Omit<IntelIngestInput, "actorId" | "source">[];
  /**
   * 廉价预检（主流口径，2026-12-07）：远端支持条件请求/版本号时实现本方法，
   * false=没变化 → 本轮跳过 poll（零下载零解析）。缺省不预检直接 poll。
   */
  probe?(ctx: { actorId: string; now: number }): Promise<boolean> | boolean;
};

export type ContentSourceStatus = {
  id: string;
  label: string;
  transport: ContentSourceTransport;
  cadenceMs: number;
  enabled: boolean;
  /** 累计入板计数：hook 推送 vs 轮询拉取（观测 hook 是否真的为主路） */
  pushCount: number;
  pollCount: number;
  /** 本次进程运行期真实收到的统计：成功/失败/跳过/被拒/入板条数 */
  pollAttempts: number;
  pollSuccess: number;
  pollFailures: number;
  probeChecks: number;
  probeSkipped: number;
  pushAccepted: number;
  pushRejected: number;
  ingested: number;
  successRate: number | null;
  lastPollAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
  /** 各用户的游标（since/lastRunAt/入板条数；空转退避时附 emptyStreak/effectiveIntervalMs） */
  cursors: Array<{
    actorId: string;
    since: number;
    lastRunAt: number;
    ingested: number;
    lastError?: string;
    emptyStreak?: number;
    effectiveIntervalMs?: number;
  }>;
};

export type ContentSourceMetrics = {
  totalSources: number;
  enabledSources: number;
  hookSources: number;
  pollSources: number;
  pollAttempts: number;
  pollSuccess: number;
  pollFailures: number;
  probeChecks: number;
  probeSkipped: number;
  pushAccepted: number;
  pushRejected: number;
  ingested: number;
  /** 轮询成功率：pollSuccess / pollAttempts，无轮询尝试时为 null。 */
  successRate: number | null;
  lastPollAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
};

type SourceMetricsState = {
  pollAttempts: number;
  pollSuccess: number;
  pollFailures: number;
  probeChecks: number;
  probeSkipped: number;
  pushAccepted: number;
  pushRejected: number;
  lastPollAt: number | null;
  lastSuccessAt: number | null;
  lastError: string | null;
};

const EMPTY_SOURCE_METRICS: SourceMetricsState = {
  pollAttempts: 0,
  pollSuccess: 0,
  pollFailures: 0,
  probeChecks: 0,
  probeSkipped: 0,
  pushAccepted: 0,
  pushRejected: 0,
  lastPollAt: null,
  lastSuccessAt: null,
  lastError: null,
};

type CursorState = {
  since: number;
  lastRunAt: number;
  ingested: number;
  lastError?: string;
  /** 连续空轮数：指数退避输入，有新材料立即归零 */
  emptyStreak?: number;
};

type PersistedShape = { cursors?: Record<string, CursorState> };

const MIN_CADENCE_MS = 60_000;
const DEFAULT_TICK_MS = 60_000;
/** 空闲退避绝对上限（env INTEL_POLL_BACKOFF_CAP_MS 可覆写，默认 15 分钟） */
const BACKOFF_CAP_MS_DEFAULT = 15 * 60 * 1000;

export class ContentSourceRegistry {
  private sources = new Map<string, PollableContentSource>();
  private cursors = new Map<string, CursorState>();
  /** 观测计数：hook 推送入板条数 / 轮询实际发起次数 */
  private readonly pushCounts = new Map<string, number>();
  private readonly pollCounts = new Map<string, number>();
  private readonly metricsBySource = new Map<string, SourceMetricsState>();
  private timer: (() => void) | null = null;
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

  /** 动态接入（同 id 覆盖）；hook 先行 + 轮询兜底契约校验，cadence 下限 60s */
  registerSource(def: PollableContentSource): void {
    const transport: ContentSourceTransport = def.transport ?? (def.poll ? "poll" : "hook");
    if (transport === "poll") {
      if (!def.poll) {
        throw new Error(`内容源「${def.id}」声明 transport=poll 但没有提供 poll()`);
      }
      // hook 优先守卫：能 hook 就 hook；确实只能轮询的必须交代原因或带条件预检
      if (!def.fallbackReason?.trim() && !def.probe) {
        throw new Error(
          `轮询源「${def.id}」必须先声明 fallbackReason（为何上游无推送能力）或提供 probe() 条件预检；` +
            `上游支持推送/hook 的内容源请改用 transport="hook" + registry.notify()`,
        );
      }
    }
    this.sources.set(def.id, {
      ...def,
      transport,
      cadenceMs: Math.max(def.cadenceMs ?? MIN_CADENCE_MS, MIN_CADENCE_MS),
    });
  }

  removeSource(id: string): boolean {
    this.pushCounts.delete(id);
    this.pollCounts.delete(id);
    this.metricsBySource.delete(id);
    return this.sources.delete(id);
  }

  private metricsOf(id: string): SourceMetricsState {
    let m = this.metricsBySource.get(id);
    if (!m) {
      m = { ...EMPTY_SOURCE_METRICS };
      this.metricsBySource.set(id, m);
    }
    return m;
  }

  /**
   * 事件推送入口（hook 主路）：上游 webhook / IMAP 回调 / feeder 拿到新内容时调用，
   * 即时入板（不经过轮询），并把该用户游标退避归零、lastRunAt 推进（兜底轮询让路）。
   * 每条必须带 actorId（多租户归属）；返回实际入板条数。
   */
  notify(
    sourceId: string,
    items: Array<Omit<IntelIngestInput, "source"> & { actorId: string }>,
  ): number {
    const source = this.sources.get(sourceId);
    if (!source || !this.isEnabled(source)) return 0;
    const now = this.nowFn();
    const metrics = this.metricsOf(sourceId);
    let n = 0;
    let rejected = 0;
    for (const item of items) {
      if (!item?.actorId) {
        rejected += 1;
        continue;
      }
      try {
        this.ingest({ ...item, source: `custom:${sourceId}` });
        n += 1;
        const key = `${sourceId}:${item.actorId}`;
        const cursor = this.cursors.get(key) ?? { since: 0, lastRunAt: 0, ingested: 0, emptyStreak: 0 };
        const t = item.date ? Date.parse(item.date) : NaN;
        if (Number.isFinite(t)) cursor.since = Math.max(cursor.since, t);
        cursor.lastRunAt = now;
        cursor.ingested += 1;
        cursor.lastError = undefined;
        cursor.emptyStreak = 0; // 事件到达 → 退避归零
        this.cursors.set(key, cursor);
      } catch {
        rejected += 1;
        /* 单条失败不影响其他条目 */
      }
    }
    metrics.pushAccepted += n;
    metrics.pushRejected += rejected;
    if (n > 0) {
      metrics.lastSuccessAt = now;
      metrics.lastError = null;
      this.pushCounts.set(sourceId, (this.pushCounts.get(sourceId) ?? 0) + n);
      this.persist();
    }
    if (rejected > 0) {
      metrics.lastError = `${rejected} 条推送缺少 actorId 或入板失败`;
    }
    return n;
  }

  list(): ContentSourceStatus[] {
    return [...this.sources.values()].map((s) => {
      const m = this.metricsBySource.get(s.id) ?? EMPTY_SOURCE_METRICS;
      const cursors = this.actorCursors(s.id);
      const terminalAttempts = m.pollSuccess + m.pollFailures;
      return {
        id: s.id,
        label: s.label,
        transport: s.transport ?? (s.poll ? "poll" : "hook"),
        cadenceMs: s.cadenceMs ?? MIN_CADENCE_MS,
        enabled: this.isEnabled(s),
        pushCount: this.pushCounts.get(s.id) ?? 0,
        pollCount: this.pollCounts.get(s.id) ?? 0,
        pollAttempts: m.pollAttempts,
        pollSuccess: m.pollSuccess,
        pollFailures: m.pollFailures,
        probeChecks: m.probeChecks,
        probeSkipped: m.probeSkipped,
        pushAccepted: m.pushAccepted,
        pushRejected: m.pushRejected,
        ingested: cursors.reduce((sum, c) => sum + c.ingested, 0),
        successRate: terminalAttempts > 0 ? Number((m.pollSuccess / terminalAttempts).toFixed(4)) : null,
        lastPollAt: m.lastPollAt,
        lastSuccessAt: m.lastSuccessAt,
        lastError: m.lastError,
        cursors,
      };
    });
  }

  /** 全量信息源运行态汇总：到底有没有收到、轮询成功率多少、最近失败是什么。 */
  metrics(): ContentSourceMetrics {
    const list = this.list();
    let pollAttempts = 0;
    let pollSuccess = 0;
    let pollFailures = 0;
    let probeChecks = 0;
    let probeSkipped = 0;
    let pushAccepted = 0;
    let pushRejected = 0;
    let ingested = 0;
    let lastPollAt: number | null = null;
    let lastSuccessAt: number | null = null;
    let lastError: string | null = null;
    for (const s of list) {
      pollAttempts += s.pollAttempts;
      pollSuccess += s.pollSuccess;
      pollFailures += s.pollFailures;
      probeChecks += s.probeChecks;
      probeSkipped += s.probeSkipped;
      pushAccepted += s.pushAccepted;
      pushRejected += s.pushRejected;
      ingested += s.ingested;
      if (s.lastPollAt !== null) lastPollAt = Math.max(lastPollAt ?? 0, s.lastPollAt);
      if (s.lastSuccessAt !== null) lastSuccessAt = Math.max(lastSuccessAt ?? 0, s.lastSuccessAt);
      if (s.lastError) lastError = s.lastError;
    }
    const terminalAttempts = pollSuccess + pollFailures;
    return {
      totalSources: list.length,
      enabledSources: list.filter((s) => s.enabled).length,
      hookSources: list.filter((s) => s.transport === "hook").length,
      pollSources: list.filter((s) => s.transport === "poll").length,
      pollAttempts,
      pollSuccess,
      pollFailures,
      probeChecks,
      probeSkipped,
      pushAccepted,
      pushRejected,
      ingested,
      successRate: terminalAttempts > 0 ? Number((pollSuccess / terminalAttempts).toFixed(4)) : null,
      lastPollAt,
      lastSuccessAt,
      lastError,
    };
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
        ...(c?.emptyStreak ? { emptyStreak: c.emptyStreak } : {}),
        ...(c?.emptyStreak ? { effectiveIntervalMs: this.effectiveCadence(sourceId, c.emptyStreak) } : {}),
      });
    }
    return out;
  }

  /** 空转退避后的有效间隔：连续空轮指数翻倍，收敛到绝对上限（默认 15min） */
  private effectiveCadence(sourceId: string, emptyStreak: number): number {
    const s = this.sources.get(sourceId);
    const base = Math.max(s?.cadenceMs ?? MIN_CADENCE_MS, MIN_CADENCE_MS);
    const cap = Number(process.env.INTEL_POLL_BACKOFF_CAP_MS) > 0
      ? Number(process.env.INTEL_POLL_BACKOFF_CAP_MS)
      : BACKOFF_CAP_MS_DEFAULT;
    return Math.round(Math.min(base * 2 ** Math.min(emptyStreak, 6), Math.max(base * 2, cap)));
  }

  private isEnabled(s: PollableContentSource): boolean {
    const key = `INTEL_SOURCE_${s.id.toUpperCase()}`;
    if (process.env[key] === "0") return false;
    return s.enabled ? s.enabled() : true;
  }

  start(): void {
    if (this.timer) return;
    this.timer = backgroundRuntime.schedule({
      name: `proactivity-content-sources:${Math.random().toString(36).slice(2, 8)}`,
      owner: "proactivity",
      criticality: "high",
      intervalMs: this.tickMs,
      firstDelayMs: this.tickMs,
      skipWhenBusy: true,
      timeoutMs: 120_000,
      run: async () => {
        await this.tick();
      },
    });
  }

  stop(): void {
    this.timer?.();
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
          // hook 型源没有 poll：只走 notify() 推送，不进轮询巡检
          if (!source.poll) continue;
          const key = `${source.id}:${actorId}`;
          const cursor = this.cursors.get(key) ?? { since: 0, lastRunAt: 0, ingested: 0, emptyStreak: 0 };
          // 自适应退避：连续空轮翻倍间隔，命中新材料归零恢复快节奏（主流口径）
          const streak = cursor.emptyStreak ?? 0;
          if (now - cursor.lastRunAt < this.effectiveCadence(source.id, streak)) continue;
          const metrics = this.metricsOf(source.id);
          try {
            // 廉价预检：源支持时先探后拉——false 即「没变化」，本轮零拉取
            if (source.probe) {
              metrics.probeChecks += 1;
              if (!(await source.probe({ actorId, now }))) {
                metrics.probeSkipped += 1;
                cursor.lastRunAt = now;
                cursor.emptyStreak = streak + 1;
                this.cursors.set(key, cursor);
                continue;
              }
            }
            metrics.pollAttempts += 1;
            metrics.lastPollAt = now;
            this.pollCounts.set(source.id, (this.pollCounts.get(source.id) ?? 0) + 1);
            const items = await source.poll({ actorId, since: cursor.since, now });
            let ingestedNow = 0;
            for (const item of items) {
              try {
                this.ingest({
                  ...item,
                  actorId,
                  source: `custom:${source.id}`,
                });
                ingestedNow += 1;
              } catch (err) {
                metrics.lastError = err instanceof Error ? err.message : String(err);
              }
            }
            // 事件时间比轮询时间更可靠：远端队列可能把旧事件延迟送达，直接把
            // since 推到 now 会让下一轮跳过仍在路上的事件。没有事件时间的源仍
            // 沿用 now 游标；有时间的源至少推进到本批观测到的最大时间。
            const observedTimes = items
              .map((item) => (item.date ? Date.parse(item.date) : NaN))
              .filter((value) => Number.isFinite(value));
            cursor.since = observedTimes.length > 0
              ? Math.max(cursor.since, ...observedTimes)
              : now;
            cursor.lastRunAt = now;
            cursor.ingested += ingestedNow;
            cursor.lastError = undefined;
            cursor.emptyStreak = ingestedNow > 0 ? 0 : streak + 1;
            metrics.pollSuccess += 1;
            metrics.lastSuccessAt = now;
            if (!metrics.lastError) metrics.lastError = null;
            total += ingestedNow;
          } catch (e) {
            // 失败视同空轮参与退避（不重锤故障对端），since 不动——下轮重拉同一段
            const msg = e instanceof Error ? e.message : String(e);
            cursor.lastRunAt = now;
            cursor.lastError = msg;
            cursor.emptyStreak = streak + 1;
            metrics.pollFailures += 1;
            metrics.lastError = msg;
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
