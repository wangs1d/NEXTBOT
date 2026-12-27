/**
 * 记忆检索 Query 改写（动态多路召回）测试：解析清洗、LLM 注入替身、召回内核候选合并。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { getMemoryRecallKernel, setRecallRerankerForTest } from "../src/memory-primary/recall-kernel.js";
import {
  clearMemoryQueryRewriteCache,
  parseQueryRewrites,
  rewriteMemoryQuery,
  setMemoryQueryRewriterForTest,
} from "../src/memory-primary/query-rewrite.js";

const ACTOR = "rewrite-user-king";

function lexicalEmbed(inputs: string[]): Promise<number[][]> {
  const dim = 64;
  return Promise.resolve(inputs.map((text) => {
    const v = new Array<number>(dim).fill(0);
    for (const ch of text.toLowerCase().match(/[\u4e00-\u9fa5]/g) ?? []) {
      v[ch.codePointAt(0)! % dim] += 1;
    }
    const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
    return v.map((x) => x / norm);
  }));
}

test("parseQueryRewrites：去编号/项目符号/引号、按紧凑文本去重、丢弃与原句等价及超长条目", () => {
  const out = parseQueryRewrites(
    [
      "1. 职业 工作",
      "- 靠什么谋生",
      "“职业：工作”",
      "职业工作",
      "我靠什么吃饭？",
      "靠什么谋生！",
      "这行字特别特别长".repeat(10),
    ].join("\n"),
    "我靠什么吃饭",
  );
  assert.deepEqual(out, ["职业 工作", "靠什么谋生"]);
});

test("rewriteMemoryQuery：同一问题标点变体/并发请求只触发一次上游，后续命中缓存", async () => {
  clearMemoryQueryRewriteCache();
  let calls = 0;
  setMemoryQueryRewriterForTest(async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return ["1. 职业 工作", "2. 职业工作", "3. 谋生方式", "4. 我靠什么吃饭？"];
  });
  try {
    const [a, b] = await Promise.all([
      rewriteMemoryQuery("我靠什么吃饭", { actorId: ACTOR }),
      rewriteMemoryQuery("我靠什么吃饭？", { actorId: ACTOR }),
    ]);
    const c = await rewriteMemoryQuery("  我靠什么吃饭??  ", { actorId: ACTOR });
    assert.equal(calls, 1, "并发与标点变体共享同一次上游调用");
    assert.deepEqual(a, ["职业 工作", "谋生方式"]);
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
  } finally {
    setMemoryQueryRewriterForTest(null);
    clearMemoryQueryRewriteCache();
  }
});

test("rewriteMemoryQuery：使用注入改写器并解析输出；空查询返回空", async () => {
  clearMemoryQueryRewriteCache();
  setMemoryQueryRewriterForTest(async (q) => (q.includes("吃饭") ? ["1. 职业 工作", "2. 谋生方式"] : null));
  try {
    const variants = await rewriteMemoryQuery("我靠什么吃饭", { actorId: ACTOR });
    assert.deepEqual(variants, ["职业 工作", "谋生方式"]);
    assert.deepEqual(await rewriteMemoryQuery("", { actorId: ACTOR }), []);
  } finally {
    setMemoryQueryRewriterForTest(null);
    clearMemoryQueryRewriteCache();
  }
});

test("召回内核：首轮低置信时 Query 改写产生额外检索路，候选并入精排池", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-rewrite-"));
  const primary = new MemoryPrimaryService(new MemoryPrimaryStore(join(dir, "m.db")), {
    now: () => "2026-12-25T10:00:00.000Z",
    embed: lexicalEmbed,
  });
  try {
    primary.recordFact(ACTOR, { predicate: "职业", value: "产品经理", statement: "我是做产品的", manual: true });
    primary.recordFact(ACTOR, { predicate: "宠物", value: "猫", statement: "家里养了只猫", manual: true });
    for (let i = 0; i < 10; i++) await primary.flushVectorOutbox(50);

    let rerankTexts: string[] = [];
    setMemoryQueryRewriterForTest(async (q) => (q.includes("吃饭") ? ["职业 工作"] : []));
    setRecallRerankerForTest(async (query, texts) => {
      rerankTexts = texts;
      return texts.map((text, index) => ({
        index,
        relevance: /职业|产品经理/.test(text) ? 1 : 0.1,
      }));
    });
    try {
      const res = await getMemoryRecallKernel(primary).recall({
        actorId: ACTOR,
        query: "我靠什么吃饭",
        scene: "tool",
        limit: 5,
      });
      const job = res.hits.find((h) => h.predicate === "职业");
      assert.ok(job, "改写路召回到职业事实");
      assert.ok(job!.channels.includes("rewrite"), "命中记录带 rewrite 通道");
      assert.equal(res.hits[0]?.predicate, "职业", "重排后职业排第一");
      assert.equal(rerankTexts.length, new Set(rerankTexts).size, "精排输入无重复文本");
      assert.equal(res.hits.length, new Set(res.hits.map((h) => h.id)).size, "结果无重复事实");
    } finally {
      setMemoryQueryRewriterForTest(null);
      setRecallRerankerForTest(null);
      clearMemoryQueryRewriteCache();
    }
  } finally {
    primary.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});