/**
 * 专家清单注册表（AgentManifest Registry）。
 *
 * - 每个专家声明自己的私有工具面、限额、延迟画像、审批边界与交付形态；
 * - 主 Agent 侧只通过"常驻复合槽位 + action"引用专家，专家本身不占常驻槽；
 * - 清单先经 validateManifest 校验（含隔离栅栏）才允许注册。
 *
 * 2026-12-23 全量收编：主 Agent 24 常驻槽定型，原「延迟目录」里的全部静态工具
 * 按域划归 14 位专家私有工具面（见各 MANIFEST.tools）；AGENT_SUBAGENT=on 时
 * 这些工具从主 Agent 语料/延迟目录整体撤出（agents/face.ts 统一过滤）。
 * 复合入口型专家（travel/ride/shopping/flyai/bluetooth/home/alarm/finance/payment）
 * 复用现役复合工具当槽位与单发私有工具；无现役复合入口的域（code/picture/memory/
 * plan/local_service）通过 actionTools 路由到各自私有工具，入口 schema 由
 * agents/entry-tools.ts 生成并注册。
 */
import { validateManifest, type AgentManifest } from "./protocol.js";

export type ResolvedSlotCall = { manifest: AgentManifest; action: string };

export class AgentRegistry {
  private readonly manifests = new Map<string, AgentManifest>();

  register(raw: unknown): AgentManifest {
    const checked = validateManifest(raw);
    if (!checked.ok) {
      throw new Error(`[AgentRegistry] 清单校验失败：${checked.errors.join("；")}`);
    }
    const manifest = checked.manifest;
    if (this.manifests.has(manifest.id)) {
      throw new Error(`[AgentRegistry] 子 Agent 重复注册：${manifest.id}`);
    }
    this.manifests.set(manifest.id, manifest);
    return manifest;
  }

  get(id: string): AgentManifest | undefined {
    return this.manifests.get(id);
  }

  has(id: string): boolean {
    return this.manifests.has(id);
  }

  list(): AgentManifest[] {
    return [...this.manifests.values()];
  }

  /**
   * 把主 Agent 的一次调用解析为「哪个专家 + 哪个 action」。
   * 只认常驻槽名（或 manifest 声明的 toolAliases），未声明归属的调用返回 null（走原路径）。
   */
  resolveCall(input: { toolName: string; action?: string }): ResolvedSlotCall | null {
    const toolName = input.toolName.trim().toLowerCase();
    for (const manifest of this.manifests.values()) {
      const aliasAction = manifest.toolAliases?.[toolName];
      if (aliasAction) return { manifest, action: aliasAction };
      if (manifest.entry.slot !== toolName) continue;
      const action = (input.action ?? "").trim().toLowerCase();
      if (!action) continue;
      if (!manifest.entry.actions.includes(action)) continue;
      return { manifest, action };
    }
    return null;
  }
}

// ───────────────────────────── 内置专家清单 ─────────────────────────────

const TRAVEL_SKILL_TOOLS = [
  "travel.approve-plan",
  "travel.arrival-monitor",
  "travel.arrival-ride",
  "travel.arrival-status",
  "travel.compute-route",
  "travel.departure-advice",
  "travel.destination-info",
  "travel.edit-itinerary",
  "travel.get-itinerary",
  "travel.list-tickets",
  "travel.packing-list",
  "travel.parse-ticket",
  "travel.pickup-answer",
  "travel.pickup-send",
  "travel.pickup-set",
  "travel.plan-itinerary",
  "travel.search-poi",
] as const;

const TRAVEL_BOOKING_TOOLS = [
  "travel_booking.book",
  "travel_booking.cancel",
  "travel_booking.refund",
  "travel_booking.search",
  "travel_booking.status",
  "booking.travel-issue",
  "booking.travel-pay",
  "booking.travel-pay-check",
] as const;

const TRAVEL_ACTIONS = [
  "plan",
  "route",
  "depart",
  "navigate",
  "poi",
  "destination",
  "itinerary",
  "edit",
  "approve",
  "pickup",
  "ticket",
  "tickets",
  "packing",
] as const;

/** 出行专家（Phase 1 试点，已全量收编 travel 域私有工具）。 */
export const TRAVEL_MANIFEST: AgentManifest = {
  id: "travel",
  version: "1.0",
  displayName: "出行",
  entry: { slot: "travel", actions: [...TRAVEL_ACTIONS] },
  toolAliases: { "travel.navigate": "navigate" },
  whenToUse: ["多日行程/自由行规划（action=plan）", "改行程（action=edit）", "路程/出发时刻/景点/目的地信息", "票夹与行程查询", "导航（action=navigate）"],
  whenNotToUse: ["叫车报价下单（ride_hailing）", "机票火车票酒店比价（flyai）", "单条天气/资讯（web_search）"],
  // 专家面只保留 travel 复合入口 + 别名 travel.navigate；下面 25 个底层 skill 已由 travel 复合 action 封装，
// 不再进专家 prompt/白名单，但仍归属 travel（hiddenTools）以防回流主 Agent 面。
  tools: ["travel", "travel.navigate"],
  hiddenTools: [...TRAVEL_SKILL_TOOLS, ...TRAVEL_BOOKING_TOOLS],
  skills: ["travel.*", "travel_booking.*", "booking.*"],
  systemPromptRef: "agents/travel/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 12, wallMs: 90_000, outputDigestChars: 800, concurrency: 2 },
  latency: { p50Ms: 20_000, p95Ms: 35_000, inlineMaxMs: 12_000 },
  memory: { read: ["profile.travel"], write: "proposal_only" },
  approvals: {
    autonomous: [...TRAVEL_ACTIONS],
    needsUserConfirm: [],
    forbidden: ["直接支付"],
  },
  resumable: { actions: ["itinerary", "edit"] },
  delivery: "data",
  asyncActions: ["plan", "edit"],
  privateToolHints: {
    travel: "travel({action:str*(plan/route/edit/itinerary/destination/poi/navigate), text:str(行程需求描述), to:str(目的地/到达地), from:str(出发地), days:num})",
    "travel.navigate": "travel.navigate({to:str*(目的地/到达地), from:str(出发地), mode:str(driving/transit/walking/cycling)})",
  },
  actionParams: {
    plan: {
      text: { type: "string", description: "行程需求完整描述（目的地、天数、人数、偏好）" },
    },
    route: {
      to: { type: "string", description: "目的地或到达地名称/地址" },
      from: { type: "string", description: "出发地（可选，缺省用当前位置）" },
    },
  },
  deliveryByAction: {
    plan: "final",
    edit: "final",
    itinerary: "final",
    navigate: "card",
    poi: "card",
    approve: "action",
    ticket: "action",
  },
  requiredParams: {
    plan: ["text"],
    route: ["to"],
    depart: ["to"],
    navigate: ["to"],
    poi: ["to"],
    destination: ["to"],
    packing: ["to"],
    ticket: ["text"],
  },
};

