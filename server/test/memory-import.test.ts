import assert from "node:assert/strict";
import test from "node:test";

import {
  extractImportFacts,
  normalizeImportFact,
  sanitizeConfirmedFacts,
} from "../src/services/memory-import.js";

test("memory-import: Markdown 记忆快照 → 一条一句事实，跳过标题 / 重复 / 敏感", () => {
  const md = [
    "# 关于用户",
    "## 基本信息",
    "- 用户住在贵州兴义。",
    "- 用户是一名软件开发者。",
    "- 用户住在贵州兴义。",
    "",
    "## 偏好",
    "- **用户**偏好精简直接的回答。",
    "- 用户有高血压，长期吃药。",
    "- 用户偏好精简直接的回答",
    "",
    "## 关系",
    "- 用户的妻子喜欢万峰林。",
  ].join("\n");

  const out = extractImportFacts(md);
  assert.deepEqual(out.facts, [
    "用户住在贵州兴义。",
    "用户是一名软件开发者。",
    "用户偏好精简直接的回答。",
    "用户的妻子喜欢万峰林。",
  ]);
  assert.equal(out.skippedSensitive, 1);
  assert.ok(out.skippedInvalid >= 2);
});

test("memory-import: 没有列表项时退化为逐行事实", () => {
  const out = extractImportFacts("# 标题\n用户喜欢喝咖啡\n用户每天早上跑步");
  assert.deepEqual(out.facts, ["用户喜欢喝咖啡", "用户每天早上跑步"]);
});

test("memory-import: 归一化与确认列表清洗", () => {
  assert.equal(normalizeImportFact("1. 用户喜欢喝茶。"), "用户喜欢喝茶。");
  assert.equal(normalizeImportFact('- "用户喜欢喝茶。"'), "用户喜欢喝茶。");
  assert.deepEqual(sanitizeConfirmedFacts(["用户喜欢喝茶。", " 用户喜欢喝茶。 ", 42, "", "用户养了一只猫"]), [
    "用户喜欢喝茶。",
    "用户养了一只猫",
  ]);
});