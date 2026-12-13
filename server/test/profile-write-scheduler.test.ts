/**
 * 用户画像三层写入调度测试（2026-10-22）：
 *   T0  WAL 全文候选标记（turn-wal-service profileCandidate）
 *   T2  夜间批抽取（consolidateProfileFromWal：候选消费 / checkpoint 推进 /
 *       抽取失败不推进 / 空产物推进）+ WAL 候选读取过滤
 *   顺手修回归：样板行「会」漂移、basic ADD 按 label 去重、NAME_RE「我是」误捕
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getTurnWalService, type TurnWalEntry } from "../src/services/turn-wal-service.js";
import { getCalendarDay } from "../src/services/short-term-memory-config.js";
import {
  readWalProfileCandidates,
  readWalTurns,
  consolidateProfileFromWal,
  listWalActorIdsSync,
  loadProfileCheckpoint,
  packTurnsIntoSegments,
} from "../src/services/profile-write-scheduler.js";
import { applyProfileOps, verifyProfileOps } from "../src/brain/user-profile-aggregator.js";
import { hasRealProfileContent } from "../src/services/user-personalization/user-profile-store.js";
import { extractProfilePatches } from "../src/services/user-personalization/profile-heuristics.js";
import type { UnifiedExtraction } from "../src/agentic-memory/unified-extractor.js";

/* ── T0：WAL 候选标记 ─────────────────────────────────────────── */

test("T0 TurnWalService：完整原文命中 hint → profileCandidate=true；闲聊=false；高信号恒 true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wal-flag-test-"));
  process.env.AGENT_TURN_WAL_DIR = dir;
  process.env.AGENT_TURN_WAL_ENABLED = "1";

  const wal = getTurnWalService();
  const mk = (over: Partial<TurnWalEntry>): TurnWalEntry => ({
    ts: "2026-10-22T10:00:00.000Z",
    actorId: "u1",
    userText: "",
    assistantText: "",
    ...over,
  });
  await wal.append(mk({ userText: "我叫王铭川，住兴义，记住没有" }));
  await wal.append(mk({ userText: "今天天气不错啊" }));
  await wal.append(mk({ userText: "随便聊聊", highSignal: true }));

  const day = getCalendarDay(new Date("2026-10-22T10:00:00.000Z"));
  // 账号隔离（2026-12-13）：新行落在 actors/<actor>/ 下
  const raw = await readFile(join(dir, "actors", "u1", `${day}.jsonl`), "utf8");
  const entries = raw
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { userText: string; profileCandidate?: boolean });

  assert.equal(entries.length, 3);
  assert.equal(entries[0]!.profileCandidate, true, "个人陈述命中 hint 正则（跑在完整原文上）");
  assert.equal(entries[1]!.profileCandidate, false, "闲聊不标记");
  assert.equal(entries[2]!.profileCandidate, true, "高信号轮恒为候选（夜间兜底）");
});

/* ── T2：WAL 候选读取 ─────────────────────────────────────────── */

async function seedWal(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const line = (o: Record<string, unknown>): string => JSON.stringify(o);
  const day21 = join(dir, "2026-10-21.jsonl");
  const day22 = join(dir, "2026-10-22.jsonl");
  await writeFile(
    day21,
    [
      line({ ts: "2026-10-21T01:00:00.000Z", actorId: "u1", userText: "我叫王铭川", profileCandidate: true }),
      line({ ts: "2026-10-21T02:00:00.000Z", actorId: "u1", userText: "今天不错" }), // 无标记
      line({ ts: "2026-10-21T03:00:00.000Z", actorId: "u2", userText: "我叫小李", profileCandidate: true }), // 他人
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    day22,
    [
      line({ ts: "2026-10-22T01:00:00.000Z", actorId: "u1", userText: "我住兴义", profileCandidate: true }),
      line({ ts: "2026-10-22T02:00:00.000Z", actorId: "u1", userText: "我是做后端的", profileCandidate: true }),
    ].join("\n") + "\n",
    "utf8",
  );
}

test("T2 readWalProfileCandidates：按 actor 过滤 + 只收候选 + sinceTs 之后 + ts 升序", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wal-read-test-"));
  await seedWal(dir);
  const got = await readWalProfileCandidates("u1", "2026-10-21T00:00:00.000Z", { walDir: dir });
  assert.deepEqual(
    got.map((c) => c.userText),
    ["我叫王铭川", "我住兴义", "我是做后端的"],
    "他人条目与无标记条目应被过滤，按 ts 升序",
  );
  const since = await readWalProfileCandidates("u1", "2026-10-22T00:00:00.000Z", { walDir: dir });
  assert.deepEqual(since.map((c) => c.userText), ["我住兴义", "我是做后端的"], "sinceTs 之后才计入");
});

