import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveMilestones } from "../src/services/memory-milestones.js";

test("deriveMilestones: 按时间升序命中 见面 / 逗笑 / 被夸", () => {
  const ms = deriveMilestones([
    { userText: "在吗", assistantText: "在的", createdAt: "2026-10-02T10:00:00.000Z" },
    { userText: "今天好累", createdAt: "2026-10-05T10:00:00.000Z" },
    { userText: "哈哈哈哈你太逗了", createdAt: "2026-10-14T10:00:00.000Z" },
    { userText: "不错不错，厉害", createdAt: "2026-10-20T10:00:00.000Z" },
    { userText: "晚安", createdAt: "2026-10-21T14:00:00.000Z" },
  ]);
  assert.deepEqual(
    ms.map((m) => [m.id, m.label, m.date]),
    [
      ["first_meet", "第一次见面", "2026-10-02T10:00:00.000Z"],
      ["first_laugh", "第一次逗笑他", "2026-10-14T10:00:00.000Z"],
      ["first_praise", "第一次被夸", "2026-10-20T10:00:00.000Z"],
      ["first_goodnight", "第一次说晚安", "2026-10-21T14:00:00.000Z"],
    ],
  );
  assert.equal(ms[0]!.quote, "在吗");
});

test("deriveMilestones: 长原话裁剪到 24 字、跳过空轮与敏感内容", () => {
  const long = "今天去医院检查出来是抑郁症，医生说要吃药".repeat(1);
  const ms = deriveMilestones([
    { userText: "   ", createdAt: "2026-10-01T00:00:00.000Z" },
    { userText: long, createdAt: "2026-10-02T00:00:00.000Z" },
    { userText: "这是一句很长很长很长很长很长很长很长很长的普通开场白", createdAt: "2026-10-03T00:00:00.000Z" },
  ]);
  assert.equal(ms.length, 1);
  assert.equal(ms[0]!.id, "first_meet");
  assert.equal(ms[0]!.date, "2026-10-03T00:00:00.000Z");
  assert.ok(ms[0]!.quote.endsWith("…"));
  assert.ok(ms[0]!.quote.length <= 25);
});

test("deriveMilestones: 无对话轮次时退回最早的长期记忆", () => {
  const ms = deriveMilestones([], {
    longTerm: [
      { text: "晚一点记下的", createdAt: "2026-12-02T00:00:00.000Z" },
      { text: "最早记住的事", createdAt: "2026-11-01T00:00:00.000Z" },
    ],
  });
  assert.equal(ms.length, 1);
  assert.equal(ms[0]!.id, "first_memory");
  assert.equal(ms[0]!.label, "第一次记住的事");
  assert.equal(ms[0]!.quote, "最早记住的事");
  assert.equal(ms[0]!.date, "2026-11-01T00:00:00.000Z");
});