// Deterministic policy comparison; no live workers, models, APIs or production data.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const baseline = process.env.ENGINEERING_BASELINE ?? "3fc2e590fa950031e94195972e56a8ec01d4424e";
const original = path => execFileSync("git", ["show", `${baseline}:${path}`], { cwd, encoding: "utf8" });
const current = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const transpile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function exported(source, name) { const exports = {}; new Function("exports", transpile(source))(exports); return exports[name]; }

const oldSemaphoreSource = original("server/src/services/concurrency-limiter.ts").split("export class Semaphore")[1].split("// ============================================================")[0];
const OldSemaphore = exported(`export class Semaphore${oldSemaphoreSource}`, "Semaphore");
const NewSemaphore = exported(current("server/src/runtime/semaphore.ts"), "Semaphore");
async function permits(Semaphore) {
  const gate = new Semaphore(1);
  const first = await gate.acquire(); const queued = gate.acquire(1000);
  gate.updateMax(2); const second = await queued;
  const afterUpscale = gate.activeCount;
  first(); second();
  return { max: 2, afterUpscale, afterReleaseAll: gate.activeCount };
}
async function downscale(Semaphore) {
  const gate = new Semaphore(2);
  const first = await gate.acquire(), second = await gate.acquire();
  let third; const queued = gate.acquire(1000).then(release => { third = release; });
  gate.updateMax(1); first(); await Promise.resolve(); await Promise.resolve();
  const activeAfterOneRelease = gate.activeCount;
  second(); await queued; third();
  return { max: 1, activeAfterOneRelease, afterReleaseAll: gate.activeCount };
}

function fakeFactory() {
  const workers = [];
  class FakeWorker extends EventEmitter {
    sent = []; terminated = false;
    constructor() { super(); workers.push(this); }
    postMessage(message) { this.sent.push(message); }
    async terminate() { this.terminated = true; return 0; }
    finish() { this.emit("message", { id: this.sent.at(-1).id, ok: true, result: "ok" }); }
  }
  return { workers, FakeWorker };
}
const oldWorkerClass = "class WorkerPoolManager" + original("server/src/services/worker-pool.ts").split("class WorkerPoolManager")[1].split("// 全局单例")[0];
const NewWorkerPool = exported(current("server/src/runtime/worker-pool.ts"), "WorkerPool");
async function workerTimeout(optimized) {
  const { workers, FakeWorker } = fakeFactory();
  const pool = optimized ? new NewWorkerPool({createWorker: () => new FakeWorker(), maxWorkers: () => 1})
    : new (new Function("Worker", "randomUUID", "poolSizeFor", "getDataDir", "join", "__dirname", transpile(oldWorkerClass) + ";return WorkerPoolManager;")(FakeWorker, randomUUID, () => 1, () => "fixture", join, cwd))();
  const first = pool.submit("image.generate", {}, 10);
  let secondCompleted = false;
  const second = pool.submit("image.generate", {}, 1000).then(() => { secondCompleted = true; });
  second.catch(() => {});
  await first.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  // Late result from timed-out worker must not strand or settle the queued task.
  workers[0].finish();
  if (workers[1]) workers[1].finish();
  await new Promise(resolve => setImmediate(resolve));
  const result = { queuedTaskCompletedWithoutNewSubmit: secondCompleted,
    timedOutWorkerTerminated: workers[0].terminated, stats: pool.getStats()["image.generate"] };
  await pool.terminate();
  return result;
}
console.log(JSON.stringify({ baseline, environment: {node:process.version, platform:process.platform, arch:process.arch},
  semaphore: { before: await permits(OldSemaphore), after: await permits(NewSemaphore) },
  downscale: { before: await downscale(OldSemaphore), after: await downscale(NewSemaphore) },
  workerTimeout: { before: await workerTimeout(false), after: await workerTimeout(true) },
  note: "Policy/correctness fixtures, not a throughput or production latency benchmark. Flutter IO and rebuild comparisons run in their tests."
}, null, 2));
