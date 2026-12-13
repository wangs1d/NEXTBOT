// 手机本机会员短信扫描服务（2026-12-08）
//
// 用户要的不是"翻邮箱历史"，而是「绑定手机后直接读出本机有哪些会员」。
// 这条通道直接读手机短信库（content://sms，已授权 READ_SMS 时可用），
// 一次性回溯近 12 个月的会员/续费/扣款短信，零 LLM 抽取后写入订阅台账；
// 每笔实际扣款同时写一条「订阅续费」账单（与邮件通道共用同一扣款指纹去重）。
//
// 边界（诚实说明）：
//   - 只读短信，不读应用内购买记录：第三方 App 无法查询 Apple/Google 商店里
//     属于其他 App 的订阅，也没有通用的"账号会员列表"接口；
//   - 只认已知服务商 + 已发生扣款的短信，营销/开通引导短信跳过；
//   - 首次扫描按 12 个月回溯；之后非强制扫描 6 小时内复用上次结果。
import { join } from "node:path";

import { getDataDir } from "../config/data-dir.js";
import { sanitizeActorKey } from "../agentic-memory/actor-key.js";
import { readJson, writeJson } from "../proactivity/persist-file.js";
import type { BillParcelCategory } from "./bill-parcel-classifier.js";
import type { BillParcelSource } from "./bill-parcel-ledger.js";
import type { SubscriptionConfirmInput, SubscriptionRecord } from "./subscription-audit-service.js";
import { normalizeMerchant } from "./subscription-audit-service.js";
import { subscriptionChargeKey } from "./subscription-mail-extractor.js";
import { extractSubscriptionFromSms, type SubscriptionSmsExtraction } from "./subscription-sms-extractor.js";

/** 手机桥最小面（生产是 PhoneBridgeCoordinator；测试注入假实现）。 */
export interface SubscriptionDevicePhoneBridge {
  hasExecutor(actorId: string): boolean;
  getDeviceInfo(actorId: string): { smsReadGranted?: boolean } | null | undefined;
  invoke(
    actorId: string,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    error?: string;
    items?: unknown;
    messages?: unknown;
    nextCursor?: unknown;
    hasMore?: unknown;
  }>;
}

