/**
 * BackgroundRuntime（2026-11 后台任务调度器 → 2026-12-25 后台架构统一 P0）。
 *
 * 定位：进程内所有「定时/心跳」类后台任务的唯一注册与调度入口。
 * 配合 DomainEventOutbox（Hook/Webhook 事件触发）构成完整后台架构：
 *   - Hook/Webhook：事件即时触发 → DomainEventOutbox → DomainEventWorker；
 *   - BackgroundRuntime：Cron/心跳/周期兜底 → 统一登记、统一节流、统一观测。
 *
 * 能力：
 *   1. 首轮延迟按 jitter 错峰，避免启动时几十个任务同时打满 CPU；
 *   2. 每次 tick 再抖一次，削掉多个任务的长尾对齐；
 *   3. `poolPressure()` 非 normal 时跳过非关键任务（复用 resource-pool 的 cgroup 水位信号）；
 *   4. 串行执行：上一轮未结束绝不重入；支持 timeoutMs 超时保护；
 *   5. 关键级：critical / high / normal / low；critical 默认不因忙跳过；
 *   6. 触发器：intervalMs（每 N 毫秒）或 dailyAt（本地时间 HH:MM 每天一次）；
 *   7. `trigger(name)` 手动立即触发一次（运维/测试/事件联动）；
 *   8. `snapshot()` 统一输出所有任务的归属、触发器、关键级、耗时、失败与下次运行时间；
 *   9. 定时器 unref，不阻塞进程退出；异常统一兜底，单任务失败不影响其他任务。
 *
 * 迁移方式：把 `setInterval(fn, ms)` 换成 `backgroundRuntime.schedule({...})`，
 * `clearInterval(t)` 换成 `backgroundRuntime.cancel(name)`。
 */
import { poolPressure } from "./resource-pool.js";

export type BackgroundTaskCriticality = "critical" | "high" | "normal" | "low";

export type BackgroundTaskOptions = {
  /** 唯一名字，重复注册会替换旧任务（幂等）。 */
  name: string;
  /** 归属模块/域（可观测与治理用）。 */
  owner?: string;
  /** 关键级，默认 normal；critical 默认不因忙跳过。 */
  criticality?: BackgroundTaskCriticality;
  /** 固定周期（毫秒）。与 dailyAt 二选一。 */
  intervalMs?: number;
  /** 每天本地时间 HH:MM 触发（与 intervalMs 二选一；用于每日整理/日切类任务）。 */
  dailyAt?: string;
  /** 任务体；可以是异步，调度器保证不重入。 */
  run: () => void | Promise<void>;
  /** 每轮抖动的比例（0~1），默认 0.15。 */
  jitterRatio?: number;
  /** 首轮延迟；缺省按 interval × 随机(0~jitterRatio) 错峰。 */
  firstDelayMs?: number;
  /** 内存水位非 normal 时是否跳过；缺省 critical=false 跳过，其余 true。 */
  skipWhenBusy?: boolean;
  /** 首轮是否立即执行（默认 false，按 firstDelay 错峰）。 */
  runOnStart?: boolean;
  /** 单次执行超时（毫秒）；超时记为失败并允许下一轮继续。 */
  timeoutMs?: number;
};

type ResolvedOptions = {
  name: string;
  owner: string;
  criticality: BackgroundTaskCriticality;
  intervalMs: number;
  dailyAt?: string;
  run: () => void | Promise<void>;
  jitterRatio: number;
  firstDelayMs?: number;
  skipWhenBusy: boolean;
  runOnStart?: boolean;
  timeoutMs?: number;
};

type TaskState = {
  opts: ResolvedOptions;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  started: boolean;
  runs: number;
  skippedBusy: number;
  failures: number;
  lastRunAt: number | null;
  lastSuccessAt: number | null;
  lastDurationMs: number | null;
  lastError: string | null;
  nextRunAt: number | null;
};

const DEFAULT_JITTER_RATIO = 0.15;

function jitterMs(baseMs: number, ratio: number): number {
  if (!(ratio > 0)) return 0;
  return Math.floor(Math.random() * baseMs * ratio);
}

function positiveInterval(ms: number | undefined): number {
  return Number.isFinite(ms) && (ms as number) >= 1000 ? Math.floor(ms as number) : 1000;
}

