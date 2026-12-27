/**
 * 工具风险分级（ToolRiskClass）—— 自主执行安全口径的单一事实源。
 *
 * 背景：此前的安全门按"工具名正则"拦截（ACT_TOOL_DENY_RE），改名即可绕过，
 * 且金额类工具（wallet.transfer 等）不在名单内——"是否涉钱"由 LLM 自觉。
 * 本模块按风险等级给全量工具分级，供四处强制消费：
 *   1. hub act-loop：money/irreversible 一律不允许静默执行（转 ask_first/拒绝）
 *   2. action-utility.deriveRiskFromSteps：等级映射风险维度（金融高档/不可逆）
 *   3. 工具循环幂等闸：money/irreversible 重复调用短窗拦截（防重试双下单）
 *   4. 审计：money/irreversible 的每次调用落盘（args 脱敏）
 *
 * 分级原则（宁严勿松）：
 *   irreversible —— 不可逆/系统级：shell、删除/格式化/重启类
 *   money        —— 花钱：支付/转账/下单/充值（真实或模拟通道，口径一致）
 *   write        —— 有副作用但可逆：建日程/发消息/控设备/派任务
 *   read_only    —— 纯读：查询/列表/快照
 * 未识别工具默认 write（保守：按"有副作用"对待，不给静默执行开绿灯）。
 */

import { getCompositeCapability } from "../external-model/composite-chat-tools.js";
import type { ToolRiskClass } from "../tools/capability-contract.js";
export type { ToolRiskClass } from "../tools/capability-contract.js";

/** 不可逆/系统级（优先级最高；含 \bkill 防 skill 误伤的写法由消费方正则兜底） */
const IRREVERSIBLE_PATTERNS: RegExp[] = [
  /(^|\.)(run_shell|run_automation)$/,
  /(^|\.)(shell|exec|format|wipe|shutdown|reboot|uninstall)$/i,
  /(^|\.|_)(delete|remove|drop|kill|destroy|purge)(\.|_|$)/i,
  /(^|\.)(reset|clear)_all/i,
];

/**
 * 花钱（支付通道/钱包/下单）。
 *
 * 2026-12-25：alipay.* 不再整族按 money——check-wallet / query-payment /
 * merchant-list 是纯查询，之前也被 `/^alipay\./` 打成 money，在出口策略下
 * 会被平白拦死。只把真正发起资金动作/开通授权的分支归 money。
 */
const MONEY_PATTERNS: RegExp[] = [
  /^alipay\.(pay-402|submit-payment|proxy-trade|merchant-order|apply-wallet|bind-wallet)/,
  /^payment\./,
  /^wallet\.(transfer|purchase|recharge|pay|withdraw)/,
  /^shopping\.(order\.place|pay\.submit)/,
  /^finance\.pay_bill/,
];

/** 明确只读的家族/模式（命中 → read_only；未命中且无副作用模式 → write） */
const READ_ONLY_PATTERNS: RegExp[] = [
  /(^|\.)(list|get|query|search|find|overview|status|state|stats|health|track|read|view|check|recall|where|preview|snapshot|screenshot|log|logs|notifications|sms_list|call_log|battery|observe|look|verify|analyze|suggest|capabilities|probe|summary)(\.|_|$)/i,
  /^(brain\.recall|brain\.look|brain\.listen|perception\.|messages\.(overview|list|read)|phone\.(battery|call_log|notifications|sms_list|locate|screen_record)|calendar\.(list|query|find)|reminder\.(query|schedule)$)/,
  /(_list$|_query$|_status$|_overview$)/,
  /^alipay\.(check-wallet|query-payment|merchant-list)$/,
];

/**
 * 自带用户确认流程（确认卡 / 两阶段 / 应用内确认）的工具族。
 *
 * 这些工具在执行时自己会把确认交给用户（出确认卡、返回 confirmationToken、
 * 拉起支付宝确认页），出口策略不该先一步硬拦——否则确认卡永远出不来。
 */
const IN_TOOL_APPROVAL_PATTERNS: RegExp[] = [
  /^alipay\./,
  /^booking\.travel-pay$/,
];

/**
 * 该调用是否自带用户确认流程，可放行到工具自己的确认/两阶段逻辑。
 *
 * 仅认可真正在执行边界强制确认的审批策略：`tool_enforced`（支付额度/令牌校验）
 * 与 `two_phase`（阶段一带 token、阶段二才执行）。`required` 表示依赖外部审批，
 * 不在此列，仍由出口策略拦截。
 */
export function hasInToolApproval(
  toolName: string,
  args?: Record<string, unknown> | null,
): boolean {
  const name = String(toolName ?? "").trim().toLowerCase();
  if (!name) return false;
  const capability = getCompositeCapability(name, args ?? {});
  if (capability && (capability.approval === "tool_enforced" || capability.approval === "two_phase")) {
    return true;
  }
  return IN_TOOL_APPROVAL_PATTERNS.some((re) => re.test(name));
}

/**
 * 能力元数据要求外部批准（approval=required）：工具自己不出确认卡、不校验凭证，
 * 由出口策略的确认流程（挂起确认卡 / 聊天回复「同意」）兜底。即便 risk 是 write
 * （如 payment.revoke_authorization）也必须先确认，不能因为名字不敏感就静默执行。
 */
