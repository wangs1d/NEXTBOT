/**
 * kernel/json-store —— 小型 JSON 持久化的唯一入口。
 *
 * 立项依据（2026-12-07 架构收敛审计）：收敛前 JSON 落盘有三套并存——
 *   · storage/atomic-json.ts（异步，tmp+rename+pre-image+重试，唯一完整实现）→ 仅 19 处使用
 *   · proactivity/persist-file.ts 与 recommendation/json-file.ts（同步副本，两份逐行重复）
 *   · 47 个文件裸 writeFileSync（无原子性，掉电即截断）
 *
 * 落盘不是风格问题：直接 writeFile 覆盖存在损坏窗口，进程中途崩溃会留下截断 JSON。
 * 承诺、提醒、Memory 这类"命根子"数据不允许这个风险，因此统一走 tmp+rename。
 *
 * 使用指引：
 *   · 同步调用点 → readJson / writeJson / writeJsonStrict
 *   · 异步或大批量 → writeJsonAtomic（storage/atomic-json.ts，同一套策略的异步版）
 *   · **业务层禁止直接 import node:fs 写文件**（ESLint 红线）
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

function busyWait(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* 同步 API 无法 await，用短自旋吸收 Windows EPERM 瞬态占用 */
  }
}

/**
 * 读 JSON；文件不存在或解析失败返回 fallback（调用方给默认值，不抛）。
 * 这是绝大多数状态文件的期望语义：读不到就用默认态，不能让启动链崩。
 */
export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * 原子写 JSON（尽力而为）：先 tmp+rename，失败再退化为直接覆盖，最终失败静默。
 *
 * 与历史 persist-file 语义逐字对齐——保留"退化直写"这一步是刻意的：首选路径
 * 永远是原子的，退化路径只在 rename 反复失败（被杀毒/并发句柄占用）时兜底，
 * 语义上仍优于"干脆不写"。需要硬保证请用 writeJsonStrict。
 */
export function writeJson(path: string, value: unknown): void {
  try {
    writeAtomicSync(path, value);
  } catch {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(value));
    } catch {
      /* 磁盘不可写时静默：与历史语义一致，调用方以内存态继续 */
    }
  }
}

/**
 * 原子写 JSON（严格）：失败必须抛出。
 * 用于"已经向用户/上游确认成功"的持久化——丢写不能被静默吞掉。
 */
export function writeJsonStrict(path: string, value: unknown): void {
  writeAtomicSync(path, value);
}

function writeAtomicSync(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const payload = JSON.stringify(value);
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, payload, "utf8");
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
      busyWait(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}
