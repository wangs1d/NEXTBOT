import test from "node:test";
import assert from "node:assert/strict";

import { groundUnifiedExtraction } from "../src/agentic-memory/claim-grounding.js";
import type { UnifiedExtraction } from "../src/agentic-memory/unified-extractor.js";

test("fandom 理解优先：同一句「我老婆是刘浩存」不得再落成 配偶/老婆 字段事实", () => {
  const extraction: UnifiedExtraction = {
    decision: "remember",
    memories: [],
    facts: [
      { field: "老婆", value: "刘浩存", temporal: "current", confidence: 0.9, evidenceQuote: "我老婆是刘浩存" },
    ],
    understandings: [
      {
        topic: "老婆",
        note: "用户称明星刘浩存是自己的老婆，属粉丝式调侃，并非真实配偶关系",
        kind: "fandom",
        confidence: 0.9,
        evidenceQuote: "我老婆是刘浩存",
      },
    ],
    corrections: [],
    forget: [],
    referents: [],
  };
  const result = groundUnifiedExtraction(extraction, "我老婆是刘浩存");
  assert.equal(result.facts.length, 0, "fandom 表达不得同时产出字面字段事实");
  assert.ok(result.understandings.some((u) => u.kind === "fandom"), "应保留 fandom 理解（可附带待确认条目）");
});

test("literal 理解不受影响：真实字面陈述仍可落成字段事实", () => {
  const extraction: UnifiedExtraction = {
    decision: "remember",
    memories: [],
    facts: [
      { field: "居住地", value: "兴义", temporal: "current", confidence: 0.9, evidenceQuote: "我住在兴义" },
    ],
    understandings: [
      { topic: "居住地", note: "用户住在兴义", kind: "literal", confidence: 0.9, evidenceQuote: "我住在兴义" },
    ],
    corrections: [],
    forget: [],
    referents: [],
  };
  const result = groundUnifiedExtraction(extraction, "我住在兴义");
  assert.equal(result.facts.length, 1);
  assert.equal(result.facts[0]?.field, "居住地");
});
