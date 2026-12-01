import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

/** Fixed-size recent window; never label metrics by actor/trace/query. */
export class TimingWindow {
  private readonly values: number[] = [];
  private cursor = 0;
  private total = 0;
  constructor(private readonly capacity = 512) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Timing capacity must be positive");
  }
  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.values[this.cursor] = ms;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.total++;
  }
  snapshot() {
    const sorted = [...this.values].sort((a,b)=>a-b);
    const percentile = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : 0;
    return { count: this.total, window: sorted.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  }
}
const timings = new Map<string, TimingWindow>();
let eventLoop: IntervalHistogram | undefined;
let owners = 0;

export function recordTiming(stage: string, ms: number): void {
  let window = timings.get(stage);
  if (!window) {
    if (timings.size >= 24) return;
    window = new TimingWindow(); timings.set(stage, window);
  }
  window.record(ms);
}

export function startRuntimeMetrics(): () => void {
  if (++owners === 1) { eventLoop = monitorEventLoopDelay({ resolution: 20 }); eventLoop.enable(); }
  let stopped = false;
  return () => {
    if (stopped) return; stopped = true;
    if (--owners === 0) { eventLoop?.disable(); eventLoop = undefined; }
  };
}

export function runtimePerformanceSnapshot() {
  const eventLoopMs = eventLoop && eventLoop.count > 0 ? {
    p50: eventLoop.percentile(50) / 1e6, p95: eventLoop.percentile(95) / 1e6, p99: eventLoop.percentile(99) / 1e6,
  } : null;
  return { memory: process.memoryUsage(), cpu: process.cpuUsage(), eventLoopMs,
    timingsMs: Object.fromEntries([...timings].map(([stage, window])=>[stage,window.snapshot()])),
  };
}
