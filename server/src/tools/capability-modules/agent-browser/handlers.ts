import type { ToolHandler, ToolContext, ToolRegistry } from "../../tool-registry.js";
import type { AgentBrowserService } from "../../../services/agent-browser-service.js";
import { AGENT_BROWSER_ACTION_MANIFEST, AGENT_BROWSER_ACTIONS, type AgentBrowserAction } from "./action-manifest.js";
export { AGENT_BROWSER_ACTIONS } from "./action-manifest.js";

/**
 * agent_browser.* 工具 handler 工厂集合 + 注册入口。
 *
 * 每个 handler 调用 {@link AgentBrowserService} 对应方法，统一返回：
 *   - 成功：`{ ok: true, ..., summary?: string }`
 *   - 失败：`{ ok: false, error: string, retryable?: boolean }`
 *
 * 访问模式：本模块**在沙箱模式下也可运行**，不强制要求「完全访问」。
 * 安全护栏由以下机制独立保障（不依赖 agentAccessMode）：
 *   1. URL 安全校验：https 任意 URL / http 仅 localhost
 *   2. 会话绑定 actorId 跨用户隔离；sessionId 不可预测（randomUUID）
 *   3. 会话 TTL 10 分钟 + LRU 上限 8 个自动清理
 *   4. 审计日志：所有操作记录到 audit-service（category: "agent_browser"）
 *   5. Cookie 注入仅对已授权站点（复用 browser-session 双重门禁）
 */

/** agent-browser 模块依赖（局部类型）。 */
export interface AgentBrowserModuleDeps {
  agentBrowserService: AgentBrowserService;
}

/** agent_browser.open —— 打开 URL，返回 sessionId。 */
export function createAgentBrowserOpenHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!url) return { ok: false, error: "缺少 url" };

    const opts: Record<string, unknown> = {};
    if (input.viewport && typeof input.viewport === "object") {
      const vp = input.viewport as Record<string, unknown>;
      const width = typeof vp.width === "number" ? vp.width : undefined;
      const height = typeof vp.height === "number" ? vp.height : undefined;
      if (width && height) opts.viewport = { width, height };
    }
    if (typeof input.waitUntil === "string") opts.waitUntil = input.waitUntil;
    if (typeof input.timeout === "number") opts.timeout = input.timeout;

    return service.open(context, url, opts);
  };
}

/** 解析元素定位入参：优先 ref（extract_text 返回的 ariaSnapshot 引用），否则 selector。 */
function resolveSelector(input: Record<string, unknown>): string {
  const ref = typeof input.ref === "string" ? input.ref.trim() : "";
  if (ref) return `aria-ref=${ref}`;
  return typeof input.selector === "string" ? input.selector : "";
}

/** agent_browser.click —— 点击元素。 */
export function createAgentBrowserClickHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    const selector = resolveSelector(input);
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };
    if (!selector) return { ok: false, error: "缺少 ref 或 selector" };

    const opts: { timeout?: number; button?: "left" | "right"; doubleClick?: boolean } = {};
    if (typeof input.timeout === "number") opts.timeout = input.timeout;
    if (input.button === "left" || input.button === "right") opts.button = input.button;
    if (typeof input.doubleClick === "boolean") opts.doubleClick = input.doubleClick;

    return service.click(context, sessionId, selector, opts);
  };
}

/** agent_browser.type —— 输入文本。 */
export function createAgentBrowserTypeHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    const selector = resolveSelector(input);
    const text = typeof input.text === "string" ? input.text : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };
    if (!selector) return { ok: false, error: "缺少 ref 或 selector" };
    if (!text) return { ok: false, error: "缺少 text" };

    const opts: { append?: boolean; delay?: number; clear?: boolean } = {};
    if (typeof input.append === "boolean") opts.append = input.append;
    if (typeof input.delay === "number") opts.delay = input.delay;
    if (typeof input.clear === "boolean") opts.clear = input.clear;

    return service.type(context, sessionId, selector, text, opts);
  };
}

/** agent_browser.scroll —— 滚动页面。 */
export function createAgentBrowserScrollHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };

    const opts: { x?: number; y?: number; deltaY?: number; selector?: string } = {};
    if (typeof input.selector === "string" && input.selector.trim()) opts.selector = input.selector;
    if (typeof input.deltaY === "number") opts.deltaY = input.deltaY;
    if (typeof input.x === "number") opts.x = input.x;
    if (typeof input.y === "number") opts.y = input.y;

    return service.scroll(context, sessionId, opts);
  };
}

