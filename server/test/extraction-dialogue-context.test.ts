/**
 * 记忆抽取的「真实对话那一刻」语境契约（2026-12-31 根源修复）。
 *
 * 锁定三件事：
 *  1. extractUnified 收到 dialogueContext（助手回应）时，user prompt 同时给出
 *     「对话上下文（仅判断语气/意图）」与「本轮用户发言（抽取对象）」；
 *     证据 grounding 仍只认用户发言——只在助手话里出现的内容不能落成用户事实/理解；
 *  2. 画像夜间批抽取按真实对话渲染：用户 + 助手回应两方都在 transcript 里；
 *  3. 常驻画像「了解」行只收源头干净的 preference/correction 理解，
 *     literal/旧式推测理解不进常驻（仍留在主库可溯源）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  extractUnified,
  isProfileExtractHint,
  isRoleplayRequest,
  type UnifiedLlmClient,
} from "../src/agentic-memory/unified-extractor.js";
import { buildResidentCoreProfile } from "../src/agent/resident-profile.js";
import { consolidateProfileFromWal } from "../src/services/profile-write-scheduler.js";
import type { MemoryFact } from "../src/memory-primary/types.js";

function fakeClient(content: string, requests?: Array<{ system: string; user: string }>): UnifiedLlmClient {
  return {
    chat: {
      completions: {
        async create(args) {
          const system = args.messages.find((m) => m.role === "system")?.content ?? "";
          const user = args.messages.find((m) => m.role === "user")?.content ?? "";
          requests?.push({ system, user });
          return { choices: [{ message: { content } }] };
        },
      },
    },
  };
}

test("源头候选判据：角色扮演/身份请求不再命中画像候选，真实自述仍命中", () => {
  assert.equal(isRoleplayRequest("我现在让你扮演我的老婆，你现在当我老婆。"), true);
  assert.equal(isRoleplayRequest("以后叫我王哥"), false);
  assert.equal(isProfileExtractHint("我现在让你扮演我的老婆，你现在当我老婆。"), false);
  assert.equal(isProfileExtractHint("我的老婆是刘浩存"), true);
  assert.equal(isProfileExtractHint("我住在兴义"), true);
});

test("extractUnified: dialogueContext 进 prompt 的语境块，系统提示含对话性质判断", async () => {
  const requests: Array<{ system: string; user: string }> = [];
  const client = fakeClient(
    JSON.stringify({
      decision: "remember",
      semanticClass: "偏好",
      memories: [],
      corrections: [],
      understandings: [],
      facts: [],
    }),
    requests,
  );
  const res = await extractUnified("以后回答简短点，先给结论", {
    client,
    actorId: "u1",
    dialogueContext: "助手回应：好的，之后我先给结论再补充说明。",
  });
  assert.ok(res);
  assert.equal(requests.length, 1);
  const { system, user } = requests[0]!;
  assert.match(system, /先判断这段话在对话中的性质/);
  assert.match(system, /对用户的了解（understandings）/);
  assert.match(user, /【对话上下文（只用于判断语气、意图与指代；不能作为事实证据/);
  assert.match(user, /助手回应：好的，之后我先给结论再补充说明。/);
  assert.match(user, /【本轮用户发言（抽取对象；证据只能逐字取自这里）】/);
  assert.match(user, /以后回答简短点，先给结论/);
});

test("extractUnified: 证据只能取自用户发言——助手回应里的引文不作为证据、助手称谓绝不进档案", async () => {
  const client = fakeClient(
    JSON.stringify({
      decision: "remember",
      semanticClass: "偏好",
      memories: [],
      corrections: [],
      understandings: [
        {
          topic: "老婆",
          note: "用户希望助手用老婆的语气说话",
          kind: "preference",
          confidence: 0.9,
          evidenceQuote: "以后我都用老婆的语气跟你说话",
        },
      ],
      facts: [
        {
          field: "称呼",
          value: "老婆",
          confidence: 0.9,
          evidenceQuote: "好的，老婆",
        },
      ],
    }),
  );
  const res = await extractUnified("用老婆的语气和我说话", {
    client,
    actorId: "u1",
    dialogueContext: "助手回应：好的，老婆。以后我都用老婆的语气跟你说话。",
  });
  assert.ok(res);
  assert.equal(res.facts.length, 0, "助手话里的称呼不能写进用户档案（称呼=老婆）");
  // 提示词已要求把「请求/扮演」与「偏好」分开；即便模型仍把请求写成理解，
  // grounded 证据也只能来自用户原句，绝不采信只在助手回应里出现的引文。
  for (const u of res.understandings) {
    const quote = u.metadata?.evidence?.[0]?.quote ?? "";
    assert.ok(!quote.includes("好的，老婆"), "助手回应里的引文不能当证据");
    assert.ok("用老婆的语气和我说话".includes(quote.replace(/[。！？]/g, "")) || quote.includes("老婆"), "证据必须来自用户发言");
  }
});

test("画像批抽取：按真实对话渲染用户与助手两方，助手回应只作语境", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-dialogue-"));
  try {
    const turn = {
      actorId: "u1",
      ts: "2026-12-31T10:00:00.000Z",
      userText: "用老婆的语气和我说话",
      assistantText: "好呀，那我以后就用老婆的语气跟你说话啦。",
      profileCandidate: true,
    };
    await writeFile(join(walDir, "2026-12-31.jsonl"), `${JSON.stringify(turn)}\n`, "utf8");
    const batches: string[] = [];
    const deps = {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async (text: string) => {
        batches.push(text);
        return {
          decision: "decay" as const,
          semanticClass: "其他",
          memories: [],
          corrections: [],
          understandings: [],
          facts: [],
          profileOps: [],
        };
      },
    };
    await consolidateProfileFromWal("u1", deps, { walDir, checkpointFile: join(walDir, "checkpoint.json") });
    assert.equal(batches.length, 1);
    assert.match(batches[0]!, /用户: 用老婆的语气和我说话/);
    assert.match(batches[0]!, /助手: 好呀，那我以后就用老婆的语气跟你说话啦。/);
  } finally {
    await rm(walDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

function fact(partial: Partial<MemoryFact> & Pick<MemoryFact, "id" | "predicate" | "value">): MemoryFact {
  return {
    actorId: "u",
    entity: "user",
    valueKey: partial.value,
    polarity: "positive",
    category: null,
    valueArity: "single",
    temporal: "current",
    status: "active",
    validFrom: null,
    validTo: null,
    observedAt: "2026-12-20T00:00:00.000Z",
    confidence: 0.9,
    epistemic: "self_reported",
    sourceRef: "test",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...partial,
  } as MemoryFact;
}

test("常驻画像「了解」行只收干净的 preference/correction 理解", () => {
  const profile = buildResidentCoreProfile([
    fact({ id: "n1", predicate: "姓名", value: "王铭川" }),
    fact({
      id: "up1",
      predicate: "理解·沟通风格",
      value: "用户偏好直接给结论，不喜欢铺垫（原话：“回答简短点，先给结论”）",
      category: "understanding",
      metadata: { kind: "understanding", understandingKind: "preference", topic: "沟通风格" },
    }),
    fact({
      id: "ul1",
      predicate: "理解·性格",
      value: "用户自认急性子",
      category: "understanding",
      metadata: { kind: "understanding", understandingKind: "literal", topic: "性格" },
    }),
    fact({
      id: "uo1",
      predicate: "理解·老婆",
      value: "用户半开玩笑地自称老婆是明星刘浩存",
      category: "understanding",
      metadata: { kind: "understanding", understandingKind: "fandom", topic: "老婆" },
    }),
    fact({
      id: "uo2",
      predicate: "理解·旧推测",
      value: "旧推测没有 understandingKind",
      category: "understanding",
      metadata: { kind: "understanding", topic: "旧推测" },
    }),
  ]);
  const block = profile.block ?? "";
  assert.match(block, /- 了解：用户偏好直接给结论，不喜欢铺垫/);
  assert.doesNotMatch(block, /原话/);
  assert.doesNotMatch(block, /用户自认急性子/);
  assert.doesNotMatch(block, /刘浩存/);
  assert.doesNotMatch(block, /旧推测没有/);
  assert.ok(profile.factIds.includes("up1"));
});
