// §3.10 频率与用户控制：三档预算、连续忽略降频、可解释文案、频率档读写
import test from "node:test";
import assert from "node:assert/strict";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { explainTiming } from "../src/proactivity/explain.js";
import { TouchpointPlanner } from "../src/proactivity/touchpoint-planner.js";
import { applyFrequencyTier, frequencyTierOf } from "../src/routes/http/user-preferences.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";

const NOON = new Date("2026-11-23T12:00:00+08:00").getTime();
const at = (min: number) => new Date(NOON + min * 60_000);

type Tier = "quiet" | "reserved" | "normal" | "chatty" | "clingy";
// 总预算调高：本文件测的是档位额度本身，不能被旧的 15 条总闸先挡住
const gov = (tier: Tier) =>
  new FrequencyGovernor({ ignoreEnv: true, dailyBudget: 10_000, tierOf: () => tier });

const socialOk = (g: FrequencyGovernor) =>
  g.canTrigger("u1", "greeting", "low", at(0), { awake: true, tier: "social" });

test("governor: 五档额度（安静 2 / 克制 5 / 标准 10 / 主动 18 / 黏人 ∞）", () => {
  assert.equal(gov("quiet").socialBudgetOf("u1"), 2);
  assert.equal(gov("reserved").socialBudgetOf("u1"), 5);
  assert.equal(gov("normal").socialBudgetOf("u1"), 10);
  assert.equal(gov("chatty").socialBudgetOf("u1"), 18);
  assert.equal(gov("clingy").socialBudgetOf("u1"), Number.POSITIVE_INFINITY);

  // 额度只是上限：事务提醒不受这一档限制
  const quiet = gov("quiet");
  assert.equal(socialOk(quiet).allowed, true);
  const must = quiet.canTrigger("u1", "schedule_reminder", "high", at(0), { tier: "must" });
  assert.equal(must.allowed, true);
});

test("governor: 每日总量按档位分配，用户提醒豁免，黏人无上限", () => {
  assert.equal(gov("quiet").agentBudgetOf("u1"), 2);
  assert.equal(gov("reserved").agentBudgetOf("u1"), 5);
  assert.equal(gov("normal").agentBudgetOf("u1"), 10);
  assert.equal(gov("chatty").agentBudgetOf("u1"), 18);
  assert.equal(gov("clingy").agentBudgetOf("u1"), Number.POSITIVE_INFINITY);

  const normal = gov("normal");
  for (let i = 0; i < 10; i++) {
    const t = at(i * 30);
    assert.equal(normal.canDeliverAgentMessage("u1", "medium", { now: t }).allowed, true);
    normal.recordAgentMessage("u1", t);
  }
  const blocked = normal.canDeliverAgentMessage("u1", "low", { now: at(10 * 30) });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason, /agent_daily_cap\(10\/10/);

  // 用户自己设的提醒/闹钟不吃这个额度
  const essential = normal.canDeliverAgentMessage("u1", "high", { essential: true, now: at(10 * 30) });
  assert.equal(essential.allowed, true);

  // 黏人不设上限
  const clingy = gov("clingy");
  for (let i = 0; i < 200; i++) clingy.recordAgentMessage("u1", at(i * 10));
  assert.equal(clingy.canDeliverAgentMessage("u1", "low", { now: at(200 * 10) }).allowed, true);

  // 跨天重置
  assert.equal(normal.agentCountOf("u1", at(24 * 60 + 1)), 0);
});

test("governor: 合并窗口按档位（120 / 60 / 30 / 15 / 10 分钟），同时充当最小间隔", () => {
  assert.equal(gov("quiet").mergeWindowMsOf("u1"), 120 * 60_000);
  assert.equal(gov("reserved").mergeWindowMsOf("u1"), 60 * 60_000);
  assert.equal(gov("normal").mergeWindowMsOf("u1"), 30 * 60_000);
  assert.equal(gov("chatty").mergeWindowMsOf("u1"), 15 * 60_000);
  assert.equal(gov("clingy").mergeWindowMsOf("u1"), 10 * 60_000);

  // 最小间隔闸：说了一条之后，窗口内不能再开口；窗口一过立刻恢复
  const g = gov("normal");
  assert.equal(g.agentGapRemainingMs("u1", at(0)), 0, "还没说过 → 不拦");
  g.recordAgentMessage("u1", at(0));
  assert.equal(g.agentGapRemainingMs("u1", at(10)), 20 * 60_000);
  assert.equal(g.agentGapRemainingMs("u1", at(30)), 0);
});