/** agent_browser.screenshot —— 截图。 */
export function createAgentBrowserScreenshotHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };

    const opts: { fullPage?: boolean; selector?: string; quality?: number } = {};
    if (typeof input.fullPage === "boolean") opts.fullPage = input.fullPage;
    if (typeof input.selector === "string" && input.selector.trim()) opts.selector = input.selector;
    if (typeof input.quality === "number") opts.quality = input.quality;

    return service.screenshot(context, sessionId, opts);
  };
}

/** agent_browser.extract_text —— 提取页面文本。 */
export function createAgentBrowserExtractTextHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };

    const selector = typeof input.selector === "string" && input.selector.trim()
      ? input.selector
      : undefined;
    const opts: { includeInteractive?: boolean } = {};
    if (typeof input.includeInteractive === "boolean") opts.includeInteractive = input.includeInteractive;

    return service.extractText(context, sessionId, selector, opts);
  };
}

/** agent_browser.wait_for —— 等待元素出现。 */
export function createAgentBrowserWaitForHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    const selector = resolveSelector(input);
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };
    if (!selector) return { ok: false, error: "缺少 ref 或 selector" };

    const timeout = typeof input.timeout === "number" ? input.timeout : undefined;

    return service.waitFor(context, sessionId, selector, timeout);
  };
}

/** agent_browser.close —— 关闭会话。 */
export function createAgentBrowserCloseHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };

    return service.close(context, sessionId);
  };
}

/** agent_browser.handoff —— 通用人工交接：当前页面截图 + 操作指引推给用户。 */
export function createAgentBrowserHandoffHandler(
  service: AgentBrowserService,
): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) return { ok: false, error: "缺少 sessionId" };

    const instruction = typeof input.instruction === "string" ? input.instruction.trim() : "";
    if (!instruction) return { ok: false, error: "缺少 instruction（必须告诉用户这一步要做什么）" };

    const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : undefined;
    return service.handoff(context, sessionId, { instruction, title });
  };
}

/** 复合工具支持的动作（与 chat-tools 的 action 枚举保持一致）。 */

/**
 * agent_browser —— 复合入口：按 `action` 分流到上面的 9 个动作 handler。
 *
 * 合并原因：延迟目录的可见工具面按函数名占槽位，9 个名字占 9 个槽位；
 * 收敛成 1 个名字后只占 1 个。每个动作的参数与回执保持不变，
 * 缺参校验仍由各动作 handler 给出具体原因。
 */
export function createAgentBrowserHandler(service: AgentBrowserService): ToolHandler {
  const byAction: Record<AgentBrowserAction, ToolHandler> = {
    open: createAgentBrowserOpenHandler(service),
    click: createAgentBrowserClickHandler(service),
    type: createAgentBrowserTypeHandler(service),
    scroll: createAgentBrowserScrollHandler(service),
    extract_text: createAgentBrowserExtractTextHandler(service),
    screenshot: createAgentBrowserScreenshotHandler(service),
    wait_for: createAgentBrowserWaitForHandler(service),
    close: createAgentBrowserCloseHandler(service),
    handoff: createAgentBrowserHandoffHandler(service),
  };

  return async (input: Record<string, unknown>, context: ToolContext) => {
    const action = typeof input.action === "string" ? input.action.trim() : "";
    if (!action) {
      return { ok: false, errorCode: "INVALID_ACTION", error: `缺少 action（可选：${AGENT_BROWSER_ACTIONS.join("/")}）` };
    }
    const handler = Object.hasOwn(byAction, action) ? byAction[action as AgentBrowserAction] : undefined;
    if (!handler) {
      return { ok: false, errorCode: "INVALID_ACTION", error: `未知 action: ${action}（可选：${AGENT_BROWSER_ACTIONS.join("/")}）` };
    }
    const contract = AGENT_BROWSER_ACTION_MANIFEST[action as AgentBrowserAction];
    for (const field of contract.required) {
      if (typeof input[field] !== "string" || !String(input[field]).trim()) return { ok: false, errorCode: "VALIDATION_ERROR", error: `缺少 ${field}` };
    }
    if (contract.selector && !resolveSelector(input)) return { ok: false, errorCode: "VALIDATION_ERROR", error: "缺少 ref 或 selector" };
    return handler(input, context);
  };
}

/**
 * 注册 agent-browser 复合工具到 ToolRegistry。
 *
 * 调用方：`capability-modules/index.ts` 的 `buildCapabilityModules` 闭包，
 * 最终由 `registerAllCapabilityModules` 在启动阶段统一调用。
 */
export function registerAgentBrowserTools(
  registry: ToolRegistry,
  deps: AgentBrowserModuleDeps,
): void {
  registry.register("agent_browser", createAgentBrowserHandler(deps.agentBrowserService));
}
