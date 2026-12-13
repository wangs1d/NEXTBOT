// 账单/快递汇入服务 —— 邮件与短信两条链路的**共同收口**（2026-11-13）。
//
// 此前两条链路各走各的：邮件在 MailWatchService 里分类完就停在环形缓冲，
// 短信在 MessageHub onInbound 里连分类都没有。本服务把「识别 → 落台账 → 发信号」
// 三步收在一处，两条链路都调它，保证语义一致、去重一致、汇总口径一致。
//
// 零 LLM：全部走 classifyBillParcel 的确定性规则。
import {
  classifyBillParcel,
  shouldReportBillParcel,
  summarizeBillParcel,
  type BillParcelCategory,
  type BillParcelMatch,
  type ClassifierCorrectionSample,
} from "./bill-parcel-classifier.js";
import { isPromotionalNoise } from "./sms-usefulness.js";
import type {
  BillParcelEntry,
  BillParcelLedger,
  BillParcelSource,
} from "./bill-parcel-ledger.js";
import type { Signal } from "../proactivity/sensors/types.js";

export type BillParcelIngestInput = {
  actorId: string;
  source: BillParcelSource;
  /** 标题（邮件 subject；短信一般为空） */
  title?: string;
  /** 正文 */
  text: string;
  /** 发生时刻 ms（缺省取当前时间） */
  at?: number;
  /** 稳定来源 id（邮件 messageId / 短信 externalMessageId）——用于跨渠道去重 */
  externalId?: string;
};

export type BillParcelIngestResult = {
  /** 是否识别出账单/快递 */
  matched: boolean;
  /** 是否为纯验证码（用户明确这类不进汇总） */
  otpOnly: boolean;
  match: BillParcelMatch;
  /** 实际新增的台账条目（重复内容为空） */
  entries: BillParcelEntry[];
};

/** 命中回调的入参（抽到主动汇报模块复用，避免两处各写一份形状） */
export type BillParcelMatchedInfo = {
  actorId: string;
  source: BillParcelSource;
  match: BillParcelMatch;
  entries: BillParcelEntry[];
};

/**
 * 快递信号（2026-12-13 追踪接线点）。与 `onMatched` 的关键差别：
 *
 * `onMatched` 只在**新增台账条目**时触发——同一单号的后续短信（「已签收」「已入柜」）
 * 会被台账去重直接丢掉，追踪永远不知道包裹已经到了。所以本回调接在**去重之前**：
 * 只要识别到快递（有单号，或有取件码的取件通知）就通知追踪服务，由它判断
 * 「这是同一单号的新进展，还是根本没盯过的新单号」。
 */
export type BillParcelParcelSignal = {
  actorId: string;
  source: BillParcelSource;
  /** 单号（分类器抽出来的；可能为空——纯取件通知） */
  trackingNo: string | null;
  pickupCode: string | null;
  carrier: string | null;
  /** 命中时刻 ms */
  at: number;
  /** 原文摘要（追踪服务从里面再抽取件码/柜机/快递员/状态） */
  text: string;
  /** 这条内容最终落进台账的条目 id（可能为空：重复内容没有新条目） */
  ledgerEntryId: string | null;
};

export type BillParcelIngestDeps = {
  ledger: BillParcelLedger;
  /** 信号出口（SensorKernel feeder 闭包；为空则只落台账） */
  emit?: (signal: Omit<Signal, "stream">) => void;
  /**
   * 时钟（默认 Date.now）。
   *
   * 必须与台账的时钟同源：台账的汇总窗口按自己的 now 算，而条目时刻若来自
   * 另一个时钟，窗口两端就会错位——条目可能被判在"未来"而被汇总直接过滤掉，
   * 表现为"明明识别到了，汇总却是空的"。
   */
  now?: () => number;
  /**
   * 命中回调（主动汇报接线点）。
   *
   * 只在**新增**台账条目时触发（重复内容不再打扰）——这是天然的第一道去重。
   * 回调抛错不影响识别与落库（识别链路不能因为汇报失败而断）。
   */
  onMatched?: (info: BillParcelMatchedInfo) => void;
  /**
   * 快递信号回调（2026-12-13 追踪接线）：**接在台账去重之前**，同一单号的后续
   * 短信也能通知到追踪服务。只在内容确实是快递时触发（有单号或取件码）。
   * 回调抛错同样不影响识别与落库。
   */
  onParcelSignal?: (signal: BillParcelParcelSignal) => void;
};

/** 上限：单条内容截断长度（与 SourceStore 实体索引上限对齐） */
const EXCERPT_LIMIT = 500;

export class BillParcelIngestService {
  constructor(private readonly deps: BillParcelIngestDeps) {}

