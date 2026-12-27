import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";

const FILE = join(tmpdir(), `agent-focus-${process.pid}-${Date.now()}.json`);
const SESSION = "u:test:focus";

test("近期原文只从显式检索读取，不在 STM Prompt 复制两份", () => {
  const svc = new ShortTermMemoryGatewayService(FILE);
  svc.reconcileTaskAfterTurn(SESSION, "研究奈飞股票", "已查到行情。");
  svc.reconcileTaskAfterTurn(SESSION, "看过了", "好，开始分析。");
  svc.reconcileTaskAfterTurn(SESSION, "看亚马逊股票", "开始分析亚马逊。");

  const prompt = svc.buildPromptContext(SESSION, "看亚马逊股票") ?? "";
  assert.doesNotMatch(prompt, /recent-context|episodic-context|研究奈飞股票/);
  assert.ok(svc.searchEpisodic(SESSION, "奈飞").some((turn) => turn.user.includes("奈飞")));
  assert.ok(svc.searchEpisodic(SESSION, "亚马逊").some((turn) => turn.user.includes("亚马逊")));
});

test("只有工作状态时保留工作状态，不伪造近期原文块", () => {
  const svc = new ShortTermMemoryGatewayService(FILE + ".empty");
  svc.reconcileTaskAfterTurn(SESSION, "看亚马逊股票", "开始分析亚马逊。");
  const prompt = svc.buildPromptContext(SESSION, "继续") ?? "";
  assert.doesNotMatch(prompt, /recent-context|episodic-context/);
});

test("没有任何会话状态时不注入空壳", () => {
  const svc = new ShortTermMemoryGatewayService(FILE + ".nothing");
  assert.equal(svc.buildPromptContext(SESSION, "推荐一个随机密码"), undefined);
});
