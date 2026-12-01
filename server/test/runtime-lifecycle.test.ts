import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeLifecycle } from "../src/runtime/lifecycle.js";

test("reverse shutdown attempts every module, even when one fails; stop is idempotent", async () => {
  const events: string[] = [];
  const lifecycle = new RuntimeLifecycle()
    .add({name:"storage", stop:()=>{events.push("storage");}})
    .add({name:"failed", stop:()=>{events.push("failed");throw new Error("boom");}})
    .add({name:"tasks", stop:()=>{events.push("tasks");}});
  await assert.rejects(lifecycle.stop(), AggregateError);
  await assert.rejects(lifecycle.stop(), AggregateError);
  assert.deepEqual(events, ["tasks","failed","storage"]);
});

test("startup failure rolls back all acquired resources in reverse dependency order", async () => {
  const events: string[] = [];
  const lifecycle = new RuntimeLifecycle()
    .add({name:"storage",start:()=>{events.push("start storage");},stop:()=>{events.push("stop storage");}})
    .add({name:"tasks",start:()=>{throw new Error("start failed");},stop:()=>{events.push("stop tasks");}});
  await assert.rejects(lifecycle.start(), /start failed/);
  assert.deepEqual(events,["start storage","stop tasks","stop storage"]);
  assert.throws(()=>lifecycle.add({name:"late",stop:()=>{}}));
});

test("concurrent start callers share completion; shutdown waits for acquisition", async () => {
  const events: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const lifecycle = new RuntimeLifecycle().add({name:"resource",
    start:async()=>{ await pending; events.push("started"); }, stop:()=>{ events.push("stopped"); },
  });
  const start = lifecycle.start();
  assert.equal(lifecycle.start(), start);
  const stop = lifecycle.stop();
  assert.deepEqual(events, []);
  finish(); await start; await stop;
  assert.deepEqual(events, ["started", "stopped"]);
});