/* ── T2：夜间批抽取 + checkpoint ──────────────────────────────── */

function fakeExtraction(ops: UnifiedExtraction["profileOps"]): UnifiedExtraction {
  return {
    decision: "remember",
    memories: [],
    commitments: [],
    corrections: [],
    understandings: [],
    facts: [],
    forget: [],
    referents: [],
    importance: 0.7,
    ...(ops && ops.length > 0 ? { profileOps: ops } : {}),
  } as UnifiedExtraction;
}

test("T2 consolidateProfileFromWal：消费候选 → 落位 → 推进 checkpoint → 下次零候选", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-consol-test-"));
  const ckptFile = join(walDir, "checkpoint.json");
  await seedWal(walDir);

  const appliedOps: Array<{ line: string }> = [];
  const stats = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "# 用户画像\n\n## 基本信息\n\n- （待了解）\n",
      applyOps: async (ops) => {
        appliedOps.push(...ops);
        return true;
      },
      extractFn: async (_text, opts) => {
        // 输入应为 WAL 全文（非 120 字残片），且带当前画像上下文
        assert.ok(opts.profileContext.currentProfile.includes("用户画像"));
        assert.ok(_text.includes("我叫王铭川"));
        // 预算补齐：非候选轮「今天不错」也应进入同一批输入
        assert.ok(_text.includes("今天不错"), "非候选轮应经预算补齐进入夜间输入");
        return fakeExtraction([{ op: "ADD", section: "basic", line: "称呼：王铭川", match: undefined }]);
      },
    },
    { walDir, checkpointFile: ckptFile },
  );

  assert.equal(stats.candidates, 3);
  assert.equal(stats.processed, 3);
  assert.equal(stats.topUpProcessed, 1, "非候选轮应被预算补齐装进同一批");
  assert.equal(stats.opsCount, 1);
  assert.equal(stats.applied, true);
  assert.equal(stats.checkpointAdvanced, true);
  assert.equal(appliedOps.length, 1);
  assert.equal(appliedOps[0]!.line, "称呼：王铭川");

  const ckpt = await loadProfileCheckpoint(ckptFile);
  assert.equal(ckpt.actors["u1"], "2026-10-22T02:00:00.000Z", "checkpoint 推进到最后一条候选");

  // 第二晚：无新候选 → 零成本
  const again = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async () => {
        throw new Error("不应再调用 LLM");
      },
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(again.candidates, 0);
  assert.equal(again.checkpointAdvanced, false);
});

test("T2 consolidateProfileFromWal：抽取失败不推进 checkpoint（下晚重试）", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-fail-test-"));
  const ckptFile = join(walDir, "checkpoint.json");
  await seedWal(walDir);

  let calls = 0;
  const stats = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async () => {
        calls++;
        return null; // LLM 失败
      },
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(calls, 1);
  assert.equal(stats.extractionFailed, true, "抽取失败要显式标注");
  assert.equal(stats.checkpointAdvanced, false, "失败不得推进 checkpoint");

  const ckpt = await loadProfileCheckpoint(ckptFile);
  assert.equal(ckpt.actors["u1"], undefined, "checkpoint 应仍为空");

  // 下一晚成功 → 候选还在，正常推进
  const ok = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async () => fakeExtraction([]),
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(ok.candidates, 3, "候选未丢失（at-least-once）");
  assert.equal(ok.checkpointAdvanced, true);
});

