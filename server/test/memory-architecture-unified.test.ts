import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMemoryPrimaryService, resetMemoryPrimaryServiceForTests } from "../src/memory-primary/index.js";
import {
  parseManualFactText,
  replaceManualFactsInPrimary,
  writeManualFactsToPrimary,
  forgetManualDerivedFromPrimary,
} from "../src/memory-primary/manual-sync.js";
import { extractDeterministicUserFacts } from "../src/agentic-memory/deterministic-facts.js";
import { classifySourceChannelRole } from "../src/services/memory-source-role.js";
import { recallResultToPromptCandidates } from "../src/agent/primary-memory-candidates.js";
import { getMemoryRecallKernel } from "../src/memory-primary/recall-kernel.js";
import { NarrativeMemoryFacade } from "../src/services/narrative-memory-port.js";

test("LLM 判 reject 的用户问题：l0Only 只落带 TTL 的原始 L0，不进 L1/L2 长期事实", async () => {
  const { primary, cleanup } = freshService("l0only");
  try {
    const actor = "u-l0only-real";
    const facade = new NarrativeMemoryFacade(primary);
    const question = "你觉得我适合去北京工作吗？";
    const out = await facade.writeDecided(actor, question, "chat:turn_archive", {
      context: "main",
      highSignal: false,
      sourceRole: "user",
      l0Only: true,
      evidenceSources: [{ id: "q1", text: question, sourceRef: "chat:turn_archive", role: "user" }],
    }, {
      decision: "reject", memories: [], corrections: [], understandings: [], facts: [], forget: [], referents: [], importance: 0.2,
    });
    assert.equal(out.persisted, true);
    const rows = primary.store.db.prepare("SELECT text, expires_at FROM memory_source_events WHERE actor_id=?").all(actor) as Array<{ text: string; expires_at: string | null }>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.text, question);
    assert.ok(rows[0]!.expires_at, "低信号/被拒问题 L0 必须带 TTL");
    assert.equal(primary.listFacts(actor, { status: "active" }).length, 0);
    assert.equal(primary.listEpisodes(actor).length, 0);
  } finally {
    cleanup();
  }
});

function freshService(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `mem-arch-${tag}-`));
  const primary = createMemoryPrimaryService(join(dir, "primary.db"));
  return { dir, primary, cleanup: () => { primary.store.close(); resetMemoryPrimaryServiceForTests(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } };
}

test("来源角色分类：未知 chat 子通道不再兜底成 user，assistant/tool 永不进 L1", () => {
  assert.equal(classifySourceChannelRole("chat:turn_archive"), "user");
  assert.equal(classifySourceChannelRole("chat:assistant"), "assistant");
  assert.equal(classifySourceChannelRole("chat:tool_result"), "tool");
  assert.equal(classifySourceChannelRole("chat:unknown_sidechannel"), "unknown");
});

test("确定性自述补充：正向三句抽取精确，否定/第三人称分句/问句零误抽", () => {
  assert.deepEqual(extractDeterministicUserFacts("上个月把工作地点换到了深圳南山，通勤挺方便的"), [{ field: "工作地点", value: "深圳南山" }]);
  assert.deepEqual(extractDeterministicUserFacts("我养了一只柯基叫豆包，特别黏人"), [{ field: "宠物", value: "豆包" }]);
  const hobby = extractDeterministicUserFacts("我周末喜欢爬山，风吹着很舒服");
  assert.equal(hobby.some((d) => d.field === "喜欢" && d.value === "爬山"), true);
  assert.deepEqual(extractDeterministicUserFacts("我不喜欢吃香菜，他养了一只猫叫咪咪"), []);
  assert.deepEqual(extractDeterministicUserFacts("你推荐我去哪爬山？"), []);
});

