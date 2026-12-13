// 邮箱订阅扫描服务（2026-12-08）
//
// 目标：用户绑定邮箱后，订阅不用再手动录——服务端定向检索最近的订阅/收据类
// 邮件（默认 400 封 ≈ 13 个月），零 LLM 抽取商户/金额/周期，自动写进订阅台账；
// 每封识别成功的收据同时写一条「订阅续费」账单，保证动态页账单菜单里能看到
// 实际扣款（订阅与账单分开看，但钱必须对得上）。
//
// 与主流做法对齐（Track-Subs / BeforeItBills / SubDupes 同类）：
//   - 不读取、不占用户已读状态；只新建一次 IMAP 连接取最近窗口后断开；
//   - 只认订阅/收据类邮件（见 subscription-mail-extractor 的宁缺毋滥口径）；
//   - 扫描结果按 (uid, 扣款日) 记已处理，重复扫描/重启不会翻倍。
//
// 触发点：
//   1. 绑定邮箱成功后自动跑一次（MailWatchRegistry.onAccountBound）；
//   2. 订阅页空态/手动重扫走 POST /api/dynamics/subscriptions/scan-mail；
//   3. 新邮件到达实时汇入（mail-watch 的 onSubscriptionMail，早于营销过滤短路，
//      因为订阅收据常被 no-reply/营销规则误判）。
import { join } from "node:path";

import { getDataDir } from "../config/data-dir.js";
import { sanitizeActorKey } from "../agentic-memory/actor-key.js";
import { readJson, writeJson } from "../proactivity/persist-file.js";
import type { BillParcelCategory } from "./bill-parcel-classifier.js";
import type { BillParcelSource } from "./bill-parcel-ledger.js";
import type { MailWatchFetchedMail, IncomingMail } from "./mail-watch-service.js";
import {
  extractSubscriptionFromMail,
  subscriptionChargeKey,
  type SubscriptionMailExtraction,
} from "./subscription-mail-extractor.js";
import type {
  SubscriptionConfirmInput,
  SubscriptionRecord,
} from "./subscription-audit-service.js";
import { normalizeMerchant } from "./subscription-audit-service.js";

/** 扫描取数口（生产由 MailWatchRegistry 实现；未绑定邮箱返回 null）。 */
export interface SubscriptionScanMailbox {
  fetchRecentForScan(actorId: string, limit: number): Promise<MailWatchFetchedMail[] | null>;
}

/** 订阅台账最小面（只用到确认/更新，便于测试注入）。 */
export interface SubscriptionScanLedger {
  /**
   * 自动发现落「疑似订阅」（2026-12-13）：后台扫描不经用户过目，只写 candidate，
   * 用户在订阅页确认后才计入台账。未实现时退回 confirmSubscription（旧台账兼容）。
   */
  recordDiscoveredCandidate?(
    actorId: string,
    input: SubscriptionConfirmInput,
  ): Promise<SubscriptionRecord | null>;
  confirmSubscription(
    actorId: string,
    input: SubscriptionConfirmInput,
  ): Promise<SubscriptionRecord | null>;
  /**
   * 用户左滑删掉的商户（归一化）——扫描落库前问一句，别再把它塞回台账。
   * 可选：未实现时不拦（旧台账实现兼容）。
   */
  getDeletedMerchants?(actorId: string): Promise<Set<string>>;
}

/** 账单台账最小面（写「订阅续费」流水）。 */
export interface SubscriptionScanBillLedger {
  add(input: {
    category: BillParcelCategory;
    source: BillParcelSource;
    actorId: string;
    title: string;
    amount: number | null;
    billType: string | null;
    trackingNo: string | null;
    pickupCode: string | null;
    carrier: string | null;
    occurredAt?: number;
    excerpt: string;
    externalId?: string;
  }): unknown;
}

export interface SubscriptionMailScanDeps {
  mailWatch: SubscriptionScanMailbox;
  subscriptions: SubscriptionScanLedger;
  ledger: SubscriptionScanBillLedger;
  /** 扫描状态目录（默认 <数据根>/mail-watch；测试注入临时目录） */
  stateDir?: string;
  now?: () => number;
  logger?: (level: "info" | "warn", message: string) => void;
  /** 单次历史扫描窗口（封），默认 400 ≈ 13 个月 */
  scanLimit?: number;
  /** 非强制扫描的最小间隔，默认 6h（避免每次打开页面都重连 IMAP） */
  minIntervalMs?: number;
}

