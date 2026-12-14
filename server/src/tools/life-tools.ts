import type { ScheduleIntentService } from "../services/schedule-intent-service.js";
import type { ScheduleTaskService } from "../services/schedule-task-service.js";
import type { ToolRegistry } from "./tool-registry.js";

/**
 * 生活域内置工具。2026-12-14：购物建议随生活感知类工具整族删除，
 * 现仅保留预算计算。两个 service 参数保留以兼容既有调用点。
 */
export function registerLifeTools(
  registry: ToolRegistry,
  _scheduleTaskService: ScheduleTaskService,
  _scheduleIntentService: ScheduleIntentService,
): void {
  registry.register("budget.calculate", async (input) => {
    const income = Number(input.income ?? 0);
    const rent = Number(input.rent ?? 0);
    const food = Number(input.food ?? 0);
    const transport = Number(input.transport ?? 0);
    const remain = income - rent - food - transport;
    return {
      summary: "预算计算完成",
      remain,
      advice: remain >= 0 ? "收支健康，可适度储蓄" : "收支为负，建议降低可选消费",
    };
  });
}
