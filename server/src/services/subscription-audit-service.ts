// SubscriptionAuditService —— 订阅服务自动盘点（财务管家 P0，痛点场景）
//
// 数据来源：finance-deep 账本（transactions.json）。检测逻辑纯确定性（零 LLM）：
//   同商户（归一化）+ 金额相近（±10%）+ 周期规律（7/30/90/365 天 ±容差）
//   连续 ≥2 期命中 → 疑似订阅（candidate），用户确认后转 confirmed。
//
// 使用率评估（克制原则）：不偷窥用户行为，只记录两处明确信号——
//   1. 用户口头反馈（finance.update_subscription action=used）
//   2. 续费提醒时用户回复（同上，由对话层落）
//   月度盘点按「60 天未使用/从未记录使用」给出"建议评估取消"名单。
//
// 存储：`data/finance/{actorId}/subscriptions.json`（与账本同目录），
// 懒加载 + 写穿式落盘（文件小、写入频率低）。
//
// 续费提醒（2026-12-13 改事件驱动）：本服务不再自己轮询。每次写台账都经
// setChangeHandler 的钩子通知装配层，唤醒 SubscriptionSensor（proactivity/sensors/
// subscription-sensor.ts）立即采集——由它决定哪一期该提醒、同一期只提醒一次。
//
// 扣款驱动（2026-12-13，订阅台账保持新鲜的主动路径）：续费日不再只靠人填。
// 财务账本每次有新交易入账（支付通知 / 账单邮件 / 自动拉取 / 工具入账）都经
// syncFromLedger 对一次账：匹配到已确认订阅的扣款 → 回写最近扣款日、把续费日
// 推到下一期。于是提醒按月连续成立，不需要用户回头改日期。
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { FinanceDeepService, FinanceCategory } from "./finance-deep-service.js";

/** 订阅状态：candidate 疑似（待确认）/ confirmed 已确认 / cancelled 已退订 / ignored 非订阅 */
export type SubscriptionStatus = "candidate" | "confirmed" | "cancelled" | "ignored";

/**
 * 记录来源（2026-12-01 动态页订阅卡）：
 * audit=账本规律检测 / manual=用户手动添加 / csv=账单文件导入 / email=邮件扫描识别 /
 * phone=手机本机会员短信直读（2026-12-08）/ chat=对话里说一句登记（2026-12-13）/
 * screenshot=截图识别后确认导入（2026-12-13）。
 * 旧记录无此字段时按 audit 展示。
 */
export type SubscriptionSource =
  | "audit" | "manual" | "csv" | "email" | "phone" | "chat" | "screenshot";

function isSource(v: unknown): v is SubscriptionSource {
  return (
    v === "audit" || v === "manual" || v === "csv" || v === "email" ||
    v === "phone" || v === "chat" || v === "screenshot"
  );
}

/** 取消方式：agent=自动执行通道代办完成 / guide=生成取消路径指引由用户手动完成 */
export type SubscriptionCancelMethod = "agent" | "guide";

/** 退订元数据（finance.cancel_subscription / update action=cancel 落），省钱统计的数据源。 */
export interface SubscriptionCancellation {
  /** 退订日期 YYYY-MM-DD */
  cancelledAt: string;
  method: SubscriptionCancelMethod;
  /** 每期省下的金额（= 每期订阅费） */
  savedPerPeriod: number;
  /** 折算每月省下 */
  savedMonthly: number;
  /** 折算每年省下 */
  savedAnnual: number;
  /** 用户给的退订原因（可选） */
  reason?: string;
  /** 自动执行结果说明 / 回退原因（可选） */
  detail?: string;
}

/** 单条订阅记录。 */
export interface SubscriptionRecord {
  id: string;
  /** 商户名（保留用户可见原始名） */
  merchant: string;
  /** 每期金额 */
  amount: number;
  /** 周期天数：7 周付 / 30 月付 / 90 季付 / 365 年付（也接受自定义 1~366） */
  periodDays: number;
  category?: FinanceCategory;
  status: SubscriptionStatus;
  /** 下次续费日 YYYY-MM-DD（confirmed 有意义） */
  nextRenewalDate?: string;
  /** 最近一次扣款日期（检测来源为账本最新一笔） */
  lastChargedAt?: string;
  /** 最近使用日期 YYYY-MM-DD（用户口头反馈；从未记录则缺省） */
  lastUsedAt?: string;
  note?: string;
  /** 来源（手动/CSV/邮件/检测）；缺省按 audit。 */
  source?: SubscriptionSource;
  /**
   * 导入批次 id（manual / csv / email 批量登记时打上）。
   * 动态页「撤销批次」按它整批撤——撤的是**误导入**，所以直接删除记录，
   * 不走 cancelled（cancelled 是真退订，要进省钱统计）。
   */
  batchId?: string;
  /** 退订元数据（status=cancelled 时有值） */
  cancellation?: SubscriptionCancellation;
  /** 检测证据：命中的交易 ID 与连续期数 */
  evidence?: {
    transactionIds: string[];
    occurrences: number;
    /**
     * 候选从哪来（2026-12-13）：
     * `ledger` = 账本规律扣款检测（occurrences 是连续期数，≥2 才有意义）；
     * `email` / `phone` = 邮箱收据 / 手机短信后台自动发现（occurrences 是命中不同扣款
     * 的次数，1 次就成立）。客户端据此换文案——「识别自 1 期规律扣款」是说不通的。
     * 旧记录无此字段时按 ledger。
     */
    origin?: "ledger" | "email" | "phone";
  };
  createdAt: string;
  updatedAt: string;
}

/** 订阅记录归一化输入（confirm / 手动登记 / 批量导入共用） */
export interface SubscriptionConfirmInput {
  subscriptionId?: string;
  /**
   * 商户名。只带 subscriptionId 确认候选时可缺省——沿用记录现值
   * （候选本就从识别数据里长出来，动态页确认弹窗的批量确认走这个形态）。
   */
  merchant?: string;
  amount?: number;
  periodDays?: number;
  nextRenewalDate?: string;
  category?: FinanceCategory;
  note?: string;
  /** 来源标记（manual/csv/email/chat/screenshot；不传按 audit） */
  source?: SubscriptionSource;
  /** 导入批次 id（同一批共用一个，供整批撤销） */
  batchId?: string;
  /** 最近一次扣款日 YYYY-MM-DD（可选；导入/邮件/截图来源常带，没给续费日时用它推出下一期） */
  lastChargedAt?: string;
}

/** 更新操作 */
export type SubscriptionUpdateAction =
  | "used"        // 标记最近使用（lastUsedAt=今天或指定日期）
  | "cancel"      // 已退订
  | "ignore"      // 不是订阅（误检测/一次性支出）
  | "reactivate"  // 恢复为 confirmed（cancel/ignore 反悔）
  | "set_renewal" // 修改下次续费日
  | "note";       // 仅写备注

export interface SubscriptionUpdateInput {
  subscriptionId: string;
  action: SubscriptionUpdateAction;
  lastUsedAt?: string;
  nextRenewalDate?: string;
  note?: string;
}

/** 自动取消订阅输入（finance.cancel_subscription）。 */
export interface SubscriptionCancelInput {
  /** 目标订阅 ID（与 merchant 二选一） */
  subscriptionId?: string;
  /** 商户/服务名（支持归一化精确匹配 + 包含模糊匹配） */
  merchant?: string;
  /** 退订原因（记录用） */
  reason?: string;
  /** 是否尝试自动执行（默认 true；执行器未注入或失败时回退为取消路径指引） */
  execute?: boolean;
}

/** 自动取消订阅结果。 */
export interface SubscriptionCancelResult {
  ok: boolean;
  /** 本次是否实际执行了退订（false 时为返回建议名单） */
  cancelled: boolean;
  error?: string;
  record?: SubscriptionRecord;
  method?: SubscriptionCancelMethod;
  savedPerPeriod?: number;
  savedMonthly?: number;
  savedAnnual?: number;
  /** 续费临近警告（≤3 天时要赶在扣款前完成商户侧取消） */
  renewalWarning?: string;
  /** 商户侧取消路径指引（guide 模式） */
  guide?: string[];
  /** 自动执行结果说明 */
  detail?: string;
  /** 未指定目标时返回：建议取消名单（低使用率优先，按月成本降序） */
  candidates?: SubscriptionRecord[];
}

