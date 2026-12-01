/**
 * 浏览器执行通道抽象（BrowserBackend）。
 *
 * 一次任务只认「观察 / 执行 / 关闭」三件事，具体走哪条物理通道由实现决定：
 *   - `AgentBrowserBackend`：复用既有 AgentBrowserService 的会话池（内置浏览器优先、
 *     无头兜底），契约成熟、走 cookie 注入与登录墙检测，是默认通道；
 *   - `SharedBridgeBackend`：直接经 SharedBrowserCoordinator 下发到用户**当前打开**
 *     的那个页面（不新开页），适合"帮我把眼前这页填了"。
 *
 * 为什么要这层：Worker 的循环逻辑与通道无关，通道差异（可见性/截图/可信输入）
 * 用 capabilities 声明，由 Worker 决定降级路径，而不是在循环里写 if (mode === ...)。
 */

import type { ToolContext } from "../../tools/tool-registry.js";
import type { AgentBrowserService } from "../agent-browser-service.js";
import type { SharedBrowserCoordinator } from "../shared-browser-coordinator.js";
import type { BrowserBackendId, WorkerDecision, WorkerObservation } from "./types.js";
import { OBSERVATION_ELEMENT_BUDGET, OBSERVATION_TEXT_BUDGET, parseInteractiveLines } from "./prompt.js";

export interface BrowserBackendCapabilities {
  /** 用户眼前可见（可在面板里接管）。 */
  visible: boolean;
  /** 能持续推预览帧（手机悬浮窗/面板直播）。 */
  screencast: boolean;
  /** 能发 isTrusted 真实事件（抗风控）。 */
  trustedInput: boolean;
  /** 能把登录态导出给另一通道续跑。 */
  exportState: boolean;
}

export interface BrowserOpenResult {
  ok: boolean;
  sessionId?: string;
  url?: string;
  error?: string;
  /** 打开即撞登录墙/验证码（service 层已推卡）。 */
  humanRequired?: unknown;
}

export interface BrowserExecResult {
  ok: boolean;
  url?: string;
  error?: string;
  retryable?: boolean;
  humanRequired?: unknown;
  /** 动作原始回执（截图等需要拿数据的场景）。 */
  raw?: Record<string, unknown>;
}

export interface BrowserBackend {
  readonly id: "shared" | "headless";
  readonly label: string;
  readonly capabilities: BrowserBackendCapabilities;
  canUse(actorId: string): boolean;
  open(ctx: ToolContext, opts: { url: string; preferred: BrowserBackendId; timeoutMs?: number }): Promise<BrowserOpenResult>;
  exec(ctx: ToolContext, sessionId: string, decision: WorkerDecision): Promise<BrowserExecResult>;
  observe(ctx: ToolContext, sessionId: string): Promise<WorkerObservation | null>;
  close(ctx: ToolContext, sessionId: string): Promise<void>;
}

function trimText(text: unknown, budget = OBSERVATION_TEXT_BUDGET): string {
  const raw = typeof text === "string" ? text : "";
  return raw.replace(/\s+/g, " ").trim().slice(0, budget);
}

/**
 * 默认通道：AgentBrowserService（有状态会话池）。
 *
 * 注意它自己就会「内置浏览器优先 / 无头兜底」，所以 `preferred` 只是把它
 * 既有的优先级反过来（preferHeadless 场景目前由 service 内部按 URL/站点决定，
 * 这里不另造开关，避免两条优先级打架）。
 */
export class AgentBrowserBackend implements BrowserBackend {
  readonly id = "headless" as const;
  readonly label = "服务端会话池（内置浏览器优先，无头兜底）";

  constructor(private readonly service: AgentBrowserService) {}

  readonly capabilities: BrowserBackendCapabilities = {
    visible: true,
    screencast: true,
    trustedInput: false,
    exportState: false,
  };

  canUse(): boolean {
    return true;
  }

