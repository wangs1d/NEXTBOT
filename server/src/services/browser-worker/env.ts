/**
 * Worker 开关。
 *
 * 默认开启：浏览器任务走 browser_task → Worker（执行与推理解耦）。
 * `BROWSER_WORKER=off` 回滚到旧形态（模型直接驱动 agent_browser 原子动作），
 * 用于线上出问题时的时间旅行——回滚不涉及数据迁移。
 */
export function isBrowserWorkerEnabled(): boolean {
  const raw = process.env.BROWSER_WORKER?.trim().toLowerCase();
  if (!raw) return true;
  return !(raw === "0" || raw === "off" || raw === "false" || raw === "no");
}
