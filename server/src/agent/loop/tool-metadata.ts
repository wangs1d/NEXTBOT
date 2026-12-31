/**
 * Loop Orchestrator - 工具元数据层
 *
 * 收敛现有分散在 5 处的工具元数据（TOOL_CATEGORY_MAPPINGS / resolveToolExecutionTimeoutMs /
 * STATE_MACHINE_TOOL_ALLOWLIST / ALWAYS_INCLUDED_TOOLS / TOOL_RESULT_PRESET_MAX_CHARS），
 * 并新增 `alternatives` 字段声明同类替代关系，供 RecoveryPolicy 做"确定性换工具"决策。
 *
 * P2 阶段：alternatives 覆盖高频失败工具（web/shopping），
 * 其余工具 fallthrough 到原 prompt 路径（buildToolFailureReminder 返回空）。
 *
 * 详见 docs/loop-orchestrator-architecture.md §5 Phase 2
 */

/** 工具分类（与 TOOL_CATEGORY_MAPPINGS 对齐） */
export type ToolCategory =
  | "web"
  | "calendar"
  | "wallet"
  | "social"
  | "phone"
  | "voice"
  | "clock"
  | "life"
  | "capability"
  | "programming"
  | "mcp"
  | "image"
  | string;

/** 单个工具的恢复元数据 */
export interface ToolMetadata {
  name: string;
  category: ToolCategory;
  /** Logical toolset/domain used for filtering, ranking, and diagnostics. */
  toolset?: string;
  /** Whether the tool mutates external state. */
  sideEffect?: "none" | "read" | "write" | "external";
  /** Operational risk tier, used by routing/safety/approval policy. */
  riskLevel?: "low" | "medium" | "high";
  /** Preferred execution timeout for this tool. */
  timeoutMs?: number;
  /** 同类替代工具（按优先级排序，失败时依次尝试） */
  alternatives: string[];
  /** 是否需要"禁止假成功"强约束（用户易感知成败的工具） */
  requireHonestFailure?: boolean;
}

// ────────────────────────────────────────────────────────────
// 工具 → 分类 反向映射（从 TOOL_CATEGORY_MAPPINGS 提取）
// ────────────────────────────────────────────────────────────

const TOOL_TO_CATEGORY: Record<string, ToolCategory> = {
  // web（复合：web/deep/images/videos/hot/weather/quote）
  web_search: "web",
  // web（复合：read/inspect/navigate/raw）
  web_fetch: "web",
  // calendar
  "calendar": "calendar",
  // phone（复合：number/call）
  phone: "phone",
  // voice（复合：speak/message）
  voice: "voice",
  // clock
  "clock.get_user_location": "clock",
  // life
  "budget.calculate": "life",
  // browser_task（浏览器子 Agent，目标驱动；执行与推理解耦）
  "browser_task": "web",
  // agent_browser（Worker 内部执行器，已退出工具面）
  "agent_browser": "web",
  // shared_browser（用户与 Agent 共用客户端浏览器，WS 桥转发）
  "shared_browser.navigate": "web",
  "shared_browser.control": "web",
  "shared_browser.click": "web",
  "shared_browser.type": "web",
  "shared_browser.scroll": "web",
  "shared_browser.read_page": "web",
  // shopping（复合：prices/research/watch_*/order_search/order_place/order_track/order_cancel/order_list/pay_submit/pay_check）
  "shopping": "life",
  "shopping.order.search": "life",
  "shopping.order.place": "life",
  "shopping.order.track": "life",
  "shopping.order.cancel": "life",
  // 快递单号查询/登记（shopping 复合工具的 parcel_track 分支）
  "parcel.track": "life",
  // ride（复合：quote/book/status/cancel）
  "ride_hailing": "life",
  // bluetooth（复合：scan/paired/info/read/write/notify/pair/unpair/rfcomm/alias/aliases/forget/presets/run）
  "bluetooth": "life",
  // home（复合，Home Assistant 适配：status/configure/areas/entities/state/control/scenes/run_scene）
  "home": "life",
  // 复合工具（细分入口已收编进各自 action）
  agent: "agent",
};

// ────────────────────────────────────────────────────────────
// 工具替代关系（RecoveryPolicy 的核心数据）
// ────────────────────────────────────────────────────────────

/**
 * 高频失败工具的确定性替代链。
 * 来源：buildToolFailureReminder 现有建议 + TOOL_CATEGORY_MAPPINGS 同类工具。
 * P2 初期只覆盖 web/shopping，其余靠同类 category 自动兜底。
 */
const TOOL_ALTERNATIVES: Record<string, string[]> = {
  // web_search 失败 → web_fetch 直接抓取
  web_search: ["web_fetch"],
  // web_fetch 失败 → web_search 先搜再抓（复合内 action=read/inspect 可换方式）
  web_fetch: ["web_search"],
  // shopping.order.place 失败 → search 先确认商品再重试
  "shopping.order.place": ["shopping.order.search"],
  // 统一预订层（方案 A）：book 失败 → 先 quote/search 确认选项再重试
  "ride_hailing.book": ["ride_hailing.quote"],
  "home_service.book": ["home_service.search"],
  "restaurant.book": ["restaurant.search"],
};

