/**
 * 自适应兜底轮询（AdaptivePoll）—— 事件驱动为主、轮询只做兜底的统一节拍器。
 *
 * 主流口径（webhook / hook 为主 + 增量轮询兜底）：
 *   1. 事件唤醒（wake）：外部钩子（新增/修改关注项、页面重连、数据源信号）提示
 *      "可能有变化"时立即排一轮，并把退避归零——不等兜底间隔走完；
 *   2. 兜底节拍：baseIntervalMs 起步，连续空转（run 返回 false/0）指数退避，
 *      封顶 capMs（默认 max(base×2, 6h)）；有命中/变化立即回到 base；
 *   3. 无任务/停止后不占定时器；单轮不重入（运行中再次 wake 合并成"跑完立刻再来一轮"）。
 *
 * 新接入的后台信息源：**能 hook 就 hook**（SensorKernel feeder / 上游回调直接入板），
 * 只有上游确实没有推送能力时才用本类做兜底轮询，并尽量提供 probe/条件请求。
 */

export type AdaptivePollOptions = {
  /** 诊断名（日志/测试用） */
  name: string;
  /** 基础兜底间隔（ms） */
  baseIntervalMs: number;
  /** 退避封顶（ms）；缺省 max(base×2, 6h) */
  capMs?: number;
  /** 每轮抖动比例（0~1，默认 0.1），避免多实例同拍对齐 */
  jitterRatio?: number;
  /**
   * 执行一轮。返回值：true / 正数 = 本轮有命中/变化（退避归零）；
   * false / 0 / undefined = 空转（退避 +1）。
   */
  run: () => Promise<boolean | number | void | null | undefined> | boolean | number | void | null | undefined;
  /** 轮次异常兜底（可省略）；异常按空轮计入退避，不重锤故障对端 */
  onError?: (err: unknown) => void;
};

const DEFAULT_CAP_MS = 6 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 10;
const MAX_BACKOFF_EXP = 6;

export class AdaptivePoll {
  private readonly name: string;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly jitterRatio: number;
  private readonly run: AdaptivePollOptions["run"];
  private readonly onError?: (err: unknown) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private running = false;
  /** 运行中收到 wake：本轮结束后立刻再跑一轮 */
  private pendingWake = false;
  private streak = 0;
  private runs = 0;
  private wakeCount = 0;

  constructor(opts: AdaptivePollOptions) {
    this.name = opts.name;
    this.baseMs = Math.max(opts.baseIntervalMs, MIN_INTERVAL_MS);
    this.capMs = Math.max(opts.capMs ?? Math.max(this.baseMs * 2, DEFAULT_CAP_MS), this.baseMs);
    this.jitterRatio = opts.jitterRatio ?? 0.1;
    this.run = opts.run;
    this.onError = opts.onError;
  }

  /** 启动兜底节拍；immediate=true 时立刻跑首轮（如启动即应看见存量） */
  start(opts?: { immediate?: boolean }): void {
    if (this.started) return;
    this.started = true;
    this.schedule(opts?.immediate ? 0 : this.nextIntervalMs());
  }

  stop(): void {
    this.started = false;
    this.pendingWake = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * 事件唤醒：立即排一轮（运行中则合并为本轮结束后的补跑），退避归零。
   * 未 start 时 no-op（测试/未启用场景不会意外起定时器）。
   */
  wake(): void {
    if (!this.started) return;
    this.wakeCount += 1;
    this.streak = 0;
    if (this.running) {
      this.pendingWake = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.schedule(0);
  }

  /** 当前生效的兜底间隔（含退避，不含抖动；诊断/测试用） */
  currentIntervalMs(): number {
    return Math.min(this.baseMs * 2 ** Math.min(this.streak, MAX_BACKOFF_EXP), this.capMs);
  }

  stats(): { name: string; started: boolean; running: boolean; streak: number; runs: number; wakeCount: number } {
    return {
      name: this.name,
      started: this.started,
      running: this.running,
      streak: this.streak,
      runs: this.runs,
      wakeCount: this.wakeCount,
    };
  }

  private nextIntervalMs(): number {
    const base = this.currentIntervalMs();
    const jitter = this.jitterRatio > 0 ? Math.floor(Math.random() * base * this.jitterRatio) : 0;
    return base + jitter;
  }

  private schedule(delayMs: number): void {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.execute();
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  private async execute(): Promise<void> {
    if (!this.started || this.running) return;
    this.running = true;
    let active = false;
    try {
      const result = await this.run();
      active = typeof result === "number" ? result > 0 : Boolean(result);
      this.runs += 1;
    } catch (err) {
      this.onError?.(err);
    } finally {
      this.running = false;
      if (active) this.streak = 0;
      else this.streak += 1;
      if (this.started) {
        if (this.pendingWake) {
          this.pendingWake = false;
          this.streak = 0;
          this.schedule(0);
        } else {
          this.schedule(this.nextIntervalMs());
        }
      }
    }
  }
}