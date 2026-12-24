/**
 * 重要日子后台增量扫描器（2026-12-25 架构优化 P1）。
 *
 * 之前：扫描闭包绑在夜间巩固链路（runDreamPhase → runConsolidationPipeline，依赖夜间模式 +
 * 每 actor 每天一次水位），白天聊到的「我妈生日是每年5月20号」要等夜里才进库；而且只用
 * searchByClaim 倒序 40 条，老账本会被截断。
 *
 * 现在：独立服务，按 actor 持久化水位线（important_date_scan_state：ledger created_at + id），
 * 每轮只扫新增的活跃账本断言（listSinceCursor 正序游标，不再截断），再补扫结构化事实
 * （active + tail，本身量小无水位）；写入来源记为真实溯源 `ledger:<id>` / `fact:<...>`。
 * 扫描只做召回：写库幂等、低优先级 source=scan 不覆盖对话/手工记录。
 *
 * 挂载点（同一实例）：
 *  - 夜间任务 consolidateDailyJournals 之后立即调一次 scanAll；
 *  - 轻量定时器（默认 10 分钟，env IMPORTANT_DATE_SCAN_INTERVAL_MS 可调，0 关闭）；
 *  - 每次扫描结束顺带 refreshReminders，自愈丢失/已触发的物化提醒（农历一次性任务续期）。
 */
import { isEvalActorId } from "../agentic-memory/eval-actor-purge.js";
import type { ImportantDateRecord } from "./important-date-store.js";
import type { ImportantDateService } from "./important-date-service.js";

export interface ImportantDateLedgerRecordLike {
  id: string;
  claim: string;
  createdAt: string;
}

export interface ImportantDateLedgerLike {
  listActorIds(): string[];
  listSinceCursor(
    actorId: string,
    after: { createdAt: string | null; id: string | null },
    limit?: number,
  ): ImportantDateLedgerRecordLike[];
}

export interface ImportantDateFactLike {
  id?: string;
  field?: string;
  value?: string;
}

export interface ImportantDateFactSourceLike {
  getActiveFacts(actorId: string): ImportantDateFactLike[];
  getTailFacts(actorId: string): ImportantDateFactLike[];
}

export interface ImportantDateScanServiceOptions {
  importantDateService: ImportantDateService;
  ledger?: ImportantDateLedgerLike | null;
  factStore?: ImportantDateFactSourceLike | null;
  /** 额外 actor 来源（如 agentMemorySyncService.listSessionIds / 定时器传入） */
  extraActorIds?: () => string[];
  log?: (message: string) => void;
  /** 单批账本读取条数（默认 500） */
  batchSize?: number;
  /** 单 actor 每轮最多扫几批（默认 40 → 2 万条，避免失控） */
  maxBatchesPerRun?: number;
}

export interface ImportantDateScanResult {
  actors: number;
  /** 本轮新写入/更新的重要日子条数（幂等命中不计） */
  written: number;
  records: ImportantDateRecord[];
  /** 自愈补建的提醒数 */
  healedReminders: number;
}

const SCAN_KEYWORD_RE = /生日|纪念日/;

function sanitizeActor(actorId: string): string | null {
  const id = String(actorId ?? "").trim();
  if (!id || id === "system" || isEvalActorId(id)) return null;
  return id;
}

export class ImportantDateScanService {
  private readonly svc: ImportantDateService;
  private readonly ledger?: ImportantDateLedgerLike | null;
  private readonly factStore?: ImportantDateFactSourceLike | null;
  private readonly extraActorIds?: () => string[];
  private readonly log: (message: string) => void;
  private readonly batchSize: number;
  private readonly maxBatchesPerRun: number;

  constructor(options: ImportantDateScanServiceOptions) {
    this.svc = options.importantDateService;
    this.ledger = options.ledger ?? null;
    this.factStore = options.factStore ?? null;
    this.extraActorIds = options.extraActorIds;
    this.log = options.log ?? ((m) => console.log(m));
    this.batchSize = Math.max(20, Math.min(2000, options.batchSize ?? 500));
    this.maxBatchesPerRun = Math.max(1, options.maxBatchesPerRun ?? 40);
  }

  /** 扫描对象：账本出现过的 actor ∪ 额外来源（会话/记忆同步）∪ 已写入重要日子的 actor */
  listActors(extra?: string[]): string[] {
    const set = new Set<string>();
    try {
      for (const id of this.ledger?.listActorIds() ?? []) {
        const ok = sanitizeActor(id);
        if (ok) set.add(ok);
      }
    } catch {
      /* 账本不可用忽略 */
    }
    try {
      for (const id of this.extraActorIds?.() ?? []) {
        const ok = sanitizeActor(id);
        if (ok) set.add(ok);
      }
    } catch {
      /* 额外来源不可用忽略 */
    }
    for (const id of extra ?? []) {
      const ok = sanitizeActor(id);
      if (ok) set.add(ok);
    }
    return Array.from(set);
  }