/** 省钱统计（订阅与财务清理的口碑指标：累计帮用户省了多少）。 */
export interface SubscriptionSavingsSummary {
  /** 已退订且记录了省钱金额的订阅数 */
  cancelledCount: number;
  /** 折算每月省下 */
  savedMonthly: number;
  /** 折算每年省下 */
  savedAnnual: number;
  items: Array<{
    subscriptionId: string;
    merchant: string;
    savedPerPeriod: number;
    savedMonthly: number;
    savedAnnual: number;
    cancelledAt: string;
    method: SubscriptionCancelMethod;
  }>;
}

/** 检测常量 */
const STANDARD_PERIODS = [7, 30, 90, 365] as const;
/** 周期容差：±3 天（月付扣款日漂移 / 周付跨月） */
const PERIOD_TOLERANCE_DAYS = 3;
/** 金额波动容差：单期内 ±10%（涨价/优惠价仍算同一订阅） */
const AMOUNT_TOLERANCE_RATIO = 0.1;
/** 连续 ≥2 期命中才出候选（3 笔交易；降误报） */
const MIN_OCCURRENCES = 2;
/** 使用率红线：超过 60 天未使用建议评估取消 */
const LOW_USAGE_DAYS = 60;
/** 续费临近警告：取消操作时距下次续费 ≤3 天提示抓紧 */
const RENEWAL_URGENT_DAYS = 3;
/** 扣款对账回看窗口：年付订阅的上一期也要落在窗口内 */
const CHARGE_LOOKBACK_DAYS = 400;

export interface SubscriptionAuditDeps {
  financeDeepService: FinanceDeepService;
  /** 测试注入时钟 */
  now?: () => Date;
  /**
   * 自动取消执行器（可选，装配层注入浏览器自动化等真实代办通道）。
   * 返回 ok=false 或抛错或未注入时，取消流程回退为「生成取消路径指引」。
   */
  executeCancellation?: (
    actorId: string,
    record: SubscriptionRecord,
  ) => Promise<{ ok: boolean; detail?: string }>;
}

export class SubscriptionAuditService {
  private readonly deps: SubscriptionAuditDeps;
  /** 内存态：actorId → 记录列表（懒加载） */
  private readonly stores = new Map<string, SubscriptionRecord[]>();

  /** 台账写入钩子（装配层接 sensorKernel.wake：任何一处写入都立即触发续费采集） */
  private changeHandler: (() => void) | null = null;

  constructor(deps: SubscriptionAuditDeps) {
    this.deps = deps;
  }

  /**
   * 装配层接线：台账每次落盘后回调（导入/确认/改续费日/退订/删除全覆盖——
   * 它们都经 saveRecords 这一个写出口）。装配层据此唤醒续费传感器，事件驱动。
   */
  setChangeHandler(handler: (() => void) | undefined): void {
    this.changeHandler = handler ?? null;
  }

  /** 装配层后置接线：注入自动取消执行器（浏览器自动化等）。 */
  setCancellationExecutor(
    cb: (actorId: string, record: SubscriptionRecord) => Promise<{ ok: boolean; detail?: string }>,
  ): void {
    this.deps.executeCancellation = cb;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  // ─── 持久化（懒加载 + 写穿） ────────────────────────────────

  private file(actorId: string): string {
    return join(this.dataRoot(), actorId, "subscriptions.json");
  }

  private async loadRecords(actorId: string): Promise<SubscriptionRecord[]> {
    const cached = this.stores.get(actorId);
    if (cached) return cached;
    let records: SubscriptionRecord[] = [];
    try {
      const raw = await readFile(this.file(actorId), "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) records = this.normalizeRecords(parsed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("ENOENT")) {
        console.error(`[SubscriptionAudit] load ${actorId} failed:`, error);
      }
    }
    this.stores.set(actorId, records);
    return records;
  }

  private async saveRecords(actorId: string, records: SubscriptionRecord[]): Promise<void> {
    this.stores.set(actorId, records);
    const dir = join(this.dataRoot(), actorId);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(this.file(actorId), JSON.stringify(records, null, 2), "utf8");
    } catch (error) {
      console.error(`[SubscriptionAudit] save ${actorId} failed:`, error);
    }
    // 台账有写入 → 通知装配层（续费传感器立即采集）。钩子出错不影响落盘主链路。
    try {
      this.changeHandler?.();
    } catch (error) {
      console.error(`[SubscriptionAudit] change handler failed:`, error);
    }
  }

  /** 与 FinanceDeepService 同一个 dataRoot（构造参数），经账本服务间接持有 */
  private dataRoot(): string {
    return this.deps.financeDeepService.getDataRoot();
  }

  /** 删除墓碑文件：用户左滑删掉的商户名（归一化后），挡住自动扫描重新识别。 */
  private deletedFile(actorId: string): string {
    return join(this.dataRoot(), actorId, "subscriptions-deleted.json");
  }

  /** 内存态墓碑缓存：actorId → 归一化商户名集合 */
  private readonly deletedStores = new Map<string, Set<string>>();

  private async loadDeletedMerchants(actorId: string): Promise<Set<string>> {
    const cached = this.deletedStores.get(actorId);
    // 连空集也缓存（三态：undefined=未加载），否则每次都白读一次盘
    if (cached) return cached;
    let merchants: string[] = [];
    try {
      const raw = await readFile(this.deletedFile(actorId), "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        merchants = parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("ENOENT")) {
        console.error(`[SubscriptionAudit] load tombstones ${actorId} failed:`, error);
      }
    }
    const set = new Set(merchants.map((m) => normalizeMerchant(m)).filter((m) => m !== ""));
    this.deletedStores.set(actorId, set);
    return set;
  }

