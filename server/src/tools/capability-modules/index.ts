/**
 * 能力模块总聚合入口。
 *
 * 每新增一个能力域：
 *   1. 在 `capability-modules/<name>/` 下加 chat-tools.ts / handlers.ts / intent.ts / index.ts
 *   2. 在下方 import + 加到 `buildCapabilityModules` 数组
 *   3. 在 `create-app-services.ts` 的 `capabilityModuleDeps` 里传入依赖
 *
 * 不需要改动：
 *   - `getBuiltinAgentChatTools`（自动合并）
 *   - `tool-search/intent-metadata.ts`（自动合并）
 *   - `tool-search/core-tool-library.ts`（默认 deferred，需要进核心时在此处声明）
 *   - `openai-compatible-tool-loop.ts` 的 `TOOL_CATEGORY_MAPPINGS`（在此处声明 category）
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { isOssEdition } from "../../config/env.js";
import { isBrowserWorkerEnabled } from "../../services/browser-worker/env.js";
import type { ToolRegistry } from "../tool-registry.js";
import type { ToolIntentRule } from "../tool-search/intent-metadata.js";
import type { FinanceDeepService } from "../../services/finance-deep-service.js";
import type { SubscriptionAuditService } from "../../services/subscription-audit-service.js";
import type { BillManagementService } from "../../services/bill-management-service.js";
import type { CodeSandboxService } from "../../services/code-sandbox-service.js";
import type { ShoppingOrderService } from "../../services/shopping-order-service.js";
import type { ShoppingCompareService } from "../../services/shopping-compare-service.js";
import type { AgentBrowserService } from "../../services/agent-browser-service.js";
import type { SharedBrowserCoordinator } from "../../services/shared-browser-coordinator.js";
import type { SharedBrowserCdpGateway } from "../../services/shared-browser/cdp-gateway.js";
import type { BookingService } from "../../services/booking/booking-service.js";

import {
  FINANCE_DEEP_CHAT_TOOLS,
  FINANCE_DEEP_INTENT_RULES,
  registerFinanceDeepTools,
} from "./finance-deep/index.js";
import {
  CODE_SANDBOX_CHAT_TOOLS,
  CODE_SANDBOX_INTENT_RULES,
  CODE_SANDBOX_CATEGORY_MAPPING,
  registerCodeSandboxTools,
} from "./code-sandbox/index.js";
import {
  SHOPPING_ORDER_CHAT_TOOLS,
  SHOPPING_ORDER_INTENT_RULES,
  SHOPPING_ORDER_CATEGORY_MAPPING,
  registerShoppingOrderTools,
} from "./shopping-order/index.js";
import {
  SHOPPING_COMPARE_CHAT_TOOLS,
  SHOPPING_COMPARE_INTENT_RULES,
  SHOPPING_COMPARE_CATEGORY_MAPPING,
  registerShoppingCompareTools,
} from "./shopping-compare/index.js";
import {
  AGENT_BROWSER_CHAT_TOOLS,
  AGENT_BROWSER_INTENT_RULES,
  AGENT_BROWSER_CATEGORY_MAPPING,
  registerAgentBrowserTools,
} from "./agent-browser/index.js";
import {
  BROWSER_TASK_CHAT_TOOLS,
  BROWSER_TASK_INTENT_RULES,
  registerBrowserTaskTools,
} from "./browser/index.js";
import {
  SHARED_BROWSER_CHAT_TOOLS,
  SHARED_BROWSER_INTENT_RULES,
  SHARED_BROWSER_CATEGORY_MAPPING,
  registerSharedBrowserTools,
} from "./shared-browser/index.js";
import {
  RIDE_HAILING_CHAT_TOOLS,
  RIDE_HAILING_INTENT_RULES,
  RIDE_HAILING_CATEGORY_MAPPING,
  registerRideHailingTools,
} from "./ride-hailing/index.js";
import {
  HOME_SERVICES_CHAT_TOOLS,
  HOME_SERVICES_INTENT_RULES,
  HOME_SERVICES_CATEGORY_MAPPING,
  registerHomeServicesTools,
} from "./home-services/index.js";
import {
  RESTAURANT_BOOKING_CHAT_TOOLS,
  RESTAURANT_BOOKING_INTENT_RULES,
  RESTAURANT_BOOKING_CATEGORY_MAPPING,
  registerRestaurantBookingTools,
} from "./restaurant-booking/index.js";
import {
  TRAVEL_BOOKING_CHAT_TOOLS,
  TRAVEL_BOOKING_INTENT_RULES,
  TRAVEL_BOOKING_CATEGORY_MAPPING,
  registerTravelBookingTools,
} from "./travel-booking/index.js";
import {
  TRAVEL_CHAT_TOOLS,
  TRAVEL_INTENT_RULES,
  TRAVEL_CATEGORY_MAPPING,
  registerTravelTools,
} from "./travel/index.js";
import {
  BLUETOOTH_CHAT_TOOLS,
  BLUETOOTH_INTENT_RULES,
  BLUETOOTH_CATEGORY_MAPPING,
  registerBluetoothTools,
} from "./bluetooth/index.js";
import {
  HOME_CHAT_TOOLS,
  HOME_INTENT_RULES,
  HOME_CATEGORY_MAPPING,
  registerHomeTools,
} from "./home/index.js";
import {
  PICTURE_INTENT_RULES,
  registerPictureModuleTools,
} from "./picture/index.js";
import type { PictureKitRegistry } from "../../services/picture-kit-registry.js";
import { buildGoalPlanningModule } from "./goal-planning/index.js";
import { buildTaskPlanModule } from "./task-plan/index.js";
import { buildMemoryGovernanceModule } from "./memory-governance/index.js";
import type { GoalPlanner } from "../../proactivity/goal-planner.js";
import type { GoalRunner } from "../../proactivity/goal-runner.js";
import type { AuditTrailService } from "../../proactivity/audit-timeline.js";
import type { InterestWatcher } from "../../proactivity/interest-watcher.js";

/**
 * 能力模块描述符：把一个能力域的所有挂载点打包成单一对象，
 * 由 `getCapabilityModuleChatTools` / `getAllCapabilityModuleIntentRules` / `registerAllCapabilityModules`
 * 统一消费。
 */