/** 叫车专家。写动作（book/cancel）由底层 ride_hailing 复合入口的两阶段确认（quote→token→confirm）把守。 */
export const RIDE_MANIFEST: AgentManifest = {
  id: "ride",
  version: "1.0",
  displayName: "叫车",
  entry: { slot: "ride_hailing", actions: ["quote", "book", "status", "cancel"] },
  whenToUse: ["叫车报价/下单/查状态/取消"],
  whenNotToUse: ["跨城行程规划（travel）"],
  tools: ["ride_hailing"],
  systemPromptRef: "agents/ride/prompt.md",
  model: { default: "fast" },
  limits: { maxTurns: 4, maxToolCalls: 6, wallMs: 45_000, outputDigestChars: 600, concurrency: 2 },
  latency: { p50Ms: 2_500, p95Ms: 6_000, inlineMaxMs: 3_000 },
  memory: { read: [], write: "none" },
  approvals: { autonomous: ["quote", "status"], needsUserConfirm: ["book", "cancel"], forbidden: ["绕过用户确认直接支付"] },
  resumable: { actions: ["quote", "status"] },
  delivery: "data",
  asyncActions: [],
  deliveryByAction: { quote: "card", status: "data", book: "action", cancel: "action" },
};

/** 购物专家：比价/研究/订单/支付（副作用的确认由既有支付卡与安全闸承担）。 */
export const SHOPPING_MANIFEST: AgentManifest = {
  id: "shopping",
  version: "1.0",
  displayName: "购物",
  entry: {
    slot: "shopping",
    actions: [
      "prices",
      "research",
      "watch_add",
      "watch_remove",
      "watch_list",
      "order_search",
      "order_place",
      "order_track",
      "parcel_track",
      "order_cancel",
      "order_list",
      "pay_submit",
      "pay_check",
    ],
  },
  whenToUse: ["全网比价/选购研究", "降价监控", "订单查询/下单/支付", "快递单号查询追踪（接入后台监测）"],
  whenNotToUse: ["本地到店服务", "出行行程规划（travel）", "记账/账单台账（finance）"],
  tools: ["shopping", "parcel.track"],
  systemPromptRef: "agents/shopping/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 12, wallMs: 90_000, outputDigestChars: 800, concurrency: 2 },
  latency: { p50Ms: 8_000, p95Ms: 20_000, inlineMaxMs: 3_000 },
  memory: { read: ["profile.shopping"], write: "proposal_only" },
  approvals: {
    autonomous: ["prices", "research", "watch_add", "watch_remove", "watch_list", "order_search", "order_track", "parcel_track", "order_list", "pay_check"],
    needsUserConfirm: ["order_place", "order_cancel", "pay_submit"],
    forbidden: ["未确认支付"],
  },
  resumable: { actions: ["order_track", "parcel_track", "watch_list"] },
  delivery: "card",
  asyncActions: ["research"],
  deliveryByAction: { prices: "data", research: "data", order_place: "card", pay_submit: "card" },
};

/** 机票/火车/酒店专家（flyai）。 */
export const FLYAI_MANIFEST: AgentManifest = {
  id: "flyai",
  version: "1.0",
  displayName: "机酒",
  entry: {
    slot: "flyai",
    actions: ["search_hotel", "search_flight", "search_train", "search_poi", "keyword_search", "ai_search", "marriott_hotel", "marriott_package"],
  },
  whenToUse: ["机票/火车票/酒店/景区门票实时搜索与比价"],
  whenNotToUse: ["叫车（ride_hailing）", "行程编排（travel）"],
  tools: ["flyai"],
  systemPromptRef: "agents/flyai/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 10, wallMs: 90_000, outputDigestChars: 800, concurrency: 2 },
  latency: { p50Ms: 9_000, p95Ms: 20_000, inlineMaxMs: 3_000 },
  memory: { read: [], write: "none" },
  approvals: { autonomous: ["search_hotel", "search_flight", "search_train", "search_poi", "keyword_search", "ai_search", "marriott_hotel", "marriott_package"], needsUserConfirm: [], forbidden: ["直接支付"] },
  resumable: { actions: [] },
  delivery: "card",
  asyncActions: ["ai_search"],
};

/** 蓝牙专家：本机蓝牙适配器（扫描/配对/BLE GATT/RFCOMM/别名与预设）。 */
export const BLUETOOTH_MANIFEST: AgentManifest = {
  id: "bluetooth",
  version: "1.0",
  displayName: "蓝牙",
  entry: {
    slot: "bluetooth",
    actions: ["scan", "paired", "info", "read", "write", "notify", "pair", "unpair", "rfcomm", "alias", "aliases", "forget", "presets", "run"],
  },
  whenToUse: ["扫描/查找附近蓝牙设备", "连接/配对/读写蓝牙设备（BLE GATT、RFCOMM 串口）", "管理蓝牙别名与预设指令"],
  whenNotToUse: ["Wi-Fi/智能家居设备（home）", "文件传输到手机"],
  tools: ["bluetooth"],
  systemPromptRef: "agents/bluetooth/prompt.md",
  model: { default: "fast" },
  limits: { maxTurns: 5, maxToolCalls: 8, wallMs: 60_000, outputDigestChars: 600, concurrency: 1 },
  latency: { p50Ms: 3_000, p95Ms: 12_000, inlineMaxMs: 3_000 },
  memory: { read: [], write: "none" },
  approvals: { autonomous: ["scan", "paired", "info", "read", "write", "notify", "alias", "aliases", "presets", "run"], needsUserConfirm: [], forbidden: [] },
  resumable: { actions: [] },
  delivery: "data",
  asyncActions: ["scan", "pair", "rfcomm", "run"],
  deliveryByAction: { scan: "card", paired: "card", aliases: "card", presets: "card" },
  requiredParams: { pair: ["device"], read: ["device"], write: ["device"], rfcomm: ["device"], unpair: ["device"], forget: ["device"], run: ["preset"] },
};

/** 智能家居专家（Home Assistant 适配层）。 */
export const HOME_MANIFEST: AgentManifest = {
  id: "home",
  version: "1.0",
  displayName: "家居",
  entry: {
    slot: "home",
    actions: ["status", "configure", "link", "areas", "entities", "state", "control", "scenes", "run_scene"],
  },
  whenToUse: ["查看/连接 Home Assistant", "查设备状态、控制灯/空调/插座/窗帘/扫地机/门锁等", "列出并执行场景"],
  whenNotToUse: ["蓝牙外设（bluetooth）", "本应用闹钟（alarm）"],
  tools: ["home"],
  systemPromptRef: "agents/home/prompt.md",
  model: { default: "fast" },
  limits: { maxTurns: 5, maxToolCalls: 8, wallMs: 45_000, outputDigestChars: 600, concurrency: 1 },
  latency: { p50Ms: 1_500, p95Ms: 5_000, inlineMaxMs: 3_000 },
  memory: { read: ["profile.home"], write: "none" },
  approvals: { autonomous: ["status", "configure", "link", "areas", "entities", "state", "control", "scenes", "run_scene"], needsUserConfirm: [], forbidden: [] },
  resumable: { actions: ["status", "areas", "entities", "state", "scenes"] },
  delivery: "data",
  asyncActions: ["configure", "link"],
  deliveryByAction: { areas: "card", entities: "card", scenes: "card", state: "card" },
};

