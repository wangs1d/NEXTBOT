/**
 * kernel/async —— 异步原语的唯一实现。
 *
 * 收敛前 `function sleep(ms)` 在 services/ 与 proactivity/ 下散落 5 份逐字相同的
 * 副本。看似无害，但 sleep 的定时器语义（是否 unref）直接决定「等待是唯一挂起
 * 工作时进程/用例会不会提前收摊」——多份副本意味着这个决定被复制了 5 次，
 * 改一处改不动其余。统一在此，语义写死并注释清楚。
 */

/**
 * 等待 ms 毫秒。
 *
 * **不调用 timer.unref()**：本定时器永远被 await 持有，必须撑住事件循环直到兑现。
 * 若 unref，在「sleep 是唯一挂起工作」的场景下事件循环会提前排空，await 永远悬空
 * （Node 22 测试环境可确定性复现：进程收摊、用例被取消）。
 */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}
