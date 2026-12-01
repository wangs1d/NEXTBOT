import assert from "node:assert/strict";
import test from "node:test";
import { classifyToolOutcome, summarizeTurnTraces } from "../src/external-model/turn-trace.js";
import { TimingWindow } from "../src/runtime/performance-metrics.js";

test("explicit failures near deadline are not falsely counted as timeouts", () => {
  assert.equal(classifyToolOutcome(false,{errorCode:"VALIDATION_ERROR"}),"validation_error");
  assert.equal(classifyToolOutcome(false,{timeout:true}),"timeout");
  assert.equal(classifyToolOutcome(false,{code:"ABORT_ERR"}),"cancelled");
  const summary=summarizeTurnTraces([{ts:0,stage:"test",visibleTools:1,deferredActive:false,deferredCount:0,waves:1,finalTextChars:0,durationMs:100,
    toolCalls:[{name:"tool",ok:false,ms:100,budgetMs:100,timedOut:false,outcome:"execution_error"}]}]);
  assert.equal(summary.budgetKilledCalls,0);
});
test("timing windows stay bounded and ignore invalid samples",()=>{
  const window=new TimingWindow(100);
  for(let i=1;i<=1000;i++)window.record(i);
  window.record(NaN);window.record(-1);
  assert.deepEqual(window.snapshot(),{count:1000,window:100,p50:950,p95:995,p99:999});
});