export function requiresExternalApproval(
  toolName: string,
  args?: Record<string, unknown> | null,
): boolean {
  const name = String(toolName ?? "").trim().toLowerCase();
  if (!name) return false;
  const capability = getCompositeCapability(name, args ?? {});
  return capability?.approval === "required";
}

/**
 * 复合工具（单入口 + `action` 分流）的 action 级风险覆盖。
 *
 * 2026-11-11 起 calendar 等合并为单函数名，按名匹配
 * （delete→irreversible、list→read_only）失效：必须看调用参数里的 action。
 * 未传 args 或 action 不在表内 → 落回按名分级（保守 write）。
 */
const COMPOSITE_ACTION_RISK: Record<string, Record<string, ToolRiskClass>> = {
  calendar: {
    list_tasks: "read_only",
    find_free_slots: "read_only",
    create: "write",
    batch_create: "write",
    update_task: "write",
    // 2026-12-25：删除日程/提醒是本地应用内可逆写（删了可重建，无外部资金/系统副作用），
    // 与 create/update_task、alarm.cancel 同档；此前登记成 irreversible 导致手机端
    // 取消日程被出口策略 TOOL_DENIED 卡死（sensitive_without_grant:irreversible）。
    delete_task: "write",
    // 2026-12-01：schema enum 已扩到 8 个 action，此前这两个落到按名兜底（write）。
    // 语义上都是"改单次实例"，可逆 → write；关键是**必须显式登记**，否则哪天
    // 兜底规则一变（例如把 calendar 家族整体判成 read_only）就会静默放行写操作。
    skip_occurrence: "write",
    reschedule_occurrence: "write",
    // 2026-12-24：重要日子 / 待定草稿 action（日程页数据链路）
    plan_reminder: "write",
    remember_important_date: "write",
    list_important_dates: "read_only",
    forget_important_date: "write",
    add_pending: "write",
  },
  // 蓝牙复合工具（2026-12-22）：查询/发现类只读；控制、配对、串口收发、别名/预设写入按 write。
  // unpair 会删除系统配对记录（可逆但需用户明确要求）→ 仍按 write，由模型按说明只在该场景调用。
  bluetooth: {
    scan: "read_only",
    paired: "read_only",
    info: "read_only",
    read: "read_only",
    aliases: "read_only",
    presets: "read_only",
    write: "write",
    notify: "write",
    pair: "write",
    unpair: "write",
    rfcomm: "write",
    alias: "write",
    forget: "write",
    run: "write",
  },
  // 智能家居复合工具（2026-12-22，Home Assistant 适配层）：查连接/房间/设备/状态/场景只读；
  // 配置连接（写本机配置文件）、控制设备、执行场景属写操作。
  home: {
    status: "read_only",
    configure: "write",
    link: "read_only",
    areas: "read_only",
    entities: "read_only",
    state: "read_only",
    control: "write",
    scenes: "read_only",
    run_scene: "write",
  },
};

/**
 * 供契约测试读取：非 manifest 复合工具（单入口 + action 分流）的 action 风险表。
 * 新增 action 时必须在表内显式登记，测试用 schema enum 反查是否有漏网。
 */
export function listActionRiskOverrides(): Readonly<Record<string, Readonly<Record<string, ToolRiskClass>>>> {
  return COMPOSITE_ACTION_RISK;
}

/** 未登记 action 只告警一次（按 tool.action 去重），避免刷屏又不至于静默。 */
const warnedUnknownActions = new Set<string>();

function warnUnknownAction(tool: string, action: string): void {
  const key = `${tool}.${action || "(none)"}`;
  if (warnedUnknownActions.has(key)) return;
  warnedUnknownActions.add(key);
  console.warn(
    `[tool-risk] 未登记的 action 风险：${key} → 回落按名分级（保守 write）。` +
      `请在 services/tool-risk.ts 的 COMPOSITE_ACTION_RISK 显式登记`,
  );
}

/**
 * 分级（优先级 irreversible > money > read_only > write）。
 * 未知工具按 write 对待——分级错误的代价不对称：把读误判为写只损失一点便利，
 * 把写误判为读可能变成静默执行的资金/数据事故。
 */
export function classifyToolRisk(
  toolName: string,
  args?: Record<string, unknown> | null,
): ToolRiskClass {
  const name = String(toolName ?? "").trim();
  if (!name) return "write";
  const capability = getCompositeCapability(name, args ?? {});
  if (capability) return capability.risk;
  const composite = COMPOSITE_ACTION_RISK[name];
  if (composite) {
    const action = String(args?.action ?? "").trim();
    const mapped = composite[action];
    if (mapped) return mapped;
    // action 缺省属于"还没选分支"，不告警；显式给了未登记分支才是契约缺口。
    if (action) warnUnknownAction(name, action);
  }
  for (const re of IRREVERSIBLE_PATTERNS) if (re.test(name)) return "irreversible";
  for (const re of MONEY_PATTERNS) if (re.test(name)) return "money";
  for (const re of READ_ONLY_PATTERNS) if (re.test(name)) return "read_only";
  return "write";
}

/** 敏感工具（审计 + 幂等闸 + 自主执行强制的消费口径）：money 或 irreversible */
export function isSensitiveTool(
  toolName: string,
  args?: Record<string, unknown> | null,
): boolean {
  const risk = classifyToolRisk(toolName, args);
  return risk === "money" || risk === "irreversible";
}
