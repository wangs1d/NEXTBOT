/**
 * 统一回执层集成链（2026-11-30）：到点触发 → 触达台账 → 回执块 → prompt/pulse。
 *
 * 复现「提醒触达回执缺口」事故的修复后契约：弹窗送达后，Agent 的对话面
 * （【提醒触达回执】块）与主动性面（AgentPulse 材料）都有一等「已触达」事实，
 * 不再把已送达提醒当未完成事项重提。
 *
 * 与 bootstrap 接线同构的 reminderHandler：真实装配在 create-app-services 里
 * （WS/系统推送各通道成功后调 ledger.recordDelivered），这里以桌面通道为代表
 * 走通全链——写侧各通道的记账已在 reminder-delivery-ledger.test.ts 覆盖。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import {
  ReminderDeliveryLedger,
  reminderInstanceKey,
  renderDeliveryReceiptBlock,
} from "../src/services/reminder-delivery-ledger.js";
import { buildPulsePrompt, type PulseAggregate } from "../src/proactivity/agent-pulse.js";
import { buildLayeredSystemPrompt } from "../src/agent/prompt-builder.js";

test("集成链：到点触发 → 弹窗送达记账 → 任务收口 → 回执进对话面与主动性面", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reminder-receipt-e2e-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  process.env.SCHEDULE_TASKS_FILE = join(dir, "schedule-tasks.json");

  try {
    const ledger = new ReminderDeliveryLedger({ statePath: join(dir, "ledger.json") });
    const tasks = new ScheduleTaskService();
    const session = "e2e-user";

    // 与 bootstrap setReminderHandler 的桌面通道记账同构：
    // wsDelivered=true → recordDelivered(channel=desktop_island)
    tasks.setReminderHandler(async (task, _message, options) => {
      const preReminder = options?.preReminder === true;
      const wsDelivered = true; // 测试里模拟桌面端在线收到 ScheduleReminderFired
      if (wsDelivered) {
        ledger.recordDelivered({
          actorId: task.sessionId,
          taskId: task.taskId,
          title: task.shortTitle || task.title || "提醒",
          runAt: task.nextRunAt ?? task.runAt,
          preReminder,
          channel: "desktop_island",
        });
      }
    });

    // 一分钟后的一次性提醒（睡觉是 trivia，用正经事项避免口径分歧）
    const runAt = new Date(Date.now() + 60_000).toISOString();
    const created = await tasks.createTask({
      sessionId: session,
      title: "产品评审会",
      shortTitle: "产品评审会",
      description: "提醒我去开会",
      kind: "reminder",
      recurrence: "none",
      runAt,
      reminderMessage: "15:00 的产品评审会",
    });
    assert.equal(created.status, "active");

    // 到点触发（triggerNow 与 tick 的 runDueTasks 同走 executeTask）
    await tasks.triggerNow(created.taskId);

    // ① 服务端状态推进：任务收口（commitments 由装配层既有监听收口，见 create-app-services）
    const after = tasks.getTask(created.taskId);
    assert.equal(after?.status, "completed", "一次性提醒到点自动 completed");

    // ② 台账落账：送达是实例键一等事实
    const instanceKey = reminderInstanceKey(created.taskId, runAt, false);
    assert.equal(ledger.wasDelivered(instanceKey), true, "弹窗送达必须进台账");

    // ③ 对话面：2026-12-31 起提醒回执不再进每轮 prompt（对话面不注入该块）；
    // 主动性面仍保留「已触达」回执事实。
    const lines = ledger.recentDeliveredLines(session);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /已弹窗送达「产品评审会」/);
    const receipt = renderDeliveryReceiptBlock(lines);
    assert.match(receipt!, /禁止再当作未完成事项提起/);
    const dialogPrompt = buildLayeredSystemPrompt("你是用户的私人 Agent。", {
      reminderDeliveryReceipt: receipt,
    });
    assert.doesNotMatch(dialogPrompt, /【提醒触达回执】/);
    assert.doesNotMatch(dialogPrompt, /已弹窗送达「产品评审会」/);
    assert.doesNotMatch(
      dialogPrompt,
      /【待办与承诺】|未完成事项/,
      "待办/未完成事项类块不得进入对话 prompt",
    );

    // ④ 主动性面：pulse 材料拿到同一份回执，纪律行封死重提角度
    const aggregate: PulseAggregate = {
      tasks: [],
      unread: [],
      goals: [],
      interests: [],
      openLoops: [],
      deliveredReminders: ledger.recentDeliveredLines(session),
      recentTurns: ["[14:30] 用户: 提醒我15点开会 | Agent: 好的，到点我会提醒你"],
      idleMinutes: 35,
    };
    const pulsePrompt = buildPulsePrompt(new Date(), aggregate);
    assert.match(pulsePrompt, /【已触达的提醒（弹窗\/通知已送达用户）】/);
    assert.match(pulsePrompt, /已弹窗送达「产品评审会」/);
    assert.match(pulsePrompt, /禁止再提起/);
  } finally {
    if (prev == null) delete process.env.SCHEDULE_TASKS_FILE;
    else process.env.SCHEDULE_TASKS_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
