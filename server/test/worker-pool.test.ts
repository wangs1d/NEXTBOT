import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { WorkerPool, type PoolWorker } from "../src/runtime/worker-pool.js";

class FakeWorker extends EventEmitter {
  sent: Array<{ id: string }> = [];
  terminated = false;
  postMessage(message: unknown) { this.sent.push(message as { id: string }); }
  async terminate() { this.terminated = true; return 0; }
  finish(result = "ok") { this.emit("message", { id: this.sent.at(-1)!.id, ok: true, result }); }
}
function setup(maxQueued = 2) {
  const workers: FakeWorker[] = [];
  const pool = new WorkerPool({ maxWorkers: () => 1, maxQueued,
    createWorker: () => { const worker = new FakeWorker(); workers.push(worker); return worker as PoolWorker; },
  });
  return { pool, workers };
}

test("running timeout retires worker and drains queued work without another submit", async () => {
  const {pool, workers} = setup();
  const first = pool.submit("image.generate", {}, 10);
  const second = pool.submit("image.generate", {}, 1000);
  await assert.rejects(first, { code: "TASK_TIMEOUT" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers[0].terminated, true);
  assert.equal(workers.length, 2);
  workers[0].finish("late");
  workers[1].finish();
  assert.equal(await second, "ok");
  await pool.terminate();
});

test("queue wait shares deadline and overflow rejects immediately", async () => {
  const {pool} = setup(1);
  const first = pool.submit("image.generate", {}, 1000);
  const firstRejected = assert.rejects(first, /已终止/);
  const queued = pool.submit("image.generate", {}, 5);
  await assert.rejects(pool.submit("image.generate", {}), { code: "QUEUE_FULL" });
  await assert.rejects(queued, { code: "TASK_TIMEOUT" });
  assert.equal(pool.getStats()["image.generate"].queued, 0);
  await pool.terminate(); await firstRejected;
});

test("crash restarts for queued work; shutdown rejects all tasks and future submissions", async () => {
  const {pool, workers} = setup();
  const first = pool.submit("image.generate", {});
  const failed = assert.rejects(first, /crash/);
  const queued = pool.submit("image.generate", {});
  const stopped = assert.rejects(queued, /已终止/);
  workers[0].emit("error", new Error("crash"));
  await failed; await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers.length, 2);
  await pool.terminate(); await stopped;
  await assert.rejects(pool.submit("image.generate", {}), /已终止/);
});

test("queued abort is removed and in-flight abort quarantines worker", async () => {
  const {pool, workers} = setup();
  const runningAbort = new AbortController(); const queuedAbort = new AbortController();
  const running = pool.submit("image.generate", {}, 1000, runningAbort.signal);
  const queued = pool.submit("image.generate", {}, 1000, queuedAbort.signal);
  queuedAbort.abort(); await assert.rejects(queued, {code:"ABORT_ERR"});
  runningAbort.abort(); await assert.rejects(running, {code:"ABORT_ERR"});
  assert.equal(workers[0].terminated, true);
  await pool.terminate();
});
