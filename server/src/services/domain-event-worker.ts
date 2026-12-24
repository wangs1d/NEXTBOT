/**
 * DomainEventOutbox 的进程内消费 worker（2026-12-25 后台架构统一 P0）。
 *
 * 职责：
 *  - 入箱后立即唤醒（setTimeout 0，unref）→ 事件到消费的常规延迟是毫秒级；
 *  - 同一时刻只跑一个 drain 循环（单飞），每次 drain 最多 maxBatchesPerRun 批；
 *  - 失败重试/退避/死信由 outbox 落库维护；
 *  - 后台定时 drain 由 BackgroundRuntime 注册，专门兜底「入箱后进程立刻崩溃」等重启补偿场景。
 */
import type { DomainEventDrainResult, DomainEventOutbox, DomainEventRecord } from "./domain-event-outbox.js";

export interface DomainEventWorkerOptions {
  outbox: DomainEventOutbox;
  handler: (event: DomainEventRecord) => void | Promise<void>;
  log?: (message: string) => void;
  batchSize?: number;
  maxBatchesPerRun?: number;
}

export class DomainEventWorker {
  private readonly outbox: DomainEventOutbox;
  private readonly handler: (event: DomainEventRecord) => void | Promise<void>;
  private readonly log: (message: string) => void;
  private readonly batchSize: number;
  private readonly maxBatchesPerRun: number;
  private started = false;
  private running = false;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DomainEventWorkerOptions) {
    this.outbox = options.outbox;
    this.handler = options.handler;
    this.log = options.log ?? ((m) => console.log(m));
    this.batchSize = Math.max(1, Math.min(500, options.batchSize ?? 100));
    this.maxBatchesPerRun = Math.max(1, options.maxBatchesPerRun ?? 20);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.outbox.setOnEnqueued(() => this.scheduleWake(0));
  }

  stop(): void {
    this.started = false;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.outbox.setOnEnqueued(null);
  }

  /** 入箱即时唤醒（防抖：同一轮多次入箱只排一次 0ms timer）。 */
  private scheduleWake(delayMs: number): void {
    if (!this.started || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.drainOnce();
    }, delayMs);
    this.wakeTimer.unref?.();
  }

  /** 处理当前所有到期 pending 事件；可由定时兜底任务直接调用。 */
  async drainOnce(): Promise<DomainEventDrainResult> {
    const total: DomainEventDrainResult = { processed: 0, succeeded: 0, failed: 0, dead: 0 };
    if (this.running) return total;
    this.running = true;
    try {
      for (let batch = 0; batch < this.maxBatchesPerRun; batch++) {
        const res = await this.outbox.drain(this.handler, { limit: this.batchSize });
        total.processed += res.processed;
        total.succeeded += res.succeeded;
        total.failed += res.failed;
        total.dead += res.dead;
        if (res.processed === 0) break;
        // 本批失败事件已被退避到未来，不可能再立即被取出；若全是失败也可提前结束
        if (res.succeeded === 0) break;
      }
      if (total.dead > 0) {
        this.log(`[domain-event-worker] 有 ${total.dead} 条事件进入死信，请排查或 requeueDead()`);
      }
      return total;
    } catch (err) {
      this.log(`[domain-event-worker] drain 异常: ${err instanceof Error ? err.message : String(err)}`);
      return total;
    } finally {
      this.running = false;
    }
  }
}