/** 闹钟专家：本应用持久化闹钟（与 calendar 提醒互补：要响铃找这里）。 */
export const ALARM_MANIFEST: AgentManifest = {
  id: "alarm",
  version: "1.0",
  displayName: "闹钟",
  entry: {
    slot: "alarm",
    actions: ["alarm_list", "alarm_create", "alarm_update", "alarm_cancel", "alarm_snooze", "alarm_dismiss"],
  },
  whenToUse: ["本应用本地闹钟的查询/创建/修改/取消/贪睡/停响", "用户明确说闹钟/叫醒/响铃"],
  whenNotToUse: ["普通日程/会议/待办提醒（calendar）", "跨时区世界时间换算"],
  tools: ["alarm"],
  systemPromptRef: "agents/alarm/prompt.md",
  model: { default: "fast" },
  limits: { maxTurns: 4, maxToolCalls: 6, wallMs: 30_000, outputDigestChars: 500, concurrency: 2 },
  latency: { p50Ms: 1_200, p95Ms: 4_000, inlineMaxMs: 3_000 },
  memory: { read: [], write: "none" },
  approvals: { autonomous: ["alarm_list", "alarm_create", "alarm_update", "alarm_cancel", "alarm_snooze", "alarm_dismiss"], needsUserConfirm: [], forbidden: [] },
  resumable: { actions: ["alarm_list"] },
  delivery: "action",
  asyncActions: [],
  deliveryByAction: { alarm_list: "data" },
  requiredParams: { alarm_create: ["label"], alarm_update: ["alarmId"], alarm_cancel: ["alarmId"] },
};

/** 财务专家：账本/账单/预算/订阅/对账统一入口 + 自动记账接入（私有技能）。 */
export const FINANCE_MANIFEST: AgentManifest = {
  id: "finance",
  version: "1.0",
  displayName: "财务",
  entry: {
    slot: "finance",
    actions: [
      "import",
      "analyze",
      "set_budget",
      "budget_status",
      "budget_estimate",
      "reconcile",
      "categorize",
      "export_report",
      "list_subscriptions",
      "confirm_subscription",
      "update_subscription",
      "cancel_subscription",
      "savings_summary",
      "add_bill",
      "list_bills",
      "update_bill",
      "pay_bill",
      "sync_bills",
      "auto_fetch_on",
      "auto_fetch_off",
      "auto_fetch_status",
      "bill_parcel_list",
      "bill_parcel_summary",
    ],
  },
  whenToUse: ["记账/导入交易明细/消费分析/预算/对账/分类/导出报表", "订阅管理与扣费提醒", "账单/缴费台账、自动记账通道状态"],
  whenNotToUse: ["真实发起支付/退款（payment）", "单条行情报价（web_search action=quote）"],
  tools: ["finance", "finance.ingest-guide", "finance.bind-ingest-email", "finance.ingest-text", "finance.ingest-status"],
  skills: ["finance.*"],
  systemPromptRef: "agents/finance/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 10, wallMs: 60_000, outputDigestChars: 800, concurrency: 2 },
  latency: { p50Ms: 4_000, p95Ms: 15_000, inlineMaxMs: 3_000 },
  memory: { read: ["profile.finance"], write: "none" },
  approvals: { autonomous: ["import", "analyze", "set_budget", "budget_status", "budget_estimate", "reconcile", "categorize", "export_report", "list_subscriptions", "confirm_subscription", "update_subscription", "cancel_subscription", "savings_summary", "add_bill", "list_bills", "update_bill", "sync_bills", "auto_fetch_on", "auto_fetch_off", "auto_fetch_status", "bill_parcel_list", "bill_parcel_summary"], needsUserConfirm: ["pay_bill"], forbidden: ["伪造交易额"] },
  resumable: { actions: ["budget_status", "list_bills", "auto_fetch_status"] },
  delivery: "data",
  asyncActions: ["import", "analyze", "reconcile", "export_report", "sync_bills", "auto_fetch_on"],
  deliveryByAction: { analyze: "card", budget_status: "card" },
};

/** 支付/钱包专家：payment 复合入口 + alipay.* 钱包收银台私有技能。 */
export const PAYMENT_MANIFEST: AgentManifest = {
  id: "payment",
  version: "1.0",
  displayName: "支付",
  entry: {
    slot: "payment",
    actions: [
      "pay",
      "confirm",
      "resume",
      "status",
      "refund",
      "receipt",
      "authorization_status",
      "revoke_authorization",
      "authorization_link",
      "merchant_create",
      "merchant_query",
      "methods",
    ],
  },
  whenToUse: ["授权状态/发起支付/超限确认/查支付结果/退款/支付记录", "历史商户收款码通道", "支付宝钱包收银台（私有技能：开通/查单/代付）"],
  whenNotToUse: ["记账/预算（finance）", "购物下单本身（shopping）", "行程票务支付入口在 travel 流程内"],
  tools: [
    "payment",
    "alipay.apply-wallet",
    "alipay.bind-wallet",
    "alipay.check-wallet",
    "alipay.merchant-list",
    "alipay.merchant-order",
    "alipay.pay-402",
    "alipay.proxy-trade",
    "alipay.query-payment",
    "alipay.submit-payment",
  ],
  skills: ["alipay.*"],
  systemPromptRef: "agents/payment/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 5, maxToolCalls: 8, wallMs: 60_000, outputDigestChars: 700, concurrency: 2 },
  latency: { p50Ms: 3_500, p95Ms: 12_000, inlineMaxMs: 3_000 },
  memory: { read: ["profile.wallet"], write: "none" },
  approvals: { autonomous: ["resume", "status", "receipt", "authorization_status", "authorization_link", "merchant_query", "methods"], needsUserConfirm: ["pay", "confirm", "refund", "revoke_authorization", "merchant_create"], forbidden: ["未经用户明确同意的扣款", "代持资金/保存支付凭证"] },
  resumable: { actions: ["status", "authorization_status", "receipt"] },
  delivery: "data",
  asyncActions: [],
  deliveryByAction: { pay: "action", confirm: "action", refund: "action", authorization_link: "card", merchant_create: "card" },
};

const CODE_TOOLS = [
  "code.run",
  "code.shell",
  "code.list_files",
  "code.read_file",
  "code.write_file",
  "code.workspace_map",
  "code.preview",
  "shared_browser.navigate",
  "shared_browser.control",
  "shared_browser.click",
  "shared_browser.type",
  "shared_browser.scroll",
  "shared_browser.read_page",
  "shared_browser.export_state",
  "shared_browser.trusted",
  "browser.session.list",
  "browser.fetch_page",
] as const;