  async open(
    ctx: ToolContext,
    opts: { url: string; timeoutMs?: number },
  ): Promise<BrowserOpenResult> {
    const res = await this.service.open(ctx, opts.url, {
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    });
    if (!res.ok) return { ok: false, error: String((res as { error?: string }).error ?? "打开失败") };
    const r = res as Record<string, unknown>;
    return {
      ok: true,
      sessionId: typeof r.sessionId === "string" ? r.sessionId : undefined,
      url: typeof r.url === "string" ? r.url : opts.url,
      ...(r.humanRequired ? { humanRequired: r.humanRequired } : {}),
    };
  }

  async exec(ctx: ToolContext, sessionId: string, d: WorkerDecision): Promise<BrowserExecResult> {
    const locator = d.ref ? `aria-ref=${d.ref}` : (d.selector ?? (d.text ? `text=${d.text}` : ""));
    let res: Record<string, unknown> & { ok?: boolean };
    switch (d.action) {
      case "click":
        if (!locator) return { ok: false, error: "缺少元素定位（ref/selector/text）", retryable: true };
        res = await this.service.click(ctx, sessionId, locator, {});
        break;
      case "type":
        if (!locator) return { ok: false, error: "缺少输入框定位（ref/selector）", retryable: true };
        res = await this.service.type(ctx, sessionId, locator, d.text ?? "", { append: false });
        if (res.ok && d.submit) {
          const enter = await this.service.click(ctx, sessionId, locator, {});
          if (!enter.ok) res = enter as typeof res;
        }
        break;
      case "scroll":
        res = await this.service.scroll(ctx, sessionId, { deltaY: 800 });
        break;
      case "read":
        res = await this.service.extractText(ctx, sessionId, undefined, { includeInteractive: true });
        break;
      case "wait":
        if (!locator) return { ok: false, error: "缺少等待目标（ref/selector）", retryable: true };
        res = await this.service.waitFor(ctx, sessionId, locator, 15_000);
        break;
      case "screenshot":
        res = await this.service.screenshot(ctx, sessionId, { fullPage: false, quality: 60 });
        break;
      default:
        return { ok: false, error: `通道不执行该动作: ${d.action}` };
    }
    const ok = res.ok === true;
    return {
      ok,
      url: typeof res.url === "string" ? res.url : undefined,
      ...(ok ? {} : { error: String((res as { error?: string }).error ?? "动作失败") }),
      ...(ok ? {} : { retryable: (res as { retryable?: boolean }).retryable !== false }),
      ...(res.humanRequired ? { humanRequired: res.humanRequired } : {}),
      raw: res as Record<string, unknown>,
    };
  }

  async observe(ctx: ToolContext, sessionId: string): Promise<WorkerObservation | null> {
    const res = await this.service.extractText(ctx, sessionId, undefined, { includeInteractive: true });
    if (!res.ok) return null;
    const r = res as Record<string, unknown>;
    return {
      url: typeof r.url === "string" ? r.url : "",
      title: typeof r.title === "string" ? r.title : "",
      text: trimText(r.text),
      elements: parseInteractiveLines(typeof r.interactive === "string" ? r.interactive : undefined, OBSERVATION_ELEMENT_BUDGET),
      truncated: r.truncated === true,
      changed: true,
    };
  }

  async close(ctx: ToolContext, sessionId: string): Promise<void> {
    await this.service.close(ctx, sessionId).catch(() => undefined);
  }
}

/**
 * 内置浏览器桥通道：直接操作**用户当前打开的那个页面**（不新开页）。
 *
 * 契约来自客户端 `shared.browser.invoke`（read_page / navigate / click / type / scroll）。
 * 客户端回执字段先按已知形状归一，认不出就返回 null 让 Worker 走降级——
 * 宁可少一次观察，也不要把错误结构当页面状态喂给模型。
 */
export class SharedBridgeBackend implements BrowserBackend {
  readonly id = "shared" as const;
  readonly label = "用户内置浏览器（当前页面）";

  constructor(private readonly coordinator: SharedBrowserCoordinator) {}

  readonly capabilities: BrowserBackendCapabilities = {
    visible: true,
    screencast: false,
    trustedInput: true,
    exportState: true,
  };

  canUse(actorId: string): boolean {
    return this.coordinator.hasExecutor(actorId);
  }