export interface CapabilityModule {
  /** 域名，与 `agent-capabilities.ts` 的 `CapabilityDomain` 对齐 */
  domain: string;
  /** 模块标签（用于日志 / 调试） */
  label: string;
  /** LLM 工具 schema */
  chatTools: ChatCompletionTool[];
  /** 意图元数据规则，合并到 BM25 调权 */
  intentRules: ToolIntentRule[];
  /** 注册到 ToolRegistry */
  register: (registry: ToolRegistry) => void;
  /**
   * 关键词分类映射（用于 `TOOL_CATEGORY_MAPPINGS`）。
   * 命中关键词时把该模块的全部工具名注入到对应分类。
   */
  category?: {
    name: string;
    keywords: string[];
  };
  /**
   * 版本闸：true = 内测独占家族（NEXTBOT_EDITION=oss 开源版整族剔除）。
   * 模块被剔除后 LLM schema / intent 调权 / 执行器注册 / 关键词路由四处同步收缩。
   */
  internalOnly?: boolean;
}

/**
 * 能力模块依赖：所有模块需要的 service 在此声明。
 *
 * 启动时由 `create-app-services.ts` 构造后传入 `registerAllCapabilityModules`。
 */
export interface CapabilityModuleDeps {
  financeDeepService: FinanceDeepService;
  /** 订阅盘点服务（finance.list/confirm/update/cancel_subscription 工具与月报订阅段的数据源） */
  subscriptionAuditService: SubscriptionAuditService;
  /** 账单管理服务（finance.add/list/update/pay_bill 工具与账单到期提醒的数据源） */
  billManagementService: BillManagementService;
  codeSandboxService: CodeSandboxService;
  /** 可选：代码作品预览截图落盘到 /agent/images/... 用 */
  imageGenerationService?: import("../../services/image-generation-service.js").ImageGenerationService | null;
  shoppingOrderService: ShoppingOrderService;
  /** 购物比价服务（跨平台同款比价 + 降价监控 + 调研比价，只读零副作用） */
  shoppingCompareService: ShoppingCompareService;
  agentBrowserService: AgentBrowserService;
  /**
   * 浏览器子 Agent（2026-12-01 执行与推理解耦）：`browser_task` 的执行体。
   *
   * **晚绑定**：Worker 需要外部模型 provider，而 provider 在装配顺序上晚于本对象
   * 构造（create-app-services 里 externalChat 在 capabilityModuleDeps 之后）。
   * 装配层拿到 provider 后赋值一次即可；handler 在调用时读取，读到 null 时如实返回
   * 「未装配」而不是假装成功。
   */
  browserWorker?: import("../../services/browser-worker/browser-worker.js").BrowserWorker | null;
  /** 共用浏览器桥（用户与 Agent 共用客户端内嵌浏览器的动作转发通道） */
  sharedBrowserCoordinator: SharedBrowserCoordinator;
  /** 共用浏览器可信输入网关（CDP 桥，可选；未启用时 trusted 工具回退注入路径） */
  sharedBrowserCdpGateway?: SharedBrowserCdpGateway;
  /** 统一预订编排服务（方案 A：网约车/家政/餐厅共用） */
  bookingService: BookingService;
  /** 滴滴 MCP client（ride_pickup 选点卡的周边候选走滴图 maps_place_around；未装配时候选为空） */
  mcpClientService?: import("../../services/mcp-client-service.js").McpClientService;
  /** 图片能力套件(图库/美颜批图)，按 actor 分区在 data/pictures/<actorKey> */
  pictureKits: PictureKitRegistry;
  /**
   * 计划推进服务（goal.plan.*，2026-09-24）：装配层晚绑定——本对象在
   * GoalBoard/AgentCore 之前构造，字段在服务建成后再赋值（handler 调用时读取）。
   */
  goalPlanner?: GoalPlanner | null;
  /**
   * 目标后台自主循环（GoalRunner，2026-10-10）：晚绑定；goal.runner.status
   * 诊断工具读取其运行状态（是否启用/扫描间隔/跟踪目标数）。
   */
  goalRunner?: GoalRunner | null;
  /** 行为审计时间线（activity.timeline）：同上晚绑定 */
  auditTrailService?: AuditTrailService | null;
  /** 兴趣池（memory.forget 联动清除）：晚绑定 */
  interestWatcher?: InterestWatcher | null;
  /** 目标板（memory.forget 清理 plan/track 目标）：晚绑定 */
  goalBoard?: import("../../proactivity/goal-board.js").GoalBoard | null;
}