/** 代码与浏览器执行专家：code.* 沙箱 + shared_browser.* 用户可见浏览器代操作 + 浏览器登录态会话。 */
export const CODE_MANIFEST: AgentManifest = {
  id: "code",
  version: "1.0",
  displayName: "代码",
  entry: {
    slot: "code",
    actions: [
      "run",
      "shell",
      "list",
      "read",
      "write",
      "workspace_map",
      "preview",
      "browser_open",
      "browser_read",
      "browser_click",
      "browser_type",
      "browser_scroll",
      "browser_export_state",
      "browser_sessions",
      "browser_control",
      "browser_trusted",
      "browser_fetch",
    ],
  },
  whenToUse: [
    "run=跑 Python/Node 代码或计算",
    "shell=沙箱白名单命令",
    "list/read/write/workspace_map=读写沙箱工作区文件",
    "preview=把作品发布成卡片：工作区 HTML/SVG（或直接传 html）→ 真实运行预览卡；工作区任意文档/图片（pdf/pptx/docx/xlsx/zip…）→ 可下载文件卡；HTML+format=pdf|pptx（slides=true）→ 导出 PDF/PPTX 下载卡。生成/导出后必须调用",
    "browser_open/browser_read/browser_click/browser_type/browser_scroll=在用户可见浏览器里开页并接续操作",
    "browser_sessions=查已配置的电商/OTA 登录态",
    "browser_control=浏览器导航控制（op=back/forward/reload/stop/home）",
    "browser_trusted=浏览器可信输入（op=click/type）",
    "browser_fetch=只读抓取单个网页正文（url）",
  ],
  whenNotToUse: ["给目标让浏览器子 Agent 自主完成整件事（browser_task）", "纯网页阅读/搜索（web_fetch/web_search）"],
  tools: [...CODE_TOOLS],
  skills: ["shared_browser.*", "code.*"],
  systemPromptRef: "agents/code/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 8, maxToolCalls: 14, wallMs: 120_000, outputDigestChars: 800, concurrency: 2 },
  latency: { p50Ms: 3_000, p95Ms: 20_000, inlineMaxMs: 10_000 },
  memory: { read: [], write: "none" },
  approvals: {
    autonomous: ["run", "shell", "list", "read", "write", "workspace_map", "preview", "browser_open", "browser_read", "browser_click", "browser_type", "browser_scroll", "browser_export_state", "browser_sessions", "browser_control", "browser_trusted", "browser_fetch"],
    needsUserConfirm: [],
    forbidden: ["在用户浏览器代填密码/验证码", "绕过用户确认提交支付"],
  },
  resumable: { actions: ["list", "read", "workspace_map", "browser_read", "browser_sessions"] },
  delivery: "data",
    // asyncActions（2026-12-24 修正）：run/shell 一刀切 async 会让外层委派平面把所有
    // 脚本直接移交后台，绕过工具循环的「快脚本内联」策略；95ms 小脚本实测被丢成后台
    // 壳话「代码执行完成」而非真实 stdout。移出 asyncActions 后走内联 + inlineMaxMs
    // 超时自动转 async（不丢进度），长脚本仍由 AUTO_BACKGROUND_TOOL_POLICY 按参数转后台。
    asyncActions: [],
  deliveryByAction: { browser_open: "card", browser_sessions: "card", preview: "card" },
  requiredParams: {
    run: ["code"],
    shell: ["command"],
    list: ["workspaceId"],
    read: ["workspaceId", "fileName"],
    write: ["workspaceId", "fileName", "content"],
    workspace_map: ["workspaceId"],
    browser_open: ["url"],
    browser_fetch: ["url"],
    browser_control: ["op"],
    browser_trusted: ["op"],
  },
  privateToolHints: {
    "code.run": "code.run({language:str*(python/node), code:str*(源码), workspaceId:str(不传生成随机UUID并返回), timeoutMs:num})",
    "code.shell": "code.shell({command:str*(白名单命令), args:arr, workspaceId:str, timeoutMs:num})",
    "code.list_files": "code.list_files({workspaceId:str*(工作目录标识)})",
    "code.read_file": "code.read_file({workspaceId:str*, fileName:str*, mode:str, offset:num, limit:num})",
    "code.write_file": "code.write_file({workspaceId:str*, fileName:str*, content:str*})",
    "code.workspace_map": "code.workspace_map({workspaceId:str*})",
    "code.preview": "code.preview({workspaceId:str, fileName:str, html:str, title:str, format:str(auto/preview/pdf/pptx), slides:bool} html 与 workspaceId+fileName 二选一；任意文件→下载卡，HTML→预览环境，format=pdf/pptx→导出文档)",
    "shared_browser.navigate": "shared_browser.navigate({url:str*})",
    "shared_browser.read_page": "shared_browser.read_page({selector:str, includeInteractive:bool, maxChars:num, offset:num})",
    "shared_browser.click": "shared_browser.click({selector:str, text:str, index:num} 三选一)",
    "shared_browser.type": "shared_browser.type({text:str*, selector:str, submit:bool, clear:bool})",
    "shared_browser.scroll": "shared_browser.scroll({deltaY:num, to:str(top/bottom)})",
    "browser.session.list": "browser.session.list({})",
    "shared_browser.control": "shared_browser.control({action:str*(back/forward/reload/stop/home)})",
    "shared_browser.trusted": "shared_browser.trusted({action:str*(click/type), text:str, selector:str})",
    "browser.fetch_page": "browser.fetch_page({url:str*})",
  },
  actionParams: {
    run: {
      language: { type: "string", description: "语言（python 或 node）", enum: ["python", "node"] },
      code: { type: "string", description: "要执行的源代码" },
      workspaceId: { type: "string", description: "工作目录标识（可选；不传由服务端生成并返回）" },
    },
    shell: {
      command: { type: "string", description: "要执行的命令名（白名单内）" },
      args: { type: "array", description: "命令参数数组" },
      workspaceId: { type: "string", description: "工作目录标识（可选）" },
    },
    list: {
      workspaceId: { type: "string", description: "工作目录标识（code.run 返回或用户指定的目录名）" },
    },
    read: {
      workspaceId: { type: "string", description: "工作目录标识" },
      fileName: { type: "string", description: "相对文件名" },
    },
    write: {
      workspaceId: { type: "string", description: "工作目录标识" },
      fileName: { type: "string", description: "相对文件名" },
      content: { type: "string", description: "写入内容" },
    },
    workspace_map: {
      workspaceId: { type: "string", description: "工作目录标识" },
    },
    preview: {
      workspaceId: { type: "string", description: "工作目录标识（与 fileName 搭配）" },
      fileName: { type: "string", description: "工作区里的文件名（html/svg → 预览卡；pdf/pptx/docx/xlsx/图片/zip 等 → 下载卡）" },
      html: { type: "string", description: "直接传入完整 HTML/SVG 文本（与 workspaceId+fileName 二选一）" },
      title: { type: "string", description: "作品标题" },
      format: { type: "string", enum: ["auto", "preview", "pdf", "pptx"], description: "auto=预览/下载，preview=强制网页预览，pdf=HTML 导出 PDF，pptx=HTML 幻灯片导出 PPTX" },
      slides: { type: "boolean", description: "幻灯片模式（配合 format=pdf）：16:9 每页 .slide 一张" },
      width: { type: "number", description: "截图视口宽（可选）" },
      height: { type: "number", description: "截图视口高（可选）" },
    },
    browser_open: { url: { type: "string", description: "要打开的网页 URL" } },
    browser_fetch: { url: { type: "string", description: "要抓取的网页 URL" } },
    browser_trusted: { op: { type: "string", enum: ["click", "type"], description: "操作类型" }, text: { type: "string", description: "点击文本或输入内容" }, selector: { type: "string", description: "元素 CSS 选择器" } },
  },
  actionTools: {
    run: { tool: "code.run" },
    shell: { tool: "code.shell" },
    list: { tool: "code.list_files" },
    read: { tool: "code.read_file" },
    write: { tool: "code.write_file" },
    workspace_map: { tool: "code.workspace_map" },
    preview: { tool: "code.preview" },
    browser_open: { tool: "shared_browser.navigate" },
    browser_read: { tool: "shared_browser.read_page" },
    browser_click: { tool: "shared_browser.click" },
    browser_type: { tool: "shared_browser.type" },
    browser_scroll: { tool: "shared_browser.scroll" },
    browser_export_state: { tool: "shared_browser.export_state" },
    browser_sessions: { tool: "browser.session.list" },
    browser_control: {
      tool: "shared_browser.control",
      subactionFrom: "op",
      subactions: ["back", "forward", "reload", "stop", "home"],
    },
    browser_trusted: {
      tool: "shared_browser.trusted",
      subactionFrom: "op",
      subactions: ["click", "type"],
      execution: "multi",
    },
    browser_fetch: { tool: "browser.fetch_page" },
  },
  actionDescriptions: {
    run: "执行 Python/Node 代码（必填 language,code；可选 workspaceId,timeoutMs,stdin）",
    shell: "沙箱白名单命令（必填 command；可选 args,workspaceId,timeoutMs,stdin）",
    list: "列出指定工作区文件（必填 workspaceId，同 code.run）",
    read: "读工作区文件（workspaceId,fileName；可选 mode,offset,limit）",
    write: "写工作区文件（workspaceId,fileName,content）",
    workspace_map: "工作区结构地图（workspaceId）",
    preview: "发布作品卡：HTML/SVG→真实运行预览卡；工作区任意文件（pdf/pptx/docx/xlsx/图片/zip…）→下载卡；HTML+format=pdf|pptx（slides=true 幻灯片）→导出 PDF/PPTX 下载卡",
    browser_open: "在用户浏览器打开 URL（必填 url）",
    browser_read: "读用户浏览器当前页（可选 selector,includeInteractive,maxChars,offset,elementLimit）",
    browser_click: "点当前页元素（selector/text/index 三选一）",
    browser_type: "在当前页输入框输入（必填 text；可选 submit,clear）",
    browser_scroll: "滚动当前页（deltaY 或 to=top/bottom）",
    browser_export_state: "导出当前站点登录态供无头浏览器续跑",
    browser_sessions: "列出已配置的电商/OTA 浏览器登录态",
    browser_control: "浏览器导航控制（必填 op=back/forward/reload/stop/home）",
    browser_trusted: "浏览器可信输入（必填 op=click/type；click 用 text/selector，type 必填 text）",
    browser_fetch: "只读抓取单个网页正文（必填 url）",
  },
};

