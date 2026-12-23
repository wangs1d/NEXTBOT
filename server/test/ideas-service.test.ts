/**
 * 想法建议服务（2026-12-20，动态页想法卡 / 想法页背后的逻辑层）。
 *
 * 锁住的契约：
 *   1. 两路输入：后台扫描信息源 + Agent 最近与用户的对话，都进模型上下文；
 *   2. 不和其他页面内容重合：日程 / 目标 / 动态页卡片 / 已主动说过的话 / 已有想法
 *      都作为禁止重复清单进 prompt，且输出落地前再过确定性重合闸；
 *   3. 节流：冷却 + 输入指纹不变时不重复调模型；
 *   4. 被「让它去办」采用（markTargeted）后不再返回；按 actor 落盘隔离。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  IDEAS_SYSTEM_RULES,
  IdeasService,
  overlapsBlockedText,
  parseIdeasOutput,
  pickRandomDelayMs,
  type IdeasBlockedSurface,
  type IdeasScanItem,
  type IdeasServiceDeps,
  type IdeasTurn,
} from "../src/proactivity/ideas/ideas-service.js";
import { buildIdeaCard } from "../src/proactivity/ideas/idea-card.js";
import { handleCardActionEvent } from "../src/ws/handlers/card-action.js";

type Captured = { sessionId: string; prompt: string; opts: Record<string, unknown> | undefined };

function fakeProvider(reply: string | (() => string), captured: Captured[]) {
  return {
    id: "fake",
    displayLabel: "fake",
    isEnabled: () => true,
    streamCompletion: async (
      sessionId: string,
      userTurn: { text?: string },
      onDelta: (d: string) => void,
      _tools?: unknown,
      opts?: Record<string, unknown>,
    ) => {
      captured.push({ sessionId, prompt: String(userTurn?.text ?? ""), opts });
      const out = typeof reply === "function" ? reply() : reply;
      onDelta(out);
      return out;
    },
  } as never;
}

const NOW = Date.parse("2026-12-20T20:00:00+08:00");

function baseDeps(overrides: Partial<IdeasServiceDeps> = {}): IdeasServiceDeps {
  const dir = mkdtempSync(join(tmpdir(), "ideas-service-"));
  const scan: IdeasScanItem[] = [
    { source: "短信", at: NOW - 2 * 3600_000, text: "美团：您本周外卖订单 9 笔，共 412 元" },
    { source: "邮件", at: NOW - 5 * 3600_000, text: "体检中心：您的体检报告已出，尿酸偏高" },
  ];
  const turns: IdeasTurn[] = [
    {
      ts: new Date(NOW - 3600_000).toISOString(),
      userText: "这周天天加班到十一点，感觉有点撑不住",
      assistantText: "辛苦了，今晚早点睡",
    },
  ];
  const blocked: IdeasBlockedSurface = {
    schedule: ["周三上午体检"],
    goals: ["每天晨跑三公里"],
    dynamics: ["顺丰速运：您的快递已到驿站，取件码 SF001"],
    spoken: ["体检报告出来了记得看一下"],
  };
  return {
    dataPath: dir,
    chat: () => fakeProvider(JSON.stringify({ ideas: [] }), []),
    actors: () => ["king"],
    collectScan: () => scan,
    collectTurns: async () => turns,
    collectMemories: () => ["身体状况：尿酸偏高，医生让少吃外卖多运动"],
    blockedSurfaces: () => blocked,
    now: () => NOW,
    enabled: false,
    log: () => {},
    ...overrides,
  };
}

test("生成建议：扫描来源 + 最近对话 + 禁止重复清单都进 prompt，落地后返回", async () => {
  const captured: Captured[] = [];
  const reply = JSON.stringify({
    ideas: [
      {
        text: "这周加班太晚，周五可以早点收工，好好吃顿热饭",
        topic: "作息",
        basis: "对话里说天天加班到十一点",
      },
    ],
  });
  const deps = baseDeps({ chat: () => fakeProvider(reply, captured) });
  const svc = new IdeasService(deps);
  const res = await svc.runForActor("king");
  assert.equal(res.ran, true);
  assert.equal(res.added, 1);
  assert.equal(captured.length, 1);
  const c = captured[0]!;
  assert.match(c.prompt, /美团：您本周外卖订单 9 笔/);
  assert.match(c.prompt, /体检中心：您的体检报告已出/);
  assert.match(c.prompt, /这周天天加班到十一点/);
  assert.match(c.prompt, /长期记忆/);
  assert.match(c.prompt, /身体状况：尿酸偏高/);
  assert.match(c.prompt, /日程】周三上午体检/);
  assert.match(c.prompt, /目标】每天晨跑三公里/);
  assert.match(c.prompt, /动态页卡片】顺丰速运/);
  assert.match(c.prompt, /已主动说过】体检报告出来了记得看一下/);
  assert.equal(c.opts?.ephemeralTurn, true);
  assert.equal(c.opts?.maxThreadMessages, 0);
  assert.equal(c.opts?.auditStage, "ideas_generate");

  const list = svc.list("king");
  assert.equal(list.length, 1);
  assert.equal(list[0]!.text, "这周加班太晚，周五可以早点收工，好好吃顿热饭");
  assert.equal(list[0]!.topic, "作息");
  assert.equal(svc.list("other").length, 0, "按 actor 隔离");
  rmSync(deps.dataPath, { recursive: true, force: true });
});

test("不重合闸：与日程/目标/动态卡片/已说过/已有想法重合的候选被丢弃", async () => {
  const captured: Captured[] = [];
  const reply = JSON.stringify({
    ideas: [
      { text: "周三上午体检别忘了带医保卡和身份证", topic: "健康", basis: "日程" },
      { text: "有个顺丰快递到驿站了，记得早点去取", topic: "习惯", basis: "短信" },
      { text: "体检报告出来了记得看一下", topic: "健康", basis: "已说过" },
      { text: "这周加班太晚，周五可以早点收工，好好吃顿热饭", topic: "作息", basis: "对话" },
    ],
  });
  const deps = baseDeps({ chat: () => fakeProvider(reply, captured) });
  const svc = new IdeasService(deps);
  const res = await svc.runForActor("king");
  assert.equal(res.added, 1);
  assert.equal(res.dropped, 3);
  const list = svc.list("king");
  assert.equal(list.length, 1);
  assert.match(list[0]!.text, /加班太晚/);

  // 已有想法也会被当作重复清单：同一句再生成一次也得被拦掉
  const dir2 = mkdtempSync(join(tmpdir(), "ideas-service-"));
  const singleReply = JSON.stringify({
    ideas: [{ text: "这周外卖偏多，晚饭可以多在家做", topic: "饮食" }],
  });
  let scanNow: IdeasScanItem[] = [{ source: "短信", at: NOW, text: "美团：本周外卖 9 笔" }];
  const sameSvc = new IdeasService(
    baseDeps({
      dataPath: dir2,
      chat: () => fakeProvider(singleReply, []),
      now: () => NOW,
      minRunIntervalMs: 0,
      dailyRunCap: 99,
      collectScan: () => scanNow,
      blockedSurfaces: () => ({ schedule: [], goals: [], dynamics: [], spoken: [] }),
    }),
  );
  const first = await sameSvc.runForActor("king");
  assert.equal(first.added, 1);
  scanNow = [{ source: "短信", at: NOW + 60_000, text: "又一条新扫描" }];
  const second = await sameSvc.runForActor("king");
  assert.equal(second.ran, true);
  assert.equal(second.added, 0, "已有想法不再重复生成");
  rmSync(deps.dataPath, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
});

test("节流：冷却内与输入不变时不重复调用模型；有新输入才再跑", async () => {
  const captured: Captured[] = [];
  let now = NOW;
  const scan: IdeasScanItem[] = [{ source: "短信", at: NOW - 3600_000, text: "美团：本周外卖 9 笔" }];
  const deps = baseDeps({
    now: () => now,
    collectScan: () => [...scan],
    chat: () => fakeProvider(JSON.stringify({ ideas: [] }), captured),
    minRunIntervalMs: 20 * 60_000,
  });
  const svc = new IdeasService(deps);
  const first = await svc.runForActor("king");
  assert.equal(first.ran, true);
  assert.equal(captured.length, 1);

  now = NOW + 5 * 60_000;
  assert.equal((await svc.runForActor("king")).reason, "cooldown");

  now = NOW + 30 * 60_000;
  assert.equal((await svc.runForActor("king")).reason, "unchanged");

  scan.unshift({ source: "短信", at: now - 60_000, text: "体检中心：报告已出" });
  const third = await svc.runForActor("king");
  assert.equal(third.ran, true);
  assert.equal(captured.length, 2);
  rmSync(deps.dataPath, { recursive: true, force: true });
});

test("markTargeted：被采用的想法不再返回，重启后仍生效", async () => {
  const reply = JSON.stringify({ ideas: [{ text: "这周外卖偏多，晚饭可以多在家做", topic: "饮食" }] });
  const dir = mkdtempSync(join(tmpdir(), "ideas-service-"));
  const make = () =>
    new IdeasService(
      baseDeps({
        dataPath: dir,
        chat: () => fakeProvider(reply, []),
      }),
    );
  const svc = make();
  await svc.runForActor("king");
  assert.equal(svc.list("king").length, 1);
  assert.equal(svc.markTargeted("king", "这周外卖偏多，晚饭可以多在家做"), true);
  assert.equal(svc.list("king").length, 0);

  const restarted = new IdeasService(
    baseDeps({
      dataPath: dir,
      chat: () => fakeProvider(reply, []),
    }),
  );
  assert.equal(restarted.list("king").length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("isCoveredElsewhere：旧想法与日程/动态卡片撞题时判为重合", () => {
  const deps = baseDeps();
  const svc = new IdeasService(deps);
  assert.equal(svc.isCoveredElsewhere("king", "周三上午体检"), true);
  assert.equal(svc.isCoveredElsewhere("king", "顺丰快递到驿站了，取件码 SF001"), true);
  assert.equal(svc.isCoveredElsewhere("king", "每天晨跑三公里"), true);
  assert.equal(svc.isCoveredElsewhere("king", "这周加班太晚，周末去公园走走"), false);
  rmSync(deps.dataPath, { recursive: true, force: true });
});

test("想法拆出动态页：新建议生成即回调 onCreated（主动消息卡片载体）", async () => {
  const reply = JSON.stringify({
    ideas: [{ text: "这周加班太晚，周五可以早点收工，好好吃顿热饭", topic: "作息", basis: "对话" }],
  });
  const fired: Array<{ actorId: string; ideas: Array<{ text: string; topic: string }> }> = [];
  const deps = baseDeps({
    chat: () => fakeProvider(reply, []),
    onCreated: (actorId, ideas) => fired.push({ actorId, ideas }),
  });
  const svc = new IdeasService(deps);
  const res = await svc.runForActor("king");
  assert.equal(res.ran, true);
  assert.equal(res.added, 1);
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.actorId, "king");
  assert.equal(fired[0]!.ideas.length, 1);
  assert.match(fired[0]!.ideas[0]!.text, /周五可以早点收工/);
  rmSync(deps.dataPath, { recursive: true, force: true });
});

test("默认按一星期：两次生成固定间隔 7 天，单次最多 1 条建议", async () => {
  let now = NOW;
  let scan: IdeasScanItem[] = [{ source: "短信", at: NOW, text: "美团：这周外卖 9 笔" }];
  const reply = JSON.stringify({
    ideas: [
      { text: "这周外卖点得有点多，下周可以多在家做两顿", topic: "饮食", basis: "外卖短信" },
      { text: "晚上早点收工，别天天熬到十一点", topic: "作息", basis: "外卖短信" },
    ],
  });
  const captured: Captured[] = [];
  const deps = baseDeps({
    now: () => now,
    collectScan: () => [...scan],
    chat: () => fakeProvider(reply, captured),
  });
  const svc = new IdeasService(deps);
  const first = await svc.runForActor("king");
  assert.equal(first.ran, true);
  assert.equal(first.added, 1, "每次最多采纳 1 条");
  assert.equal(first.dropped, 1);

  // 第 6 天哪怕有新输入也不生成
  now = NOW + 6 * 24 * 3600_000;
  scan = [{ source: "短信", at: now - 3600_000, text: "美团：又点了 3 单外卖" }];
  assert.equal((await svc.runForActor("king")).reason, "cooldown");

  // 满 7 天才放行
  now = NOW + 7 * 24 * 3600_000;
  const second = await svc.runForActor("king");
  assert.equal(second.ran, true);
  assert.equal(captured.length, 2);
  rmSync(deps.dataPath, { recursive: true, force: true });
});

test("旧排期迁移：短于一周的旧 nextRunAt 按周级节奏重排", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ideas-migrate-"));
  writeFileSync(
    join(dir, "ideas.json"),
    JSON.stringify({
      version: 1,
      actors: {
        king: {
          ideas: [],
          lastRunAt: NOW - 24 * 3600_000,
          // 旧 4~10 天节奏排的下次时刻：距上次仅 2 天
          nextRunAt: NOW + 24 * 3600_000,
          lastFingerprint: "",
          runDay: "",
          runCount: 0,
        },
      },
    }),
    "utf8",
  );
  let now = NOW;
  let scan: IdeasScanItem[] = [{ source: "短信", at: NOW, text: "美团：这周外卖 9 笔" }];
  const svc = new IdeasService(
    baseDeps({
      dataPath: dir,
      now: () => now,
      collectScan: () => [...scan],
      chat: () => fakeProvider(JSON.stringify({ ideas: [] }), []),
    }),
  );
  assert.equal((await svc.runForActor("king")).reason, "cooldown", "旧的下次时刻被重排为上次 + 7 天");
  now = NOW - 24 * 3600_000 + 7 * 24 * 3600_000;
  scan = [{ source: "短信", at: now - 3600_000, text: "美团：这周外卖 6 笔" }];
  assert.equal((await svc.runForActor("king")).ran, true);
  rmSync(dir, { recursive: true, force: true });
});

test("不定随机间隔：按随机区间排下一次，不再固定周期", async () => {
  // 纯函数边界：0→下限、1→上限、区间退化取该值
  assert.equal(pickRandomDelayMs(() => 0, 60_000, 180_000), 60_000);
  assert.equal(pickRandomDelayMs(() => 1, 60_000, 180_000), 180_000);
  assert.equal(pickRandomDelayMs(() => 0.5, 60_000, 180_000), 120_000);
  assert.equal(pickRandomDelayMs(() => 0.5, 90_000, 90_000), 90_000);

  const makeSvc = (dir: string, random: () => number, getNow: () => number, getScan: () => IdeasScanItem[]) =>
    new IdeasService(
      baseDeps({
        dataPath: dir,
        now: getNow,
        collectScan: getScan,
        random,
        minRunIntervalMs: 60_000,
        maxRunIntervalMs: 120_000,
        dailyRunCap: 99,
        chat: () => fakeProvider(JSON.stringify({ ideas: [] }), []),
        blockedSurfaces: () => ({ schedule: [], goals: [], dynamics: [], spoken: [] }),
      }),
    );

  // random=0 → 下一次排在下限 60s
  {
    const dir = mkdtempSync(join(tmpdir(), "ideas-rand-"));
    let now = NOW;
    const scan: IdeasScanItem[] = [{ source: "短信", at: NOW, text: "第一条扫描" }];
    const svc = makeSvc(dir, () => 0, () => now, () => [...scan]);
    assert.equal((await svc.runForActor("king")).ran, true);
    scan.unshift({ source: "短信", at: now, text: "第二条扫描" });
    now = NOW + 59_000;
    assert.equal((await svc.runForActor("king")).reason, "cooldown");
    now = NOW + 60_000;
    assert.equal((await svc.runForActor("king")).ran, true);
    rmSync(dir, { recursive: true, force: true });
  }

  // random=1 → 下一次排在上限 120s
  {
    const dir = mkdtempSync(join(tmpdir(), "ideas-rand-"));
    let now = NOW;
    const scan: IdeasScanItem[] = [{ source: "短信", at: NOW, text: "第一条扫描" }];
    const svc = makeSvc(dir, () => 1, () => now, () => [...scan]);
    assert.equal((await svc.runForActor("king")).ran, true);
    scan.unshift({ source: "短信", at: now, text: "第二条扫描" });
    now = NOW + 119_000;
    assert.equal((await svc.runForActor("king")).reason, "cooldown");
    now = NOW + 120_000;
    assert.equal((await svc.runForActor("king")).ran, true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("想法卡：idea_suggestion 卡带「让它去办」；卡内点击直接派任务并原地换「已接下」", async () => {
  const idea = { id: "idea_abc", text: "这周外卖偏多，晚饭可以多在家做", topic: "饮食", createdAt: NOW };
  const card = buildIdeaCard(idea);
  assert.equal(card["cardType"], "idea_suggestion");
  assert.equal(card["title"], idea.text);
  assert.equal(card["cardId"], "idea_abc");
  const actions = card["actions"] as Array<Record<string, unknown>>;
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!["label"], "让它去办");
  const payload = actions[0]!["payload"] as Record<string, unknown>;
  assert.equal(payload["cardAction"], "idea.delegate");

  const frames: Array<Record<string, unknown>> = [];
  const calls: Array<{ actorId: string; text: string }> = [];
  const handled = await handleCardActionEvent(
    {
      socket: { send: (s: string) => frames.push(JSON.parse(s) as Record<string, unknown>) } as never,
      boundActorId: "king",
      sendUnifiedError: () => {},
    },
    {
      messageId: "assistant-proactive-1",
      cardId: String(card["cardId"]),
      actionId: "idea.delegate",
      stage: "",
      payload: { ...payload, cardAction: undefined },
    },
    {
      goalDelegate: (actorId, text) => {
        calls.push({ actorId, text });
        return { ok: true as const, taskId: "task_123", message: "已经接下，办好会告诉你" };
      },
    },
  );
  assert.equal(handled, true);
  assert.deepEqual(calls, [{ actorId: "king", text: idea.text }]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!["type"], "card.update");
  const sentPayload = frames[0]!["payload"] as Record<string, unknown>;
  assert.equal(sentPayload["ok"], true);
  const next = sentPayload["card"] as Record<string, unknown>;
  assert.equal(next["cardType"], "idea_suggestion");
  assert.equal(next["cardId"], card["cardId"]);
  assert.equal(next["footer"], "已接下，办好会告诉你");
  assert.equal(next["actions"], undefined, "换卡后不再有按钮");
  const extra = next["extra"] as { idea: { acted: boolean; taskId?: string } };
  assert.equal(extra.idea.acted, true);
  assert.equal(extra.idea.taskId, "task_123");
});

test("重合判定与输出解析的边界", () => {
  assert.equal(overlapsBlockedText("周三上午体检", "周三上午体检别忘了带材料"), true);
  assert.equal(overlapsBlockedText("早饭经常不吃，可以把早餐放到桌边", "周三上午体检"), false);

  const parsed = parseIdeasOutput(
    '```json\n{"ideas":[{"text":"「这周外卖点得有点多，晚饭可以多在家做」","topic":"饮食"},"太短",{"text":""}]}\n```',
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.text, "这周外卖点得有点多，晚饭可以多在家做");
  assert.deepEqual(parseIdeasOutput("not json"), []);
});

test("系统规则：朗读/配音等素材不得当作本人情绪，重复请求不得过度解读", () => {
  // 2026-12-21 线上实盘：用户三次让 Agent 把一段告别文案读成语音，想法却推成
  // 「连着听了三遍、心里还没放下、晚上别闷着」——规则必须锁死这类越界解读。
  assert.match(IDEAS_SYSTEM_RULES, /朗读、配音、翻译、改写、转发、引用、续写/);
  assert.match(IDEAS_SYSTEM_RULES, /不代表他本人的经历或心情/);
  assert.match(IDEAS_SYSTEM_RULES, /重复请求 ≠ 执着/);
  assert.match(IDEAS_SYSTEM_RULES, /情绪\/人际类只认用户本人的明确表达/);
  assert.match(IDEAS_SYSTEM_RULES, /时间以输入标注为准/);
});