// 对话历史落账管线（统一出口）：守门 / 幂等 / 落账顺序 / 无推送通道降级。
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  HistoryLanding,
  type HistoryLandingInput,
} from "../src/proactivity/history-landing.js";

function harness() {
  const thread: HistoryLandingInput[] = [];
  const wal: Array<{ actorId: string; messageId: string; assistantText: string; ts: string }> = [];
  const order: string[] = [];
  const landing = new HistoryLanding({
    appendThread: (input) => {
      thread.push(input);
      order.push("thread");
    },
    appendWal: (entry) => {
      wal.push({
        actorId: entry.actorId,
        messageId: entry.messageId ?? "",
        assistantText: entry.assistantText ?? "",
        ts: entry.ts,
      });
      order.push("wal");
    },
    now: () => Date.parse("2026-12-13T04:00:00.000Z"),
    log: () => {},
  });
  return { landing, thread, wal, order };
}

const message = { actorId: "u@example.com", messageId: "m-1", text: "阿里云备案已提交", source: "spoken" as const };

test("落账：先模型对话线程、再 WAL，同一 (actorId, messageId) 只落一条", () => {
  const h = harness();
  assert.equal(h.landing.land({ ...message, thread: true }), "landed");
  assert.equal(h.landing.land({ ...message, thread: true }), "skipped_duplicate", "重试 / 重连 / 多端各到一次不重复");
  assert.equal(h.thread.length, 1);
  assert.equal(h.thread[0]?.text, "阿里云备案已提交");
  assert.equal(h.wal.length, 1);
  assert.equal(h.wal[0]?.ts, "2026-12-13T04:00:00.000Z", "缺省用当前时刻");
  assert.deepEqual(h.order, ["thread", "wal"]);
});

test("不进模型线程的内容只写 WAL；空正文不落", () => {
  const h = harness();
  assert.equal(h.landing.land({ ...message, source: "offline_mirror" }), "landed");
  assert.equal(h.thread.length, 0, "帧内容不进模型线程");
  assert.equal(h.wal.length, 1);
  assert.equal(h.landing.land({ ...message, messageId: "m-empty", text: "   " }), "skipped_empty");
  assert.equal(h.wal.length, 1, "空正文不产生脏行");
});

test("内容时刻与结构化载荷随 WAL 行落盘", () => {
  const h = harness();
  h.landing.land({
    ...message,
    source: "write_ahead",
    ts: Date.parse("2026-12-12T15:30:00.000Z"),
    walExtra: { eveningDigest: { date: "2026-12-12" } as never },
  });
  assert.equal(h.wal[0]?.ts, "2026-12-12T15:30:00.000Z");
});

test("幂等账本持久化：重启后的新实例仍然认得已经落过的消息", () => {
  let persisted: string[] = [];
  const mk = () =>
    new HistoryLanding({
      appendWal: () => {},
      loadLandedKeys: () => persisted,
      persistLandedKeys: (keys) => { persisted = keys; },
      log: () => {},
    });
  assert.equal(mk().land(message), "landed");
  // 模拟服务重启：新实例从持久化账本恢复
  assert.equal(mk().land(message), "skipped_duplicate", "重启后同一条消息不再落第二条历史");
  assert.equal(persisted.length, 1);
});

test("幂等账本写回失败不影响本次落账", () => {
  const wal: string[] = [];
  const logs: string[] = [];
  const landing = new HistoryLanding({
    appendWal: (entry) => { wal.push(entry.assistantText ?? ""); },
    persistLandedKeys: () => { throw new Error("disk full"); },
    log: (line) => logs.push(line),
  });
  assert.equal(landing.land(message), "landed");
  assert.equal(wal.length, 1);
  assert.equal(logs.length, 1);
});

test("线程或 WAL 任一失败不阻断另一方与调用方", async () => {
  const wal: string[] = [];
  const logs: string[] = [];
  const landing = new HistoryLanding({
    appendThread: () => {
      throw new Error("thread down");
    },
    appendWal: async () => {
      wal.push("written");
      throw new Error("wal down");
    },
    log: (message) => logs.push(message),
  });
  assert.equal(landing.land({ ...message, thread: true }), "landed");
  assert.equal(wal.length, 1, "线程失败不影响 WAL");
  assert.equal(logs.length, 1, "线程失败只记日志");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(logs.length, 2, "WAL 异步失败同样只记日志，不抛出");
});
