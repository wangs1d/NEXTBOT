export type RuntimeModule = {
  name: string;
  start?: () => void | Promise<void>;
  stop: () => void | Promise<void>;
};

/** Explicit ownership. Start in dependency order; always stop in reverse order. */
export class RuntimeLifecycle {
  private readonly modules: RuntimeModule[] = [];
  private readonly active: RuntimeModule[] = [];
  private closing?: Promise<void>;
  private starting?: Promise<void>;
  private started = false;

  add(module: RuntimeModule): this {
    if (this.started || this.closing) throw new Error("Cannot register after lifecycle start/stop");
    if (this.modules.some(item => item.name === module.name)) throw new Error(`Duplicate module: ${module.name}`);
    this.modules.push(module);
    return this;
  }

  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error("Lifecycle is stopped"));
    if (this.starting) return this.starting;
    this.started = true;
    this.starting = (async () => {
      try {
        for (const module of this.modules) {
          // Include a partially started module in rollback.
          this.active.push(module);
          await module.start?.();
        }
      } catch (error) {
        try { await this.cleanup(this.active); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "Startup and rollback failed"); }
        throw error;
      }
    })();
    return this.starting;
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (this.starting) {
        // Do not release a resource while its asynchronous start still owns it.
        try { await this.starting; } catch { /* startup already rolled back */ }
      }
      await this.cleanup(this.started ? this.active : this.modules);
    })();
    return this.closing;
  }

  private async cleanup(modules: RuntimeModule[]): Promise<void> {
    const closing = [...modules].reverse();
    modules.length = 0;
    const errors: unknown[] = [];
    for (const module of closing) {
      try { await module.stop(); }
      catch (error) { errors.push(new Error(`Module ${module.name} shutdown failed`, {cause:error})); }
    }
    if (errors.length) throw new AggregateError(errors, "Runtime shutdown failures");
  }
}