  /** 扫单个 actor：账本增量（带水位线）+ 结构化事实全量（量小）+ 顺带自愈提醒 */
  async scanActor(actorId: string): Promise<{ written: number; records: ImportantDateRecord[]; healedReminders: number }> {
    const id = sanitizeActor(actorId);
    if (!id) return { written: 0, records: [], healedReminders: 0 };
    const records: ImportantDateRecord[] = [];

    // ① 长期记忆账本：按水位线正向增量读取，不再截断老记录
    if (this.ledger) {
      try {
        for (let batch = 0; batch < this.maxBatchesPerRun; batch++) {
          const after = this.svc.getScanWatermark(id) ?? { ledgerCreatedAt: null, ledgerId: null };
          const rows = this.ledger.listSinceCursor(
            id,
            { createdAt: after.ledgerCreatedAt, id: after.ledgerId },
            this.batchSize,
          );
          if (!rows.length) break;
          const seenClaims = new Set<string>();
          for (const row of rows) {
            const claim = String(row.claim ?? "").trim();
            // 只认用户侧陈述，跳过助手转述（账本固化前缀「·助手]」/「【助手】」等，避免把助手复述当用户事实）
            if (!claim || /·助手\]|【助手】|^助手[:：]/.test(claim) || !SCAN_KEYWORD_RE.test(claim)) continue;
            if (seenClaims.has(claim)) continue;
            seenClaims.add(claim);
            try {
              const written = await this.svc.scanText(id, claim, { sourceRef: `ledger:${row.id}` });
              if (written.length) records.push(...written);
            } catch {
              /* 单条失败忽略，不阻断水位线前进 */
            }
          }
          const last = rows[rows.length - 1];
          const nextCreatedAt = String(last.createdAt ?? "");
          if (!nextCreatedAt) break;
          // 水位线前进到本批最后一条（即使本批没命中关键词也前进，避免每轮重扫全表）
          if (
            after.ledgerCreatedAt === nextCreatedAt &&
            after.ledgerId === last.id
          ) {
            break;
          }
          this.svc.setScanWatermark(id, { ledgerCreatedAt: nextCreatedAt, ledgerId: last.id });
          if (rows.length < this.batchSize) break;
        }
      } catch (err) {
        this.log(`[important-date-scan] 账本增量扫描失败 actor=${id}: ${err}`);
      }
    }

    // ② 结构化事实（active 档案 + tail 长尾）：量小，全量幂等扫
    if (this.factStore) {
      try {
        const facts = [...(this.factStore.getActiveFacts(id) ?? []), ...(this.factStore.getTailFacts(id) ?? [])];
        const seenTexts = new Set<string>();
        for (const f of facts) {
          const field = String(f?.field ?? "").trim();
          const value = String(f?.value ?? "").trim();
          if (!value) continue;
          const text = field ? `${field}：${value}` : value;
          if (!SCAN_KEYWORD_RE.test(text) || seenTexts.has(text)) continue;
          seenTexts.add(text);
          const factId = String(f?.id ?? "").trim() || field || "fact";
          try {
            const written = await this.svc.scanText(id, text, { sourceRef: `fact:${factId}` });
            if (written.length) records.push(...written);
          } catch {
            /* 单条失败忽略 */
          }
        }
      } catch (err) {
        this.log(`[important-date-scan] 结构化事实扫描失败 actor=${id}: ${err}`);
      }
    }

    // ③ 自愈：丢失/已触发的物化提醒补建（农历一次性任务触发完成后在此续下一年度）
    let healedReminders = 0;
    try {
      healedReminders = await this.svc.refreshReminders([id]);
    } catch {
      /* ignore */
    }
    return { written: records.length, records, healedReminders };
  }

  async scanAll(extraActorIds?: string[]): Promise<ImportantDateScanResult> {
    const actors = this.listActors(extraActorIds);
    const out: ImportantDateScanResult = { actors: actors.length, written: 0, records: [], healedReminders: 0 };
    for (const actorId of actors) {
      const r = await this.scanActor(actorId);
      out.written += r.written;
      out.records.push(...r.records);
      out.healedReminders += r.healedReminders;
    }
    return out;
  }
}