  private sessionKey(actorId: string): string {
    return `shared:${actorId}`;
  }

  async open(_ctx: ToolContext, opts: { url: string }): Promise<BrowserOpenResult> {
    const actorId = _ctx.actorId ?? _ctx.userId ?? "";
    const res = await this.coordinator.invoke(actorId, "navigate", { url: opts.url });
    const r = res as unknown as Record<string, unknown>;
    if (r.ok === false) return { ok: false, error: String(r.error ?? "内置浏览器未响应") };
    return {
      ok: true,
      sessionId: this.sessionKey(actorId),
      url: typeof r.url === "string" ? r.url : opts.url,
    };
  }

  async exec(ctx: ToolContext, sessionId: string, d: WorkerDecision): Promise<BrowserExecResult> {
    const actorId = ctx.actorId ?? ctx.userId ?? "";
    if (sessionId !== this.sessionKey(actorId)) return { ok: false, error: "内置浏览器会话不匹配" };
    const params: Record<string, unknown> = {};
    if (d.ref) params.ref = d.ref;
    if (d.selector) params.selector = d.selector;
    if (d.text) params.text = d.text;
    if (d.submit) params.submit = true;
    const action = d.action === "read" ? "read_page" : d.action === "screenshot" ? "read_page" : d.action;
    if (action === "scroll") params.deltaY = 800;
    const res = await this.coordinator.invoke(actorId, action, params);
    const r = res as unknown as Record<string, unknown>;
    const ok = r.ok !== false;
    return {
      ok,
      url: typeof r.url === "string" ? r.url : undefined,
      ...(ok ? {} : { error: String(r.error ?? "动作失败"), retryable: true }),
      raw: r,
    };
  }

  async observe(ctx: ToolContext, sessionId: string): Promise<WorkerObservation | null> {
    const actorId = ctx.actorId ?? ctx.userId ?? "";
    if (sessionId !== this.sessionKey(actorId)) return null;
    const res = await this.coordinator.invoke(actorId, "read_page", {
      includeInteractive: true,
      maxChars: OBSERVATION_TEXT_BUDGET,
    });
    const r = res as unknown as Record<string, unknown>;
    if (r.ok === false) return null;
    const interactiveRaw = typeof r.interactive === "string"
      ? r.interactive
      : Array.isArray(r.elements)
        ? (r.elements as unknown[])
            .map((e) => {
              if (!e || typeof e !== "object") return "";
              const el = e as Record<string, unknown>;
              const ref = typeof el.ref === "string" ? el.ref : "";
              const role = typeof el.tag === "string" ? el.tag : (typeof el.role === "string" ? el.role : "element");
              const name = typeof el.text === "string" ? el.text : (typeof el.name === "string" ? el.name : "");
              return `${ref} ${role} ${JSON.stringify(name)}`;
            })
            .filter(Boolean)
            .join("\n")
        : undefined;
    return {
      url: typeof r.url === "string" ? r.url : "",
      title: typeof r.title === "string" ? r.title : "",
      text: trimText(r.text),
      elements: parseInteractiveLines(interactiveRaw, OBSERVATION_ELEMENT_BUDGET),
      truncated: r.hasMore === true,
      changed: true,
    };
  }

  async close(): Promise<void> {
    // 内置浏览器页面是用户的，Worker 结束不关页面（只释放占用提示）。
  }
}

/** 按请求的 backend 挑通道；不可用返回 null 由 Worker 回落到默认通道。 */
export function selectBackend(
  backends: readonly BrowserBackend[],
  preferred: BrowserBackendId,
  actorId: string,
): BrowserBackend | null {
  const usable = (b: BrowserBackend) => {
    try {
      return b.canUse(actorId);
    } catch {
      return false;
    }
  };
  if (preferred === "shared") {
    return backends.find((b) => b.id === "shared" && usable(b)) ?? null;
  }
  // headless / auto 都走会话池通道（它自己内部就是内置浏览器优先）。
  return backends.find((b) => b.id === "headless" && usable(b)) ?? null;
}