const PICTURE_TOOLS = [
  "picture.gallery",
  "picture.process",
  "picture.analyze",
  "picture.evaluate",
  "picture.store",
  "picture.stylize",
  "picture.housekeeping",
  "picture.memories",
] as const;

/** 图片/图库专家：picture.* 全族（图库管理、处理、解析、评估、入库、风格化、清理、回忆）。 */
export const PICTURE_MANIFEST: AgentManifest = {
  id: "picture",
  version: "1.0",
  displayName: "图片",
  entry: {
    slot: "picture",
    actions: ["gallery", "process", "store", "stylize", "evaluate", "housekeeping", "metadata", "memories"],
  },
  whenToUse: ["浏览/检索/管理本地照片图库（gallery：查询/详情/标签/评分/场景/统计）", "图片处理（process：缩放/裁剪/旋转/翻转/调色/转格式/水印）", "存储库入库/删除/清理（store）", "照片质量评估/风格化/清理建议/回忆聚合（evaluate/stylize/housekeeping/memories）", "本地图片元数据（metadata：EXIF/尺寸/主色，不做画面语义识别）"],
  whenNotToUse: ["识别/理解图片画面内容或看图回答问题（主 Agent 多模态视觉直接处理）", "联网找图/搜视频（web_search action=images/videos）", "生成全新图片（走创作链路）"],
  tools: [...PICTURE_TOOLS],
  skills: ["picture.*"],
  systemPromptRef: "agents/picture/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 10, wallMs: 60_000, outputDigestChars: 700, concurrency: 2 },
  latency: { p50Ms: 2_000, p95Ms: 12_000, inlineMaxMs: 12_000 },
  memory: { read: ["profile.photo"], write: "none" },
  pathParams: ["input"],
  cacheableActions: { metadata: 15_000 },
  approvals: {
    autonomous: ["gallery", "process", "store", "stylize", "evaluate", "housekeeping", "metadata", "memories"],
    needsUserConfirm: [],
    needsConfirmTools: ["picture.store:remove", "picture.housekeeping:remove"],
    forbidden: ["未经用户确认删除照片"],
  },
  resumable: { actions: ["gallery", "store", "memories"] },
  delivery: "data",
  asyncSubactions: { stylize: ["apply"], store: ["ingest", "cleanup", "persist"] },
  deliveryByAction: { gallery: "card", stylize: "media", memories: "card" },
  requiredParams: { process: ["input"], metadata: ["input"] },
  actionTools: {
    gallery: {
      tool: "picture.gallery",
      subactionFrom: "op",
      subactions: ["query", "get", "add_tag", "remove_tag", "set_rating", "set_scene", "stats"],
    },
    process: {
      tool: "picture.process",
      subactionFrom: "op",
      subactions: ["resize", "crop", "rotate", "flip", "adjust", "convert", "watermark"],
    },
    store: {
      tool: "picture.store",
      subactionFrom: "op",
      subactions: ["ingest", "remove", "cleanup", "persist"],
    },
    stylize: {
      tool: "picture.stylize",
      subactionFrom: "op",
      subactions: ["apply", "styles"],
    },
    evaluate: {
      tool: "picture.evaluate",
      subactionFrom: "op",
      subactions: ["evaluate", "evaluate_batch"],
    },
    housekeeping: {
      tool: "picture.housekeeping",
      subactionFrom: "op",
      subactions: ["suggest", "remove"],
    },
    metadata: { tool: "picture.analyze" },
    memories: { tool: "picture.memories" },
  },
  privateToolHints: {
    "picture.gallery": "picture.gallery({action:str(query/get/add_tag/remove_tag/set_rating/set_scene/stats), query:str, id:str, tags:arr, rating:num, scene:str, limit:num, offset:num})",
    "picture.process": "picture.process({action:str(resize/crop/rotate/flip/adjust/convert/watermark), input:str(图片路径), width:num, height:num, angle:num, format:str, quality:num})",
    "picture.analyze": "picture.analyze({input:str*(本地图片绝对路径)})",
    "picture.store": "picture.store({action:str(ingest/remove/cleanup/persist), input:str, photoIds:arr, confirmed:bool})",
    "picture.stylize": "picture.stylize({action:str(apply/styles), photoId:str, style:str})",
    "picture.evaluate": "picture.evaluate({action:str(evaluate/evaluate_batch), input:str, photoIds:arr})",
    "picture.housekeeping": "picture.housekeeping({action:str(suggest/remove), photoIds:arr, confirmed:bool})",
    "picture.memories": "picture.memories({days:num, count:num})",
  },
  actionParams: {
    gallery: {
      op: { type: "string", enum: ["query", "get", "add_tag", "remove_tag", "set_rating", "set_scene", "stats"], description: "图库子操作" },
      query: { type: "string", description: "检索关键词（op=query 时可选）" },
      limit: { type: "number", description: "返回条数上限" },
      offset: { type: "number", description: "分页偏移" },
    },
    process: {
      op: { type: "string", enum: ["resize", "crop", "rotate", "flip", "adjust", "convert", "watermark"], description: "处理类型" },
      input: { type: "string", description: "图片绝对路径或图库 ID" },
      width: { type: "number", description: "目标宽度像素（op=resize）" },
      height: { type: "number", description: "目标高度像素（op=resize）" },
      format: { type: "string", description: "输出格式（op=convert）" },
    },
    metadata: {
      input: { type: "string", description: "本地图片文件的绝对路径" },
    },
    housekeeping: {
      op: { type: "string", enum: ["suggest", "remove"], description: "suggest 查询建议 / remove 执行删除" },
      photoIds: { type: "array", description: "待清理的照片 ID 列表（op=remove 时必填）" },
    },
  },
  actionDescriptions: {
    gallery: "图库管理（op=query/get/add_tag/remove_tag/set_rating/set_scene/stats）",
    process: "图片处理（op=resize/crop/rotate/flip/adjust/convert/watermark；必填 input）",
    store: "存储库（op=ingest/remove/cleanup/persist；浏览/打标/评分走 gallery）",
    stylize: "照片风格化（op=apply/styles；apply 必填 photoId,style）",
    evaluate: "照片质量评估（op=evaluate/evaluate_batch）",
    housekeeping: "图库清理治理（op=suggest/remove；remove 必填 photoIds,confirmed）",
    metadata: "读本地图片元数据（input 传图片绝对路径）",
    memories: "近期照片按事件聚合回忆（days,count）",
  },
};

