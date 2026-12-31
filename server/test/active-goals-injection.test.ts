/**
 * 2026-12-31：在办目标/待办/日程/提醒回执不再注入每轮 prompt。
 * 目标与日程数据仍保留在 GoalBoard / ScheduleTaskService，由工具按需查询，
 * 历史事项由 memory.recall 回忆。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { assembleLayeredSections } from "../src/agent/prompt-assembler.js";
import { hasAnyPromptMemory } from "../src/agent/prompt-assembler.js";

test("在办目标/待办/日程/回执字段都不再渲染进 prompt", () => {
  const retired = {
    activeGoals: "【在办目标】\n· 三亚行程（2/5 步）",
    memoryCommitments: "- 周五前交合同",
    memoryOpenLoops: "- 明天交房租",
    memoryPending: "【在办】\n- 旧在办块",
    scheduleSnapshot: "【待触发日程·参考资料（非本轮任务）】\n- 明天 14:00 开车",
    reminderDeliveryReceipt: "【提醒触达回执】\n- 已弹窗送达「产品评审会」",
  };
  assert.equal(hasAnyPromptMemory(retired), false);
  const { stablePrefix, dynamicContext } = assembleLayeredSections(retired);
  assert.deepEqual(stablePrefix, []);
  assert.deepEqual(dynamicContext, []);
});
