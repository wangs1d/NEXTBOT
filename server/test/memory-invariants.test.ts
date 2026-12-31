/**
 * 记忆链路防串台不变量专项守护（2026-12-31）。
 *
 * 这些不变量在 2026-12-31 召回链路大修（幽灵候选治理 / 三无噪声压制 / 敏感双保险）
 * 中承担兜底职责，散落各处容易被后续改动静默打破，集中在此做墙。
 *
 * 不变量清单：
 *   I1  敏感字段（finance/health）不进常驻画像快照
 *   I2  敏感字段不进画像元问题概览（profile-introspection）
 *   I3  常驻块已注入的行，动态层不再重复注入（covered_by_resident）
 *   I4  无关问句不召回任何记忆（幽灵候选/三无压制）
 *   I5  only_when_asked 事实不经隐式召回进入动态层
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { collectProfileIntrospectionCandidates } from "../src/agent/profile-introspection.js";
import { unifiedRecall } from "../src/agent/unified-recall.js";
import { getResidentCoreProfileSnapshot } from "../src/agent/resident-profile.js";
import { createMemoryPrimaryService } from "../src/memory-primary/index.js";
import { semanticFingerprint } from "../src/services/memory-record-utils.js";
import type { AgentPromptMemoryContext } from "../src/external-model/types.js";

function cand(over: Partial<MemoryContextCandidate> & Pick<MemoryContextCandidate, "id" | "text">): MemoryContextCandidate {
  return {
    source: "fact",
    section: "state",
    relevance: 0.9,
    reason: "test",
    ...over,
  };
}

function newPrimary(): ReturnType<typeof createMemoryPrimaryService> {
  const dir = mkdtempSync(join(tmpdir(), "nb-mem-invariants-"));
  return createMemoryPrimaryService(join(dir, "memory.sqlite3"), { embed: async () => null });
}

const ACTOR = "invariants@test.local";
const META_Q = "你可以看看你对我的了解，说说你觉得我是个什么样的人。";

test("I1+I2 敏感字段不进常驻画像快照、也不进画像元问题概览", () => {
  const primary = newPrimary();
  primary.recordFact(ACTOR, { predicate: "姓名", value: "测试用户", manual: true, confidence: 0.95 });
  primary.recordFact(ACTOR, { predicate: "爱好", value: "喜欢周杰伦的歌曲", manual: true, confidence: 0.9 });
  primary.recordFact(ACTOR, { predicate: "持仓", value: "航天电子", manual: true, confidence: 0.9 });
  primary.recordFact(ACTOR, { predicate: "过敏", value: "花生", manual: true, confidence: 0.9 });

  const resident = getResidentCoreProfileSnapshot(primary, ACTOR, new Set());
  const residentBlock = resident.block ?? "";
  assert.match(residentBlock, /喜欢周杰伦/);
  assert.doesNotMatch(residentBlock, /航天电子|花生/);

  const intro = collectProfileIntrospectionCandidates(primary, ACTOR, META_Q);
  const introText = intro.map((c) => c.text).join("\n");
  assert.ok(intro.length > 0);
  assert.match(introText, /喜欢周杰伦/);
  assert.doesNotMatch(introText, /航天电子|花生/);
});

test("I3 常驻块已注入的行，动态层 covered_by_resident 去重", () => {
  const now = Date.parse("2026-12-31T10:00:00Z");
  const memory: AgentPromptMemoryContext = {};
  const c = cand({ id: "p1", text: "爱好：喜欢周杰伦的歌曲" });
  const pass1 = compileMemoryContext(memory, now, undefined, { candidates: [c] });
  const line = (pass1.memory.memoryCurrentState ?? "")
    .split("\n")
    .find((l) => l.startsWith("- ") && l.includes("爱好"));
  assert.ok(line, "应产出状态行");
  const fp = semanticFingerprint(line);
  const pass2 = compileMemoryContext(memory, now, undefined, {
    candidates: [c],
    residentFingerprints: new Set([fp]),
  });
  assert.doesNotMatch(pass2.memory.memoryCurrentState ?? "", /爱好/);
  assert.ok(pass2.trace.decisions.some((d) => d.reason === "covered_by_resident"), "trace 应记录 covered_by_resident");
});

test("I4 无关问句零召回（幽灵候选/三无压制）", async () => {
  const primary = newPrimary();
  primary.recordFact(ACTOR, { predicate: "称呼", value: "大哥", manual: true, confidence: 0.95 });
  primary.recordFact(ACTOR, { predicate: "爱好", value: "喜欢周杰伦的歌曲", manual: true, confidence: 0.9 });
  primary.recordFact(ACTOR, { predicate: "居住地", value: "贵州兴义", manual: true, confidence: 0.9 });
  const r = await unifiedRecall({
    actorId: ACTOR,
    query: "明天北京天气怎么样",
    scene: "prompt",
    deps: { primary, skipSemantic: true, gateway: null, persistence: null, recallIndex: null, windowText: "" },
  });
  assert.equal(r.candidates.length, 0);
  const intro = collectProfileIntrospectionCandidates(primary, ACTOR, "明天北京天气怎么样");
  assert.equal(intro.length, 0);
});

test("I5 only_when_asked 事实不经隐式召回进入动态层", async () => {
  const primary = newPrimary();
  primary.recordFact(ACTOR, {
    predicate: "薪资",
    value: "月薪两万",
    manual: true,
    confidence: 0.9,
    usagePolicy: "only_when_asked",
  });
  const r = await unifiedRecall({
    actorId: ACTOR,
    query: "聊聊我的情况吧",
    scene: "prompt",
    deps: { primary, skipSemantic: true, gateway: null, persistence: null, recallIndex: null, windowText: "" },
  });
  const injected = r.candidates.map((c) => c.text ?? "").join("\n");
  assert.doesNotMatch(injected, /月薪/);
});
