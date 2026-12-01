/** Queue/lifecycle policy, separate from worker scripts and application globals. */
export interface PoolWorker {
  on(event: "message", listener: (message: { id: string; ok: boolean; result?: unknown; error?: string }) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
}

type Task = {
  id: string; type: string; payload: unknown; settled: boolean;
  resolve: (result: unknown) => void; reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>; cleanup: () => void;
};
type Slot = { worker: PoolWorker; task?: Task; retiring: boolean };

export class WorkerPool {
  private readonly slots = new Map<string, Slot[]>();
  private readonly queues = new Map<string, Task[]>();
  private closed = false;
  private sequence = 0;
  private shutdownPromise?: Promise<void>;

  constructor(private readonly options: {
    createWorker: (type: string) => PoolWorker;
    maxWorkers: () => number;
    maxQueued?: number;
  }) {
    if (!Number.isInteger(options.maxQueued ?? 128) || (options.maxQueued ?? 128) < 0) {
      throw new RangeError("maxQueued must be non-negative");
    }
  }

  async submit<T>(type: string, payload: unknown, timeoutMs = 120_000, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new Error("worker pool 已终止");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be positive");
    signal?.throwIfAborted();
    const queue = this.queues.get(type) ?? [];
    const slots = this.slots.get(type) ?? [];
    const immediate = slots.some(slot => !slot.retiring && !slot.task) || slots.length < this.options.maxWorkers();
    if (!immediate && queue.length >= (this.options.maxQueued ?? 128)) {
      throw Object.assign(new Error(`Worker[${type}] queue full`), { code: "QUEUE_FULL" });
    }
    return new Promise<T>((resolve, reject) => {
      const task: Task = {
        id: String(++this.sequence), type, payload, settled: false,
        resolve: result => resolve(result as T), reject,
        cleanup: () => { clearTimeout(task.timer); signal?.removeEventListener("abort", abort); },
      };
      const abort = () => this.cancel(task, Object.assign(new Error(`Worker[${type}] cancelled`), { code: "ABORT_ERR" }));
      // One end-to-end budget, including queue wait.
      task.timer = setTimeout(() => this.cancel(task, Object.assign(
        new Error(`Worker[${type}] 任务超时 (${timeoutMs}ms)`), { code: "TASK_TIMEOUT" },
      )), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      queue.push(task);
      this.queues.set(type, queue);
      this.drain(type);
    });
  }

  private settle(task: Task, error?: Error, result?: unknown): void {
    if (task.settled) return;
    task.settled = true;
    task.cleanup();
    if (error) task.reject(error); else task.resolve(result);
  }

  private cancel(task: Task, error: Error): void {
    if (task.settled) return;
    const queue = this.queues.get(task.type);
    const index = queue?.indexOf(task) ?? -1;
    if (index >= 0) queue!.splice(index, 1);
    this.settle(task, error);
    const slot = this.slots.get(task.type)?.find(candidate => candidate.task === task);
    if (slot) {
      // Never reuse a timed-out worker while its underlying work is still alive.
      this.retire(task.type, slot);
    } else this.drain(task.type);
  }

  private spawn(type: string): Slot {
    const slot: Slot = { worker: this.options.createWorker(type), retiring: false };
    const slots = this.slots.get(type) ?? [];
    slots.push(slot); this.slots.set(type, slots);
    slot.worker.on("message", message => {
      if (slot.retiring || !slot.task || slot.task.id !== message.id) return;
      const task = slot.task; slot.task = undefined;
      this.settle(task, message.ok ? undefined : new Error(message.error ?? "worker 执行失败"), message.result);
      this.drain(type);
    });
    slot.worker.on("error", error => {
      if (slot.task) this.settle(slot.task, error);
      this.retire(type, slot);
    });
    slot.worker.on("exit", code => {
      if (slot.task) this.settle(slot.task, new Error(`Worker[${type}] exited (${code})`));
      this.remove(type, slot);
      this.drain(type);
    });
    return slot;
  }

  private retire(type: string, slot: Slot): void {
    if (slot.retiring) return;
    slot.retiring = true;
    void slot.worker.terminate().then(() => {
      this.remove(type, slot); this.drain(type);
    }, () => {
      // A worker that failed termination remains quarantined until its exit event.
    });
  }

  private remove(type: string, slot: Slot): void {
    slot.retiring = true;
    const slots = this.slots.get(type);
    const index = slots?.indexOf(slot) ?? -1;
    if (index >= 0) slots!.splice(index, 1);
  }

  private drain(type: string): void {
    if (this.closed) return;
    const queue = this.queues.get(type);
    while (queue?.length) {
      const slots = this.slots.get(type) ?? [];
      let slot = slots.find(candidate => !candidate.retiring && !candidate.task);
      if (!slot) {
        if (slots.length >= Math.max(1, this.options.maxWorkers())) return;
        try { slot = this.spawn(type); }
        catch (error) {
          this.settle(queue.shift()!, error instanceof Error ? error : new Error(String(error)));
          continue;
        }
      }
      const task = queue.shift()!;
      slot.task = task;
      try { slot.worker.postMessage({ id: task.id, type, payload: task.payload }); }
      catch (error) {
        this.settle(task, error instanceof Error ? error : new Error(String(error)));
        this.retire(type, slot);
      }
    }
  }

  terminate(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closed = true;
    const error = new Error("worker pool 已终止");
    for (const queue of this.queues.values()) for (const task of queue) this.settle(task, error);
    this.queues.clear();
    const workers = [...this.slots.values()].flat();
    for (const slot of workers) {
      slot.retiring = true;
      if (slot.task) this.settle(slot.task, error);
    }
    this.shutdownPromise = Promise.allSettled(workers.map(slot => slot.worker.terminate())).then(() => { this.slots.clear(); });
    return this.shutdownPromise;
  }

  getStats(): Record<string, { busy: number; size: number; queued: number }> {
    const stats: Record<string, { busy: number; size: number; queued: number }> = {};
    for (const type of new Set([...this.slots.keys(), ...this.queues.keys()])) {
      const slots = this.slots.get(type) ?? [];
      stats[type] = { busy: slots.filter(slot => slot.task || slot.retiring).length, size: slots.length, queued: this.queues.get(type)?.length ?? 0 };
    }
    return stats;
  }
}
