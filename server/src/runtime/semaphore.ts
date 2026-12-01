/** Dependency-free FIFO semaphore. Each granted waiter owns exactly one permit. */
export class Semaphore {
  private active = 0;
  private maxLimit: number;
  private readonly waiters: Array<{ grant: () => void; cleanup: () => void }> = [];

  constructor(max: number, private readonly label = "unnamed", private readonly maxQueued = 1024) {
    this.validateMax(max);
    if (!Number.isInteger(maxQueued) || maxQueued < 0) throw new RangeError("maxQueued must be non-negative");
    this.maxLimit = max;
  }

  get activeCount(): number { return this.active; }
  get queuedCount(): number { return this.waiters.length; }
  get max(): number { return this.maxLimit; }

  updateMax(max: number): void {
    this.validateMax(max);
    this.maxLimit = max;
    this.drain();
  }

  async acquire(timeoutMs = 0, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError("timeoutMs must be non-negative");
    signal?.throwIfAborted();
    if (this.active < this.maxLimit && this.waiters.length === 0) {
      this.active++;
      return this.releaser();
    }
    if (this.waiters.length >= this.maxQueued) {
      throw Object.assign(new Error(`Semaphore[${this.label}] queue full`), { code: "QUEUE_FULL" });
    }
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cancel = (error: Error) => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        waiter.cleanup();
        reject(error);
      };
      const abort = () => cancel(Object.assign(new Error(`Semaphore[${this.label}] cancelled`), { code: "ABORT_ERR" }));
      const waiter = {
        grant: () => { this.active++; resolve(this.releaser()); },
        cleanup: () => { if (timer) clearTimeout(timer); signal?.removeEventListener("abort", abort); },
      };
      this.waiters.push(waiter);
      if (timeoutMs > 0) timer = setTimeout(() => cancel(Object.assign(
        new Error(`Semaphore[${this.label}] queue timeout (${timeoutMs}ms)`), { code: "QUEUE_TIMEOUT" },
      )), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async withLimit<T>(fn: () => Promise<T>, timeoutMs = 0, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(timeoutMs, signal);
    try { signal?.throwIfAborted(); return await fn(); } finally { release(); }
  }

  private drain(): void {
    while (this.active < this.maxLimit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.cleanup();
      waiter.grant();
    }
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.drain();
    };
  }

  private validateMax(max: number): void {
    if (!Number.isInteger(max) || max < 1) throw new RangeError("Semaphore max must be a positive integer");
  }
}