// 需要"禁止假成功"强约束的工具（用户易感知成败）
const HONEST_FAILURE_TOOLS = new Set<string>([
  "shopping",
  "shopping.order.place",
  // 提醒/日程创建（2026-10-12）：matched=false（时间解析不出/周期需确认）时
  // 严禁转述成「已设置」——用户据此以为到点会提醒，实际什么都没创建
  //（真实事故：提醒轮无落库、日程页无数据、到点无通知）。
  "calendar",
  // 统一预订层（方案 A）：下单工具禁止假成功（模拟模式必须如实标注 simulated）
  "ride_hailing.book",
  "home_service.book",
  "restaurant.book",
  // 蓝牙设备控制（2026-12-22）：扫描/读失败如实报，写/配对/串口失败更不能说成「已打开/已发送」
  "bluetooth",
  // 智能家居控制（2026-12-22，Home Assistant）：控制失败/verified=false 必须如实报，不能说成「已打开/已调到 26 度」
  "home",
  // 快递单号查询/登记（2026-12-31）：查不到/需要手机号后四位时必须如实说，不能编物流节点或说成已查到
  "parcel.track",
]);

// ────────────────────────────────────────────────────────────
// 对外 API
// ────────────────────────────────────────────────────────────

/** 获取工具的分类；未知工具返回 "misc"。 */
export function getToolCategory(toolName: string): ToolCategory {
  return TOOL_TO_CATEGORY[toolName] ?? "misc";
}

/** 获取工具的显式替代链；无显式声明时返回空数组（调用方可回退到同类工具）。 */
export function getToolAlternatives(toolName: string): string[] {
  return TOOL_ALTERNATIVES[toolName] ?? [];
}

/** 获取同类其他工具（从 TOOL_TO_CATEGORY 反向查找）。 */
export function getSameCategoryTools(toolName: string): string[] {
  const category = getToolCategory(toolName);
  if (category === "misc") return [];
  return Object.entries(TOOL_TO_CATEGORY)
    .filter(([name, cat]) => cat === category && name !== toolName)
    .map(([name]) => name);
}

/** 获取工具完整元数据。 */
export function getToolMetadata(toolName: string): ToolMetadata {
  const category = getToolCategory(toolName);
  return {
    name: toolName,
    category,
    toolset: category,
    sideEffect: inferSideEffect(toolName),
    riskLevel: inferRiskLevel(toolName),
    alternatives: getToolAlternatives(toolName),
    requireHonestFailure: HONEST_FAILURE_TOOLS.has(toolName),
  };
}

function inferSideEffect(toolName: string): ToolMetadata["sideEffect"] {
  // 蓝牙复合工具（2026-12-22）：单入口里混着只读（scan/read）与写操作（write/pair/rfcomm/run），
  // 按名正则看不到 write；保守判 external，保证「宣称已控制设备」的时候确实执行过有副作用的调用。
  if (toolName === "bluetooth") return "external";
  // 智能家居复合工具（2026-12-22）：status/areas/entities/state/scenes 只读，control/run_scene/configure 有副作用；
  // 单入口无法按名区分，保守判 external，保证「已控制设备」的宣称背后确实执行过工具调用。
  if (toolName === "home") return "external";
  // 快递单号查询/登记（2026-12-31）：会写入追踪列表并接入后台监测，按有副作用处理，
  // 保证「已开始盯着」这类宣称背后确实执行过工具。
  if (toolName === "parcel.track") return "external";
  if (/transfer|purchase|place|cancel|create|send|call|control|run_|open|automation|input|book|reminder|update|delete|write|profile|forget/.test(toolName)) {
    return "external";
  }
  if (/search|fetch|inspect|get|list|screenshot|query|extract|weather|clock/.test(toolName)) {
    return "read";
  }
  return "read";
}

/**
 * 工具是否有外部副作用（2026-10-12 出口宣称-一致性闸消费）。
 * 闸的通用判据：回复宣称完成写操作 ∧ 本轮零个副作用工具执行 = 结构性违约。
 */
export function hasExternalSideEffect(toolName: string): boolean {
  return inferSideEffect(toolName) === "external";
}

function inferRiskLevel(toolName: string): ToolMetadata["riskLevel"] {
  if (/shopping\.order\.place|ride_hailing\.book|home_service\.book|restaurant\.book|phone\.call/.test(toolName)) {
    return "high";
  }
  if (/browser_task|agent_browser/.test(toolName)) {
    return "medium";
  }
  return "low";
}

/**
 * 构建失败恢复提示（替代/增强 buildToolFailureReminder）。
 *
 * 对有 alternatives 的工具生成"建议换用 X"提示；
 * 对 requireHonestFailure 的工具追加"禁止宣称成功"强约束。
 * 无 alternatives 且非 honest 的工具返回空（fallthrough 到原行为）。
 */
export function buildRecoveryHint(toolName: string, errorSnippet: string): string {
  const meta = getToolMetadata(toolName);
  const parts: string[] = [];

  // 禁止假成功强约束
  if (meta.requireHonestFailure) {
    parts.push(
      `禁止向用户宣称"已成功/已完成/已就绪"等任何成功暗示。本次失败原因：${errorSnippet}。` +
        `必须在回复中明确告知用户"操作失败"并附上原因。`,
    );
  }

  // 确定性替代建议
  const alts = meta.alternatives;
  if (alts.length > 0) {
    const altList = alts.map((a) => `\`${a}\``).join(" / ");
    parts.push(`建议换用替代工具：${altList}。不要用相同参数重复调用 \`${toolName}\`。`);
  }

  if (parts.length === 0) return "";
  return `\n[失败恢复] ${parts.join(" ")}`;
}
