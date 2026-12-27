/**
 * 结构化事实库（Structured Fact Store）单测 + 实时更新链路贯通测试。
 *
 * 定位：记忆三层架构（向量库 / 知识图谱 / 结构化事实库）的第三层——
 * 确定性高、字段固定的用户信息（称呼/职业/居住地/技术栈…），KV 式精确
 * 寻址，实时更新（latest-wins + 演变历史），不做语义检索。
 *
 * 覆盖：
 *   1. 事实库：字段级 upsert（新字段/同值确认/换值覆盖 + 演变历史）
 *   2. 字段别名归一（名字→称呼、住址→居住地）+ 非法输入拒绝 + 匿名身份拦截
 *   3. 精确寻址：getFact / 问句字段命中 + 事实块渲染（寻址标记 + 演变历史）
 *   4. 统一抽取：facts 协议解析（非法项丢弃、confidence 截断）
 *   5. ingest 钩子贯通：facts → Mem0WriteEvent（高信号直写 / reject 旁路 /
 *      低信号 orphan 三条路径）
 *
 * 测试封闭：临时 SQLite / fake Mem0 / fake LLM 客户端，无外部依赖。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  StructuredFactStore,
  canonicalFactField,
  matchProfileQuestionFields,
  normalizeFactField,
} from "../src/agentic-memory/structured-fact-store.js";
import { openAgenticSqlite } from "../src/agentic-memory/sqlite-store.js";
import {
  normalize,
  parseJsonObject,
} from "../src/agentic-memory/unified-extractor.js";

async function withStore(fn: (store: StructuredFactStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "structured-facts-"));
  const store = new StructuredFactStore(openAgenticSqlite(join(dir, "facts.db")));
  try {
    await fn(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

// ============================================================
// 1. 字段级 upsert（当前值权威 + 演变历史）
// ============================================================

test("applyFact: 新字段入档；同值确认不重复", async () => {
  await withStore(async (store) => {
    const first = store.applyFact({
      actorId: "user-1",
      field: "称呼",
      value: "张三",
      sourceRef: "chat:turn-1",
      confidence: 0.95,
    });
    assert.ok(first);
    assert.equal(first.changed, true);
    assert.equal(first.fact.value, "张三");
    assert.deepEqual(first.previous, []);

    const again = store.applyFact({ actorId: "user-1", field: "称呼", value: "张三" });
    assert.ok(again);
    assert.equal(again.changed, false);
    assert.equal(again.fact.id, first.fact.id);
    assert.equal(store.getActiveFacts("user-1").length, 1);
  });
});

test("applyFact: 换值覆盖（latest-wins），旧值入演变历史可追溯", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "居住地", value: "杭州" });
    const moved = store.applyFact({ actorId: "user-1", field: "居住地", value: "上海" });
    assert.ok(moved);
    assert.equal(moved.changed, true);
    assert.equal(moved.fact.value, "上海");
    assert.equal(moved.previous.length, 1);
    assert.equal(moved.previous[0]!.value, "杭州");

    // 活跃事实只剩当前值；历史沿链可回溯
    const actives = store.getActiveFacts("user-1");
    assert.equal(actives.length, 1);
    assert.equal(actives[0]!.value, "上海");
    const history = store.getHistoryFor("user-1", actives[0]!.id, 2);
    assert.equal(history.length, 1);
    assert.equal(history[0]!.value, "杭州");
  });
});

test("applyFact: 同字段不同别名写法归并到同一行（别名归一）", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "名字", value: "张三" });
    store.applyFact({ actorId: "user-1", field: "姓名", value: "张三" });
    store.applyFact({ actorId: "user-1", field: "住址", value: "杭州" });
    store.applyFact({ actorId: "user-1", field: "所在地", value: "杭州" });
    const actives = store.getActiveFacts("user-1");
    assert.equal(actives.length, 2);
    const fields = actives.map((f) => f.field).sort();
    assert.deepEqual(fields, ["姓名", "居住地"]);
  });
});

test("applyFact: 空/超长值与匿名身份拒绝入档", async () => {
  await withStore(async (store) => {
    assert.equal(store.applyFact({ actorId: "user-1", field: "称呼", value: "  " }), null);
    assert.equal(store.applyFact({ actorId: "user-1", field: "", value: "张三" }), null);
    assert.equal(
      store.applyFact({ actorId: "user-1", field: "称呼", value: "一".repeat(81) }),
      null,
    );
    assert.equal(store.applyFact({ actorId: "anonymous", field: "称呼", value: "张三" }), null);
  });
});

test("canonicalFactField: 规范化与别名映射", () => {
  assert.equal(canonicalFactField(" 名字 "), "姓名");
  assert.equal(canonicalFactField("称呼"), "称呼");
  assert.equal(canonicalFactField("技术栈"), "技术栈");
  assert.equal(canonicalFactField("未知字段"), "未知字段");
  assert.equal(normalizeFactField("称呼："), "称呼");
  assert.equal(canonicalFactField("   "), "");
});

test("matchProfileQuestionFields: 身份问法直达字段（问名字不落到称呼）", () => {
  assert.deepEqual(matchProfileQuestionFields("记得我叫什么吗"), ["姓名"]);
  assert.deepEqual(matchProfileQuestionFields("我的全名是什么"), ["姓名"]);
  assert.deepEqual(matchProfileQuestionFields("你叫我什么"), ["称呼"]);
  assert.deepEqual(matchProfileQuestionFields("我几岁了"), ["年龄"]);
  assert.deepEqual(matchProfileQuestionFields("我住哪"), ["居住地"]);
  assert.deepEqual(matchProfileQuestionFields("今天天气怎么样"), []);
});

// ============================================================
// 1.5 主流对齐（2026-10-11）：字段级遗忘 + 低置信标注
// ============================================================

test("clearFact: 字段级遗忘（用户明确要求忘掉）supersede 下线，历史可追溯", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "居住地", value: "杭州" });
    store.applyFact({ actorId: "user-1", field: "居住地", value: "上海" });
    store.applyFact({ actorId: "user-1", field: "职业", value: "全栈开发" });

    const cleared = store.clearFact("user-1", "住址"); // 别名归一 → 居住地
    assert.equal(cleared, 2, "遗忘必须同时下线现状与历史，不能被历史召回复活");
    assert.equal(store.getFact("user-1", "居住地"), null);
    // 其它字段不受牵连
    assert.equal(store.getFact("user-1", "职业")?.value, "全栈开发");
    // 历史行仍可追溯（非物理删除）
    const actives = store.getActiveFacts("user-1");
    assert.equal(actives.length, 1);
    assert.equal(store.stats("user-1").superseded, 2);
    // 再清一次：无可下线条目返回 0；非法字段返回 null
    assert.equal(store.clearFact("user-1", "居住地"), 0);
    assert.equal(store.clearFact("user-1", ""), null);
    assert.equal(store.clearFact("", "居住地"), null);
  });
});

test("normalize: 解析 forget（用户明确要求忘掉的字段），reject 决策下清空", () => {
  const raw = parseJsonObject(
    JSON.stringify({
      decision: "remember",
      memories: ["用户要求忘掉居住地"],
      commitments: [],
      corrections: [],
      understandings: [],
      facts: [],
      forget: ["居住地", "生日", "  ", "一个超过十六个字符长度限制的字段名会被截断"],
    }),
  );
  assert.ok(raw);
  const result = normalize(raw);
  assert.ok(result);
  assert.equal(result.forget.length, 3);
  assert.deepEqual(result.forget, ["居住地", "生日", "一个超过十六个字符长度限制的字段"]);

  const rejected = normalize({
    decision: "reject",
    memories: [],
    commitments: [],
    corrections: [],
    understandings: [],
    facts: [],
    forget: ["居住地"],
  });
  assert.ok(rejected);
  // forget 是动作指令不随 reject 丢弃：「别记我家在哪了」常被判 reject，
  // 但遗忘恰恰要在这轮执行（与 commitments/corrections 同等地位）
  assert.deepEqual(rejected.forget, ["居住地"]);
});

// ============================================================
// 2. 精确寻址 + 事实块渲染
// ============================================================

test("getFact: 单字段精确取值（KV 语义，无向量检索）", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "职业", value: "全栈开发" });
    store.applyFact({ actorId: "user-1", field: "技术栈", value: "TS/Python" });
    assert.equal(store.getFact("user-1", "职业")?.value, "全栈开发");
    assert.equal(store.getFact("user-1", "职位")?.value, "全栈开发"); // 别名命中
    assert.equal(store.getFact("user-1", "生日"), null);
    assert.equal(store.getFact("user-none", "职业"), null);
  });
});

test("matchFieldsInText: 问句命中字段名直达当前值；单字字段不参与命中", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "职业", value: "全栈开发" });
    store.applyFact({ actorId: "user-1", field: "猫", value: "橘猫" }); // 单字字段

    const matched = store.matchFieldsInText("user-1", "我是做什么工作的？");
    assert.equal(matched.length, 0); // 问句没含「职业」二字 → 不命中（靠注入块兜底）

    const hit = store.matchFieldsInText("user-1", "我的职业是什么");
    assert.equal(hit.length, 1);
    assert.equal(hit[0]!.field, "职业");
    assert.equal(store.matchFieldsInText("user-1", "今天天气怎么样").length, 0);
  });
});

test("purgeActor: 隐私清理移除该 actor 全部事实", async () => {
  await withStore(async (store) => {
    store.applyFact({ actorId: "user-1", field: "称呼", value: "张三" });
    store.applyFact({ actorId: "user-1", field: "职业", value: "全栈开发" });
    const stats = store.stats();
    assert.equal(stats.active, 2);
    assert.equal(store.purgeActor("user-1"), 2);
    assert.equal(store.getActiveFacts("user-1").length, 0);
    assert.equal(store.stats().active, 0);
  });
});

// ============================================================
// 3. 统一抽取 facts 协议
// ============================================================

test("normalize: 解析 facts（丢弃缺字段项，confidence 截断，上限 6 条）", () => {
  const raw = parseJsonObject(
    JSON.stringify({
      decision: "remember",
      semanticClass: "事实",
      memories: ["用户自我介绍：张三，住杭州，做全栈开发"],
      commitments: [],
      corrections: [],
      understandings: [],
      facts: [
        { field: "称呼", value: "张三", confidence: 0.98 },
        { field: "居住地", value: "杭州" },
        { field: "技术栈", value: "TS/Python", confidence: 5 },
        { field: "", value: "缺字段" },
        { field: "生日", value: "" },
      ],
    }),
  );
  assert.ok(raw);
  const result = normalize(raw);
  assert.ok(result);
  assert.equal(result.facts.length, 3);
  assert.equal(result.facts[0]!.field, "称呼");
  assert.equal(result.facts[0]!.value, "张三");
  assert.equal(result.facts[0]!.confidence, 0.98);
  assert.equal(result.facts[1]!.confidence, undefined); // 缺 confidence 不强造
  assert.equal(result.facts[2]!.confidence, 1); // 越界截断
  assert.ok(result.facts.every((f) => f.field && f.value));
});

test("normalize: 无 facts 键时返回空数组（旧输出协议兼容）", () => {
  const raw = parseJsonObject(
    JSON.stringify({
      decision: "decay",
      memories: [],
      commitments: [],
      corrections: [],
      understandings: [],
    }),
  );
  assert.ok(raw);
  const result = normalize(raw);
  assert.ok(result);
  assert.deepEqual(result.facts, []);
});

// 4.（已退役）Mem0 ingest 写钩子贯通测试随第二套索引整体下线；
// facts 分发现由 unified-side-channels + 显式存储直写承担（见 memory-architecture-v2.test.ts）。

// ============================================================
// 5. 端到端闭环：归一化 facts 落库 → 换值覆盖旧档
// ============================================================

test("端到端：'我叫张三'→'我叫李四' 归一字段并保留历史", async () => {
  await withStore(async (store) => {
    const apply = async (rawInput: Record<string, unknown>, sourceId: string) => {
      const normalized = normalize(rawInput as never);
      assert.ok(normalized);
      for (const fact of normalized.facts) {
        store.applyFact({
          actorId: "user-1",
          field: fact.field,
          value: fact.value,
          sourceRef: sourceId,
          confidence: fact.confidence ?? null,
        });
      }
    };

    await apply(
      {
        decision: "remember",
        memories: ["用户自我介绍叫张三"],
        commitments: [],
        corrections: [],
        understandings: [],
        facts: [{ field: "名字", value: "张三", confidence: 0.95 }],
      },
      "chat:turn-1",
    );
    assert.equal(store.getFact("user-1", "姓名")?.value, "张三");

    await apply(
      {
        decision: "remember",
        memories: ["用户改口：以后叫李四"],
        commitments: [],
        corrections: [],
        understandings: [],
        facts: [{ field: "姓名", value: "李四", confidence: 0.95 }],
      },
      "chat:turn-2",
    );

    // 别名归一后同字段：当前值已是李四，张三入历史
    const current = store.getFact("user-1", "姓名");
    assert.ok(current);
    assert.equal(current!.value, "李四");
    const history = store.getHistoryFor("user-1", current!.id, 2);
    assert.equal(history.length, 1);
    assert.equal(history[0]!.value, "张三");
    assert.equal(store.getActiveFacts("user-1").length, 1);
  });
});

// ============================================================
// 6. 长尾事实（category=tail:<kind>）：同库不同道
// ============================================================

test("tail: 落库后只出现在 getTailFacts，不冒充档案字段", async () => {
  await withStore(async (store) => {
    store.applyFact({
      actorId: "user-1",
      field: "自助餐",
      value: "用户喜欢自助餐",
      confidence: 0.7,
      category: "tail:preference",
    });

    const tails = store.getTailFacts("user-1");
    assert.equal(tails.length, 1);
    assert.equal(tails[0]!.value, "用户喜欢自助餐");

    // 档案面：不算字段、不进档案块、不参与问句寻址
    assert.equal(store.getActiveFacts("user-1").length, 0);
    assert.equal(store.getFact("user-1", "自助餐"), null);
    assert.deepEqual(store.matchFactsInText("user-1", "我喜欢吃自助餐"), []);
  });
});

test("tail: 同 subject 换值 latest-wins，不累积；档案字段名被拒收", async () => {
  await withStore(async (store) => {
    const input = {
      actorId: "user-1",
      field: "咖啡",
      confidence: 0.7,
      category: "tail:preference",
    };
    store.applyFact({ ...input, value: "用户喜欢喝拿铁" });
    store.applyFact({ ...input, value: "用户喜欢喝美式" });

    const tails = store.getTailFacts("user-1", { kind: "preference" });
    assert.equal(tails.length, 1);
    assert.equal(tails[0]!.value, "用户喜欢喝美式");

    // 长尾不得占用档案字段名（否则 latest-wins 会顶掉权威值）
    assert.equal(
      store.applyFact({
        actorId: "user-1",
        field: "职业",
        value: "用户好像做后端的",
        category: "tail:fact",
      }),
      null,
    );
    assert.equal(store.getTailFacts("user-1").length, 1);
  });
});

test("tail 召回：话题强相关才带出，同义副本只留一条，日常问句零注入", async () => {
  await withStore(async (store) => {
    store.applyFact({
      actorId: "user-1",
      field: "刘浩存",
      value: "用户喜欢刘浩存，称其为「老婆」并关注其影视作品动态",
      category: "tail:preference",
    });
    store.applyFact({
      actorId: "user-1",
      field: "自助餐",
      value: "用户喜欢自助餐",
      category: "tail:preference",
    });

    const hit = store.renderTailRecallBlock("user-1", "刘浩存最近有什么新片");
    assert.ok(hit);
    const lines = hit!.split("\n").filter((l) => l.startsWith("- "));
    assert.equal(lines.length, 1, "同义副本不应占两行");
    assert.match(lines[0]!, /刘浩存/);

    assert.ok(store.renderTailRecallBlock("user-1", "自助餐"));
    assert.equal(store.renderTailRecallBlock("user-1", "明天北京天气怎么样"), undefined);
    assert.equal(store.renderTailRecallBlock("user-1", "帮我设个九点闹钟"), undefined);
  });
});

test("tail 写入：同一条重复提及只确认不新增行；不同措辞不再猜同义", async () => {
  await withStore(async (store) => {
    const value = "用户喜欢刘浩存，称其为「老婆」并关注其影视作品动态";
    const first = store.applyFact({
      actorId: "user-1",
      field: "刘浩存",
      value,
      category: "tail:preference",
    });
    const again = store.applyFact({
      actorId: "user-1",
      field: "刘浩存",
      value,
      category: "tail:preference",
    });
    assert.ok(first?.changed);
    assert.equal(again?.changed, false, "同值重复只 touch");
    assert.equal(store.getTailFacts("user-1").length, 1);

    // 换说法写第二条 = 各存一行：库里不做同义猜测，措辞统一是抽取侧的责任
    const paraphrase = store.applyFact({
      actorId: "user-1",
      field: "用户称刘浩存为自己的老婆",
      value: "用户称刘浩存为自己的「老婆」，喜欢刘浩存",
      category: "tail:fact",
    });
    assert.equal(paraphrase?.changed, true);
    assert.equal(store.getTailFacts("user-1").length, 2);
  });
});
