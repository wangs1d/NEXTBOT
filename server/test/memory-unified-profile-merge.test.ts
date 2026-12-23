/**
 * 抽取链路合并（2026-10-21）：画像增量不再单独发 LLM，而是与
 * 「记忆决策 + 记忆抽取 + 承诺 + 纠正 + 事实」走同一次统一抽取调用。
 *
 * 覆盖：
 *   1. 传 profileContext 时，同一次请求里带【当前用户画像】+ profileOps schema，
 *      返回的 profileOps 被严格解析；
 *   2. 不传 profileContext（普通轮）时 prompt 体积不变，不含画像段；
 *   3. ingest 低信号路径产出的 profileOps 经写入钩子透出（记忆写入行为不变）；
 *   4. 画像聚合器消费 profileOps 走确定性落位（无第二次 LLM）。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MemoryIndex as Memory } from "../src/agentic-memory/memory-index.js";

import { AgenticMemoryIngestService, type Mem0WriteEvent } from "../src/agentic-memory/ingest.js";
import { extractUnified, type UnifiedLlmClient } from "../src/agentic-memory/unified-extractor.js";
import { UserProfileAggregator } from "../src/brain/user-profile-aggregator.js";

type ChatMessage = { role: string; content: string };

function capturingClient(payload: unknown): {
  client: UnifiedLlmClient;
  calls: ChatMessage[][];
} {
  const calls: ChatMessage[][] = [];
  const client: UnifiedLlmClient = {
    chat: {
      completions: {
        create: async (args) => {
          calls.push(args.messages as ChatMessage[]);
          return { choices: [{ message: { content: JSON.stringify(payload) } }] };
        },
      },
    },
  };
  return { client, calls };
}

const BASE_PAYLOAD = {
  decision: "decay",
  memories: [],
  commitments: [],
  corrections: [],
  understandings: [],
  facts: [],
  forget: [],
  referents: [],
};

test("统一抽取：传 profileContext 时同一次调用捎带画像操作", async () => {
  const { client, calls } = capturingClient({
    decision: "remember",
    memories: ["用户住在成都"],
    commitments: [],
    corrections: [],
    understandings: [],
    facts: [{ field: "居住地", value: "成都", temporal: "current", confidence: 0.9 }],
    forget: [],
    referents: [],
    profileOps: [{ op: "ADD", section: "basic", line: "居住地：成都" }],
  });

  const out = await extractUnified("我从杭州搬到成都了", {
    client,
    profileContext: { currentProfile: "# 用户画像\n- 居住地：杭州" },
  });

  assert.ok(out, "抽取结果不应为空");
  assert.deepEqual(out!.profileOps?.map(({ metadata, ...op }) => op), [{ op: "ADD", section: "basic", line: "居住地：成都" }]);
  assert.equal(out!.profileOps?.[0]?.metadata?.evidence[0]?.quote, "我从杭州搬到成都了");
  // 记忆侧产物不受影响（合并后仍然照常写入）
  assert.equal(out!.decision, "remember");
  assert.deepEqual(out!.facts.map((f) => `${f.field}:${f.value}`), ["居住地:成都"]);

  const [system, user] = calls[0]!;
  assert.match(system!.content, /profileOps/, "system 应包含画像操作 schema");
  assert.match(user!.content, /【当前用户画像】/);
  assert.match(user!.content, /居住地：杭州/);
});

test("统一抽取：普通轮不带 profileContext 时 prompt 不增加画像段", async () => {
  const { client, calls } = capturingClient(BASE_PAYLOAD);
  await extractUnified("今天好累啊", { client });

  const [system, user] = calls[0]!;
  assert.ok(!system!.content.includes("profileOps"), "普通轮 system 不应有画像 schema");
  assert.ok(!user!.content.includes("【当前用户画像】"), "普通轮不应注入当前画像");
});

test("ingest 低信号：不再捎带画像抽取，候选交给夜间批处理（唯一路径）", async () => {
  const { client } = capturingClient({
    ...BASE_PAYLOAD,
    profileOps: [{ op: "ADD", section: "interest", line: "喜欢钓鱼" }],
  });
  const memory = {
    add: async () => ({ results: [] }),
  } as unknown as Memory;

  const ingest = new AgenticMemoryIngestService(memory);
  ingest.setExtractionClient(client);
  let snapshotRequested = 0;
  ingest.setProfileSnapshotProvider(async () => {
    snapshotRequested += 1;
    return "# 用户画像\n- 居住地：杭州";
  });

  const events: Mem0WriteEvent[] = [];
  ingest.addWriteHook((e) => events.push(e));

  // 2026-11-13：PROFILE_WRITE_SCHEDULING 回滚档已删除，低信号轮不再有第二条
  // 抽取路径。行为与旧 batch 档一致，但不再依赖环境变量。
  await ingest.ingestText("actor-merge-prof-batch", "test-source", "我喜欢钓鱼", { context: "main" });
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(snapshotRequested, 0, "低信号轮不读画像快照（省每轮注入成本）");
  assert.equal(events.length, 0, "低信号轮不透出 profileOps（夜间批处理覆盖）");
});

test("ingest 低信号：统一写入者缺位时不落 Mem0（不再有第二套抽取语义）", async () => {
  let addCalls = 0;
  const memory = {
    add: async () => {
      addCalls += 1;
      return { results: [] };
    },
  } as unknown as Memory;

  const ingest = new AgenticMemoryIngestService(memory);
  // 不设 lowSignalSink = 统一写入者未接管（AGENT_MEMORY_CONSOLIDATION_ENABLED=0）
  await ingest.ingestText("actor-no-writer", "test-source", "今天天气不错", { context: "main" });

  assert.equal(
    addCalls,
    0,
    "统一写入者缺位时低信号内容直接丢弃——旧实现会直写 Mem0(infer:true)，" +
      "那是与 extractUnified 语义不一致的第二套抽取器",
  );
});

test("统一抽取：偏好/沟通类无「字段：」前缀的整句按 section 补默认字段，不再被静默丢弃", async () => {
  const { client } = capturingClient({
    ...BASE_PAYLOAD,
    decision: "remember",
    profileOps: [
      { op: "ADD", section: "interest", line: "特别喜欢吃辣", evidenceQuote: "我特别喜欢吃辣" },
      { op: "ADD", section: "interest", line: "不吃香菜", evidenceQuote: "我不吃香菜" },
      { op: "ADD", section: "communication", line: "回答我简短点，先给结论", evidenceQuote: "以后回答我简短点" },
      { op: "ADD", section: "communication", line: "别主动跟我提工作上的事", evidenceQuote: "以后别主动跟我提工作上的事" },
    ],
  });

  const out = await extractUnified(
    "我特别喜欢吃辣。我不吃香菜。以后回答我简短点，先给结论。以后别主动跟我提工作上的事。",
    { client, profileContext: { currentProfile: "" } },
  );

  assert.deepEqual(
    out!.profileOps?.map((op) => op.line),
    [
      "喜好：特别喜欢吃辣",
      "忌口：不吃香菜",
      "沟通偏好：回答我简短点，先给结论",
      "禁忌话题：别主动跟我提工作上的事",
    ],
    "无前缀整句按 section 补默认字段并回写行首，而不是被落库闸门丢弃",
  );
  assert.equal(out!.profileContextApplied, true, "带 profileContext 的统一抽取应打内部标记（供 T2 去重）");
});

test("统一抽取：无前缀整句若事件不在原话里，仍被证据闸门拦下", async () => {
  const { client } = capturingClient({
    ...BASE_PAYLOAD,
    decision: "reject",
    profileOps: [{ op: "ADD", section: "interest", line: "不吃辣", evidenceQuote: "今天不想吃辣" }],
  });
  const out = await extractUnified("今天不想吃辣。", { client, profileContext: { currentProfile: "" } });
  assert.equal(out!.profileOps?.length ?? 0, 0, "「不想吃辣」不是「不吃辣」——闸门仍拒绝");
});

test("画像聚合器：消费统一抽取的 profileOps 走确定性落位（不再调 LLM）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-merge-"));
  const prev = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  try {
    const agg = new UserProfileAggregator();
    const actor = "actor-merge-apply";
    const store = (agg as unknown as { store: { write: (a: string, t: string) => Promise<void> } }).store;
    await store.write(
      actor,
      "# 用户画像\n\n## 基本信息\n- 居住地：杭州\n\n## 兴趣与习惯\n\n## 沟通偏好\n\n## 备注\n",
    );

    const ok = await agg.applyProfileOpsFromUnified(actor, [
      { op: "UPDATE", section: "basic", line: "居住地：成都", match: "杭州" },
    ]);
    assert.equal(ok, true);

    const text = await agg.readProfile(actor);
    assert.match(text, /成都/, "新值应已落位");
    assert.ok(!text.includes("居住地：杭州"), "旧值应被替换");
  } finally {
    if (prev === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = prev;
    await rm(dir, { recursive: true, force: true });
  }
});