/**
 * 全部能力模块。
 *
 * ⚠️ 新增能力域时只改这里，不动其他文件。
 */
export function buildCapabilityModules(deps: CapabilityModuleDeps): CapabilityModule[] {
  // 浏览器执行与推理解耦开关（BROWSER_WORKER=off 回滚旧形态）：
  //   on  → browser_task 对外、agent_browser 退出工具面与注册表（Worker 直连 service，
  //         保证所有浏览器执行都过风险闸门）；
  //   off → agent_browser 恢复原样、browser_task 不注册。
  const browserWorkerOn = isBrowserWorkerEnabled();
  const modules: CapabilityModule[] = [
    {
      domain: "finance_deep",
      label: "财务深度能力",
      chatTools: FINANCE_DEEP_CHAT_TOOLS,
      intentRules: FINANCE_DEEP_INTENT_RULES,
      register: (registry) =>
        registerFinanceDeepTools(registry, {
          financeDeepService: deps.financeDeepService,
          subscriptionAuditService: deps.subscriptionAuditService,
          billManagementService: deps.billManagementService,
        }),
      category: {
        name: "finance_deep",
        keywords: [
          "finance", "transaction", "budget", "spending", "reconcile",
          "categorize", "report", "import", "money", "expense",
          "subscription", "renewal", "membership", "cancel subscription", "savings", "bill",
          "财务", "交易", "预算", "支出", "对账",
          "分类", "报告", "导入", "钱", "花费", "账单",
          "订阅", "续费", "会员", "退订", "取消订阅", "自动续费", "省钱",
          "缴费", "水电", "房租", "话费", "还款", "到期", "固定支出",
        ],
      },
    },
    {
      domain: "code_sandbox",
      label: "代码执行沙盒（python / node）",
      chatTools: CODE_SANDBOX_CHAT_TOOLS,
      intentRules: CODE_SANDBOX_INTENT_RULES,
      register: (registry) =>
        registerCodeSandboxTools(registry, {
          codeSandboxService: deps.codeSandboxService,
          imageGenerationService: deps.imageGenerationService,
        }),
      category: CODE_SANDBOX_CATEGORY_MAPPING,
    },
    {
      domain: "shopping_order",
      label: "购物/下单（后台无头浏览器代用户下单）",
      chatTools: SHOPPING_ORDER_CHAT_TOOLS,
      intentRules: SHOPPING_ORDER_INTENT_RULES,
      register: (registry) => registerShoppingOrderTools(registry, { shoppingOrderService: deps.shoppingOrderService }),
      category: SHOPPING_ORDER_CATEGORY_MAPPING,
    },
    {
      domain: "shopping_compare",
      label: "购物比价（跨平台同款比价 + 降价监控 + 保险/服务调研对比）",
      internalOnly: true,
      chatTools: SHOPPING_COMPARE_CHAT_TOOLS,
      intentRules: SHOPPING_COMPARE_INTENT_RULES,
      register: (registry) => registerShoppingCompareTools(registry, { shoppingCompareService: deps.shoppingCompareService }),
      category: SHOPPING_COMPARE_CATEGORY_MAPPING,
    },
    {
      domain: "agent_browser",
      label: "Agent 虚拟浏览器（Worker 内部执行器，已退出模型工具面）",
      // 2026-12-01 执行与推理解耦：模型侧改由 browser_task 委派。
      // Worker 的 AgentBrowserBackend 直接持有 service 实例，不经注册表——所以这里
      // 连同执行器一起摘掉，杜绝"绕过闸门的低层调用路径"（headless 点支付无人确认
      // 正是从这条路进来的）。BROWSER_WORKER=off 时整段恢复旧形态。
      chatTools: browserWorkerOn ? [] : AGENT_BROWSER_CHAT_TOOLS,
      intentRules: AGENT_BROWSER_INTENT_RULES,
      register: (registry) => {
        if (browserWorkerOn) return;
        registerAgentBrowserTools(registry, { agentBrowserService: deps.agentBrowserService });
      },
      category: AGENT_BROWSER_CATEGORY_MAPPING,
    },
    {
      domain: "browser",
      label: "浏览器任务（子 Agent 执行，目标驱动）",
      chatTools: browserWorkerOn ? BROWSER_TASK_CHAT_TOOLS : [],
      intentRules: BROWSER_TASK_INTENT_RULES,
      register: (registry) => {
        if (!browserWorkerOn) return;
        registerBrowserTaskTools(registry, { getWorker: () => deps.browserWorker ?? null });
      },
      // 刻意不声明 category：浏览器能力靠"常驻 + 模型自主判断"到达，
      // 不再由关键词命中决定可见性（这就是要解耦掉的硬编码触发）。
    },
    {
      domain: "shared_browser",
      label: "共用浏览器（用户与 Agent 共用客户端浏览器）",
      chatTools: SHARED_BROWSER_CHAT_TOOLS,
      intentRules: SHARED_BROWSER_INTENT_RULES,
      register: (registry) => registerSharedBrowserTools(registry, { sharedBrowserCoordinator: deps.sharedBrowserCoordinator, sharedBrowserCdpGateway: deps.sharedBrowserCdpGateway }),
      category: SHARED_BROWSER_CATEGORY_MAPPING,
    },
    {
      domain: "ride_hailing",
      label: "打车/网约车（统一预订抽象层）",
      chatTools: RIDE_HAILING_CHAT_TOOLS,
      intentRules: RIDE_HAILING_INTENT_RULES,
      register: (registry) => registerRideHailingTools(registry, { bookingService: deps.bookingService, mcp: deps.mcpClientService }),
      category: RIDE_HAILING_CATEGORY_MAPPING,
    },
    {
      domain: "home_services",
      label: "家政/本地生活预订（统一预订抽象层）",
      chatTools: HOME_SERVICES_CHAT_TOOLS,
      intentRules: HOME_SERVICES_INTENT_RULES,
      register: (registry) => registerHomeServicesTools(registry, { bookingService: deps.bookingService }),
      category: HOME_SERVICES_CATEGORY_MAPPING,
    },
    {
      domain: "restaurant_booking",
      label: "餐厅预订（统一预订抽象层）",
      chatTools: RESTAURANT_BOOKING_CHAT_TOOLS,
      intentRules: RESTAURANT_BOOKING_INTENT_RULES,
      register: (registry) => registerRestaurantBookingTools(registry, { bookingService: deps.bookingService }),
      category: RESTAURANT_BOOKING_CATEGORY_MAPPING,
    },
    {
      domain: "travel_booking",
      label: "机票/火车票/酒店预订（统一预订抽象层 + 多源报价比价）",
      internalOnly: true,
      chatTools: TRAVEL_BOOKING_CHAT_TOOLS,
      intentRules: TRAVEL_BOOKING_INTENT_RULES,
      register: (registry) => registerTravelBookingTools(registry, { bookingService: deps.bookingService }),
      category: TRAVEL_BOOKING_CATEGORY_MAPPING,
    },
    // 出行复合入口（2026-12-15）：一个 travel 工具覆盖规划/路程/出发/导航/票务，
    // 常驻统一可见面（residency.ts）。为什么必须常驻：会话工具面 lock 冻结后，
    // 域预载召回到的工具进不了可见集，用户问「到重庆多远」时模型手上只剩
    // web_search，就去上网搜并凭印象编公里数（真机事故）。
    // travel.navigate 是专门导航入口（3D 导航卡 + 真实路网）。
    {
      domain: "travel",
      label: "出行（复合入口：规划/路程/出发/导航/票务）",
      internalOnly: true,
      chatTools: TRAVEL_CHAT_TOOLS,
      intentRules: TRAVEL_INTENT_RULES,
      register: (registry) => registerTravelTools(registry),
      category: TRAVEL_CATEGORY_MAPPING,
    },
    // 蓝牙复合入口（2026-12-22）：一个 bluetooth 工具覆盖扫描/已配对/GATT 读写通知/
    // 经典配对/RFCOMM 串口/别名/预设（14 个 action）。按 residency.ts 准入规则，
    // 控设备属写操作、默认不常驻，走延迟目录（description + 意图别名 + category +
    // tool-category 的 bluetooth 域四条通道召回）。技能本体在项目 .agents/skills/bluetooth-control。
    {
      domain: "bluetooth",
      label: "蓝牙（复合入口：扫描/配对/BLE 读写通知/经典串口）",
      chatTools: BLUETOOTH_CHAT_TOOLS,
      intentRules: BLUETOOTH_INTENT_RULES,
      register: (registry) => registerBluetoothTools(registry),
      category: BLUETOOTH_CATEGORY_MAPPING,
    },
    // 智能家居复合入口（2026-12-22）：一个 home 工具经 Home Assistant 适配层覆盖
    // status/configure/areas/entities/state/control/scenes/run_scene（8 个 action）。
    // 米家/美的/格力/海尔/Aqara/涂鸦等厂商集成都在 HA 里装好并登录用户账号；NextBot
    // 只维护 HA 长期令牌（<数据根>/home-assistant.json 或 NEXTBOT_HOME_ASSISTANT_URL/TOKEN）。
    // 控设备属写操作、默认不常驻，走延迟目录（description + 意图别名 + category +
    // tool-category 的 home 域四条通道召回）。
    {
      domain: "home",
      label: "智能家居（复合入口：Home Assistant 适配 / 查设备 / 控制 / 场景）",
      chatTools: HOME_CHAT_TOOLS,
      intentRules: HOME_INTENT_RULES,
      register: (registry) => registerHomeTools(registry, { sharedBrowserCoordinator: deps.sharedBrowserCoordinator }),
      category: HOME_CATEGORY_MAPPING,
    },
    {
      domain: "picture",
      label: "图片图库",
      // 2026-09-06：LLM 工具 schema 已由 builtin skill picture.*（skills/builtin/picture-skills.ts）
      // 接管——同名 schema 会在 chatToolsExtra 合并时与 skill 冲突，故这里置空；
      // intentRules（BM25 调权按名字命中 skill 名）与 ToolRegistry 兜底执行器保留。
      chatTools: [],
      intentRules: PICTURE_INTENT_RULES,
      register: (registry) => registerPictureModuleTools(registry, { pictureKits: deps.pictureKits }),
      category: {
        name: "picture",
        keywords: [
          "gallery", "photo", "photos", "album",
          "照片", "相册", "图库",
        ],
      },
    },
    // 计划推进（2026-09-24，对标 Muse 大目标模式）：goalPlanner 晚绑定，
    // 未装配时 handler 如实返回未装配错误
    buildGoalPlanningModule(deps),
    // 会话级任务计划（2026-10-19）：plan.* 四工具（scope=session/goal 统一入口），
    // store 走进程级单例；goalPlanner 晚绑定——必须透传 deps 对象引用（handler
    // 调用时才读 deps.goalPlanner），不能 { goalPlanner: deps.goalPlanner ?? null }
    // 字段快照：capabilityModuleDeps.goalPlanner 在模块注册之后才赋值（create-app-services），
    // 快照会把 null 焊死，plan_write 的 goal 分支永远"未装配"（2026-12-31 实测发现的真 bug）。
    buildTaskPlanModule(deps),
    // 记忆治理（定向遗忘 + 行为审计）：依赖全部可选，handler 逐项降级
    buildMemoryGovernanceModule(deps),
  ];
  // 版本闸（NEXTBOT_EDITION=oss 开源版）：internalOnly 家族整族剔除，
  // 四个消费口（chatTools/intentRules/register/categoryMappings）共用本出口，自动收缩。
  return isOssEdition() ? modules.filter((m) => !m.internalOnly) : modules;
}