test("governor: 标准档第 11 条社交被拦，主动档第 11 条仍放行", () => {
  const normal = gov("normal");
  for (let i = 0; i < 10; i++) normal.record("u1", `greeting${i}`, at(i), "social");
  const blocked = normal.canTrigger("u1", "greeting", "low", at(30), { awake: true, tier: "social" });
  assert.equal(blocked.allowed, false);
  assert.match(String(blocked.reason), /social_budget_exhausted\(10\/10,tier=normal\)/);

  const chatty = gov("chatty");
  for (let i = 0; i < 10; i++) chatty.record("u1", `greeting${i}`, at(i), "social");
  assert.equal(
    chatty.canTrigger("u1", "greeting", "low", at(30), { awake: true, tier: "social" }).allowed,
    true,
  );
});

test("governor: 同一 kind 连续 3 次被忽略 → 冷却再翻一档，被回应即清零", () => {
  const g = new FrequencyGovernor({ ignoreEnv: true });
  const base = g.snapshot().cooldowns.care ?? 0;
  g.noteOutcome("care", false);
  const after1 = g.snapshot().cooldowns.care ?? 0;
  assert.equal(after1, Math.round(base * 1.5));
  g.noteOutcome("care", false);
  const after2 = g.snapshot().cooldowns.care ?? 0;
  assert.equal(after2, Math.round(after1 * 1.5));
  assert.equal(g.ignoreStreakOf("care"), 2);
  // 第 3 次：×1.5 之上再 ×2，连击清零
  g.noteOutcome("care", false);
  assert.equal(g.snapshot().cooldowns.care, Math.min(Math.round(after2 * 1.5 * 2), 48 * 3600_000));
  assert.equal(g.ignoreStreakOf("care"), 0);
  // 正反馈把连击打回原点：再来两次忽略不该触发翻倍
  g.noteOutcome("care", false);
  g.noteOutcome("care", true);
  assert.equal(g.ignoreStreakOf("care"), 0);
});

test("governor: 连击数随快照落盘（重启不把「他连着没看」的账清零）", () => {
  const g1 = new FrequencyGovernor({ ignoreEnv: true });
  g1.noteOutcome("care", false);
  g1.noteOutcome("care", false);
  const snap = g1.snapshot();
  assert.equal(snap.streaks?.care, 2);
  const g2 = new FrequencyGovernor({ ignoreEnv: true });
  g2.restore(snap);
  assert.equal(g2.ignoreStreakOf("care"), 2);
  g2.noteOutcome("care", false);
  assert.equal(g2.ignoreStreakOf("care"), 0, "第 3 次触发翻倍后清零");
});

test("governor: 跟进类冷却按「这件事」计——不同事件互不阻挡，同一事件仍在冷却里（§3.5 限制）", () => {
  const g = new FrequencyGovernor({ ignoreEnv: true });
  const fu = (id: string) => `commitment:followup:${id}`;
  // 事件 A 的跟进在下班触点说过一遍
  g.record("u1", "commitment", at(0), "social", fu("a"));
  // 同一件事再说第二遍 → 拦（§3.5「同一事件最多跟进 1 次」）
  const repeat = g.canTrigger("u1", "commitment", "low", at(60), { tier: "social", identity: fu("a") });
  assert.equal(repeat.allowed, false);
  // 理由串仍报 kind 名（explain.ts 按 /^kind_cooldown\(([^,]+),/ 解析，带复合键就翻不出人话）
  assert.match(String(repeat.reason), /^kind_cooldown\(commitment,\d+m<\d+m\)$/);
  // 另一件**不同的事**（聚会）到点该说：A 的冷却不该把 B 吞成 throttled。
  // §3.5 的三条限制是「同一事件 1 次 / 点过别跟进则同类 30 天 / 计入社交日预算」，
  // 没有「同类话一天只说一件」；跨事件的合并与顺延归 §3.4 的 slot 容量管。
  assert.equal(
    g.canTrigger("u1", "commitment", "low", at(61), { tier: "social", identity: fu("b") }).allowed,
    true,
    "不同事件不共用冷却，总量由社交日预算与触点容量兜",
  );
  // 非跟进类不受身份影响：greeting 仍是 kind 级「每天一次」
  const greet = new FrequencyGovernor({ ignoreEnv: true });
  greet.record("u1", "greeting", at(0));
  assert.equal(greet.canTrigger("u1", "greeting", "low", at(61), { identity: "anything" }).allowed, false);
  // 没带身份的调用（hub 快路径 / 旧调用点）退回按 kind 计——既有语义一字未改
  const legacy = new FrequencyGovernor({ ignoreEnv: true });
  legacy.record("u1", "followup", at(0), "social");
  assert.equal(legacy.canTrigger("u1", "followup", "low", at(10)).allowed, false);
});

