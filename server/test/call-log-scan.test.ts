import assert from "node:assert/strict";
import test from "node:test";

import {
  MISSED_CALL_SCAN_WINDOW_MS,
  missedCallScanSignals,
} from "../src/services/phone-data-service.js";
import type { Signal } from "../src/proactivity/sensors/types.js";

function callRecord(overrides: {
  at: number;
  type: string;
  number?: string;
  name?: string;
  id?: string;
}): Signal {
  const number = overrides.number ?? "13800000000";
  return {
    stream: "call_log",
    actorId: "u@example.com",
    at: overrides.at,
    salience: "low",
    fingerprint: `call_log:fingerprint:${overrides.id ?? overrides.at}`,
    payload: {
      recordType: "record",
      id: overrides.id ?? String(overrides.at),
      number,
      name: overrides.name ?? "",
      type: overrides.type,
      durationSec: overrides.type === "missed" ? 0 : 30,
      dateMs: overrides.at,
    },
  };
}

test("未接来电扫描：首次全量同步只入库不扫描", () => {
  const now = 1_800_000_000_000;
  const out = missedCallScanSignals(
    "u@example.com",
    "call_log",
    [callRecord({ at: now - 60_000, type: "missed" })],
    { incremental: false, now },
  );
  assert.deepEqual(out, []);
});

test("未接来电扫描：只扫增量里的未接，已接/呼出/超窗口都跳过", () => {
  const now = 1_800_000_000_000;
  const out = missedCallScanSignals(
    "u@example.com",
    "call_log",
    [
      callRecord({ at: now - 2 * 60_000, type: "missed", name: "李雷", number: "13900000000" }),
      callRecord({ at: now - 60_000, type: "incoming", number: "13700000000" }),
      callRecord({ at: now - 30_000, type: "outgoing", number: "13600000000" }),
      callRecord({ at: now - 3 * 60_000, type: "3", number: "13500000000" }),
      callRecord({
        at: now - MISSED_CALL_SCAN_WINDOW_MS - 1,
        type: "missed",
        number: "13400000000",
      }),
    ],
    { incremental: true, now },
  );
  assert.equal(out.length, 2);
  assert.equal(out[0].delta, "未接来电：李雷（13900000000）");
  assert.equal(out[1].delta, "未接来电：13500000000", "数值 3 也是 Android 未接类型");
  assert.ok(out.every((s) => s.salience === "high"));
});
