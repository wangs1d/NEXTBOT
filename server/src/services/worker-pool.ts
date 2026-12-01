/** Application adapter: lifecycle policy lives in runtime/worker-pool. */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { getDataDir } from "../config/data-dir.js";
import { WorkerPool } from "../runtime/worker-pool.js";

export type WorkerTaskType = "image.generate";
export interface WorkerTaskRequest { id: string; type: WorkerTaskType; payload: unknown }
export interface WorkerTaskResponse { id: string; ok: boolean; result?: unknown; error?: string }

function positiveEnv(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const workerRoot = dirname(fileURLToPath(import.meta.url));
export const workerPool = new WorkerPool({
  maxWorkers: () => Math.min(positiveEnv("WORKER_POOL_SIZE_IMAGE", 2), 8),
  maxQueued: positiveEnv("WORKER_POOL_MAX_QUEUED", 128),
  createWorker(type) {
    if (type !== "image.generate") throw new Error("Unsupported worker task: " + type);
    return new Worker(join(workerRoot, "workers", "image-worker.mjs"), {
      workerData: { type, dataDir: getDataDir() },
    });
  },
});