test("governor: tierAllows——只在有事时关跟进与「了解你」，其余两档放行", () => {
  assert.equal(gov("quiet").tierAllows("u1", "followup"), false);
  assert.equal(gov("quiet").tierAllows("u1", "ask_you"), false);
  assert.equal(gov("normal").tierAllows("u1", "followup"), true);
  assert.equal(gov("chatty").tierAllows("u1", "ask_you"), true);
});

test("explain: 裁决链翻成人话（排期/合并/必达各归其位）", () => {
  const iso = new Date(NOON + 60 * 60_000).toISOString();
  const slot = explainTiming({ kind: "agent_pulse", tier: "social" }, [`wait_until:${iso}`]);
  assert.match(slot, /排到 13:00/);
  assert.match(
    explainTiming({ kind: "life_reminder" }, ["slot:tp:u1:2026-11-23:midday 同触点合并 → k1"]),
    /并成一条/,
  );
  assert.match(explainTiming({ kind: "alarm_wake", tier: "must" }, ["tier=must_bypass"]), /到点必须/);
  assert.match(explainTiming({ kind: "schedule_reminder", tier: "must" }, ["deliver_now"]), /提醒时间到了/);
  // 没认出来的链也要有话说（点了「为什么」不能空着）
  assert.ok(explainTiming({ kind: "brand_new_kind" }, ["something_else"]).length > 0);
});

test("planner: 多聊点档的 Pulse 即时豁免（其余类型仍排槽）", () => {
  const proposal = (kind: string): ProactiveProposal => ({
    proposalId: `p_${kind}`,
    actorId: "u1",
    kind,
    tier: "social",
    importance: "low",
    dedupKey: `k_${kind}`,
    title: "t",
    summary: "s",
    evidence: [],
    createdAt: NOON,
    source: "test",
  });
  const planner = new TouchpointPlanner({
    timing: { postWakeMinutes: () => 480 },
    previewMinutesOf: () => 21 * 60,
    nowFn: () => NOON,
  });
  const pulse = planner.assign("u1", proposal("agent_pulse"), NOON, {
    immediate: true,
    reason: "tier_chatty_pulse",
  });
  assert.equal(pulse.kind, "immediate");
  if (pulse.kind === "immediate") assert.equal(pulse.reason, "tier_chatty_pulse");
  const other = planner.assign("u1", proposal("agent_pulse"), NOON);
  assert.equal(other.kind, "slot");
});

test("prefs: 频率档读写（非法值拒绝，档位同步给频控读取）", () => {
  assert.equal(frequencyTierOf("u_tier"), "normal", "未设定 = 正常档");
  assert.equal(applyFrequencyTier("u_tier", "quiet"), "quiet");
  assert.equal(frequencyTierOf("u_tier"), "quiet");
  assert.equal(applyFrequencyTier("u_tier", "chatty"), "chatty");
  assert.equal(frequencyTierOf("u_tier"), "chatty");
  assert.equal(applyFrequencyTier("u_tier", "loud"), null, "非法档位不写入");
  assert.equal(frequencyTierOf("u_tier"), "chatty");
});