test("T2 consolidateProfileFromWal：空产物也推进 checkpoint（避免每晚重跑无产出候选）", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-empty-test-"));
  const ckptFile = join(walDir, "checkpoint.json");
  await seedWal(walDir);
  const stats = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => {
        throw new Error("空产物不应触发落位");
      },
      extractFn: async () => fakeExtraction([]),
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(stats.opsCount, 0);
  assert.equal(stats.checkpointAdvanced, true);
});

test("T2 预算补齐：hint 漏标的画像陈述经非候选补位进入夜间输入", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-topup-test-"));
  const ckptFile = join(walDir, "checkpoint.json");
  await mkdir(walDir, { recursive: true });
  // 「我最近迷上了攀岩」模拟 hint 正则漏标（无 profileCandidate 标记）
  await writeFile(
    join(walDir, "2026-10-22.jsonl"),
    [
      JSON.stringify({ ts: "2026-10-22T01:00:00.000Z", actorId: "u1", userText: "早", profileCandidate: false }),
      JSON.stringify({ ts: "2026-10-22T02:00:00.000Z", actorId: "u1", userText: "我最近迷上了攀岩", profileCandidate: false }),
      JSON.stringify({ ts: "2026-10-22T03:00:00.000Z", actorId: "u1", userText: "我叫王铭川", profileCandidate: true }),
    ].join("\n") + "\n",
    "utf8",
  );

  const stats = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async (text) => {
        assert.ok(text.includes("我最近迷上了攀岩"), "漏标陈述必须进夜间 LLM 输入");
        return fakeExtraction([]);
      },
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(stats.candidates, 1);
  assert.equal(stats.topUpProcessed, 2, "两条非候选（含漏标陈述）都应补位");
  assert.equal(stats.checkpointAdvanced, true);

  const ckpt = await loadProfileCheckpoint(ckptFile);
  assert.equal(ckpt.actors["u1"], "2026-10-22T03:00:00.000Z", "checkpoint 推进到含补位在内的最后一条");
});

test("T2 零候选夜晚：预算补齐仍跑一次 LLM 并推进 checkpoint（候选只是排序依据）", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-chitchat-test-"));
  const ckptFile = join(walDir, "checkpoint.json");
  await mkdir(walDir, { recursive: true });
  await writeFile(
    join(walDir, "2026-10-22.jsonl"),
    [
      JSON.stringify({ ts: "2026-10-22T01:00:00.000Z", actorId: "u1", userText: "哈哈", profileCandidate: false }),
      JSON.stringify({ ts: "2026-10-22T02:00:00.000Z", actorId: "u1", userText: "我最近迷上了攀岩", profileCandidate: false }),
    ].join("\n") + "\n",
    "utf8",
  );

  let llmCalls = 0;
  const stats = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async (text) => {
        llmCalls++;
        assert.ok(text.includes("我最近迷上了攀岩"), "hint 漏标的陈述必须进夜间输入");
        return fakeExtraction([]);
      },
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(stats.candidates, 0);
  assert.equal(llmCalls, 1, "零候选夜晚也要有一次批量抽取");
  assert.equal(stats.topUpProcessed, 2, "两条非候选全部补位");
  assert.equal(stats.checkpointAdvanced, true);

  const ckpt = await loadProfileCheckpoint(ckptFile);
  assert.equal(ckpt.actors["u1"], "2026-10-22T02:00:00.000Z");

  // 当晚已处理完：自 checkpoint 起无新轮次 → 零调用
  let secondCalls = 0;
  const again = await consolidateProfileFromWal(
    "u1",
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async () => {
        secondCalls++;
        return fakeExtraction([]);
      },
    },
    { walDir, checkpointFile: ckptFile },
  );
  assert.equal(secondCalls, 0, "没有新轮次不得重复计费");
  assert.equal(again.checkpointAdvanced, false);

  // readWalTurns：全部条目含 candidate 标志
  const turns = await readWalTurns("u1", "", { walDir });
  assert.equal(turns.length, 2);
  assert.equal(turns.every((t) => t.candidate === false), true);
});