test("多候选拼接换行不再导致 quote 定位失败：L1 证据 quote 为原文逐字子串", () => {
  const { primary, cleanup } = freshService("newline");
  try {
    const actor = "u-newline";
    const e1 = primary.recordEvent(actor, { speakerRole: "user", text: "我养了一只柯基叫豆包", channel: "chat:turn_archive" });
    const e2 = primary.recordEvent(actor, { speakerRole: "user", text: "我周末喜欢爬山", channel: "chat:turn_archive" });
    const r1 = primary.recordFact(actor, {
      predicate: "宠物", value: "豆包", manual: false, sourceEventId: e1.id,
      evidence: { quote: "用户原话：“我养了一只柯基叫豆包”\n用户原话：“我周末喜欢爬山”", eventId: e1.id, sourceRole: "user", observedAt: e1.eventTime },
    });
    // 包装 quote 定位不到原句 → 拒绝伪造包装 quote；逐字原句 quote 必成功
    assert.equal(r1.ok, false);
    const r2 = primary.recordFact(actor, {
      predicate: "宠物", value: "豆包", sourceEventId: e1.id,
      evidence: { quote: "我养了一只柯基叫豆包", eventId: e1.id, sourceRole: "user", observedAt: e1.eventTime },
    });
    const r3 = primary.recordFact(actor, {
      predicate: "喜欢", value: "爬山", sourceEventId: e2.id,
      evidence: { quote: "我周末喜欢爬山", eventId: e2.id, sourceRole: "user", observedAt: e2.eventTime },
    });
    assert.equal(r2.ok && r3.ok, true);
    for (const r of [r2, r3]) {
      assert.equal(r.ok, true);
      if (!r.ok) continue;
      const evs = primary.getEvidence(actor, r.fact.id);
      assert.ok(evs.length >= 1);
      const evL0 = primary.store.getEvent(actor, evs[0]!.eventId);
      assert.ok(evL0 && evL0.text.includes(evs[0]!.quote), "证据 quote 必须逐字包含于所挂 L0 原文");
      assert.equal(evs[0]!.sourceRole, "user");
    }
  } finally {
    cleanup();
  }
});

test("手动编辑原子替换：同值编辑不误立墓碑，换值成功，失败保留旧事实", () => {
  const { primary, cleanup } = freshService("atomic");
  try {
    const actor = "u-atomic";
    const w1 = writeManualFactsToPrimary(primary, actor, "鞋码：42");
    assert.equal(w1.written, 1);
    // 同值重写（先写新后撤旧）不应被旧值墓碑拦截
    const same = replaceManualFactsInPrimary(primary, actor, "鞋码：42", "鞋码：42");
    assert.equal(same.ok, true);
    assert.equal(primary.listFacts(actor, { status: "active" }).filter((f) => f.predicate === "鞋码" && f.value === "42").length, 1);
    // 换值
    const rep = replaceManualFactsInPrimary(primary, actor, "鞋码：42", "鞋码：43");
    assert.equal(rep.ok, true);
    const activeShoes = primary.listFacts(actor, { status: "active" }).filter((f) => f.predicate === "鞋码");
    assert.deepEqual(activeShoes.map((f) => f.value), ["43"]);
    // 新值被墓碑拦且 manual clearTombstone 未生效场景模拟：空文本直接不写、不动旧事实
    const empty = replaceManualFactsInPrimary(primary, actor, "鞋码：43", "   ");
    assert.equal(empty.ok, false);
    assert.deepEqual(primary.listFacts(actor, { status: "active" }).filter((f) => f.predicate === "鞋码").map((f) => f.value), ["43"]);
  } finally {
    cleanup();
  }
});

test("否定极性：「不喜欢香菜」存为负向而非正向，显式删除后重学符合墓碑规则", () => {
  const drafts = parseManualFactText("我不喜欢香菜");
  assert.equal(drafts.some((d) => d.polarity === "negative" && d.value.includes("香菜")), true);
  const { primary, cleanup } = freshService("tomb");
  try {
    const actor = "u-tomb";
    writeManualFactsToPrimary(primary, actor, "不喜欢：香菜");
    const neg = primary.listFacts(actor, { status: "active" }).find((f) => f.predicate === "喜欢" && f.polarity === "negative");
    assert.ok(neg);
    primary.forget(actor, { predicate: "喜欢", reason: "user_forget" });
    // 非 manual 无新证据不得重学（防静默回弹）
    const blocked = primary.recordFact(actor, { predicate: "喜欢", value: "爬山", sourceEventId: undefined });
    assert.equal(blocked.ok, false);
    // manual clearTombstone 显式用户操作允许重学
    const rel = writeManualFactsToPrimary(primary, actor, "喜欢：爬山");
    assert.equal(rel.written, 1);
  } finally {
    cleanup();
  }
});

test("Prompt typed 候选来自主库统一召回内核：仅主库事实可被显式查询命中", async () => {
  const { primary, cleanup } = freshService("prompt-cand");
  try {
    const actor = "u-cand";
    primary.recordEvent(actor, { speakerRole: "user", text: "我的备用机叫雪球", messageKind: "manual", channel: "manual" });
    writeManualFactsToPrimary(primary, actor, "备用机：雪球");
    const res = recallResultToPromptCandidates(primary, actor, await getMemoryRecallKernel(primary).recall({ actorId: actor, query: "我的备用机叫什么", scene: "prompt", limit: 10 }));
    assert.equal(res.some((c) => c.text.includes("雪球") && c.kind === "memory_primary"), true);
    const other = recallResultToPromptCandidates(primary, actor + "-other", await getMemoryRecallKernel(primary).recall({ actorId: actor + "-other", query: "我的备用机叫什么", scene: "prompt", limit: 10 }));
    assert.equal(other.length, 0);
  } finally {
    cleanup();
  }
});
