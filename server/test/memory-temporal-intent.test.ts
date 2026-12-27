/**
 * 时间词解析（纯结构日期解析）：绝对/相对/区间/开放过去都转成可比区间。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { extractTemporalIntent } from "../src/agent/memory-temporal-intent.js";

const NOW = new Date(2026, 9, 19, 12, 0, 0); // 2026-10-19

test("时间词解析：绝对/相对/区间/开放过去", () => {
  const m = extractTemporalIntent("2024年6月我住哪", NOW);
  assert.equal(m?.kind, "month");
  assert.equal(m?.from, "2024-06-01");
  assert.equal(m?.to, "2024-06-30");
  assert.equal(extractTemporalIntent("2021-2023 那几年", NOW)?.from, "2021-01-01");
  assert.equal(extractTemporalIntent("2021-2023 那几年", NOW)?.to, "2023-12-31");
  assert.equal(extractTemporalIntent("去年我在哪", NOW)?.from, "2025-01-01");
  assert.equal(extractTemporalIntent("上个月的事", NOW)?.from, "2026-09-01");
  assert.equal(extractTemporalIntent("上个月的事", NOW)?.to, "2026-09-30");
  assert.equal(extractTemporalIntent("前几天说过", NOW)?.kind, "recent");
  const open = extractTemporalIntent("我以前住哪", NOW);
  assert.equal(open?.kind, "past_open");
  assert.equal(open?.from, null);
  // 没有时间词 → 不介入
  assert.equal(extractTemporalIntent("我住在哪", NOW), null);
});

test("区间外的说法不误判：'今年' 就是今年", () => {
  const y = extractTemporalIntent("今年换的工作", NOW);
  assert.equal(y?.from, "2026-01-01");
  assert.equal(y?.to, "2026-12-31");
});