  private async saveDeletedMerchants(actorId: string, merchants: Set<string>): Promise<void> {
    this.deletedStores.set(actorId, merchants);
    const dir = join(this.dataRoot(), actorId);
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(this.deletedFile(actorId), JSON.stringify([...merchants], null, 2), "utf8");
    } catch (error) {
      console.error(`[SubscriptionAudit] save tombstones ${actorId} failed:`, error);
    }
  }

  private normalizeRecords(input: unknown[]): SubscriptionRecord[] {
    return input
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const r = item as Record<string, unknown>;
        return {
          id: typeof r.id === "string" && r.id ? r.id : randomUUID(),
          merchant: String(r.merchant ?? "未知商户"),
          amount: Math.abs(Number(r.amount) || 0),
          periodDays: clampPeriod(Number(r.periodDays)),
          ...(typeof r.category === "string" ? { category: r.category as FinanceCategory } : {}),
          status: isStatus(r.status) ? r.status : "candidate",
          ...(typeof r.nextRenewalDate === "string" ? { nextRenewalDate: r.nextRenewalDate } : {}),
          ...(typeof r.lastChargedAt === "string" ? { lastChargedAt: r.lastChargedAt } : {}),
          ...(typeof r.lastUsedAt === "string" ? { lastUsedAt: r.lastUsedAt } : {}),
          ...(typeof r.note === "string" ? { note: r.note } : {}),
          ...(isSource(r.source) ? { source: r.source } : {}),
          ...(typeof r.batchId === "string" && r.batchId ? { batchId: r.batchId } : {}),
          ...(r.cancellation && typeof r.cancellation === "object"
            ? { cancellation: this.normalizeCancellation(r.cancellation) }
            : {}),
          ...(r.evidence && typeof r.evidence === "object"
            ? {
                evidence: {
                  transactionIds: Array.isArray((r.evidence as Record<string, unknown>).transactionIds)
                    ? ((r.evidence as Record<string, unknown>).transactionIds as unknown[]).map(String)
                    : [],
                  occurrences: Number((r.evidence as Record<string, unknown>).occurrences) || 0,
                },
              }
            : {}),
          createdAt: typeof r.createdAt === "string" ? r.createdAt : this.now().toISOString(),
          updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : this.now().toISOString(),
        };
      });
  }

  private normalizeCancellation(raw: unknown): SubscriptionCancellation | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const c = raw as Record<string, unknown>;
    const method: SubscriptionCancelMethod = c.method === "agent" ? "agent" : "guide";
    const savedPerPeriod = Math.abs(Number(c.savedPerPeriod) || 0);
    const savedMonthly = Math.abs(Number(c.savedMonthly) || 0);
    const savedAnnual = Math.abs(Number(c.savedAnnual) || 0);
    return {
      cancelledAt: typeof c.cancelledAt === "string" ? c.cancelledAt : isoDay(this.now().getTime()),
      method,
      savedPerPeriod,
      savedMonthly,
      savedAnnual,
      ...(typeof c.reason === "string" ? { reason: c.reason } : {}),
      ...(typeof c.detail === "string" ? { detail: c.detail } : {}),
    };
  }

  // ─── 候选检测（确定性，零 LLM） ─────────────────────────────

  /**
   * 扫描账本刷新疑似订阅候选。
   * 规则：同商户（归一化）+ 金额 ±10% + 周期规律（标准周期 ±3 天）连续 ≥2 期。
   * 已有 confirmed/cancelled/ignored 记录的商户不再出候选；
   * 已有 candidate 但新检测期数更多时更新证据。
   *
   * @returns 本次新发现/更新的候选数
   */
  async refreshCandidates(actorId: string): Promise<number> {
    const finance = this.deps.financeDeepService;
    const txs = finance.getTransactions(actorId, undefined, undefined, undefined, 10_000);
    const records = await this.loadRecords(actorId);
    const settledMerchants = new Set(
      records
        .filter((r) => r.status === "confirmed" || r.status === "cancelled" || r.status === "ignored")
        .map((r) => normalizeMerchant(r.merchant)),
    );
    // 用户左滑删过的商户也算「已定案」：账本里的规律扣款还在，但别再拉回来
    for (const m of await this.loadDeletedMerchants(actorId)) settledMerchants.add(m);

    // 按归一化商户分组（仅支出且带商户名的交易）；display 保留原始名供展示
    const groups = new Map<
      string,
      { display: string; items: { date: number; amount: number; id: string }[] }
    >();
    for (const t of txs) {
      if (t.type !== "expense" || !t.merchant) continue;
      const key = normalizeMerchant(t.merchant);
      const group = groups.get(key) ?? { display: t.merchant, items: [] };
      group.items.push({ date: Date.parse(t.date), amount: t.amount, id: t.id });
      groups.set(key, group);
    }

    let changed = 0;
    for (const [key, group] of groups) {
      const items = group.items;
      if (settledMerchants.has(key)) continue;
      if (items.length < MIN_OCCURRENCES + 1) continue;
      items.sort((a, b) => a.date - b.date);
      const chain = detectRecurringChain(items);
      if (!chain) continue;

      const existing = records.find((r) => normalizeMerchant(r.merchant) === key);
      if (existing && existing.status === "candidate") {
        if ((existing.evidence?.occurrences ?? 0) < chain.occurrences) {
          existing.evidence = { transactionIds: chain.transactionIds, occurrences: chain.occurrences };
          existing.amount = chain.amount;
          existing.periodDays = chain.periodDays;
          existing.lastChargedAt = isoDay(items[items.length - 1].date);
          existing.updatedAt = this.now().toISOString();
          changed += 1;
        }
        continue;
      }
      if (existing) continue; // 并发下 settled 集已过期的情况，兜底跳过

      records.push({
        id: randomUUID(),
        merchant: group.display,
        amount: chain.amount,
        periodDays: chain.periodDays,
        status: "candidate",
        lastChargedAt: isoDay(items[items.length - 1].date),
        evidence: { transactionIds: chain.transactionIds, occurrences: chain.occurrences },
        createdAt: this.now().toISOString(),
        updatedAt: this.now().toISOString(),
      });
      changed += 1;
    }

    if (changed > 0) await this.saveRecords(actorId, records);
    return changed;
  }

  // ─── 查询 / 确认 / 更新 ─────────────────────────────────────

  async listSubscriptions(
    actorId: string,
    statuses?: SubscriptionStatus[],
  ): Promise<SubscriptionRecord[]> {
    const records = await this.loadRecords(actorId);
    const filtered = statuses && statuses.length > 0
      ? records.filter((r) => statuses.includes(r.status))
      : records;
    const order: Record<SubscriptionStatus, number> = {
      confirmed: 0,
      candidate: 1,
      cancelled: 2,
      ignored: 3,
    };
    return [...filtered].sort(
      (a, b) =>
        order[a.status] - order[b.status] ||
        monthlyCost(b.amount, b.periodDays) - monthlyCost(a.amount, a.periodDays),
    );
  }

  /**
   * 按 id 取一条已确认订阅（续费提醒按钮的回执用）。归属不用另外校验：台账本来就
   * 按 actorId 分目录，别的账号的 id 在这里查不到。
   */
  async findConfirmed(actorId: string, subscriptionId: string): Promise<SubscriptionRecord | null> {
    const id = String(subscriptionId ?? "").trim();
    if (!id) return null;
    const records = await this.loadRecords(actorId);
    return records.find((r) => r.id === id && r.status === "confirmed") ?? null;
  }

  /**
   * 「每月 N 号扣」→ 下一个扣款日（含今天）。对话登记用：模型不必自己推日期。
   * N 超过当月天数时取当月最后一天；N 不合法返回 null。
   */
  resolveRenewalDay(day: number, now: Date = this.now()): string | null {
    return nextRenewalDateForDay(day, now);
  }

  /**
   * 扣款驱动：拿账本里的支出对一遍已确认订阅，回写最近扣款日、推进续费日。
   * 返回被更新的订阅数。两条触发路径：
   *   - 事件：装配层把它接在 FinanceDeepService 的入账钩子上——每次有新交易入账
   *     （支付通知 / 账单邮件 / 自动拉取 / 工具入账）后立即对账；
   *   - 兜底：续费传感器每次采集前也调一次（启动自愈 + 每日到点），钩子丢事件、
   *     或订阅在扣款之后才登记的情况在这里补上。
   * 落盘走 saveRecords，台账写入钩子会跟着唤醒续费传感器：新一期的提醒自然排上。
   */
  async syncFromLedger(actorId: string, now: Date = this.now()): Promise<number> {
    const all = await this.loadRecords(actorId);
    const records = all.filter((r) => r.status === "confirmed");
    if (records.length === 0) return 0;
    const changed = this.applyLedgerCharges(actorId, records, now);
    if (changed > 0) await this.saveRecords(actorId, all);
    return changed;
  }

  /**
   * 对账（只改内存里的记录，不落盘）：返回被更新的订阅数。
   * 两条规则，都以「订阅仍是已确认状态」为前提：
   *   1. 账本里有更新的扣款 → 以扣款为准，回写最近扣款日、续费日推到下一期；
   *   2. 续费日已经过去、账本里也没有更新的扣款（这个渠道的流水没进账本）→ 按周期
   *      顺延到下一个不早于今天的一期。不顺延的话这一期一过提醒就全静默了；
   *      真的已经退订的，用户在提醒上点「取消自动续费」即止。
   */
  private applyLedgerCharges(
    actorId: string,
    records: SubscriptionRecord[],
    now: Date,
  ): number {
    const charges = this.recentCharges(actorId, now);
    // 一批交易对多条订阅：商户匹配键只算一次
    const keys = charges.map(chargeKeys);
    const today = isoDay(now.getTime());
    const nowIso = now.toISOString();
    let changed = 0;
    for (const record of records) {
      let touched = charges.length > 0 && applyLatestCharge(record, charges, now, keys);
      if (record.nextRenewalDate && record.nextRenewalDate < today) {
        const rolled = rollForward(record.nextRenewalDate, record.periodDays, now);
        if (rolled && rolled !== record.nextRenewalDate) {
          record.nextRenewalDate = rolled;
          touched = true;
        }
      }
      if (touched) {
        record.updatedAt = nowIso;
        changed += 1;
      }
    }
    return changed;
  }

  /**
   * 自动发现 → 疑似订阅（2026-12-13）。
   *
   * 邮箱收据 / 手机短信这类**后台**自动发现只记「疑似」：识别结果不经用户过目就
   * 计入台账，会让月成本、续费提醒、订阅盘点全都跟着一份没人确认过的清单跑。产品
   * 口径是「确认后才计入台账」，所以这里只写 candidate，用户在订阅页「疑似订阅」
   * 里确认（走 [confirmSubscription]，与账单规律候选同一个入口）才转 confirmed。
   *
   * 与 [confirmSubscription] 的差别：
   *   - 不碰墓碑之外的任何既有状态：已是 confirmed/cancelled/ignored 的商户原样保留
   *     （用户定过案的不被自动发现改回去），同名的 candidate 只补充证据；
   *   - 商户被用户删过（墓碑）→ 直接返回 null，免得「删了又冒出来」；
   *   - 每期金额/周期没识别出来 → 返回 null（候选必须能算月成本）。
   *
   * 邮件与短信会命中同一笔扣款，所以这里有跨渠道去重：同一商户、金额相同、最近
   * 扣款日相差 ≤ [AUTO_DISCOVERY_SAME_CHARGE_DAYS] 天，认作同一期同一件事。
   *
   * @returns 写入/更新的候选记录；跳过（已有定案 / 已删除 / 参数不合法）时 null
   */
  async recordDiscoveredCandidate(
    actorId: string,
    input: SubscriptionConfirmInput,
  ): Promise<SubscriptionRecord | null> {
    const merchant = String(input.merchant ?? "").trim();
    const amount = Number(input.amount);
    const periodDays = clampPeriod(Number(input.periodDays));
    if (!merchant) return null;
    if (!Number.isFinite(amount) || amount <= 0) return null;
    if (!Number.isFinite(periodDays)) return null;
    const key = normalizeMerchant(merchant);
    if (!key) return null;
    // 墓碑按「同一家」判：删的是「爱奇艺 黄金VIP」，这次报来「爱奇艺」也得拦住，
    // 否则换个写法就又冒回来（邮件收据与短信命名本来就不一致）。
    for (const blockedKey of await this.loadDeletedMerchants(actorId)) {
      if (blockedKey === key || merchantsMatch(blockedKey, merchant)) return null;
    }

    const records = await this.loadRecords(actorId);
    // 精确同名优先；邮件收据与短信常把同一家写成不同档位名（「爱奇艺」↔「爱奇艺 黄金VIP」），
    // 没有精确同名时沿用唯一「说的是同一家」的那条，免得同一家冒出两条候选。
    const existing =
      records.find((r) => normalizeMerchant(r.merchant) === key) ??
      findRelatedRecord(records, merchant);
    // 用户定过案的（确认过 / 退订过 / 判为非订阅）不再被自动发现改动
    if (existing && existing.status !== "candidate") return null;

    const chargedAt = String(input.lastChargedAt ?? "").trim() || undefined;
    const nextRenewalDate = String(input.nextRenewalDate ?? "").trim() || undefined;
    const nowIso = this.now().toISOString();

    if (existing) {
      // 同一期扣款的另一渠道通知（邮件收据 + 短信通知）：不重复累加期数，只补字段
      const sameCharge =
        !!chargedAt &&
        !!existing.lastChargedAt &&
        (() => {
          const a = toDate(chargedAt);
          const b = toDate(existing.lastChargedAt!);
          return (
            !!a && !!b && Math.abs(a.getTime() - b.getTime()) <= AUTO_DISCOVERY_SAME_CHARGE_DAYS * DAY_MS
          );
        })();
      existing.amount = amount;
      existing.periodDays = periodDays;
      if (chargedAt && (!existing.lastChargedAt || chargedAt > existing.lastChargedAt)) {
        existing.lastChargedAt = chargedAt;
      }
      if (nextRenewalDate) existing.nextRenewalDate = nextRenewalDate;
      if (isSource(input.source)) existing.source = input.source;
      if (input.batchId) existing.batchId = input.batchId;
      if (input.note) existing.note = input.note;
      const occurrences = (existing.evidence?.occurrences ?? 0) + (sameCharge ? 0 : 1);
      existing.evidence = {
        transactionIds: existing.evidence?.transactionIds ?? [],
        occurrences,
        origin: isSource(input.source) ? (input.source as "email" | "phone") : "email",
      };
      existing.updatedAt = nowIso;
      await this.saveRecords(actorId, records);
      return existing;
    }

    const record: SubscriptionRecord = {
      id: randomUUID(),
      merchant,
      amount,
      periodDays,
      status: "candidate",
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(chargedAt ? { lastChargedAt: chargedAt } : {}),
      ...(nextRenewalDate ? { nextRenewalDate } : {}),
      ...(isSource(input.source) ? { source: input.source } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      ...(input.note ? { note: input.note } : {}),
      evidence: {
        transactionIds: [],
        occurrences: 1,
        origin: input.source === "phone" ? "phone" : "email",
      },
    };
    records.push(record);
    await this.saveRecords(actorId, records);
    return record;
  }

  /** 账本里最近一年多的支出（年付订阅的上一期也落在窗口内）；账本不可读时按空处理。 */
  private recentCharges(actorId: string, now: Date): ChargeLike[] {
    const finance = this.deps.financeDeepService as Partial<FinanceDeepService> | undefined;
    if (typeof finance?.getTransactions !== "function") return [];
    try {
      const from = new Date(now.getTime() - CHARGE_LOOKBACK_DAYS * 86_400_000);
      return finance.getTransactions(actorId, from.toISOString(), undefined, undefined, 10_000);
    } catch {
      return [];
    }
  }

  /** 确认候选 / 手动登记订阅。 */
  async confirmSubscription(
    actorId: string,
    input: SubscriptionConfirmInput,
  ): Promise<SubscriptionRecord | null> {
    const merchant = String(input.merchant ?? "").trim();
    const amount = Number(input.amount);
    const periodDays = clampPeriod(Number(input.periodDays));

    const records = await this.loadRecords(actorId);
    const key = merchant ? normalizeMerchant(merchant) : "";
    let record =
      (input.subscriptionId
        ? records.find((r) => r.id === input.subscriptionId)
        : undefined) ??
      (merchant
        ? records.find((r) => normalizeMerchant(r.merchant) === key)
        : undefined);
    // 对话里说的名字常和台账里的写法不完全一样（「爱奇艺」↔「爱奇艺 黄金VIP」）：
    // 没有精确同名时，唯一「说的是同一家」的记录就沿用它，不为同一个订阅再开一条。
    if (!record && merchant) record = findRelatedRecord(records, merchant);

    // 只带 subscriptionId 的确认（动态页「疑似订阅」批量确认入口）：
    // 未给的字段沿用记录现值——候选本来就是从识别数据里长出来的。
    if (record) {
      if (!merchant) {
        input = { ...input, merchant: record.merchant };
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        input = { ...input, amount: record.amount };
      }
      if (!Number.isFinite(periodDays)) {
        input = { ...input, periodDays: record.periodDays };
      }
    }
    const finalMerchant = String(input.merchant ?? "").trim();
    const finalAmount = Number(input.amount);
    const finalPeriod = clampPeriod(Number(input.periodDays));
    if (!finalMerchant) return null;
    if (!Number.isFinite(finalAmount) || finalAmount <= 0) return null;
    if (!Number.isFinite(finalPeriod)) return null;

    const now = this.now();
    const nowIso = now.toISOString();
    if (!record) {
      record = {
        id: randomUUID(),
        merchant: finalMerchant,
        amount: finalAmount,
        periodDays: finalPeriod,
        status: "confirmed",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      records.push(record);
    }
    record.merchant = finalMerchant;
    record.amount = finalAmount;
    record.periodDays = finalPeriod;
    record.status = "confirmed";
    // 退订过的又登记回来：清掉上次的退订记录，否则下次退订会沿用旧的省钱数字
    if (record.cancellation) delete record.cancellation;
    // 新给的最近扣款日更晚 → 续费日跟着它重算（账单重新导入后日期自动跟上）
    const hasNewerCharge =
      !!input.lastChargedAt && input.lastChargedAt > (record.lastChargedAt ?? "");
    if (input.lastChargedAt) record.lastChargedAt = input.lastChargedAt;
    if (input.nextRenewalDate) {
      record.nextRenewalDate = input.nextRenewalDate;
    } else if (record.lastChargedAt && (hasNewerCharge || !record.nextRenewalDate)) {
      // 没给续费日：由最近扣款日推出下一期。已经过去的（账单导出得早）整期往后
      // 推到第一个不早于今天——用户此刻确认的是「这个订阅我还在订」。
      const derived = rollForward(nextRenewalAfter(record.lastChargedAt, finalPeriod), finalPeriod, now);
      if (!record.nextRenewalDate || derived > record.nextRenewalDate) record.nextRenewalDate = derived;
    }
    if (input.category) record.category = input.category;
    if (input.note) record.note = input.note;
    if (isSource(input.source)) record.source = input.source;
    if (input.batchId) record.batchId = input.batchId;
    record.updatedAt = nowIso;
    // 扣款可能先于登记到达（账本里早有这笔的扣款记录）：登记时对一次账，
    // 别等到下一次扣款才补上最近扣款日。
    await this.applyLedgerCharges(actorId, [record], now);
    await this.saveRecords(actorId, records);
    // 用户重新登记了这个商户 → 解除删除墓碑（别再拦着自动扫描）。
    // 用 finalKey：只带 subscriptionId 的确认在这里才拿到商户名。
    const finalKey = normalizeMerchant(finalMerchant);
    if (finalKey) {
      const blocked = await this.loadDeletedMerchants(actorId);
      if (blocked.delete(finalKey)) await this.saveDeletedMerchants(actorId, blocked);
    }
    return record;
  }

  /**
   * 批量导入订阅（CSV 账单解析结果 / 邮箱扫描确认结果）。
   *
   * 同批共用一个 batchId（调用方生成），逐条按商户归一化 upsert：
   * 已存在的记录被同一批的新值覆盖（确认弹窗里用户改过的字段以确认值为准）。
   * 每条独立校验，坏条目跳过并计数——一批里一条脏数据不该让整批失败。
   */
  async importSubscriptions(
    actorId: string,
    items: SubscriptionConfirmInput[],
    opts: { source: SubscriptionSource; batchId: string },
  ): Promise<{ batchId: string; records: SubscriptionRecord[]; skipped: number }> {
    const records: SubscriptionRecord[] = [];
    let skipped = 0;
    for (const item of items) {
      const confirmed = await this.confirmSubscription(actorId, {
        ...item,
        source: opts.source,
        batchId: opts.batchId,
      });
      if (confirmed) records.push(confirmed);
      else skipped += 1;
    }
    return { batchId: opts.batchId, records, skipped };
  }

  /**
   * 整批撤销导入：按 batchId 删除记录（物理删除，不进省钱统计——
   * cancelled 只留给真退订，误导入不该污染「帮你省了多少」的口径）。
   * @returns 删除的条数（0 = 批次不存在或已撤销）
   */
  async removeBatch(actorId: string, batchId: string): Promise<number> {
    const key = String(batchId ?? "").trim();
    if (!key) return 0;
    const records = await this.loadRecords(actorId);
    const kept = records.filter((r) => r.batchId !== key);
    const removed = records.length - kept.length;
    if (removed > 0) await this.saveRecords(actorId, kept);
    return removed;
  }

  /**
   * 单条彻底删除（订阅管理页左滑删除，2026-12-12）。
   *
   * 与 [removeBatch] 同一口径：物理删除，不进省钱统计（cancelled 只留给真退订）。
   * 与「已退订 / 不是订阅」的区别：那两者是软状态，记录还在、还会继续占位；
   * 这里是用户明确要求「这条数据别留了」。
   *
   * 删除后该商户的归一化名进墓碑（`subscriptions-deleted.json`）——否则下一轮
   * refreshCandidates / scan-phone / scan-mail 会按账本规律重新识别出同一条，
   * 用户会看到「删了又冒出来」。墓碑在重新确认同商户订阅（[confirmSubscription]）
   * 时解除。
   *
   * @returns 被删的记录；id 不存在时 null
   */
  async removeSubscription(
    actorId: string,
    subscriptionId: string,
  ): Promise<SubscriptionRecord | null> {
    const id = String(subscriptionId ?? "").trim();
    if (!id) return null;
    const records = await this.loadRecords(actorId);
    const index = records.findIndex((r) => r.id === id);
    if (index < 0) return null;
    const [removed] = records.splice(index, 1);
    const blocked = await this.loadDeletedMerchants(actorId);
    const key = normalizeMerchant(removed.merchant);
    if (key) {
      blocked.add(key);
      await this.saveDeletedMerchants(actorId, blocked);
    }
    await this.saveRecords(actorId, records);
    return removed;
  }

  /**
   * 该商户是否被用户删除过（扫描类导入前先问一句，别再把它塞回台账）。
   * 供邮箱/手机扫描服务在落库前过滤。
   */
  async isMerchantDeleted(actorId: string, merchant: string): Promise<boolean> {
    const key = normalizeMerchant(String(merchant ?? ""));
    if (!key) return false;
    return (await this.loadDeletedMerchants(actorId)).has(key);
  }

  /** 批量版 [isMerchantDeleted]：一次读盘，扫描循环里用这个。 */
  async getDeletedMerchants(actorId: string): Promise<Set<string>> {
    return new Set(await this.loadDeletedMerchants(actorId));
  }

  /** 更新状态 / 使用记录。 */
  async updateSubscription(
    actorId: string,
    input: SubscriptionUpdateInput,
  ): Promise<SubscriptionRecord | null> {
    const records = await this.loadRecords(actorId);
    const record = records.find((r) => r.id === input.subscriptionId);
    if (!record) return null;
    const now = this.now();
    const nowIso = now.toISOString();
    switch (input.action) {
      case "used":
        record.lastUsedAt = input.lastUsedAt ?? isoDay(now.getTime());
        break;
      case "cancel":
        record.status = "cancelled";
        // 用户口头反馈「已退订」也计入省钱统计（缺省按指引方式落）
        if (!record.cancellation) {
          const savedMonthly = monthlyCost(record.amount, record.periodDays);
          record.cancellation = {
            cancelledAt: isoDay(now.getTime()),
            method: "guide",
            savedPerPeriod: record.amount,
            savedMonthly,
            savedAnnual: Number((savedMonthly * 12).toFixed(2)),
            ...(input.note ? { reason: input.note } : {}),
          };
        }
        break;
      case "ignore":
        record.status = "ignored";
        break;
      case "reactivate":
        record.status = "confirmed";
        delete record.cancellation;
        break;
      case "set_renewal":
        if (input.nextRenewalDate) record.nextRenewalDate = input.nextRenewalDate;
        break;
      case "note":
        if (input.note) record.note = input.note;
        break;
    }
    record.updatedAt = nowIso;
    await this.saveRecords(actorId, records);
    return record;
  }

  // ─── 自动取消订阅（订阅与财务清理 · 省钱型） ─────────────────

  /**
   * 识别「想退但嫌麻烦」的退订候选：已确认订阅中 60 天未用 / 从未记录使用的，
   * 按折算月成本从高到低（省得多的先推荐）。
   */
  async findCancelCandidates(actorId: string): Promise<SubscriptionRecord[]> {
    await this.refreshCandidates(actorId);
    const confirmed = await this.listSubscriptions(actorId, ["confirmed"]);
    const now = this.now();
    return confirmed
      .filter((r) => isLowUsage(r, now))
      .sort((a, b) => monthlyCost(b.amount, b.periodDays) - monthlyCost(a.amount, a.periodDays));
  }

  /**
   * 自动取消订阅：识别目标 → 计算省钱金额 → 退订落库 → 返回省钱数字 + 商户侧取消指引。
   *
   * 目标解析顺序：subscriptionId 精确 → merchant 归一化精确 → merchant 包含模糊（唯一命中才取）。
   * 未指定目标时不动任何记录，返回建议取消名单（findCancelCandidates）。
   * execute=true 且装配层注入了执行器时尝试自动代办，否则/失败回退为取消路径指引。
   */
  async cancelSubscription(
    actorId: string,
    input: SubscriptionCancelInput,
  ): Promise<SubscriptionCancelResult> {
    const records = await this.loadRecords(actorId);
    const now = this.now();

    if (!input.subscriptionId && !input.merchant?.trim()) {
      const candidates = await this.findCancelCandidates(actorId);
      return { ok: true, cancelled: false, candidates };
    }

    let record: SubscriptionRecord | undefined;
    if (input.subscriptionId) {
      record = records.find((r) => r.id === input.subscriptionId);
    }
    if (!record && input.merchant) {
      const key = normalizeMerchant(input.merchant);
      record = records.find(
        (r) => r.status === "confirmed" && normalizeMerchant(r.merchant) === key,
      );
      if (!record) {
        // 模糊匹配：商户名互包含（如 "netflix" ↔ "Netflix 高级版"），多处命中则放弃
        const fuzzy = records.filter(
          (r) =>
            r.status === "confirmed" &&
            (r.merchant.toLowerCase().includes(key) || key.includes(normalizeMerchant(r.merchant))),
        );
        if (fuzzy.length === 1) record = fuzzy[0];
      }
    }
    if (!record) {
      const fuzzyAll = input.merchant
        ? records.filter((r) =>
            r.merchant.toLowerCase().includes(normalizeMerchant(input.merchant!)),
          )
        : [];
      return {
        ok: false,
        cancelled: false,
        error: fuzzyAll.length > 1
          ? `「${input.merchant}」匹配到 ${fuzzyAll.length} 个订阅，请指定具体的 subscriptionId`
          : `找不到已确认的订阅「${input.merchant ?? input.subscriptionId}」（可先 list_subscriptions 查看）`,
      };
    }
    if (record.status !== "confirmed") {
      return {
        ok: false,
        cancelled: false,
        error:
          `「${record.merchant}」当前状态为 ${record.status}` +
          (record.status === "candidate"
            ? "（疑似订阅，可先 confirm_subscription 确认后再退）"
            : "") +
          "，无法执行退订",
      };
    }

    const savedPerPeriod = record.amount;
    const savedMonthly = monthlyCost(record.amount, record.periodDays);
    const savedAnnual = Number((savedMonthly * 12).toFixed(2));

    // 续费临近警告：赶在扣款前完成商户侧取消
    let renewalWarning: string | undefined;
    if (record.nextRenewalDate) {
      const days = daysUntil(record.nextRenewalDate, now);
      if (days !== null && days >= 0 && days <= RENEWAL_URGENT_DAYS) {
        renewalWarning =
          `下次续费日 ${record.nextRenewalDate}${days === 0 ? "就是今天" : `还有 ${days} 天`}，` +
          `务必赶在扣款前在商户侧完成取消，扣了就追不回了`;
      }
    }

    // 尝试自动执行；无执行器 / 执行失败 → 回退为取消路径指引
    let method: SubscriptionCancelMethod = "guide";
    let detail: string | undefined;
    if (input.execute !== false && this.deps.executeCancellation) {
      try {
        const r = await this.deps.executeCancellation(actorId, record);
        if (r?.ok) {
          method = "agent";
          detail = r.detail;
        } else {
          detail = r?.detail;
        }
      } catch (err) {
        detail = `自动执行失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    record.status = "cancelled";
    record.cancellation = {
      cancelledAt: isoDay(now.getTime()),
      method,
      savedPerPeriod,
      savedMonthly,
      savedAnnual,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(detail ? { detail } : {}),
    };
    record.updatedAt = now.toISOString();
    await this.saveRecords(actorId, records);

    return {
      ok: true,
      cancelled: true,
      record,
      method,
      savedPerPeriod,
      savedMonthly,
      savedAnnual,
      ...(renewalWarning ? { renewalWarning } : {}),
      ...(detail ? { detail } : {}),
      ...(method === "guide" ? { guide: buildCancelGuide(record.merchant) } : {}),
    };
  }

  /** 省钱统计：已退订订阅累计省下的金额（口碑指标）。 */
  async getSavingsSummary(actorId: string): Promise<SubscriptionSavingsSummary> {
    const records = await this.loadRecords(actorId);
    const items: SubscriptionSavingsSummary["items"] = [];
    for (const r of records) {
      if (r.status !== "cancelled" || !r.cancellation) continue;
      items.push({
        subscriptionId: r.id,
        merchant: r.merchant,
        savedPerPeriod: r.cancellation.savedPerPeriod,
        savedMonthly: r.cancellation.savedMonthly,
        savedAnnual: r.cancellation.savedAnnual,
        cancelledAt: r.cancellation.cancelledAt,
        method: r.cancellation.method,
      });
    }
    items.sort((a, b) => (a.cancelledAt < b.cancelledAt ? 1 : -1));
    const savedMonthly = Number(
      items.reduce((acc, i) => acc + i.savedMonthly, 0).toFixed(2),
    );
    return {
      cancelledCount: items.length,
      savedMonthly,
      savedAnnual: Number((savedMonthly * 12).toFixed(2)),
      items,
    };
  }

  // ─── 盘点摘要（月报追加段；纯确定性文本） ────────────────────

  /** 月度订阅盘点段（无订阅时返回空串，月报不追加）。 */
  async buildAuditSummary(actorId: string): Promise<string> {
    await this.refreshCandidates(actorId);
    const records = await this.listSubscriptions(actorId);
    const confirmed = records.filter((r) => r.status === "confirmed");
    const candidates = records.filter((r) => r.status === "candidate");
    if (confirmed.length === 0 && candidates.length === 0) return "";

    const now = this.now();
    const lines: string[] = [];
    let monthlyTotal = 0;
    const lowUsage: string[] = [];    for (const r of confirmed) {
      monthlyTotal += monthlyCost(r.amount, r.periodDays);
      const daysUnused = r.lastUsedAt
        ? Math.floor((now.getTime() - Date.parse(r.lastUsedAt)) / 86_400_000)
        : null;
      if (daysUnused === null || daysUnused >= LOW_USAGE_DAYS) {
        lowUsage.push(
          `- ${r.merchant}：¥${r.amount.toFixed(2)}/${periodLabel(r.periodDays)}` +
            (daysUnused === null ? "（从未记录使用）" : `（${daysUnused} 天未用，上次 ${r.lastUsedAt}）`),
        );
      }
    }
    lines.push(
      `订阅盘点：确认 ${confirmed.length} 个，折算月成本约 ¥${monthlyTotal.toFixed(2)}。` +
        (candidates.length > 0 ? `另有 ${candidates.length} 个疑似订阅待确认。` : ""),
    );
    if (lowUsage.length > 0) {
      lines.push("建议评估是否取消：", ...lowUsage.slice(0, 5));
    }
    if (candidates.length > 0) {
      lines.push(
        "疑似订阅（待确认）：",
        ...candidates
          .slice(0, 5)
          .map(
            (c) =>
              `- ${c.merchant}：¥${c.amount.toFixed(2)}/${periodLabel(c.periodDays)}` +
              `（${candidateOriginLabel(c.evidence)}）`,
          ),
      );
    }
    // 省钱统计（订阅与财务清理的成果段）
    const savings = await this.getSavingsSummary(actorId);
    if (savings.cancelledCount > 0) {
      lines.push(
        `已退订 ${savings.cancelledCount} 个订阅，累计每月省下 ¥${savings.savedMonthly.toFixed(2)}` +
          `（一年约 ¥${savings.savedAnnual.toFixed(2)}）。`,
      );
    }
    return lines.join("\n");
  }
}

// ─── 纯函数（导出供测试） ──────────────────────────────────────

/** 商户名归一化：小写 + 去首尾空白 + 压缩空白。 */
export function normalizeMerchant(merchant: string): string {
  return merchant.toLowerCase().trim().replace(/\s+/g, " ");
}

/** 折算月成本（周付 ×30/7，年付 ×30/365）。 */
export function monthlyCost(amount: number, periodDays: number): number {
  if (!Number.isFinite(periodDays) || periodDays <= 0) return amount;
  return Number(((amount * 30) / periodDays).toFixed(2));
}

/** 周期的人话标签。 */
export function periodLabel(periodDays: number): string {
  if (periodDays === 7) return "周";
  if (periodDays === 30) return "月";
  if (periodDays === 90) return "季";
  if (periodDays === 365) return "年";
  return `${periodDays} 天`;
}

/**
 * 在按时间升序的扣款序列里找最长规律链：
 * 对每个标准周期，找连续间隔都 ≈ 周期（±3 天）且金额都 ≈ 链首金额（±10%）的段，
 * 返回最长段（≥ MIN_OCCURRENCES 期）；无则 null。
 */
export function detectRecurringChain(
  items: { date: number; amount: number; id: string }[],
): { transactionIds: string[]; occurrences: number; amount: number; periodDays: number } | null {
  let best: {
    transactionIds: string[];
    occurrences: number;
    amount: number;
    periodDays: number;
  } | null = null;
  for (const period of STANDARD_PERIODS) {
    for (let start = 0; start < items.length; start += 1) {
      const chainIds = [items[start].id];
      const baseAmount = items[start].amount;
      let prev = items[start].date;
      let occurrences = 0;
      for (let i = start + 1; i < items.length; i += 1) {
        const gapDays = (items[i].date - prev) / 86_400_000;
        if (Math.abs(gapDays - period) > PERIOD_TOLERANCE_DAYS) break;
        if (
          Math.abs(items[i].amount - baseAmount) / baseAmount > AMOUNT_TOLERANCE_RATIO
        ) {
          break;
        }
        chainIds.push(items[i].id);
        occurrences += 1;
        prev = items[i].date;
      }
      if (occurrences >= MIN_OCCURRENCES && (!best || occurrences > best.occurrences)) {
        best = {
          transactionIds: chainIds,
          occurrences,
          amount: Number(baseAmount.toFixed(2)),
          periodDays: period,
        };
      }
    }
  }
  return best;
}

/** 距目标日期（YYYY-MM-DD）的天数；解析失败返回 null。 */
export function daysUntil(dateStr: string, now: Date): number | null {
  const target = Date.parse(`${dateStr}T00:00:00`);
  if (!Number.isFinite(target)) return null;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.round((target - today) / 86_400_000);
}

/** 是否低使用（从未记录使用，或超过 60 天未用）。 */
export function isLowUsage(record: SubscriptionRecord, now: Date): boolean {
  if (!record.lastUsedAt) return true;
  const days = Math.floor((now.getTime() - Date.parse(record.lastUsedAt)) / 86_400_000);
  return !Number.isFinite(days) || days >= LOW_USAGE_DAYS;
}

/**
 * 商户侧取消路径指引（guide 模式）：按商户关键词给出最短取消路径。
 * 「嫌麻烦」的根源是找不到自动续费藏在哪——优先指到扣款入口（微信/支付宝/Apple）。
 */
export function buildCancelGuide(merchant: string): string[] {
  const m = merchant.toLowerCase();
  const steps: string[] = [];
  if (/apple|icloud|app ?store|itunes/.test(m)) {
    steps.push("iPhone：设置 → 顶部 Apple ID → 订阅 → 选中该订阅 → 取消订阅");
  } else if (/微信|wechat/.test(m)) {
    steps.push("微信：我 → 服务 → 钱包 → 支付设置 → 自动续费 → 关闭该项");
  } else if (/支付宝|alipay/.test(m)) {
    steps.push("支付宝：我的 → 设置 → 支付设置 → 免密支付/自动扣款 → 关闭该项");
  } else if (/netflix|spotify|youtube|google|disney|hbo|prime|adobe|microsoft|xbox/.test(m)) {
    steps.push("登录官网 → 账户/Subscription 设置 → Cancel subscription（网页端操作最直接）");
  } else if (/爱奇艺|腾讯视频|优酷|芒果|哔哩哔哩|b站|bilibili|抖音|快手|音乐|网盘|会员/.test(m)) {
    steps.push("打开 App → 我的 → 会员中心 → 自动续费管理 → 关闭自动续费");
  }
  if (steps.length === 0) {
    steps.push("打开 App 或官网 → 账户/会员中心 → 找到「自动续费 / 订阅管理」→ 关闭自动续费");
  }
  // 通用兜底：自动续费常绑在支付平台，商户侧关完再核对扣款入口
  steps.push(
    "若扣款走微信/支付宝：在「自动续费 / 免密支付」列表里同步关闭，防止商户侧漏关继续扣款",
    "关完后回到对话里说一声，我帮你核对下一期是否还在扣款",
  );
  return steps;
}

// ─── 日期推进（扣款驱动 / 对话登记共用） ─────────────────────

const DAY_MS = 86_400_000;

/**
 * 后台自动发现去重的同款扣款容差（天）：同一笔扣款的邮件收据与短信通知，日期常差
 * 0~1 天（收据在扣款当天发、短信可能次日推），≤ 这个天数就认作同一期。
 */
export const AUTO_DISCOVERY_SAME_CHARGE_DAYS = 2;

/** 对账用得上的交易字段（FinanceDeepService.getTransactions 的子集） */
export type ChargeLike = {
  id?: string;
  date: string;
  amount: number;
  type?: "income" | "expense";
  merchant?: string;
  description?: string;
};

/** 日期串 → 本地日期；支持 YYYY-MM-DD 与带时间的写法，坏值 null */
function toDate(raw: string): Date | null {
  const s = String(raw ?? "").trim();
  const dayOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (dayOnly) {
    const d = new Date(Number(dayOnly[1]), Number(dayOnly[2]) - 1, Number(dayOnly[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t) : null;
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

/** 加 N 个月，日保留（超出目标月天数时取月末） */
function addMonths(date: Date, months: number): Date {
  const year = date.getFullYear();
  const month = date.getMonth() + months;
  return new Date(year, month, Math.min(date.getDate(), daysInMonth(year, month)));
}

/**
 * 某个扣款日之后的下一个扣款日。30/90/365 不是死板的天数，而是「一个月 / 一个季度 /
 * 一年」——「每月 3 号扣」的下一期永远是下月 3 号，不会因为月份长短漂到 2 号、4 号。
 * 其余自定义周期按天数加。
 */
export function nextRenewalAfter(day: string, periodDays: number): string {
  const base = toDate(day);
  if (!base || !Number.isFinite(periodDays) || periodDays <= 0) return "";
  let next: Date;
  if (periodDays === 30) next = addMonths(base, 1);
  else if (periodDays === 90) next = addMonths(base, 3);
  else if (periodDays === 365) next = addMonths(base, 12);
  else next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + periodDays);
  return isoDay(next.getTime());
}

/**
 * 已经过去的扣款日整期往后推，推到第一个不早于今天的一期。
 * 只用在「用户此刻确认这个订阅还在订」或「账本里看到了更新的扣款」的场合。
 */
export function rollForward(day: string, periodDays: number, now: Date): string {
  const today = isoDay(now.getTime());
  let cur = day;
  for (let i = 0; i < 400 && cur && cur < today; i += 1) cur = nextRenewalAfter(cur, periodDays);
  return cur;
}

/** 「每月 N 号扣」的下一个扣款日（含今天）；N 不合法返回 null。 */
export function nextRenewalDateForDay(day: number, now: Date): string | null {
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  const year = now.getFullYear();
  const month = now.getMonth();
  // 本月的 N 号还没过（或就是今天）→ 本月；否则下月。N 超出当月天数取月末。
  const monthToUse = Math.min(day, daysInMonth(year, month)) >= now.getDate() ? month : month + 1;
  return isoDay(new Date(year, monthToUse, Math.min(day, daysInMonth(year, monthToUse))).getTime());
}

// ─── 扣款匹配 ───────────────────────────────────────────────

/** ASCII 的档位词：只在独立成词时去掉（"Procreate" 里的 pro 不算） */
const GENERIC_TIER_WORDS = /\b(vip|svip|plus|pro|premium)\b/g;
/** 中文档位/后缀词：订阅名里到处粘连出现（大会员 / 超级会员 / 黄金VIP），按子串去掉 */
const GENERIC_CJK_WORDS = [
  "自动续费", "连续包月", "连续包年", "连续包季", "连续包周", "自动扣费", "自动扣款",
  "超级会员", "会员", "超级", "黄金", "钻石", "黑胶", "星耀", "连续", "包月", "包年", "包季", "包周",
  "月卡", "年卡", "季卡", "周卡", "续费", "服务", "官方", "旗舰店", "科技", "网络技术",
  "有限公司", "股份", "集团", "支付", "扣款",
];

/** 商户名的匹配键：小写、去掉档位词和标点空白，常见别名归一 */
function merchantMatchKey(merchant: string): string {
  let s = String(merchant ?? "").toLowerCase().replace(/哔哩哔哩|bilibili/g, "b站");
  s = s.replace(GENERIC_TIER_WORDS, "");
  for (const word of GENERIC_CJK_WORDS) s = s.split(word).join("");
  return s.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

/**
 * 两个商户名是不是「同一家」：去掉档位词后，较短的那个是较长的子串
 * （「爱奇艺」⊂「爱奇艺 黄金VIP」、「Netflix」⊂「Netflix International」）。
 * 少于 2 个字符的键不做匹配——单字/空串谁都包含，等于没有约束。
 */
export function merchantsMatch(a: string, b: string): boolean {
  return keysMatch(merchantMatchKey(a), merchantMatchKey(b));
}

/** 没有精确同名时，唯一「说的是同一家」的记录；多个都像就返回 undefined（不乱认） */
export function findRelatedRecord(
  records: SubscriptionRecord[],
  merchant: string,
): SubscriptionRecord | undefined {
  const hits = records.filter((r) => merchantsMatch(r.merchant, merchant));
  return hits.length === 1 ? hits[0] : undefined;
}

/** 同一期的容差：扣款可能提前/延后两三天，也可能退款后重扣 */
const CHARGE_EARLY_DAYS = 3;

/** 一笔交易的商户匹配键：扣款方一个、描述里的品牌一个（对一批交易只算一次） */
export type ChargeKeys = { merchant: string; description: string };

export function chargeKeys(tx: ChargeLike): ChargeKeys {
  return {
    merchant: merchantMatchKey(String(tx.merchant ?? "")),
    description: merchantMatchKey(String(tx.description ?? "")),
  };
}

function keysMatch(a: string, b: string): boolean {
  if (a.length < 2 || b.length < 2) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.includes(short);
}

/** 两个键里任一个对得上：微信账单的「交易对方」常是公司全称，品牌名在商品说明里 */
function chargeMatches(recordKey: string, keys: ChargeKeys): boolean {
  return keysMatch(recordKey, keys.merchant) || keysMatch(recordKey, keys.description);
}

/** 这笔交易在金额上像该订阅的一期扣款：支出 + 金额 ±10% */
function isChargeAmount(record: SubscriptionRecord, tx: ChargeLike): boolean {
  if (tx.type === "income") return false;
  const amount = Number(tx.amount);
  if (!(amount > 0) || !(record.amount > 0)) return false;
  return Math.abs(amount - record.amount) / record.amount <= AMOUNT_TOLERANCE_RATIO;
}

/** 这笔交易是不是该订阅的一期扣款：金额相近 + 商户/描述是同一家 */
export function isChargeOfSubscription(record: SubscriptionRecord, tx: ChargeLike): boolean {
  return isChargeAmount(record, tx) && chargeMatches(merchantMatchKey(record.merchant), chargeKeys(tx));
}

function shiftDays(day: string, days: number): string {
  const base = toDate(day);
  return base ? isoDay(base.getTime() + days * DAY_MS) : "";
}

/**
 * 把账本里该订阅的扣款落到记录上（原地修改），返回是否有更新：
 *   - 按时间从旧到新走一遍，只有比已知最近扣款日更新的扣款才算数
 *     （同一批交易反复对账是幂等的）；
 *   - 距最近一个「新一期」扣款不满一个周期的同额扣款（退款重扣 / 恰好同价的普通
 *     消费）不算新一期，记录不动；
 *   - 认作「新一期」的扣款把续费日推到它之后的一期，且只往后推（用户记的扣款日
 *     不准、商户提前扣时，以实际扣款日为准）；
 *   - 续费日之前出现、又不知道上一期哪天扣的：多半是上一期的扣款，只回写最近
 *     扣款日，不动续费日。
 * 不晚于今天的扣款才认（入账时间与交易时间可能错位，未来的不算）。
 *
 * @param keys 与 charges 一一对应的商户匹配键（一批交易对多条订阅时只算一次）
 */
export function applyLatestCharge(
  record: SubscriptionRecord,
  charges: ChargeLike[],
  now: Date,
  keys: ChargeKeys[] = charges.map(chargeKeys),
): boolean {
  if (record.status !== "confirmed" || !(record.periodDays > 0)) return false;
  const recordKey = merchantMatchKey(record.merchant);
  const today = isoDay(now.getTime());
  const hits: string[] = [];
  for (let i = 0; i < charges.length; i++) {
    const tx = charges[i];
    if (!isChargeAmount(record, tx) || !chargeMatches(recordKey, keys[i])) continue;
    const date = toDate(tx.date);
    if (!date) continue;
    const day = isoDay(date.getTime());
    if (day <= today) hits.push(day);
  }
  if (hits.length === 0) return false;
  hits.sort();

  let last = record.lastChargedAt ?? "";
  // 最近一个被认作「新一期」的扣款日：判断「距上一期是否已满一个周期」的基准
  let prevPeriod = record.lastChargedAt ?? "";
  let anchor = record.nextRenewalDate ?? "";
  let changed = false;
  for (const day of hits) {
    if (last && day <= last) continue;
    const beforeExpected = !!anchor && day < shiftDays(anchor, -CHARGE_EARLY_DAYS);
    // 距最近一个「新一期」扣款还不满一个周期：同一期里的重复扣款（退款重扣）或
    // 恰好同价的普通消费，不算新一期。上一期扣款日未知时无从判断，按新一期处理。
    const fullPeriodSince =
      !prevPeriod || day >= shiftDays(prevPeriod, record.periodDays - PERIOD_TOLERANCE_DAYS);
    if (!fullPeriodSince) continue;
    // 续费日之前就出现的扣款，且不知道上一期是哪天扣的：只把它当作最近扣款日回写，
    // 不动续费日（它多半属于上一期，续费日已经把它算进去了）。
    if (beforeExpected && !prevPeriod) {
      last = day;
      changed = true;
      continue;
    }
    last = day;
    prevPeriod = day;
    changed = true;
    const next = nextRenewalAfter(day, record.periodDays);
    if (next && (!record.nextRenewalDate || next > record.nextRenewalDate)) {
      record.nextRenewalDate = next;
      anchor = next;
    }
  }
  if (!changed) return false;
  record.lastChargedAt = last;
  record.updatedAt = now.toISOString();
  return true;
}

function isoDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 候选来源 → 盘点摘要里的证据描述（期数只对账本规律检测成立） */
function candidateOriginLabel(evidence: SubscriptionRecord["evidence"]): string {
  if (evidence?.origin === "email") return "邮箱收据自动发现";
  if (evidence?.origin === "phone") return "短信自动发现";
  return `近 ${evidence?.occurrences ?? "?"} 期规律扣款`;
}

function clampPeriod(raw: number): number {
  if (!Number.isFinite(raw)) return NaN;
  return Math.max(1, Math.min(366, Math.round(raw)));
}

function isStatus(v: unknown): v is SubscriptionStatus {
  return (
    v === "candidate" || v === "confirmed" || v === "cancelled" || v === "ignored"
  );
}