  /**
   * 汇入一条内容。返回识别结果与新增台账条目。
   *
   * 无论是否命中都会返回结果——调用方需要知道「这条是不是验证码」以便决定
   * 是否另行提示（验证码虽不进汇总，但可检索）。
   */
  ingest(input: BillParcelIngestInput): BillParcelIngestResult {
    // 人工纠正样本回灌（§9 月报卡「类目可改」→ 分类器训练数据）：台账里
    // 存着改过的类目，识别时带进学习层。取样本失败绝不阻断识别。
    let corrections: ClassifierCorrectionSample[] | undefined;
    try {
      corrections = this.deps.ledger
        .corrections(input.actorId)
        .map((c) => ({ text: c.text, billType: c.billType }));
    } catch {
      corrections = undefined;
    }
    const match = classifyBillParcel(
      {
        title: input.title,
        text: input.text,
      },
      corrections && corrections.length > 0 ? { corrections } : {},
    );

    // 营销噪音闸（2026-12-03）：分类器只认关键词，「办理流量包、套餐升级享特惠」
    // 会被判成话费账单，于是广告既进上下文又进动态页账单卡。这里与短信上下文
    // 用同一道判定：只有营销词、没有金额/交易动词时，不落台账、不发信号。
    const combinedText = input.title ? `${input.title}\n${input.text}` : input.text;
    if (!shouldReportBillParcel(match) || isPromotionalNoise(combinedText, match)) {
      return { matched: false, otpOnly: match.isOtpOnly, match, entries: [] };
    }

    const at = input.at ?? (this.deps.now ?? Date.now)();
    const excerpt = `${input.title ? `${input.title}\n` : ""}${input.text}`.slice(0, EXCERPT_LIMIT);
    const title = summarizeBillParcel(match, excerpt.replace(/\s+/g, " ").trim());

    const entries: BillParcelEntry[] = [];
    for (const category of match.categories) {
      const added = this.deps.ledger.add({
        category,
        source: input.source,
        actorId: input.actorId,
        title,
        amount: match.amount,
        billType: category === "bill" ? match.billType : null,
        trackingNo: match.trackingNo,
        pickupCode: match.pickupCode,
        carrier: match.carrier,
        occurredAt: at,
        excerpt,
        // externalId 只作为去重键的**兜底**（单号/取件码优先），
        // 这样同一单快递在短信与邮件里各出现一次时仍只入一条
        externalId: input.externalId,
      });
      entries.push(...added);
    }

    // 快递信号（2026-12-13）：**与是否新增条目无关**——台账去重挡掉的是「重复的
    // 条目」，挡不掉「同一单号的新进展」：「已签收」这条短信与「已发货」去重后
    // 是同一个条目，可追踪必须知道它到了。
    if (this.deps.onParcelSignal && (match.categories.includes("parcel") || match.pickupCode)) {
      try {
        this.deps.onParcelSignal({
          actorId: input.actorId,
          source: input.source,
          trackingNo: match.trackingNo,
          pickupCode: match.pickupCode,
          carrier: match.carrier,
          at,
          text: excerpt,
          ledgerEntryId: entries.find((e) => e.category === "parcel")?.id ?? null,
        });
      } catch {
        /* 追踪失败忽略：识别与落库不能因为它断掉 */
      }
    }

    if (entries.length > 0 && this.deps.emit) {
      for (const entry of entries) {
        this.deps.emit({
          actorId: entry.actorId,
          at: entry.occurredAt,
          // 指纹带上条目 id：同一 externalId 只发一次信号
          fingerprint: `bill_parcel:${entry.id}`,
          // 账单与快递都是用户明确要求汇报的 → high
          salience: "high",
          delta: entry.title,
          payload: {
            category: entry.category,
            source: entry.source,
            title: entry.title,
            amount: entry.amount,
            billType: entry.billType,
            trackingNo: entry.trackingNo,
            pickupCode: entry.pickupCode,
            carrier: entry.carrier,
            // 正文进实体索引：SourceStore 按 payload.text 建倒排，
            // 「提到某单号的全部来源」靠这条命中
            text: entry.excerpt,
            entities: entityHints(entry),
          },
        });
      }
    }

    // 主动汇报接线点：只在有**新增**条目时回调（重复内容不再打扰）。
    // 回调异常不影响识别与落库——识别链路不能因为汇报失败而断。
    if (entries.length > 0 && this.deps.onMatched) {
      try {
        this.deps.onMatched({
          actorId: input.actorId,
          source: input.source,
          match,
          entries,
        });
      } catch {
        /* 汇报失败忽略 */
      }
    }

    return { matched: true, otpOnly: false, match, entries };
  }
}

/** 跨源实体候选：单号/取件码/承运商/账单子类——高置信、可被"某单号"检索命中 */
function entityHints(entry: BillParcelEntry): string[] {
  const hints: string[] = [];
  if (entry.trackingNo) hints.push(entry.trackingNo);
  if (entry.pickupCode) hints.push(entry.pickupCode);
  if (entry.carrier) hints.push(entry.carrier);
  if (entry.billType) hints.push(entry.billType);
  return hints.filter(Boolean);
}

/** 类别优先级（供调用方排序用：账单金额通常比快递更紧急） */
export const BILL_PARCEL_PRIORITY: readonly BillParcelCategory[] = ["bill", "parcel"];