/** 解析 HH:MM（00:00~23:59），非法返回 null。 */
function parseDailyAt(value: string | undefined): { hour: number; minute: number } | null {
  if (!value) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** 从 fromMs 起下一次本地 HH:MM 的延迟（毫秒）。 */
export function msUntilNextDailyAt(dailyAt: string, fromMs: number = Date.now()): number {
  const parsed = parseDailyAt(dailyAt);
  if (!parsed) return 0;
  const now = new Date(fromMs);
  const next = new Date(fromMs);
  next.setHours(parsed.hour, parsed.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return Math.max(0, next.getTime() - now.getTime());
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`task timeout after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

class BackgroundRuntime {
  private readonly tasks = new Map<string, TaskState>();
  private stoppedAll = false;

  /** 注册（或替换）一个后台任务；返回取消函数。 */
  schedule(opts: BackgroundTaskOptions): () => void {
    const name = opts.name.trim();
    if (!name) throw new Error("backgroundRuntime.schedule 需要非空 name");
    const daily = parseDailyAt(opts.dailyAt);
    if (opts.dailyAt !== undefined && !daily) {
      throw new Error(`backgroundRuntime.schedule(${name}) dailyAt 非法，应为 HH:MM`);
    }
    if (!daily && opts.intervalMs === undefined) {
      throw new Error(`backgroundRuntime.schedule(${name}) 需要 intervalMs 或 dailyAt`);
    }
    this.cancel(name);

    const criticality: BackgroundTaskCriticality = opts.criticality ?? "normal";
    const intervalMs = positiveInterval(opts.intervalMs);
    const jitterRatio = opts.jitterRatio ?? DEFAULT_JITTER_RATIO;
    const resolved: ResolvedOptions = {
      ...opts,
      name,
      owner: (opts.owner ?? "unknown").trim() || "unknown",
      criticality,
      intervalMs,
      jitterRatio,
      skipWhenBusy: opts.skipWhenBusy ?? criticality !== "critical",
    };
    const state: TaskState = {
      opts: resolved,
      timer: null,
      running: false,
      started: true,
      runs: 0,
      skippedBusy: 0,
      failures: 0,
      lastRunAt: null,
      lastSuccessAt: null,
      lastDurationMs: null,
      lastError: null,
      nextRunAt: null,
    };
    this.tasks.set(name, state);
    this.stoppedAll = false;

    const firstDelay =
      opts.firstDelayMs !== undefined
        ? Math.max(0, opts.firstDelayMs)
        : opts.runOnStart
          ? 0
          : daily
            ? msUntilNextDailyAt(opts.dailyAt!, Date.now()) + jitterMs(Math.max(0, intervalMs), jitterRatio) * 0
            : jitterMs(intervalMs, jitterRatio);

    this.arm(state, firstDelay);
    return () => this.cancel(name);
  }

  private arm(state: TaskState, delayMs: number): void {
    if (!state.started) return;
    state.nextRunAt = Date.now() + Math.max(0, delayMs);
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.runOnce(state);
    }, Math.max(0, delayMs));
    // 不阻塞进程退出：原 50+ 个循环大多已经 unref，这里统一。
    state.timer.unref?.();
  }

  private async runOnce(state: TaskState): Promise<void> {
    if (!state.started) return;

    if (state.running) {
      // 上一轮还没结束（异步任务卡住）：本轮跳过，等下一次。
      this.arm(state, this.nextInterval(state));
      return;
    }

    if (state.opts.skipWhenBusy && poolPressure().tier !== "normal") {
      state.skippedBusy += 1;
      this.arm(state, this.nextInterval(state));
      return;
    }

    state.running = true;
    const t0 = Date.now();
    try {
      await withTimeout(Promise.resolve().then(() => state.opts.run()), state.opts.timeoutMs);
      state.runs += 1;
      state.lastError = null;
      state.lastSuccessAt = Date.now();
    } catch (err) {
      state.failures += 1;
      state.lastError = err instanceof Error ? err.message : String(err);
      console.error(
        `[background-runtime] ${state.opts.name} 执行失败:`,
        err instanceof Error ? err.stack ?? err.message : err,
      );
    } finally {
      state.lastRunAt = Date.now();
      state.lastDurationMs = state.lastRunAt - t0;
      state.running = false;
      this.arm(state, this.nextInterval(state));
    }
  }

  private nextInterval(state: TaskState): number {
    if (state.opts.dailyAt) {
      return msUntilNextDailyAt(state.opts.dailyAt, Date.now());
    }
    return state.opts.intervalMs + jitterMs(state.opts.intervalMs, state.opts.jitterRatio);
  }

  /** 立即触发一次指定任务（不等待周期；若正在运行或不存在/已停止返回 false）。 */
  async trigger(name: string): Promise<boolean> {
    const state = this.tasks.get(name);
    if (!state || !state.started || state.running) return false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    await this.runOnce(state);
    return true;
  }

  /** 取消单个任务（不存在的名字为 no-op）。 */
  cancel(name: string): void {
    const state = this.tasks.get(name);
    if (!state) return;
    state.started = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.tasks.delete(name);
  }

  /** 停止全部任务（服务关闭）。 */
  stopAll(): void {
    for (const name of [...this.tasks.keys()]) this.cancel(name);
    this.stoppedAll = true;
  }

  /** 是否已注册某任务（诊断用）。 */
  has(name: string): boolean {
    return this.tasks.has(name);
  }

  /** 当前任务快照：归属、触发器、关键级、运行次数、忙跳过、失败、耗时、下次运行时间。 */
  snapshot(): Array<{
    name: string;
    owner: string;
    criticality: BackgroundTaskCriticality;
    trigger: string;
    intervalMs: number;
    running: boolean;
    runs: number;
    successes: number;
    attempts: number;
    successRate: number | null;
    skippedBusy: number;
    failures: number;
    lastRunAt: number | null;
    lastSuccessAt: number | null;
    lastDurationMs: number | null;
    lastError: string | null;
    nextRunAt: number | null;
  }> {
    return [...this.tasks.values()].map((s) => ({
      name: s.opts.name,
      owner: s.opts.owner,
      criticality: s.opts.criticality,
      trigger: s.opts.dailyAt ? `daily@${s.opts.dailyAt}` : `interval:${s.opts.intervalMs}ms`,
      intervalMs: s.opts.intervalMs,
      running: s.running,
      runs: s.runs,
      successes: s.runs,
      attempts: s.runs + s.failures,
      successRate: s.runs + s.failures > 0 ? Number((s.runs / (s.runs + s.failures)).toFixed(4)) : null,
      skippedBusy: s.skippedBusy,
      failures: s.failures,
      lastRunAt: s.lastRunAt,
      lastSuccessAt: s.lastSuccessAt,
      lastDurationMs: s.lastDurationMs,
      lastError: s.lastError,
      nextRunAt: s.nextRunAt,
    }));
  }

  /** 是否已整体停止（避免 stopAll 后又被 schedule 意外拉起时静默）。 */
  isStopped(): boolean {
    return this.stoppedAll;
  }
}

export const backgroundRuntime = new BackgroundRuntime();
/** 兼容旧导入名；底层是同一个运行时实例。 */
export const backgroundScheduler = backgroundRuntime;