const MEMORY_TOOLS = [
  "memory.recall",
  "memory.recall_episodic",
  "memory.recall_history",
  "memory.invalidate",
  "memory.forget",
  "activity.timeline",
  "skill.list",
  "skill.view",
  "skill.manage",
  "skill.run",
  "brain.remember",
  "brain.observe_user",
] as const;

/**
 * 从 memory 专家面下线的旧内核/身体自检工具（2026-12-24 减面）：
 * 规划归 plan 专家、语音归主 Agent 的 voice 能力、嵌套委派与运行时内核热更新不应由记忆专家触发；
 * 仍计入专家归属（hiddenTools），保证不回流主 Agent 面，但不进专家白名单/prompt。
 */
const MEMORY_LEGACY_HIDDEN_TOOLS = [
  "brain.plan",
  "brain.route_system",
  "brain.check_safety",
  "brain.runtime_kernel_get",
  "brain.runtime_kernel_update",
  "brain.delegate",
  "brain.speak",
  "body.where_am_i",
  "body.state",
  "body.list_modules",
  "body.calibrate",
] as const;

/** 记忆与过程式技能专家：memory.* / activity.timeline / skill.* / brain.remember·observe_user。 */
export const MEMORY_MANIFEST: AgentManifest = {
  id: "memory",
  version: "1.0",
  displayName: "记忆",
  entry: {
    slot: "memory",
    actions: [
      "recall",
      "recall_episodic",
      "recall_history",
      "invalidate",
      "forget",
      "timeline",
      "skill_list",
      "skill_view",
      "skill_manage",
      "skill_run",
      "remember",
      "observe_user",
    ],
  },
  whenToUse: [
    "remember/recall=记备忘/记一下/记住用 remember 写入；回忆对话用 recall 系列",
    "invalidate/forget/remember=记忆作废、定向遗忘、写入用户明确要求记住的事实",
    "timeline=行为审计时间线（最近帮用户干了什么）",
    "skill_list/skill_view/skill_manage(op=create/patch/delete)=查看与管理过程式技能文档",
    "skill_run=执行已安装的技能（skill_list/skill_view 里看到的技能名；参数放 args）",
    "observe_user=用户活动状态推断",
  ],
  whenNotToUse: [
    "长期记忆主召回 brain.recall 已常驻主 Agent，不需要转交",
    "用户画像/身份修改（agent）",
    "任务规划/长期目标（plan 入口）",
    "语音播报（主 Agent 语音能力）",
    "运行时内核/身体模块自检（内部能力，不面向用户）",
  ],
  tools: [...MEMORY_TOOLS],
  hiddenTools: [...MEMORY_LEGACY_HIDDEN_TOOLS],
  skills: ["memory.*", "skill.*"],
  systemPromptRef: "agents/memory/prompt.md",
  model: { default: "fast", fast: "flash" },
  limits: { maxTurns: 5, maxToolCalls: 8, wallMs: 45_000, outputDigestChars: 700, concurrency: 2 },
  latency: { p50Ms: 1_500, p95Ms: 5_000, inlineMaxMs: 8_000 },
  memory: { read: ["profile"], write: "proposal_only" },
  approvals: {
    autonomous: ["recall", "recall_episodic", "recall_history", "invalidate", "forget", "timeline", "skill_list", "skill_view", "skill_manage", "skill_run", "remember", "observe_user"],
    needsUserConfirm: [],
    forbidden: ["伪造记忆证据", "未点名对象时批量遗忘"],
  },
  resumable: { actions: ["recall", "recall_episodic", "recall_history", "timeline", "skill_list", "skill_view"] },
  delivery: "data",
  deliveryByAction: { timeline: "card", skill_view: "data" },
  requiredParams: {
    recall_episodic: ["query"],
    recall_history: ["query"],
    invalidate: ["reason"],
    forget: ["target"],
    skill_view: ["name"],
    skill_manage: ["op", "name"],
    skill_run: ["name"],
    remember: ["content", "evidence_quote"],
  },
  actionTools: {
    recall: { tool: "memory.recall" },
    recall_episodic: { tool: "memory.recall_episodic" },
    recall_history: { tool: "memory.recall_history" },
    invalidate: { tool: "memory.invalidate" },
    forget: { tool: "memory.forget" },
    timeline: { tool: "activity.timeline" },
    skill_list: { tool: "skill.list" },
    skill_view: { tool: "skill.view" },
    skill_manage: {
      tool: "skill.manage",
      subactionFrom: "op",
      subactions: ["create", "patch", "delete"],
    },
    skill_run: { tool: "skill.run" },
    remember: { tool: "brain.remember" },
    observe_user: { tool: "brain.observe_user" },
  },
  privateToolHints: {
    "memory.recall": "memory.recall({query:str, days:num, from:str, to:str, kinds:arr, limit:num}) 查操作事件审计",
    "memory.recall_episodic": "memory.recall_episodic({query:str*, k:num}) 回查本会话对话原文",
    "memory.recall_history": "memory.recall_history({query:str*, k:num}) 跨会话回查对话原文",
    "brain.remember": "brain.remember({content:str*(要记住的事实), evidence_quote:str*(逐字用户原话证据), sourceType:str, tags:arr})",
    "activity.timeline": "activity.timeline({limit:num})",
    "skill.manage": "skill.manage({action:str(create/patch/delete), name:str*, content:str, oldString:str, newString:str})",
    "skill.run": "skill.run({name:str*, args:obj})",
  },
  actionParams: {
    remember: {
      content: { type: "string", description: "要记住的用户事实或偏好正文" },
      evidence_quote: { type: "string", description: "支撑该事实的用户原话（须逐字摘自本轮或历史用户发言，禁止编造）" },
    },
    recall: { query: { type: "string", description: "操作事件关键词（可选）" }, limit: { type: "number", description: "条数上限" } },
    recall_episodic: { query: { type: "string", description: "要回查的对话关键词或问题" } },
    recall_history: { query: { type: "string", description: "要跨会话回查的对话关键词或问题" } },
    timeline: { limit: { type: "number", description: "返回最近多少条行为记录" } },
    skill_view: { name: { type: "string", description: "技能名称" } },
    skill_manage: {
      op: { type: "string", enum: ["create", "patch", "delete"], description: "管理子操作" },
      name: { type: "string", description: "技能名称" },
    },
    skill_run: { name: { type: "string", description: "技能名称" }, args: { type: "object", description: "技能入参对象" } },
    forget: { target: { type: "string", description: "要遗忘的具体事实或对象" } },
  },
  actionDescriptions: {
    recall: "查替用户做过的操作事件审计（非对话回忆，回忆事用 recall_episodic）",
    recall_episodic: "回查当前会话原始对话（必填 query；k）",
    recall_history: "跨会话回查历史对话原文（必填 query；k）",
    invalidate: "作废一条记忆来源或断言（必填 reason；sourceRef/claimId）",
    forget: "定向遗忘具体对象（必填 target；scope/reason）",
    timeline: "行为审计时间线（limit）",
    skill_list: "列出可用技能索引",
    skill_view: "读技能详情（必填 name；mode/section）",
    skill_manage: "管理技能（op=create/patch/delete；必填 name，patch 用 oldString/newString）",
    skill_run: "执行已安装的技能（必填 name；参数放 args 对象）",
    remember: "写入记忆；evidence_quote 须逐字摘自用户原话",
    observe_user: "用户活动状态推断",
  },
};

