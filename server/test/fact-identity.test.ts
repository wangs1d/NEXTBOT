// 事实身份（2026-12-11）：去重锚在事实而不是日期桶。
import assert from "node:assert/strict";
import { test } from "node:test";

import { goalFactId, unreadFactId } from "../src/proactivity/fact-identity.js";

test("unreadFactId：同一会话同一封来信恒定，新来信是新事实", () => {
  const a = unreadFactId("u1", "conv:aliyun", 10_000);
  const b = unreadFactId("u1", "conv:aliyun", 10_000);
  const c = unreadFactId("u1", "conv:aliyun", 20_000);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(!a.includes("2026-12-11"), "身份里不能出现日期桶");
});

test("goalFactId：goalId + 结果版本构成身份", () => {
  assert.equal(goalFactId("u1", "g1", 100), goalFactId("u1", "g1", 100));
  assert.notEqual(goalFactId("u1", "g1", 100), goalFactId("u1", "g1", 200));
  assert.notEqual(goalFactId("u1", "g1", 100), goalFactId("u2", "g1", 100));
});