/** 订阅台账最小面（只需确认/更新）。 */
export interface SubscriptionDeviceLedger {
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
export interface SubscriptionDeviceBillLedger {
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

export interface SubscriptionDeviceScanDeps {
  phone: SubscriptionDevicePhoneBridge;
  subscriptions: SubscriptionDeviceLedger;
  ledger: SubscriptionDeviceBillLedger;
  /** 扫描状态目录（默认 <数据根>/finance；测试注入临时目录） */
  stateDir?: string;
  now?: () => number;
  logger?: (level: "info" | "warn", message: string) => void;
  /** 回溯窗口天数，默认 365（近 12 个月） */
  lookbackDays?: number;
  /** 非强制扫描的最小间隔，默认 6h */
  minIntervalMs?: number;
}

export interface SubscriptionDeviceScanResult {
  ok: boolean;
  actorId: string;
  /** 实际读到的短信条数 */
  scanned: number;
  /** 命中订阅规则的短信条数 */
  matched: number;
  /** 本次确认/更新的不同订阅数 */
  imported: number;
  skipped: number;
  skippedRecent?: boolean;
  scannedAt?: string;
  error?: string;
}

interface DeviceScanState {
  version: 1;
  lastScanAt: string | null;
  /** 已处理键 `${短信id}|${扣款日}`，上限 3000 */
  seen: string[];
}

const DAY_MS = 86_400_000;
const PAGE_SIZE = 200;
const MAX_PAGES = 30;
const MAX_SEEN = 3000;

function addDays(day: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${dd}`;
}

function dayToLocalMs(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Date.now();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

function rawItems(result: { items?: unknown; messages?: unknown }): Record<string, unknown>[] {
  const raw = Array.isArray(result.items) ? result.items : Array.isArray(result.messages) ? result.messages : [];
  return raw.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item),
  );
}

export class SubscriptionDeviceScanService {
  private readonly deps: SubscriptionDeviceScanDeps;
  private readonly dir: string;
  private readonly now: () => number;
  private readonly lookbackDays: number;
  private readonly minIntervalMs: number;
  /** 按 actor 串行：手机上线自动扫和页面手动扫不要同时读短信库。 */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(deps: SubscriptionDeviceScanDeps) {
    this.deps = deps;
    this.dir = deps.stateDir ?? join(getDataDir(), "finance");
    this.now = deps.now ?? Date.now;
    this.lookbackDays = deps.lookbackDays ?? 365;
    this.minIntervalMs = deps.minIntervalMs ?? 6 * 60 * 60_000;
  }

  /** 扫描该账号绑定手机的本机会员短信（同账号串行）。 */
  async scanActor(actorId: string, opts: { force?: boolean } = {}): Promise<SubscriptionDeviceScanResult> {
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
   * 新到短信实时汇入（phone.data.changed 同步链路调用）。
   * 不是订阅扣款短信时静默返回，异常自吞。
   */
  async ingestSms(
    actorId: string,
    sms: { body?: string; atMs?: number; direction?: string; id?: unknown },
  ): Promise<void> {
    try {
      if (/^(2|sent|outbox|out|outbound)$/i.test(String(sms.direction ?? ""))) return;
      const extraction = extractSubscriptionFromSms({
        body: String(sms.body ?? ""),
        atMs: sms.atMs,
      });
      if (!extraction) return;
      await this.apply(actorId, extraction, String(sms.body ?? ""));
    } catch (e) {
      this.log("warn", `手机订阅短信实时汇入失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------------- 内部 ----------------

  private async doScan(actorId: string, force: boolean): Promise<SubscriptionDeviceScanResult> {
    const base = { actorId, scanned: 0, matched: 0, imported: 0, skipped: 0 };
    const state = this.loadState(actorId);
    if (!force && state.lastScanAt) {
      const last = Date.parse(state.lastScanAt);
      if (Number.isFinite(last) && this.now() - last < this.minIntervalMs) {
        return { ...base, ok: true, skippedRecent: true, scannedAt: state.lastScanAt };
      }
    }

    if (!this.deps.phone.hasExecutor(actorId)) {
      return { ...base, ok: false, error: "手机未连接：请打开手机 App 并保持「手机桥接」在线" };
    }
    if (this.deps.phone.getDeviceInfo(actorId)?.smsReadGranted === false) {
      return { ...base, ok: false, error: "未授权读取短信：请在手机能力接入页授权短信读取" };
    }

    const sinceMs = this.now() - this.lookbackDays * DAY_MS;
    const seen = new Set(state.seen);
    const importedIds = new Set<string>();
    // 用户删过的商户照常记账单（那笔钱确实花了），但不再写回订阅台账
    const deleted = (await this.deps.subscriptions.getDeletedMerchants?.(actorId)) ?? new Set<string>();
    let scanned = 0;
    let matched = 0;
    let cursor: unknown;

    for (let page = 0; page < MAX_PAGES; page++) {
      let result: Awaited<ReturnType<SubscriptionDevicePhoneBridge["invoke"]>>;
      try {
        result = await this.deps.phone.invoke(actorId, "sms_list", {
          limit: PAGE_SIZE,
          sinceMs,
          ...(cursor ? { cursor } : {}),
        });
      } catch (e) {
        return { ...base, ok: false, error: `读取手机短信失败：${e instanceof Error ? e.message : String(e)}` };
      }
      if (!result.ok) {
        return { ...base, ok: false, error: result.error ?? "读取手机短信失败" };
      }

      const items = rawItems(result);
      for (const item of items) {
        scanned += 1;
        if (/^(2|sent|outbox|out|outbound)$/i.test(String(item.direction ?? ""))) continue;
        const atMs = Number(item.dateMs ?? item.date ?? 0);
        const body = String(item.body ?? item.text ?? "").trim();
        if (!body) continue;
        const extraction = extractSubscriptionFromSms({ body, atMs: atMs > 0 ? atMs : undefined });
        if (!extraction) continue;
        matched += 1;
        const seenKey = `${String(item.id ?? "")}|${extraction.chargedAt}`;
        if (seen.has(seenKey)) continue;
        try {
          const record = await this.apply(
            actorId,
            extraction,
            body,
            deleted.has(normalizeMerchant(extraction.merchant)),
          );
          if (record) importedIds.add(record.id);
          seen.add(seenKey);
        } catch (e) {
          this.log(
            "warn",
            `手机订阅短信写入失败（id=${String(item.id ?? "")}，忽略）：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      const next = result.nextCursor;
      if (!next || JSON.stringify(next) === JSON.stringify(cursor)) break;
      cursor = next;
    }

    const scannedAt = new Date(this.now()).toISOString();
    this.saveState(actorId, {
      version: 1,
      lastScanAt: scannedAt,
      seen: [...seen].slice(-MAX_SEEN),
    });

    const out: SubscriptionDeviceScanResult = {
      ok: true,
      actorId,
      scanned,
      matched,
      imported: importedIds.size,
      skipped: scanned - matched,
      scannedAt,
    };
    this.log(
      "info",
      `手机订阅扫描：${actorId} 读了 ${scanned} 条短信，命中 ${matched} 条，识别 ${out.imported} 个订阅`,
    );
    return out;
  }

  /** 单条短信抽取结果 → 订阅台账 upsert + 一条「订阅续费」账单。 */
  private async apply(
    actorId: string,
    extraction: SubscriptionSmsExtraction,
    body: string,
    skipLedger = false,
  ): Promise<SubscriptionRecord | null> {
    const nextRenewalDate = addDays(extraction.chargedAt, extraction.periodDays) ?? undefined;
    // skipLedger：商户被用户删过 → 只记账单流水，不重建订阅记录
    const input: SubscriptionConfirmInput = {
      merchant: extraction.merchant,
      amount: extraction.amount,
      periodDays: extraction.periodDays,
      source: "phone",
      lastChargedAt: extraction.chargedAt,
      ...(nextRenewalDate ? { nextRenewalDate } : {}),
      note: `手机短信自动识别${extraction.currency ? ` · ${extraction.currency}` : ""}`,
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
      source: "sms",
      actorId,
      title: `${extraction.merchant} · 订阅续费`,
      amount: extraction.amount,
      billType: "订阅续费",
      trackingNo: null,
      pickupCode: null,
      carrier: null,
      occurredAt: dayToLocalMs(extraction.chargedAt),
      excerpt: body.slice(0, 240),
      // 与邮件通道共用扣款指纹：同一笔扣款只记一条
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
    return join(this.dir, `phone-subscription-scan-${sanitizeActorKey(actorId)}.json`);
  }

  private loadState(actorId: string): DeviceScanState {
    const raw = readJson<DeviceScanState | null>(this.statePath(actorId), null);
    return {
      version: 1,
      lastScanAt: typeof raw?.lastScanAt === "string" ? raw.lastScanAt : null,
      seen: Array.isArray(raw?.seen) ? raw.seen.filter((s): s is string => typeof s === "string") : [],
    };
  }

  private saveState(actorId: string, state: DeviceScanState): void {
    writeJson(this.statePath(actorId), state);
  }

  private log(level: "info" | "warn", message: string): void {
    if (this.deps.logger) this.deps.logger(level, message);
    else console.log(`[subscription-device-scan] ${message}`);
  }
}