/* ── 顺手修回归 ───────────────────────────────────────────────── */

const PROFILE_WITH_TONE = `# 用户画像

> 本文件由 Agent 在与你的对话中持续更新。

## 基本信息

- （待了解：称呼、常用语言、所在地等）

## 沟通偏好

- 语气风格：自然均衡（系统会根据对话自动调整）
`;

test("回归：writer 写「系统会根据对话自动调整」不再被误判为真实画像内容", () => {
  assert.equal(
    hasRealProfileContent(PROFILE_WITH_TONE),
    false,
    "纯模板 + tone 样板行（带「会」）应判为无真实内容，占位行不注入 prompt",
  );
  assert.equal(
    hasRealProfileContent(PROFILE_WITH_TONE.replace("- （待了解：称呼、常用语言、所在地等）", "- 称呼：王铭川")),
    true,
    "出现真实事实后应判为有内容",
  );
});

test("回归：basic 段 ADD 同字段不同值 → 原位替换（一字段一行）；同值幂等", () => {
  const base = "# 用户画像\n\n## 基本信息\n\n- 称呼：王哥\n\n## 备注\n\n- x\n";
  const r1 = applyProfileOps(base, [{ op: "ADD", section: "basic", line: "称呼：王king" }]);
  assert.equal(r1.profile.split("\n").filter((l) => l.includes("称呼：")).length, 1, "同字段只留一行");
  assert.ok(r1.profile.includes("称呼：王king"), "新值替换旧值");
  assert.ok(!r1.profile.includes("称呼：王哥"), "旧值被替换");
  assert.equal(verifyProfileOps(r1.profile, r1.applied).length, 0);

  const r2 = applyProfileOps(base, [{ op: "ADD", section: "basic", line: "称呼：王哥" }]);
  assert.equal(r2.profile.split("\n").filter((l) => l.includes("称呼：王哥")).length, 1, "同值幂等不重复");
});

test("回归：NAME_RE 不再把「我是做后端的」捕成称呼", () => {
  const patches = extractProfilePatches("我是做后端的");
  assert.equal(
    patches.some((p) => p.displayName),
    false,
    "「我是」是身份陈述不是称呼指定",
  );
  const name = extractProfilePatches("我叫王铭川");
  assert.equal(name[0]?.displayName, "王铭川", "「我叫」仍正常捕获");
});

test("批调度开关已移除：画像写入只有夜间批一条路径（2026-11-13）", async () => {
  const mod = (await import("../src/services/profile-write-scheduler.js")) as Record<string, unknown>;
  assert.equal(
    mod.isProfileWriteBatchMode,
    undefined,
    "PROFILE_WRITE_SCHEDULING 回滚档已删除——低信号轮不再二次抽取画像",
  );
});

test("seedWal 辅助自检：天文件落盘", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wal-seed-check-"));
  await seedWal(dir);
  const files = await readdir(dir);
  assert.deepEqual(files.filter((f) => f.endsWith(".jsonl")).sort(), ["2026-10-21.jsonl", "2026-10-22.jsonl"]);
});