const PLAN_TOOLS = [
  "plan.write",
  "plan.read",
  "plan.replan",
  "plan.set_status",
  "goal.plan.create",
  "goal.plan.list",
  "goal.plan.step",
  "goal.plan.advance",
  "goal.plan.replan",
  "goal.plan.abandon",
] as const;

/** 计划专家：会话任务计划 plan.* + 长期推进型目标 goal.plan.*。 */
export const PLAN_MANIFEST: AgentManifest = {
  id: "plan",
  version: "1.0",
  displayName: "目标",
  entry: {
    slot: "plan",
    actions: [
      "goal_create",
      "goal_list",
      "goal_step",
      "goal_advance",
      "goal_replan",
      "goal_abandon",
      "plan_write",
      "plan_read",
      "plan_replan",
      "plan_set_status",
    ],
  },
  whenToUse: [
    "plan_write/plan_read/plan_replan/plan_set_status=多步任务当场立项拆步、跨时间承诺立项为长期目标，后台自动推进",
    "goal_create/goal_list/goal_step/goal_advance/goal_replan/goal_abandon=跨时间长期目标：当场立项逐步自动推进（创建/查询/推进/重排/放弃）",
  ],
  whenNotToUse: ["本应用闹钟（alarm）", "日程/提醒创建（calendar）", "出行行程编排（travel）"],
  tools: [...PLAN_TOOLS],
  skills: ["plan.*", "goal.plan.*"],
  systemPromptRef: "agents/plan/prompt.md",
  model: { default: "fast", fast: "flash" },
  limits: { maxTurns: 5, maxToolCalls: 8, wallMs: 45_000, outputDigestChars: 700, concurrency: 2 },
  latency: { p50Ms: 1_500, p95Ms: 5_000, inlineMaxMs: 3_000 },
  memory: { read: [], write: "none" },
  approvals: {
    autonomous: ["plan_write", "plan_read", "plan_replan", "plan_set_status", "goal_create", "goal_list", "goal_step", "goal_advance", "goal_replan", "goal_abandon"],
    needsUserConfirm: [],
    forbidden: ["未经用户同意推进外部操作步骤"],
  },
  resumable: { actions: ["plan_read", "goal_list"] },
  delivery: "data",
  asyncActions: ["goal_advance"],
  deliveryByAction: { plan_write: "card", goal_create: "card" },
  requiredParams: {
    plan_write: ["goal", "steps"],
    plan_set_status: ["stepId", "status"],
    plan_replan: ["steps"],
    goal_create: ["title"],
    goal_step: ["goalId", "stepId", "status"],
    goal_advance: ["goalId"],
    goal_replan: ["goalId", "steps"],
    goal_abandon: ["goalId", "reason"],
  },
  actionTools: {
    plan_write: { tool: "plan.write" },
    plan_read: { tool: "plan.read" },
    plan_replan: { tool: "plan.replan" },
    plan_set_status: { tool: "plan.set_status" },
    goal_create: { tool: "goal.plan.create" },
    goal_list: { tool: "goal.plan.list" },
    goal_step: { tool: "goal.plan.step" },
    goal_advance: { tool: "goal.plan.advance" },
    goal_replan: { tool: "goal.plan.replan" },
    goal_abandon: { tool: "goal.plan.abandon" },
  },
  actionParams: {
    plan_write: {
      goal: { type: "string", description: "当前任务的总目标" },
      steps: { type: "array", description: "步骤标题字符串数组（如 [\"查车票\",\"订酒店\"]），2-8 项，必填" },
    },
    plan_set_status: { stepId: { type: "string", description: "步骤 ID" }, status: { type: "string", description: "pending/in_progress/completed/blocked" } },
    goal_create: { title: { type: "string", description: "长期目标标题" }, steps: { type: "array", description: "步骤数组" } },
    goal_step: { goalId: { type: "string", description: "目标 ID" }, stepId: { type: "string", description: "步骤 ID" }, status: { type: "string", description: "目标状态" } },
    goal_advance: { goalId: { type: "string", description: "要推进的目标 ID" } },
  },
  actionDescriptions: {
    plan_write: "写当前会话多步任务计划（steps 必填，为步骤标题字符串数组）",
    plan_read: "读当前会话计划与各步状态",
    plan_replan: "重排未完成步骤（必填 steps；reason）",
    plan_set_status: "更新步骤状态（必填 stepId,status；note/handoff）",
    goal_create: "跨时间承诺（帮我盯着/开售了说/到期代办）立项长期目标并开跑，缺细节记note",
    goal_list: "查看计划列表与进度",
    goal_step: "更新目标步骤状态（必填 goalId,stepId,status）",
    goal_advance: "推进目标下一步（必填 goalId；confirmExternal）",
    goal_replan: "重排目标未完成步骤（必填 goalId,steps；reason）",
    goal_abandon: "放弃目标（必填 goalId,reason）",
  },
};