export interface SubscriptionScanResult {
  ok: boolean;
  actorId: string;
  scanned: number;
  matched: number;
  imported: number;
  skipped: number;
  /** 命中「6 小时内已扫过」而直接返回（非 force 时） */
  skippedRecent?: boolean;
  scannedAt?: string;
  error?: string;
}

interface ScanState {
  version: 1;
  lastScanAt: string | null;
  /** 已处理键 `${uid}|${扣款日}`，上限 2000 条 */
  seen: string[];
}

const DEFAULT_SCAN_LIMIT = 400;
const DEFAULT_MIN_INTERVAL_MS = 6 * 60 * 60_000;
const MAX_SEEN = 2000;

function dayToLocalMs(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Date.now();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

export class SubscriptionMailScanService {
  private readonly deps: SubscriptionMailScanDeps;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly scanLimit: number;
  private readonly minIntervalMs: number;
  /** 按 actor 串行：避免「绑定回调」和「页面重扫」同时开两条 IMAP 连接。 */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(deps: SubscriptionMailScanDeps) {
    this.deps = deps;
    this.dir = deps.stateDir ?? join(getDataDir(), "mail-watch");
    this.now = deps.now ?? Date.now;
    this.scanLimit = deps.scanLimit ?? DEFAULT_SCAN_LIMIT;
    this.minIntervalMs = deps.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  }

  /** 扫描某个账号的邮箱（同账号串行；非 force 时 6h 内直接复用上次结果）。 */
  async scanActor(actorId: string, opts: { force?: boolean } = {}): Promise<SubscriptionScanResult> {
    const key = sanitizeActorKey(String(actorId ?? "").trim());
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev
      .catch(() => {
        /* 上一轮失败不阻塞下一轮 */
      })
      .then(() => this.doScan(actorId, opts.force === true));
    this.queues.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /**
   * 新邮件实时汇入：在营销/noise/otp 短路之前被调用，异常自吞。
   * 不是订阅邮件时静默返回，不制造任何副作用。
   */
  async ingestMail(mail: IncomingMail): Promise<void> {
    try {
      const extraction = extractSubscriptionFromMail(mail);
      if (!extraction) return;
      await this.apply(mail.actorId, extraction, mail.subject, mail.textSnippet ?? "");
    } catch (e) {
      this.log("warn", `订阅邮件实时汇入失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------------- 内部 ----------------

  private async doScan(actorId: string, force: boolean): Promise<SubscriptionScanResult> {
    const state = this.loadState(actorId);
    if (!force && state.lastScanAt) {
      const last = Date.parse(state.lastScanAt);
      if (Number.isFinite(last) && this.now() - last < this.minIntervalMs) {
        return {
          ok: true,
          actorId,
          scanned: 0,
          matched: 0,
          imported: 0,
          skipped: 0,
          skippedRecent: true,
          scannedAt: state.lastScanAt,
        };
      }
    }

    let mails: MailWatchFetchedMail[] | null;
    try {
      mails = await this.deps.mailWatch.fetchRecentForScan(actorId, this.scanLimit);
    } catch (e) {
      return {
        ok: false,
        actorId,
        scanned: 0,
        matched: 0,
        imported: 0,
        skipped: 0,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    if (mails == null) {
      return {
        ok: false,
        actorId,
        scanned: 0,
        matched: 0,
        imported: 0,
        skipped: 0,
        error: "这个账号还没绑定邮箱：先连接邮箱再自动发现订阅",
      };
    }

    // 旧 → 新处理：同一商户多期收据最终留下最近一期的金额与续费日
    const ordered = [...mails].sort((a, b) => {
      const at = a.date ? Date.parse(a.date) : 0;
      const bt = b.date ? Date.parse(b.date) : 0;
      return at - bt || a.uid - b.uid;
    });

    const seen = new Set(state.seen);
    const importedIds = new Set<string>();
    // 用户删过的商户照常记账单（那笔钱确实花了），但不再写回订阅台账
    const deleted = (await this.deps.subscriptions.getDeletedMerchants?.(actorId)) ?? new Set<string>();
    let matched = 0;

    for (const mail of ordered) {
      const extraction = extractSubscriptionFromMail(mail);
      if (!extraction) continue;
      matched += 1;
      const seenKey = `${mail.uid}|${extraction.chargedAt}`;
      if (seen.has(seenKey)) continue;

      try {
        const record = await this.apply(
          actorId,
          extraction,
          mail.subject,
          mail.textSnippet ?? "",
          deleted.has(normalizeMerchant(extraction.merchant)),
        );
        if (record) importedIds.add(record.id);
        seen.add(seenKey);
      } catch (e) {
        // 单封失败不中断整轮（下一轮还能重试，因为 seen 没写入）
        this.log(
          "warn",
          `订阅邮件写入失败（uid=${mail.uid}，忽略）：${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    const scannedAt = new Date(this.now()).toISOString();
    this.saveState(actorId, {
      version: 1,
      lastScanAt: scannedAt,
      seen: [...seen].slice(-MAX_SEEN),
    });

    const result: SubscriptionScanResult = {
      ok: true,
      actorId,
      scanned: ordered.length,
      matched,
      imported: importedIds.size,
      skipped: ordered.length - matched,
      scannedAt,
    };
    this.log(
      "info",
      `邮箱订阅扫描：${actorId} 读了 ${result.scanned} 封，命中 ${result.matched} 封，识别 ${result.imported} 个订阅`,
    );
    return result;
  }

  /** 单条抽取结果 → 订阅台账 upsert + 一条「订阅续费」账单。 */
  private async apply(
    actorId: string,
    extraction: SubscriptionMailExtraction,
    subject: string,
    snippet: string,
    skipLedger = false,
  ): Promise<SubscriptionRecord | null> {
    // skipLedger：商户被用户删过 → 只记账单流水，不重建订阅记录
    const input: SubscriptionConfirmInput = {
      merchant: extraction.merchant,
      amount: extraction.amount,
      periodDays: extraction.periodDays,
      source: "email",
      lastChargedAt: extraction.chargedAt,
      ...(extraction.nextRenewalDate ? { nextRenewalDate: extraction.nextRenewalDate } : {}),
      note: `邮箱自动识别${extraction.currency ? ` · ${extraction.currency}` : ""}`,
    };
    // 后台自动发现只记「疑似」，等用户在订阅页确认（2026-12-13）；
    // 台账没实现新口径时退回原来的直接确认。
    const record = skipLedger
      ? null
      : this.deps.subscriptions.recordDiscoveredCandidate
        ? await this.deps.subscriptions.recordDiscoveredCandidate(actorId, input)
        : await this.deps.subscriptions.confirmSubscription(actorId, input);
    this.deps.ledger.add({
      category: "bill",
      source: "email",
      actorId,
      title: `${extraction.merchant} · 订阅续费`,
      amount: extraction.amount,
      billType: "订阅续费",
      trackingNo: null,
      pickupCode: null,
      carrier: null,
      occurredAt: dayToLocalMs(extraction.chargedAt),
      excerpt: `${subject}${snippet ? ` · ${snippet.slice(0, 120)}` : ""}`.slice(0, 240),
      // 跨渠道统一扣款指纹：同一笔扣款若同时有邮件收据和短信通知，只记一条
      externalId: subscriptionChargeKey(
        actorId,
        extraction.merchant,
        extraction.chargedAt,
        extraction.amount,
      ),
    });
    return record;
  }

  private statePath(actorId: string): string {
    return join(this.dir, `subscription-scan-${sanitizeActorKey(actorId)}.json`);
  }

  private loadState(actorId: string): ScanState {
    const raw = readJson<ScanState | null>(this.statePath(actorId), null);
    return {
      version: 1,
      lastScanAt: typeof raw?.lastScanAt === "string" ? raw.lastScanAt : null,
      seen: Array.isArray(raw?.seen) ? raw.seen.filter((s): s is string => typeof s === "string") : [],
    };
  }

  private saveState(actorId: string, state: ScanState): void {
    writeJson(this.statePath(actorId), state);
  }

  private log(level: "info" | "warn", message: string): void {
    if (this.deps.logger) this.deps.logger(level, message);
    else console.log(`[subscription-mail-scan] ${message}`);
  }
}
