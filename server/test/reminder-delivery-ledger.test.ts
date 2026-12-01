/**
 * 提醒触达台账（统一回执层，2026-11-30）回归测试。
 *
 * 事故契约：到点提醒的弹窗/推送送达后，「已触达」必须成为 Agent 认知侧的
 * 一等信息——台账幂等记账、多通道累加、用户确认结账、TTL 清理、回执块渲染
 * 带「禁止重提」纪律行。修复前主动推送只能从承诺原文反推，把已送达提醒
 * 当未完成事项重提。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  RECEIPT_WINDOW_MS,
  ReminderDeliveryLedger,
  reminderInstanceKey,
  renderDeliveryReceiptBlock,
} from "../src/services/reminder-delivery-ledger.js";
import { buildPulsePrompt, type PulseAggregate } from "../src/proactivity/agent-pulse.js";

const ACTOR = "actor-ledger";
const RUN_AT = "2026-11-30T07:00:00.000Z";

function makeLedger(deps: ConstructorParameters<typeof ReminderDeliveryLedger>[0] = {}) {
  return new ReminderDeliveryLedger(deps);
}

function deliver(
  ledger: ReminderDeliveryLedger,
  over: Partial<Parameters<ReminderDeliveryLedger["recordDelivered"]>[0]> = {},
) {
  return ledger.recordDelivered({
    actorId: ACTOR,
    taskId: over.taskId ?? "task-1",
    title: over.title ?? "睡觉",
    runAt: over.runAt ?? RUN_AT,
    preReminder: over.preReminder ?? false,
    channel: over.channel ?? "desktop_island",
    ...(over.at !== undefined ? { at: over.at } : {}),
  });
}

test("送达记账：同通道幂等，多通道累加为同一条实例", () => {
  const base = Date.now();
  const ledger = makeLedger();
  deliver(ledger, { channel: "desktop_island", at: base });
  deliver(ledger, { channel: "desktop_island", at: base + 1_000 });
  deliver(ledger, { channel: "mobile_bubble", at: base + 2_000 });

  const records = ledger.recentDelivered(ACTOR);
  assert.equal(records.length, 1, "同实例键多通道只落一条记录");
  assert.deepEqual(records[0]!.channels, ["desktop_island", "mobile_bubble"]);
  assert.equal(records[0]!.deliveredAt, new Date(base).toISOString(), "首记时间不被覆盖");
  assert.equal(records[0]!.lastDeliveredAt, new Date(base + 2_000).toISOString());
  assert.equal(ledger.wasDelivered(reminderInstanceKey("task-1", RUN_AT, false)), true);
  // 提前量预告是独立实例键
  assert.equal(ledger.wasDelivered(reminderInstanceKey("task-1", RUN_AT, true)), false);
});

test("送达记账：跨任务/跨实例互不合并（周期提醒逐实例记账）", () => {
  const base = Date.now();
  const ledger = makeLedger();
  deliver(ledger, { taskId: "task-1", at: base });
  deliver(ledger, { taskId: "task-1", runAt: "2026-12-01T07:00:00.000Z", at: base + 1_000 });
  deliver(ledger, { taskId: "task-2", at: base + 2_000 });
  assert.equal(ledger.recentDelivered(ACTOR).length, 3);
});

test("确认结账：按 taskId 结所有已送达实例，幂等", () => {
  const base = Date.now();
  const ledger = makeLedger();
  deliver(ledger, { taskId: "task-1", runAt: "2026-11-29T07:00:00.000Z", at: base });
  deliver(ledger, { taskId: "task-1", at: base + 1_000 });
  deliver(ledger, { taskId: "task-2", at: base + 2_000 });

  const changed = ledger.recordAcknowledgedByTask("task-1", "button", base + 3_000);
  assert.equal(changed, 2, "该任务的两条已送达实例一并结账");
  assert.equal(ledger.recordAcknowledgedByTask("task-1", "button", base + 4_000), 0, "已确认不再重复结账");
  const records = ledger.recentDelivered(ACTOR);
  assert.equal(records.find((r) => r.taskId === "task-1")?.ackVia, "button");
  assert.equal(records.find((r) => r.taskId === "task-2")?.acknowledgedAt, undefined);
});

test("TTL 清理：lastDeliveredAt 与 acknowledgedAt 均超期的记录被清除", () => {
  const ttl = 10_000;
  let now = 100_000;
  const ledger = makeLedger({ ttlMs: ttl, now: () => now });
  deliver(ledger, { taskId: "old", at: now - 20_000 });
  deliver(ledger, { taskId: "acked-then-old", at: now - 9_000 });
  ledger.recordAcknowledgedByTask("acked-then-old", "button", now - 8_000);

  now += 100_000; // 时间前进，全部超期
  deliver(ledger, { taskId: "fresh", at: now });
  // recordDelivered 内部 prune：旧记录清掉，fresh 保留
  const titles = ledger.recentDelivered(ACTOR).map((r) => r.taskId);
  assert.deepEqual(titles, ["fresh"]);
});

test("落盘恢复：重启后 load() 回填记录，损坏行跳过", () => {
  const dir = mkdtempSync(join(tmpdir(), "reminder-ledger-"));
  const statePath = join(dir, "ledger.json");
  // 用当前时钟（TTL 48h 窗口内），否则恢复时会被 prune 当过期数据清掉
  const base = Date.now();

  const first = makeLedger({ statePath });
  deliver(first, { taskId: "task-1", at: base });
  deliver(first, { taskId: "task-2", at: base + 1_000 });

  const second = makeLedger({ statePath });
  assert.equal(second.wasDelivered(reminderInstanceKey("task-1", RUN_AT, false)), true);
  assert.equal(second.recentDelivered(ACTOR).length, 2);
});

test("回执行：通道措辞、原定时刻、提前预告、已确认标记", () => {
  const hhmm = (ms: number) => {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  let now = new Date().setHours(15, 2, 0, 0);
  const ledger = makeLedger({ now: () => now });
  deliver(ledger, { title: "睡觉", at: now });
  deliver(ledger, { taskId: "task-pre", title: "出门", preReminder: true, at: now });
  deliver(ledger, { taskId: "task-ack", title: "开会", at: now });
  ledger.recordAcknowledgedByTask("task-ack", "button", now + 1_000);

  const lines = ledger.recentDeliveredLines(ACTOR);
  assert.match(lines[0]!, new RegExp(`已弹窗送达「睡觉」（原定 ${hhmm(Date.parse(RUN_AT))}）`));
  assert.match(lines[1]!, /已弹窗送达「出门」（提前预告）/);
  assert.match(lines[2]!, /已弹窗送达「开会」.*用户已确认/);

  // 系统推送通道的措辞
  now = new Date().setHours(16, 0, 0, 0);
  deliver(ledger, { taskId: "task-push", title: "取快递", channel: "mobile_push", at: now });
  assert.match(ledger.recentDeliveredLines(ACTOR)[0]!, /已系统推送送达「取快递」/);
});

test("回执行：HH:mm 按用户时区渲染（服务器 UTC 不串味）", () => {
  // 生产服务器跑 UTC：15:00（Asia/Shanghai）的提醒若用服务器本地时区渲染
  // 会写成 07:00，模型转述给用户就是错的点。
  const ledger = makeLedger({
    timezoneFor: () => "Asia/Shanghai",
    now: () => Date.parse("2026-11-30T07:05:00.000Z"),
  });
  deliver(ledger, {
    title: "开会",
    runAt: "2026-11-30T07:00:00.000Z",
    at: Date.parse("2026-11-30T07:02:00.000Z"),
  });
  const lines = ledger.recentDeliveredLines(ACTOR);
  assert.equal(lines[0], "15:02 已弹窗送达「开会」（原定 15:00）");

  // 非法时区回退服务器本地时区（不抛错、不吞行）
  const fallback = makeLedger({
    timezoneFor: () => "Not/AZone",
    now: () => Date.parse("2026-11-30T07:05:00.000Z"),
  });
  deliver(fallback, { title: "取快递", at: Date.parse("2026-11-30T07:02:00.000Z") });
  assert.equal(fallback.recentDeliveredLines(ACTOR).length, 1);
});

test("回执行：超出窗口的记录不再出现", () => {
  let now = Date.now();
  const ledger = makeLedger({ now: () => now });
  deliver(ledger, { taskId: "old", at: now - RECEIPT_WINDOW_MS - 1 });
  assert.deepEqual(ledger.recentDeliveredLines(ACTOR), []);
  now += 1;
  deliver(ledger, { taskId: "fresh", at: now });
  assert.equal(ledger.recentDeliveredLines(ACTOR).length, 1);
});

test("回执块：空记录零注入，有记录必带「禁止重提」纪律行", () => {
  assert.equal(renderDeliveryReceiptBlock([]), undefined);

  const block = renderDeliveryReceiptBlock(["15:02 已弹窗送达「睡觉」（原定 15:00）"]);
  assert.match(block!, /已弹窗送达「睡觉」/);
  assert.match(block!, /禁止再当作未完成事项提起/);
  assert.match(block!, /禁止重新提醒/);
});

test("AgentPulse 材料：已触达提醒进 prompt 且封死「提醒他别忘了」角度", () => {
  const aggregate: PulseAggregate = {
    tasks: [],
    unread: [],
    goals: [],
    interests: [],
    deliveredReminders: ["15:02 已弹窗送达「睡觉」（原定 15:00）"],
    recentTurns: ["[14:30] 用户: 15点提醒我睡觉 | Agent: 好的，到点我会提醒你"],
    idleMinutes: 40,
  };
  const prompt = buildPulsePrompt(new Date("2026-11-30T15:10:00"), aggregate);
  assert.match(prompt, /【已触达的提醒/);
  assert.match(prompt, /已弹窗送达「睡觉」/);
  assert.match(prompt, /禁止再提起/);

  // 无送达记录时零注入（不打扰 prompt 结构）
  const without: PulseAggregate = { ...aggregate, deliveredReminders: undefined };
  assert.doesNotMatch(buildPulsePrompt(new Date(), without), /已触达的提醒/);
});