const LOCAL_SERVICE_TOOLS = [
  "restaurant.search",
  "restaurant.book",
  "restaurant.cancel",
  "restaurant.status",
  "home_service.search",
  "home_service.book",
  "home_service.reschedule",
  "home_service.cancel",
  "home_service.status",
] as const;

/** 本地生活预订专家：餐厅订座 restaurant.* + 家政/上门服务 home_service.*。 */
export const LOCAL_SERVICE_MANIFEST: AgentManifest = {
  id: "local_service",
  version: "1.0",
  displayName: "生活",
  entry: {
    slot: "local_service",
    actions: [
      "restaurant_search",
      "restaurant_book",
      "restaurant_cancel",
      "restaurant_status",
      "home_service_search",
      "home_service_book",
      "home_service_reschedule",
      "home_service_cancel",
      "home_service_status",
    ],
  },
  whenToUse: [
    "restaurant_search/book/cancel/status=找餐厅并订座、查订单、取消",
    "home_service_search/book/reschedule/cancel/status=保洁/维修/搬家/美容/宠物等上门服务预约、改期、取消、查单",
  ],
  whenNotToUse: ["找商品/外卖下单（shopping）", "买菜到店自取", "打车（ride_hailing）"],
  tools: [...LOCAL_SERVICE_TOOLS],
  skills: ["restaurant.*", "home_service.*"],
  systemPromptRef: "agents/local_service/prompt.md",
  model: { default: "strong", fast: "flash" },
  limits: { maxTurns: 6, maxToolCalls: 10, wallMs: 60_000, outputDigestChars: 700, concurrency: 2 },
  latency: { p50Ms: 3_000, p95Ms: 10_000, inlineMaxMs: 3_000 },
  memory: { read: ["profile.local"], write: "none" },
  approvals: {
    autonomous: ["restaurant_search", "restaurant_status", "home_service_search", "home_service_status"],
    needsUserConfirm: ["restaurant_book", "restaurant_cancel", "home_service_book", "home_service_reschedule", "home_service_cancel"],
    forbidden: ["未经用户确认直接下单/取消"],
  },
  resumable: { actions: ["restaurant_status", "home_service_status"] },
  delivery: "data",
  asyncActions: ["restaurant_search", "home_service_search"],
  deliveryByAction: { restaurant_search: "card", home_service_search: "card", restaurant_book: "action", home_service_book: "action" },
  requiredParams: {
    restaurant_book: ["optionId", "covers", "dineAt"],
    restaurant_cancel: ["orderId"],
    home_service_book: ["serviceType", "optionId"],
    home_service_reschedule: ["orderId", "scheduleAt"],
    home_service_cancel: ["orderId"],
  },
  actionTools: {
    restaurant_search: { tool: "restaurant.search" },
    restaurant_book: { tool: "restaurant.book" },
    restaurant_cancel: { tool: "restaurant.cancel" },
    restaurant_status: { tool: "restaurant.status" },
    home_service_search: { tool: "home_service.search" },
    home_service_book: { tool: "home_service.book" },
    home_service_reschedule: { tool: "home_service.reschedule" },
    home_service_cancel: { tool: "home_service.cancel" },
    home_service_status: { tool: "home_service.status" },
  },
  actionParams: {
    restaurant_search: { query: { type: "string", description: "餐厅关键词" }, cuisine: { type: "string", description: "菜系" }, covers: { type: "number", description: "人数" }, dineAt: { type: "string", description: "用餐时间" } },
    restaurant_book: { optionId: { type: "string", description: "搜索返回的餐厅方案 ID" }, covers: { type: "number", description: "人数" }, dineAt: { type: "string", description: "用餐时间 ISO" } },
    restaurant_cancel: { orderId: { type: "string", description: "订单 ID" } },
    home_service_search: { serviceType: { type: "string", enum: ["cleaning", "repair", "moving", "beauty", "pet"], description: "家政类型" }, address: { type: "string", description: "服务地址" } },
    home_service_book: { serviceType: { type: "string", description: "家政类型" }, optionId: { type: "string", description: "套餐方案 ID" } },
  },
  actionDescriptions: {
    restaurant_search: "搜餐厅（query/cuisine/covers/dineAt/city）",
    restaurant_book: "订座（必填 optionId,covers,dineAt；两阶段确认）",
    restaurant_status: "查订座订单（orderId 可选）",
    restaurant_cancel: "取消订座（必填 orderId；两阶段确认）",
    home_service_search: "搜家政套餐（serviceType：cleaning/repair/moving/beauty/pet；address/city/scheduleAt）",
    home_service_book: "预订家政（必填 serviceType,optionId；两阶段确认）",
    home_service_reschedule: "家政改期（必填 orderId,scheduleAt）",
    home_service_cancel: "取消家政订单（必填 orderId；两阶段确认）",
    home_service_status: "查家政订单（orderId 可选）",
  },
};

export function builtinAgentManifests(): AgentManifest[] {
  return [
    TRAVEL_MANIFEST,
    RIDE_MANIFEST,
    SHOPPING_MANIFEST,
    FLYAI_MANIFEST,
    BLUETOOTH_MANIFEST,
    HOME_MANIFEST,
    ALARM_MANIFEST,
    FINANCE_MANIFEST,
    PAYMENT_MANIFEST,
    CODE_MANIFEST,
    PICTURE_MANIFEST,
    MEMORY_MANIFEST,
    PLAN_MANIFEST,
    LOCAL_SERVICE_MANIFEST,
  ];
}

export function builtinAgentIds(): string[] {
  return builtinAgentManifests().map((m) => m.id);
}

export function createDefaultAgentRegistry(): AgentRegistry {
  const registry = new AgentRegistry();
  for (const manifest of builtinAgentManifests()) registry.register(manifest);
  return registry;
}

let cachedOwned: ReadonlySet<string> | null = null;

/**
 * 全部内置专家私有工具名并集（全量收编口径）。
 * 主 Agent 语料/延迟目录过滤用：AGENT_SUBAGENT=on 时这些工具从主 Agent 可见面撤出，
 * 只经所属专家的常驻槽位（entry.slot）到达；常驻槽本身（travel/finance/payment…）由调用方按常驻名单保留。
 */
export function subagentOwnedToolNames(): ReadonlySet<string> {
  if (!cachedOwned) {
    const set = new Set<string>();
    for (const m of builtinAgentManifests()) {
      for (const t of m.tools) set.add(t);
      for (const t of m.hiddenTools ?? []) set.add(t);
    }
    cachedOwned = set;
  }
  return cachedOwned;
}

/** 私有工具 → 所属专家入口槽名（forcedSkills 点名工具时映射到其专家槽；找不到返回 null）。 */
export function subagentSlotForPrivateTool(toolName: string): string | null {
  const name = toolName.trim().toLowerCase();
  for (const m of builtinAgentManifests()) {
    if (m.tools.includes(name) || (m.hiddenTools ?? []).includes(name)) return m.entry.slot;
  }
  return null;
}