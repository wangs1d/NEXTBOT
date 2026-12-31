/**
 * 统一检索索引（recall-index）与 unified-recall 集成契约（2026-12-31 夜）。
 *
 * 锁定：
 *  1. 一次查询覆盖 episodic + history（session 过滤、窗口去重、显式回忆才回退历史）；
 *  2. 增量同步：源修订号不变跳过，变了才 upsert/删除过期文档；
 *  3. 混合检索：FTS5 BM25 + 向量（已缓存文档向量）RRF 融合，向量通道可召回无词面重叠命中；
 *  4. 门控配置化 / 索引开关回滚。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";
import { RecallIndex, isRecallIndexEnabled } from "../src/services/recall-index.js";
import { unifiedRecall } from "../src/agent/unified-recall.js";
import { resolveEmbeddingModel } from "../src/services/openai-embedding-client.js";

function makeTmpDir(): string {
  const base = join(process.cwd(), "test", ".tmp-recall-index");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makePersistence(threads: Array<{ sessionId: string; updatedAt: number; messages: Array<{ role: "user" | "assistant"; content: string }> }>) {
  return {
    getActorThreads(actorId: string) {
      return actorId === "u-idx" ? threads : [];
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

test("索引：一次查询覆盖 episodic + history，session 过滤与过期文档清理正确", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  const index = new RecallIndex(":memory:");
  try {
    const sid = "s-idx";
    gw.reconcileTaskAfterTurn(sid, "之前说的那个方案选 B 路线，周三上线", "好的，选 B 路线，周三上线。");
    for (let i = 0; i < 6; i++) gw.reconcileTaskAfterTurn(sid, `闲聊第 ${i} 轮：今天天气不错`, "是挺好的。");
    const persistence = makePersistence([
      HOTEL_THREAD,
      {
        sessionId: sid,
        updatedAt: Date.now(),
        messages: [{ role: "user", content: "当前会话里也提到和平饭店，但历史检索应排除当前会话" }],
      },
    ]);

    const sync1 = index.ensureSynced({
      actorId: "u-idx",
      sessionId: sid,
      gateway: gw as never,
      persistence: persistence as never,
      primary: null,
      now: 1000,
    });
    assert.equal(sync1.skipped, false);
    assert.ok(sync1.episodic > 0, "应同步当前会话轮次");
    assert.ok(sync1.history > 0, "应同步历史原文");

    // 修订号不变 → 跳过
    const sync2 = index.ensureSynced({
      actorId: "u-idx",
      sessionId: sid,
      gateway: gw as never,
      persistence: persistence as never,
      primary: null,
      now: 2000,
    });
    assert.equal(sync2.skipped, true, "源未变化时不重复对账");
    assert.equal(sync2.episodic, 0);

    // 一次查询（episodic=当前会话 + history=排除当前会话）同时命中两类
    const combined = index.search({
      actorId: "u-idx",
      query: "和平饭店 方案 B 路线",
      kinds: ["episodic", "history"],
      includeSessionId: sid,
      excludeSessionId: sid,
      limit: 10,
    });
    assert.ok(combined.some((h) => h.docKind === "history" && h.text.includes("和平饭店")), "应命中历史和平饭店");
    assert.ok(combined.some((h) => h.docKind === "episodic" && h.text.includes("B 路线")), "应命中当前会话 B 路线");
    assert.ok(
      !combined.some((h) => h.docKind === "history" && h.text.includes("但历史检索应排除当前会话")),
      "history 不得包含当前会话消息",
    );

    // 只查 history 且排除当前会话：当前会话里的和平饭店不得出现
    const histOnly = index.search({
      actorId: "u-idx",
      query: "和平饭店",
      kinds: ["history"],
      excludeSessionId: sid,
      limit: 10,
    });
    assert.ok(histOnly.length > 0);
    assert.ok(histOnly.every((h) => h.sessionId === "old-session"));

    // 修剪后源变化 → 过期文档被清理
    // 模拟历史线程被删除
    const sync3 = index.ensureSynced({
      actorId: "u-idx",
      sessionId: sid,
      gateway: gw as never,
      persistence: makePersistence([]) as never,
      primary: null,
      now: 3000,
    });
    assert.equal(sync3.skipped, false);
    const histAfter = index.search({
      actorId: "u-idx",
      query: "和平饭店",
      kinds: ["history"],
      excludeSessionId: sid,
      limit: 10,
    });
    assert.equal(histAfter.length, 0, "历史源清空后索引里的旧 history 文档必须删除");
  } finally {
    index.close();
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("集成：统一召回优先走索引，隐式命中/噪声门控/跨会话显式回退/窗口去重语义保持不变", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  const index = new RecallIndex(":memory:");
  try {
    const sid = "s-int";
    gw.reconcileTaskAfterTurn(
      sid,
      "我下周末打算去苏州徒步，顺便去平江路逛逛，我平时放松喜欢出去走走",
      "苏州不错，徒步记得穿舒服的鞋。",
    );
    gw.reconcileTaskAfterTurn(sid, "下周同学聚会安排在周五晚上，地点还没定", "好的，周五晚上，地点待定。");
    const persistence = makePersistence([HOTEL_THREAD]);

    const base = {
      actorId: "u-idx",
      sessionId: sid,
      scene: "prompt" as const,
      deps: {
        gateway: gw as never,
        persistence: persistence as never,
        primary: null,
        skipSemantic: true,
        windowText: "",
        recallIndex: index,
      },
    };

    for (const q of ["这周末想放松一下，有什么建议", "我想出去走走", "周末去哪儿玩比较好"]) {
      const res = await unifiedRecall({ ...base, query: q });
      assert.equal(res.cue, "implicit", `${q} 应走隐式自动召回`);
      assert.ok(res.hits.length > 0, `${q} 应召回相关轮次`);
      assert.ok(/苏州|徒步|平江路/.test(res.hits[0]!.snippet), `${q} 命中内容应相关`);
      assert.ok(res.hits.every((h) => h.channels.includes("recall_index")), "命中应来自统一检索索引");
      assert.equal(res.hits[0]!.explicit, false);
    }

    for (const q of ["今天天气真好", "推荐点好吃的", "帮我看看这个 bug 怎么修", "下周五我要开会"]) {
      const res = await unifiedRecall({ ...base, query: q });
      assert.equal(res.hits.length, 0, `${q} 属噪声不应注入（index）`);
    }

    // 显式回忆 + 新会话无 episodic → 跨会话 history 命中「和平饭店」
    for (const q of ["还记得上次那家酒店叫什么吗", "之前订的和平饭店叫什么来着"]) {
      const res = await unifiedRecall({
        ...base,
        sessionId: "new-session",
        query: q,
      });
      assert.equal(res.cue, "explicit_recall");
      assert.ok(
        res.hits.some((h) => h.source === "history" && h.snippet.includes("和平饭店") && h.channels.includes("recall_index")),
        `${q} 应经索引回退跨会话命中`,
      );
    }

    // 窗口去重：窗口已含目标轮次 → 不再经索引重复注入
    const dup = await unifiedRecall({
      ...base,
      query: "我想出去走走",
      deps: {
        ...base.deps,
        windowText: "我下周末打算去苏州徒步，顺便去平江路逛逛，我平时放松喜欢出去走走",
      },
    });
    assert.equal(dup.hits.length, 0, "窗口已覆盖的轮次不应重复注入");

    // 工具场景 episodic top1 精确
    const tool = await unifiedRecall({
      actorId: "u-idx",
      sessionId: sid,
      query: "周五晚上同学聚会安排在哪",
      scene: "tool",
      scope: "episodic",
      limit: 3,
      deps: {
        gateway: gw as never,
        persistence: null,
        primary: null,
        skipSemantic: true,
        windowText: "",
        recallIndex: index,
      },
    });
    assert.ok(tool.hits.length > 0);
    assert.ok(tool.hits[0]!.snippet.includes("同学聚会"), "索引工具召回 top1 必须是目标轮次");
    assert.ok(tool.hits.every((h) => h.snippet.includes("同学聚会")), "噪声轮次不混入 top-k");
  } finally {
    index.close();
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("混合检索：向量通道可召回与 query 无词面重叠的文档（BM25 未命中也能命中）", async () => {
  const dir = makeTmpDir();
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  const index = new RecallIndex(":memory:");
  try {
    const sid = "s-vec";
    gw.reconcileTaskAfterTurn(sid, "帮我订了外滩那家老饭店，周六入住", "好的，已经订好。");
    gw.reconcileTaskAfterTurn(sid, "今天天气不错，去公园走了走", "挺好。");
    const persistence = makePersistence([HOTEL_THREAD]);
    index.ensureSynced({
      actorId: "u-idx",
      sessionId: sid,
      gateway: gw as never,
      persistence: persistence as never,
      primary: null,
    });
    const doc = index
      .search({ actorId: "u-idx", query: "外滩 老饭店", kinds: ["episodic"], includeSessionId: sid, limit: 5 })
      .find((h) => h.docKind === "episodic" && h.text.includes("老饭店"));
    assert.ok(doc, "先词法找到目标文档");
    // 给目标文档缓存一个向量（模拟已回填）
    index.cacheVectors("u-idx", [{ docKind: "episodic", docId: doc!.docId, vector: [1, 0, 0, 0] }], resolveEmbeddingModel());

    const res = await unifiedRecall({
      actorId: "u-idx",
      sessionId: sid,
      query: "还记得上次住的地方吗",
      scene: "prompt",
      deps: {
        gateway: gw as never,
        persistence: null,
        primary: null,
        skipSemantic: false,
        windowText: "",
        recallIndex: index,
        embedQuery: async () => [1, 0, 0, 0],
      },
    });
    assert.equal(res.cue, "explicit_recall");
    const hit = res.hits.find((h) => h.snippet.includes("老饭店"));
    assert.ok(hit, "query 与原文无词面重叠时，向量通道应召回该轮");
    assert.ok(hit!.channels.includes("vector"), "命中渠道应含 vector");
  } finally {
    index.close();
    try { await gw.flush(); } catch { /* ignore */ }
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("索引开关回滚：AGENT_RECALL_INDEX 显式控制", () => {
  const prev = process.env.AGENT_RECALL_INDEX;
  try {
    process.env.AGENT_RECALL_INDEX = "0";
    assert.equal(isRecallIndexEnabled(), false);
    process.env.AGENT_RECALL_INDEX = "1";
    assert.equal(isRecallIndexEnabled(), true);
    delete process.env.AGENT_RECALL_INDEX;
    assert.equal(isRecallIndexEnabled(), false, "测试进程默认关闭（需要显式启用或注入）");
  } finally {
    if (prev === undefined) delete process.env.AGENT_RECALL_INDEX;
    else process.env.AGENT_RECALL_INDEX = prev;
  }
});
