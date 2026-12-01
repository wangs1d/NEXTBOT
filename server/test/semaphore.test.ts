import assert from "node:assert/strict";
import test from "node:test";
import { Semaphore } from "../src/runtime/semaphore.js";

test("upscale grants one permit per waiter; all releases restore zero", async () => {
  const gate = new Semaphore(1);
  const a = await gate.acquire();
  const b = gate.acquire();
  gate.updateMax(2);
  const releaseB = await b;
  assert.equal(gate.activeCount, 2);
  a(); releaseB(); releaseB();
  assert.equal(gate.activeCount, 0);
});

test("downscale drains in-flight work before waking FIFO waiters", async () => {
  const gate = new Semaphore(2);
  const a = await gate.acquire(); const b = await gate.acquire();
  let acquired = false;
  const next = gate.acquire().then(release => { acquired = true; return release; });
  gate.updateMax(1); a();
  await Promise.resolve();
  assert.equal(acquired, false);
  assert.equal(gate.activeCount, 1);
  b(); (await next)();
  assert.equal(gate.activeCount, 0);
});

test("bounded queue supports cancellation and expiry without leaking permits", async () => {
  const gate = new Semaphore(1, "test", 1);
  const release = await gate.acquire();
  const controller = new AbortController();
  const aborted = gate.acquire(0, controller.signal);
  await assert.rejects(gate.acquire(), { code: "QUEUE_FULL" });
  controller.abort();
  await assert.rejects(aborted, { code: "ABORT_ERR" });
  await assert.rejects(gate.acquire(5), { code: "QUEUE_TIMEOUT" });
  assert.equal(gate.queuedCount, 0);
  release();
  await assert.rejects(gate.withLimit(async () => { throw new Error("boom"); }), /boom/);
  assert.equal(gate.activeCount, 0);
});

test("invalid limits reject and repeated resize cycles do not leak", async () => {
  assert.throws(() => new Semaphore(0), RangeError);
  const gate = new Semaphore(1);
  assert.throws(() => gate.updateMax(NaN), RangeError);
  for (let i = 0; i < 100; i++) {
    gate.updateMax(1);
    const a = await gate.acquire(); const b = gate.acquire();
    gate.updateMax(2);
    const releaseB = await b;
    a(); releaseB();
    assert.equal(gate.activeCount, 0);
  }
});
