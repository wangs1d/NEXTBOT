import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";

const FILE = join(tmpdir(), `agent-episodic-${process.pid}-${Date.now()}.json`);
const SESSION = "u:test:episodic";

function build() {
  const svc = new ShortTermMemoryGatewayService(FILE);
  svc.reconcileTaskAfterTurn(SESSION, "麻六记是谁家开的？", "麻六记由汪小菲创立。");
  return svc;
}

test("近期原文不在 STM 二次注入，但可按当前 query 显式检索", () => {
  const svc = build();
  svc.reconcileTaskAfterTurn(SESSION, "那公司名叫什么来着？", "叫麻六记。");

  const prompt = svc.buildPromptContext(SESSION, "那家店谁来着？") ?? "";
  assert.doesNotMatch(prompt, /episodic-context|recent-context|麻六记/);
  const hits = svc.searchEpisodic(SESSION, "那家店谁来着？");
  assert.ok(hits.some((turn) => turn.user.includes("麻六记")));
  assert.ok(hits.some((turn) => turn.assistant.includes("汪小菲")));
});

test("带聚焦总结的情景原文仅用于显式回查", () => {
  const svc = new ShortTermMemoryGatewayService(FILE + ".summary");
  svc.reconcileTaskAfterTurn(SESSION, "帮我回复他：晚点到", "已回复对方你会晚点到。");
  svc.reconcileTaskAfterTurn(SESSION, "我刚才让你回什么了？", "你让对方知道你会晚点到。");

  const prompt = svc.buildPromptContext(SESSION, "我刚才让你回什么了？") ?? "";
  assert.doesNotMatch(prompt, /episodic-context|recent-context|晚点到/);
  assert.ok(svc.searchEpisodic(SESSION, "回复什么").some((turn) => turn.assistant.includes("晚点到")));
});

test("完全无关的新话题不自动带旧情景", () => {
  const svc = build();
  const prompt = svc.buildPromptContext(SESSION, "推荐一个随机密码") ?? "";
  assert.doesNotMatch(prompt, /episodic-context|recent-context|麻六记/);
  assert.equal(svc.searchEpisodic(SESSION, "推荐一个随机密码").length, 0);
});

test("无关输入既不自动带旧情景，也不带旧任务", () => {
  const svc = build();
  svc.reconcileTaskAfterTurn("u:test:task", "帮我订明天去北京的机票", "好的，几点的航班？");
  const prompt = svc.buildPromptContext("u:test:task", "你是谁") ?? "";
  assert.doesNotMatch(prompt, /episodic-context|recent-context|current-focus|北京/);
});