/** 合并所有能力模块的 ChatCompletionTool schema。 */
export function getCapabilityModuleChatTools(deps: CapabilityModuleDeps): ChatCompletionTool[] {
  const modules = buildCapabilityModules(deps);
  const all: ChatCompletionTool[] = [];
  for (const m of modules) all.push(...m.chatTools);
  return all;
}

/** 合并所有能力模块的意图元数据规则。 */
export function getAllCapabilityModuleIntentRules(deps: CapabilityModuleDeps): ToolIntentRule[] {
  const modules = buildCapabilityModules(deps);
  const all: ToolIntentRule[] = [];
  for (const m of modules) all.push(...m.intentRules);
  return all;
}

/** 把所有能力模块的 handler 注册到 ToolRegistry。 */
export function registerAllCapabilityModules(
  registry: ToolRegistry,
  deps: CapabilityModuleDeps,
): void {
  const modules = buildCapabilityModules(deps);
  for (const m of modules) m.register(registry);
}

/**
 * 暴露给 `openai-compatible-tool-loop.ts` 的 `TOOL_CATEGORY_MAPPINGS` 合并入口。
 *
 * 调用方在 `selectRelevantTools` 阶段把这些映射合并进去，
 * 让关键词命中时把对应模块的工具名加入候选。
 */
export function getCapabilityModuleCategoryMappings(
  deps: CapabilityModuleDeps,
): Array<{ category: string; keywords: string[]; toolNames: string[] }> {
  const modules = buildCapabilityModules(deps);
  return modules.flatMap((m) => {
    if (!m.category) return [];
    const toolNames = m.chatTools
      .map((t) => (t.type === "function" && t.function?.name ? t.function.name : null))
      .filter((n): n is string => Boolean(n));
    return [{
      category: m.category.name,
      keywords: m.category.keywords,
      toolNames,
    }];
  });
}