test("T2 budget: 分段追平、连续前缀不跳过非候选、每段不超抽取上限", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-prefix-"));
  const checkpointFile = join(walDir, "checkpoint.json");
  // 18 轮 × ~790 字符 ≈ 2 段（每段上限 8000）
  const turns = Array.from({ length: 18 }, (_, index) => ({ actorId: "u1", ts: `2026-10-22T01:${String(index).padStart(2, "0")}:00.000Z`,
    userText: `${index}:${"原文".repeat(390)}`, profileCandidate: index > 0 }));
  await writeFile(join(walDir, "2026-10-22.jsonl"), turns.map((turn) => JSON.stringify(turn)).join("\n"), "utf8");
  const batches: string[] = [];
  const deps = { readProfile: () => "", applyOps: async () => true,
    extractFn: async (text: string) => { batches.push(text); return fakeExtraction([]); } };

  // ① untilTs 截断：只处理前 9 轮，剩余必须计为积压（不能静默丢）
  const cut = await consolidateProfileFromWal("u1", deps, { walDir, checkpointFile, untilTs: turns[8]!.ts });
  assert.equal(cut.processed + cut.topUpProcessed, 9);
  assert.equal(cut.backlogTurns, 9, "截断之外的轮次要报积压");
  assert.equal(cut.checkpointAdvanced, true);
  assert.equal((await loadProfileCheckpoint(checkpointFile)).actors.u1, turns[8]!.ts);

  // ② 续跑：一次调用内追平剩余 9 轮
  batches.length = 0;
  const rest = await consolidateProfileFromWal("u1", deps, { walDir, checkpointFile });
  assert.equal(rest.topUpProcessed, 0, "首轮非候选已在上一段处理过，不再重复");
  assert.equal(rest.processed + rest.topUpProcessed, 9, "一次调用内追平剩余全部轮次");
  assert.equal(rest.backlogTurns, 0, "追平后积压归零");
  assert.equal(rest.backlogChars, 0);
  assert.equal(rest.segments, batches.length, "每段对应一次抽取调用");
  assert.ok(batches.length > 0 && batches.every((batch) => batch.length <= 8000), "每段不超抽取器上限");
  assert.equal((await loadProfileCheckpoint(checkpointFile)).actors.u1, turns[17]!.ts);
});

test("T2 首段必须从最早未处理轮开始，非候选不被候选跳过", async () => {  const walDir = await mkdtemp(join(tmpdir(), "wal-prefix-head-"));
  const checkpointFile = join(walDir, "checkpoint.json");
  const turns = Array.from({ length: 18 }, (_, index) => ({ actorId: "u1", ts: `2026-10-22T02:${String(index).padStart(2, "0")}:00.000Z`,
    userText: `${index}:${"原文".repeat(390)}`, profileCandidate: index > 0 }));
  await writeFile(join(walDir, "2026-10-22.jsonl"), turns.map((turn) => JSON.stringify(turn)).join("\n"), "utf8");
  let firstBatch = "";
  const deps = { readProfile: () => "", applyOps: async () => true,
    extractFn: async (text: string) => { if (!firstBatch) firstBatch = text; return fakeExtraction([]); } };
  const stats = await consolidateProfileFromWal("u1", deps, { walDir, checkpointFile });
  assert.equal(stats.topUpProcessed, 1, "唯一的非候选轮（index 0）必须被处理");
  assert.ok(firstBatch.includes("0:原文"), "首段从最早一轮开始，不能为了候选跳过它");
});

test("T2 async side-channel failure never advances checkpoint and successful retry does", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-side-channel-"));
  const checkpointFile = join(walDir, "checkpoint.json");
  await seedWal(walDir);
  const deps = { readProfile: () => "", applyOps: async () => true,
    extractFn: async () => ({ ...fakeExtraction([]), facts: [{ field: "职业", value: "后端开发" }] }),
    applySideChannels: async () => { throw new Error("durable write failed"); } };
  await assert.rejects(consolidateProfileFromWal("u1", deps, { walDir, checkpointFile }), /durable write failed/);
  assert.equal((await loadProfileCheckpoint(checkpointFile)).actors.u1, undefined);
  const success = await consolidateProfileFromWal("u1", { ...deps, applySideChannels: async () => {} }, { walDir, checkpointFile });
  assert.equal(success.checkpointAdvanced, true);
});

/* ── P0-2：夜间任务 actor 枚举纳入 turn-wal ─────────────────── */

