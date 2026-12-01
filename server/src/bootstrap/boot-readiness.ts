/**
 * 启动就绪闸。
 *
 * 服务先 listen 再初始化运行状态：端口一开，/health 立刻可答（带 ready 标记），
 * 其余路由在初始化完成前立即返回 503 + Retry-After，不占用长等待连接。好处是「起没起来」与「初始化到哪一步」不再混在
 * 一个连接拒绝里——崩溃、卡死、慢初始化是三种可区分的现象。
 *
 * 只有显式调用 beginBoot() 的进程才启用闸；单测等未调用的入口长期放行。
 */

let pending = false;
let openGate: Promise<void> | null = null;
let waiters: Array<() => void> = [];
let startedAt: number | null = null;
let completedAt: number | null = null;
let stopping = false;
const stages = new Map<string, { status: "running" | "ready" | "failed"; durationMs: number }>();

export function beginBoot(): void {
  if (pending) return;
  pending = true;
  stopping = false;
  openGate = null;
  startedAt = Date.now();
  completedAt = null;
  stages.clear();
}

export function markBootDone(): void {
  pending = false;
  stopping = false;
  completedAt = Date.now();
  openGate = null;
  const list = waiters;
  waiters = [];
  for (const resolve of list) resolve();
}

export function isBootPending(): boolean {
  return pending;
}

export function markBootStopping(): void {
  pending = true;
  stopping = true;
}

export async function measureBootStage<T>(name: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  stages.set(name, { status: "running", durationMs: 0 });
  try {
    const result = await run();
    stages.set(name, { status: "ready", durationMs: Math.round(performance.now() - start) });
    return result;
  } catch (error) {
    stages.set(name, { status: "failed", durationMs: Math.round(performance.now() - start) });
    throw error;
  }
}

export function bootSnapshot() {
  return {
    ready: !pending,
    phase: stopping ? "stopping" : pending ? "starting" : "ready",
    elapsedMs: startedAt === null ? 0 : (completedAt ?? Date.now()) - startedAt,
    stages: Object.fromEntries(stages),
  };
}

/** 闸未启用时返回 null，调用方直接放行。 */
export function awaitBoot(): Promise<void> | null {
  if (!pending) return null;
  if (!openGate) {
    openGate = new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }
  return openGate;
}
