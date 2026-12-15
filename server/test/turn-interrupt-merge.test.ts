/**
 * A1（2026-12-14 重复根治）契约测试：打断合并。
 *
 * 真实事故：用户问「帮我规划杭州三天」，ai-search 要 20.8s，用户等不及开口打断
 * （客户端把新语音当一条新消息发出）。原实现「处理中一律入队」，于是两轮 turn
 * 各发一整套帧（进度 + chunk + done），用户看到同一件事被回了两遍。
 *
 * 新契约：
 *   1. 处理中 + 客户端「处理中」UI 仍 active（canMerge）+ 距在途轮开始超过合并
 *      窗口 → 判为同一请求的打断：取消在途轮（generation 前进，旧轮 isStale
 *      门控其 done），合并成一轮回复；
 *   2. 窗口内的毫秒级连发保持「豆包式列队」，逐条独立回复（不合并、不丢弃）；
 *   3. 客户端已上报 active=false（本轮确认收尾）→ 新消息是独立请求，照旧排队。
 *
 * 合并窗口用 NB_INTERRUPT_MERGE_GAP_MS 压到 80ms，避免测试等 2.5 秒。
 */
process.env.NB_INTERRUPT_MERGE_GAP_MS = "80";

import assert from "node:assert/strict";
import test from "node:test";

const { MessageBatchProcessor } = await import("../src/ws/message-batch-processor.js");

type Turn = { generation: number };

const msg = (text: string, id = `m-${text}`) => ({
  text,
  originalMessageId: id,
  userId: "u1",
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("A1：处理中超过合并窗口的新消息 → 取消在途轮并合并成一轮", async () => {
  const processor = new MessageBatchProcessor();
  const handled: string[] = [];
  let firstTurn: Turn | undefined;
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  processor.submit("s1", msg("帮我规划杭州三天"), async (merged, turn) => {
    firstTurn = turn;
    handled.push(merged.text);
    await gate; // 模拟 ai-search 的 20s
  });
  await tick();
  await tick();
  assert.deepEqual(handled, ["帮我规划杭州三天"], "第一轮应已开始处理");
  assert.ok(firstTurn, "应拿到旧轮的 generation");

  await sleep(150); // 超过 80ms 合并窗口 = 用户等了一会儿才开口
  processor.submit("s1", msg("杭州三天，把住宿也算上"), async (merged) => {
    handled.push(merged.text);
  });
  await tick();
  await tick();

  assert.equal(
    processor.isStaleTurn("s1", firstTurn!.generation),
    true,
    "旧轮必须被标记 stale——done 出口的 isStale 守卫靠它压住第二套 done",
  );
  assert.equal(handled.length, 2, "旧轮已进入 onReady 一次，合并后的新轮再一次");
  assert.ok(
    handled[1]!.includes("[续2]"),
    "合并文本要带上打断时补的那句，用户补充的诉求不能被丢",
  );

  releaseFirst();
  await tick();
  await tick();
  assert.equal(handled.length, 2, "旧轮 settle 后不得再起一轮（否则又是两套 done）");
});

test("A1：窗口内毫秒级连发仍按队列逐条回复（豆包式列队不回归）", async () => {
  const processor = new MessageBatchProcessor();
  const handled: string[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  processor.submit("s1", msg("第一条"), async (merged) => {
    handled.push(merged.text);
    await gate;
  });
  await tick();
  await tick();
  assert.deepEqual(handled, ["第一条"]);

  // 紧接着连发（间隔毫秒级）：用户是有意连发多条，不是打断催促
  processor.submit("s1", msg("第二条"), async (merged) => {
    handled.push(merged.text);
  });
  await tick();
  await tick();
  assert.deepEqual(handled, ["第一条"], "窗口内连发必须排队，不能合并掉");

  releaseFirst();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(handled, ["第一条", "第二条"], "队列里的消息必须各自得到回复");
});

test("A1：客户端已确认收尾（active=false）后，新消息是独立请求，照旧排队", async () => {
  const processor = new MessageBatchProcessor();
  const handled: string[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  processor.submit("s1", msg("先查杭州天气"), async (merged) => {
    handled.push(merged.text);
    await gate;
  });
  await tick();
  await tick();

  // 客户端隐藏「处理中」UI = 用户已认可本轮收尾
  processor.setClientProcessingUiActive("s1", false);
  await sleep(150);
  processor.submit("s1", msg("再帮我订酒店"), async (merged) => {
    handled.push(merged.text);
  });
  await tick();
  await tick();
  assert.deepEqual(handled, ["先查杭州天气"], "已收尾的轮次不得被新消息合并取消");

  releaseFirst();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(handled, ["先查杭州天气", "再帮我订酒店"]);
});