test("listWalActorIdsSync：只收有画像候选标记的 actor，过滤 ephemeral 与纯测试流", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-actors-"));
  const day = "2026-11-30";
  const rows = [
    // 真实用户：有候选标记 → 必须进
    { actorId: "local_user", ts: `${day}T10:00:00.000Z`, userText: "我搬到兴义了", profileCandidate: true },
    // 真实用户 2：只有高信号 → 也进
    { actorId: "someone@qq.com", ts: `${day}T10:01:00.000Z`, userText: "记一下我喜欢美式", highSignal: true },
    // 闲聊流：无任何标记 → 不进（避免夜间白跑 LLM）
    { actorId: "chat-only", ts: `${day}T10:02:00.000Z`, userText: "今天天气不错" },
    // ephemeral 占位身份：即使有候选也不进
    { actorId: "anonymous", ts: `${day}T10:03:00.000Z`, userText: "我叫张三", profileCandidate: true },
  ];
  await writeFile(join(walDir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");

  const ids = listWalActorIdsSync({ walDir, days: 3 });
  assert.deepEqual(ids.sort(), ["local_user", "someone@qq.com"]);

  const all = listWalActorIdsSync({ walDir, days: 3, requireCandidate: false });
  assert.equal(all.includes("chat-only"), true, "requireCandidate=false 时收全天文件 actor");
  assert.equal(all.includes("anonymous"), false, "ephemeral 恒排除");
});

test("listWalActorIdsSync：漏标但活跃的真实账号要纳入，压测流不纳入", async () => {
  const walDir = await mkdtemp(join(tmpdir(), "wal-actors-active-"));
  const day = "2026-11-30";
  const rows: Array<Record<string, unknown>> = [];
  // 真实账号：6 轮全部没命中 hint（无候选标记），但确实在聊 → topUp 兜底应纳入
  for (let i = 0; i < 6; i++) {
    rows.push({ actorId: "local_user", ts: `${day}T11:0${i}:00.000Z`, userText: `随便聊聊第${i}句` });
  }
  // 压测流：20 轮无候选 → 不进（白烧 token）
  for (let i = 0; i < 20; i++) {
    rows.push({ actorId: "style-gate-test", ts: `${day}T12:${String(i).padStart(2, "0")}:00.000Z`, userText: `压测第${i}句` });
  }
  // 偶发一条：不足活跃阈值 → 不进
  rows.push({ actorId: "one-off-visitor", ts: `${day}T13:00:00.000Z`, userText: "路过" });
  await writeFile(join(walDir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");

  const ids = listWalActorIdsSync({ walDir, days: 3 });
  assert.equal(ids.includes("local_user"), true, "漏标但活跃的真实账号必须纳入（否则永远是盲区）");
  assert.equal(ids.includes("style-gate-test"), false, "压测身份即使轮数多也不纳入");
  assert.equal(ids.includes("one-off-visitor"), false, "不足活跃阈值不纳入");
});

test("packTurnsIntoSegments：按预算切段且段内连续，超长单轮独占一段", () => {
  const turn = (i: number, len = 100): TurnWalEntry => ({
    ts: `2026-11-30T${String(i).padStart(2, "0")}:00:00.000Z`,
    userText: "x".repeat(len), assistantText: "", highSignal: false, candidate: true,
  });
  const render = (t: TurnWalEntry) => t.userText;
  const segments = packTurnsIntoSegments([turn(1), turn(2), turn(3), turn(4)], render, 250);
  assert.equal(segments.length, 2, "100×2 放得下，第三轮超预算另起一段");
  assert.deepEqual(segments.flat().map((t) => t.ts), [turn(1).ts, turn(2).ts, turn(3).ts, turn(4).ts], "不丢轮次、保持时间序");

  const huge = packTurnsIntoSegments([turn(1, 9999), turn(2)], render, 250);
  assert.equal(huge.length, 2, "超预算首轮独占一段，不能死循环");
  assert.equal(huge[0]!.length, 1);
});
