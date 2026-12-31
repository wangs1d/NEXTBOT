import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";
import { unifiedRecall } from "../src/agent/unified-recall.js";
import { detectRecallCue } from "../src/agent/recall-cue.js";
import { unifiedRecallSync } from "../src/agent/unified-recall.js";

function makeTmpDir(): string {
  const base = join(process.cwd(), "test", ".tmp-unified-recall");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makePersistence(threads: Array<{ sessionId: string; updatedAt: number; messages: Array<{ role: "user" | "assistant"; content: string }> }>) {
  return {
    getActorThreads(actorId: string) {
      return actorId === "u-test" ? threads : [];
    },
  };
}

const HOTEL_THREAD = {
  sessionId: "old-session",
  updatedAt: Date.UTC(2026, 11, 28, 2, 0),
  messages: [
    { role: "user" as const, content: "[ts:2026-12-28T10:00:00+08:00]\n帮我订上海外滩的和平饭店，周六入住两晚" },
    { role: "assistant" as const, content: "[ts:2026-12-28T10:00:05+08:00]\n好的，和平饭店，周六入住两晚。" },
  ],
};

test("隐式自动召回：无明显线索时命中相关记忆，噪声不注入", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  try {
    const sid = "s-implicit";
    gw.reconcileTaskAfterTurn(
      sid,
      "我下周末打算去苏州徒步，顺便去平江路逛逛，我平时放松喜欢出去走走",
      "苏州不错，徒步记得穿舒服的鞋。",
    );
    gw.reconcileTaskAfterTurn(sid, "下周同学聚会安排在周五晚上，地点还没定", "好的，周五晚上，地点待定。");
    const base = {
      actorId: "u-test",
      sessionId: sid,
      scene: "prompt" as const,
      deps: { gateway: gw as never, skipSemantic: true, primary: null, persistence: null, windowText: "" },
    };

    for (const q of ["这周末想放松一下，有什么建议", "我想出去走走", "周末去哪儿玩比较好"]) {
      const res = await unifiedRecall({ ...base, query: q });
      assert.equal(res.cue, "implicit", `${q} 应走隐式自动召回`);
      assert.ok(res.hits.length > 0, `${q} 应召回相关轮次`);
      assert.ok(/苏州|徒步|平江路/.test(res.hits[0]!.snippet), `${q} 命中内容应相关`);
      assert.equal(res.hits[0]!.explicit, false, "隐式命中不得标为显式");
    }

    for (const q of ["今天天气真好", "推荐点好吃的", "帮我看看这个 bug 怎么修", "下周五我要开会"]) {
      const res = await unifiedRecall({ ...base, query: q });
      assert.equal(res.hits.length, 0, `${q} 属噪声不应注入`);
    }
  } finally {
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("隐式自动召回可用环境变量回滚关闭", async () => {
  const prev = process.env.AGENT_IMPLICIT_RECALL;
  process.env.AGENT_IMPLICIT_RECALL = "0";
  try {
    const res = await unifiedRecall({
      actorId: "u-test",
      sessionId: "s-off",
      query: "这周末想放松一下",
      scene: "prompt",
      deps: { skipSemantic: true, primary: null, persistence: null, windowText: "" },
    });
    assert.equal(res.cue, null);
    assert.equal(res.hits.length, 0);
    assert.equal(res.dropped[0]?.reason, "no_cue");
  } finally {
    if (prev === undefined) delete process.env.AGENT_IMPLICIT_RECALL;
    else process.env.AGENT_IMPLICIT_RECALL = prev;
  }
});

test("显式回忆跨会话：概念扩展让「酒店」命中旧会话「和平饭店」", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  try {
    const persistence = makePersistence([HOTEL_THREAD]);
    for (const q of [
      "还记得上次那家酒店叫什么吗",
      "上次说的上海那家酒店是哪家来着，我忘了",
      "之前订的和平饭店叫什么来着",
    ]) {
      const res = await unifiedRecall({
        actorId: "u-test",
        sessionId: "new-session",
        query: q,
        scene: "prompt",
        deps: { gateway: gw as never, persistence: persistence as never, skipSemantic: true, primary: null, windowText: "" },
      });
      assert.equal(res.cue, "explicit_recall");
      assert.ok(res.hits.some((h) => h.source === "history" && h.snippet.includes("和平饭店")), `${q} 应回退跨会话命中`);
    }
  } finally {
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("工具召回走同一权威源：只返回最高相关内容，噪声排在门外", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  try {
    const sid = "s-tool";
    for (const t of [
      "周五的天气不太好，注意带伞",
      "公司周五下午有培训，通知已发群里",
      "我周五可能要加班，晚点回你",
      "周五地铁人很多，建议早点出门",
      "上周五看了一部电影，还不错",
    ]) {
      gw.reconcileTaskAfterTurn(sid, t, "好的，收到。");
    }
    gw.reconcileTaskAfterTurn(sid, "下周同学聚会安排在周五晚上，地点还没定", "好的，周五晚上，地点待定。");
    const res = await unifiedRecall({
      actorId: "u-test",
      sessionId: sid,
      query: "周五晚上同学聚会安排在哪",
      scene: "tool",
      scope: "episodic",
      limit: 3,
      deps: { gateway: gw as never, skipSemantic: true, primary: null, persistence: null, windowText: "" },
    });
    assert.ok(res.hits.length > 0, "应返回命中");
    assert.ok(res.hits[0]!.snippet.includes("同学聚会"), "top1 必须是目标轮次");
    assert.ok(res.hits.every((h) => h.snippet.includes("同学聚会")), "弱噪声轮次不应混入 top-k");

    const persistence = makePersistence([HOTEL_THREAD]);
    const hist = await unifiedRecall({
      actorId: "u-test",
      sessionId: "new-session",
      query: "还记得上次那家酒店叫什么吗",
      scene: "tool",
      scope: "history",
      limit: 3,
      deps: { persistence: persistence as never, skipSemantic: true, primary: null },
    });
    assert.ok(hist.hits.some((h) => h.snippet.includes("和平饭店")), "跨会话工具检索应命中和平饭店");
  } finally {
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("用户明确翻篇时不触发任何召回；回指走统一同步入口", async () => {
  const suppressed = await unifiedRecall({
    actorId: "u-test",
    sessionId: "s-sup",
    query: "前面说的那个不用了，别再提了",
    scene: "prompt",
    deps: { skipSemantic: true, primary: null, persistence: null, windowText: "" },
  });
  assert.equal(suppressed.hits.length, 0);
  assert.equal(suppressed.dropped[0]?.reason, "suppressed_by_user");
  assert.equal(detectRecallCue("前面说的那个不用了，别再提了"), null);

  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  try {
    const sid = "s-adapter";
    gw.reconcileTaskAfterTurn(sid, "之前说的那个方案选 B 路线，周三上线", "好的，选 B 路线，周三上线。");
    for (let i = 0; i < 10; i++) gw.reconcileTaskAfterTurn(sid, `闲聊第 ${i} 轮：今天天气不错`, "是挺好的。");
    const res = unifiedRecallSync({
      sessionId: sid,
      query: "前面说的那个方案再确认一下",
      scene: "prompt",
      disableImplicit: true,
      deps: {
        windowText: "闲聊第 9 轮：今天天气不错",
        gateway: {
          searchEpisodicScored: (sessionId, query, k) => gw.searchEpisodicScored(sessionId, query, k ?? 8),
          getEpisodes: (sessionId) => gw.getEpisodes(sessionId),
        },
        primary: null,
        persistence: null,
        skipSemantic: true,
      },
    });
    assert.equal(res.cue, "anaphora");
    assert.ok(res.hits.some((h) => h.snippet.includes("B 路线")), "统一召回应命中窗口外目标");
  } finally {
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});
