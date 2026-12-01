/**
 * 浏览器能力模块（2026-12-01，执行与推理解耦）。
 *
 * 对外只暴露 `browser_task` 一个工具：主 Agent 给目标，Worker 负责执行。
 * 旧的 `agent_browser`（9 个原子动作）不再出现在模型工具面上，但执行器保留
 * 在注册表里，由 `AgentBrowserBackend` 在 Worker 内部调用。
 *
 * 挂载点：
 *   - `capability-modules/index.ts` 的 buildCapabilityModules（chatTools/intent/register）
 *   - `tools/exposure/residency.ts`（常驻：模型每轮都看得见，不必靠关键词召回）
 *   - `agent/agent-capabilities.ts`（能力说明，模型据此知道"什么时候该派它"）
 *
 * 刻意**没有** category 关键词映射：那是旧的硬编码触发方式，已在本模块废弃。
 */
import { BROWSER_TASK_CHAT_TOOLS } from "./chat-tools.js";
import { BROWSER_TASK_INTENT_RULES } from "./intent.js";
import { registerBrowserTaskTools } from "./handlers.js";
import type { BrowserTaskModuleDeps } from "./handlers.js";

export { BROWSER_TASK_CHAT_TOOLS } from "./chat-tools.js";
export { BROWSER_TASK_INTENT_RULES } from "./intent.js";
export { registerBrowserTaskTools, createBrowserTaskHandler, type BrowserTaskModuleDeps } from "./handlers.js";
