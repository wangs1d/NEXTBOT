import { createHash, randomUUID } from "node:crypto";
import type { Database } from "better-sqlite3";
import { openSqlite } from "../storage/sqlite.js";
import type { ProactiveProposal } from "./pipeline-types.js";

export type ReviewFinding = {
  id: string;
  actorId: string;
  sourceKey: string;
  at: number;
  expiresAt: number;
  proposal: ProactiveProposal;
};
export type FindingDisposition = "selected" | "silent" | "idea" | "defer" | "drop";
export type ReviewBatch = { id: string; actorId: string; revision: string; findings: ReviewFinding[] };
export type ReviewMessage = { batchId: string; actorId: string; proposal: ProactiveProposal; state: string; revision: string };
type FindingRow = { id: string; actor_id: string; source_key: string; origin_at: number; expires_at: number; proposal: string };
function finding(row: FindingRow): ReviewFinding {
  return { id: row.id, actorId: row.actor_id, sourceKey: row.source_key, at: row.origin_at,
    expiresAt: row.expires_at, proposal: JSON.parse(row.proposal) as ProactiveProposal };
}
export function reviewHash(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 24);
}

/** One durable owner for intake, claims, frozen generation and delivery receipts.
 * SQLite transactions never span a model/network call. Terminal findings stay as
 * tombstones for the source retention window; restarting cannot resurrect them. */
export class ProactiveReviewStore {
  private readonly db: Database;
  constructor(path = ":memory:") {
    this.db = openSqlite(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proactive_findings (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, source_key TEXT NOT NULL,
        origin_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, proposal TEXT NOT NULL,
        state TEXT NOT NULL, batch_id TEXT, available_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        reason TEXT, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS proactive_findings_pending ON proactive_findings(actor_id,state,available_at);
      CREATE TABLE IF NOT EXISTS proactive_batches (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, revision TEXT NOT NULL,
        state TEXT NOT NULL, lease_until INTEGER NOT NULL, proposal TEXT, error TEXT, created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS proactive_actor_claim ON proactive_batches(actor_id) WHERE state='reviewing';
      CREATE TABLE IF NOT EXISTS proactive_barriers (
        op_id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, terms TEXT NOT NULL, cutoff INTEGER NOT NULL
      );
    `);
  }
  close(): void { this.db.close(); }
  revision(actorId: string): string {
    return reviewHash(this.db.prepare("SELECT op_id FROM proactive_barriers WHERE actor_id=? ORDER BY op_id").all(actorId));
  }
  blocked(actorId: string, p: ProactiveProposal): boolean {
    const text = JSON.stringify([p.title, p.summary, p.subject, p.sourceRefs, p.evidence, p.detail]).toLowerCase();
    return this.blockedText(actorId, text, p.originAt ?? p.createdAt);
  }
  /** Applies immediately, even while authoritative memory deletion is still queued. */
  blockedText(actorId: string, text: string, originAt: number): boolean {
    const rows = this.db.prepare("SELECT terms,cutoff FROM proactive_barriers WHERE actor_id=?").all(actorId) as Array<{ terms: string; cutoff: number }>;
    return rows.some((r) => {
      const terms = JSON.parse(r.terms) as string[];
      return terms.length ? terms.some((term) => text.toLowerCase().includes(term.toLowerCase())) : originAt <= r.cutoff;
    });
  }
  /** Synchronous lifecycle barrier; cancels in-flight batches before asynchronous memory deletion. */
  invalidate(actorId: string, opId: string, terms: string[], now: number): void {
    this.db.transaction(() => {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO proactive_barriers VALUES (?,?,?,?)")
        .run(opId, actorId, JSON.stringify(terms.filter(Boolean)), now);
      if (!inserted.changes) return;
      // Conservatively retire the actor's pending snapshots. They may contain a
      // forgotten memory even if that memory was not named in the source title.
      this.db.prepare("UPDATE proactive_findings SET state='invalidated',reason='memory_lifecycle',updated_at=? WHERE actor_id=? AND state IN ('pending','claimed','selected')").run(now, actorId);
      this.db.prepare("UPDATE proactive_batches SET state='invalidated',error='memory_lifecycle' WHERE actor_id=? AND state IN ('reviewing','ready','handed_off')").run(actorId);
    })();
  }
  intake(p: ProactiveProposal, now: number): string | undefined {
    const at = p.originAt ?? p.createdAt;
    if (!Number.isFinite(at) || at > now + 60_000 || !p.summary.trim()) return undefined;
    const expiresAt = Math.min(p.expiresAt ?? Infinity, at + 6 * 3600_000);
    const sourceKey = p.sourceKey ?? `${p.source}:${p.dedupKey}`;
    const id = `f_${reviewHash([p.actorId, sourceKey, p.sourceVersion ?? p.summary.trim()])}`;
    if (this.blocked(p.actorId, p)) return undefined;
    this.db.transaction(() => {
      // A replay of an already handled/superseded version is not an update.
      if (this.db.prepare("SELECT 1 FROM proactive_findings WHERE id=?").get(id)) return;
      const previous = this.db.prepare("SELECT proposal FROM proactive_findings WHERE actor_id=? AND source_key=? ORDER BY updated_at DESC LIMIT 1").get(p.actorId, sourceKey) as { proposal: string } | undefined;
      const priorVersion = previous ? (JSON.parse(previous.proposal) as ProactiveProposal).sourceVersion : undefined;
      const versionOrder = (v: string | number | undefined): number => typeof v === "number" ? v : typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : NaN;
      if (versionOrder(p.sourceVersion) < versionOrder(priorVersion)) return;
      // New evidence version supersedes an older snapshot, including an in-flight review.
      this.db.prepare("UPDATE proactive_batches SET state='invalidated',error='source_updated' WHERE id IN (SELECT batch_id FROM proactive_findings WHERE actor_id=? AND source_key=? AND id<>? AND state IN ('claimed','selected')) AND state IN ('reviewing','ready','handed_off')").run(p.actorId, sourceKey, id);
      this.db.prepare("UPDATE proactive_findings SET state='superseded',updated_at=? WHERE actor_id=? AND source_key=? AND id<>? AND state IN ('pending','claimed','selected')").run(now, p.actorId, sourceKey, id);
      this.db.prepare("INSERT OR IGNORE INTO proactive_findings (id,actor_id,source_key,origin_at,expires_at,proposal,state,available_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, p.actorId, sourceKey, at, expiresAt, JSON.stringify(p), expiresAt > now ? "pending" : "expired", Math.max(at, p.deliverAfter ?? 0), now);
    })();
    return id;
  }
  pending(now: number): ReviewFinding[] {
    this.recover(now);
    return (this.db.prepare("SELECT * FROM proactive_findings WHERE state='pending' AND available_at<=? ORDER BY origin_at,id").all(now) as FindingRow[]).map(finding);
  }
  discard(id: string, reason: string, now: number): void {
    this.db.prepare("UPDATE proactive_findings SET state='drop',reason=?,updated_at=? WHERE id=? AND state='pending'").run(reason, now, id);
  }
  private recover(now: number): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE proactive_findings SET state='pending',batch_id=NULL,available_at=?,updated_at=? WHERE state='claimed' AND batch_id IN (SELECT id FROM proactive_batches WHERE state='reviewing' AND lease_until<=?)").run(now + 60_000, now, now);
      this.db.prepare("UPDATE proactive_batches SET state='failed',error='lease_expired' WHERE state='reviewing' AND lease_until<=?").run(now);
      this.db.prepare("UPDATE proactive_findings SET state='pending',batch_id=NULL,available_at=?,updated_at=? WHERE state IN ('claimed','selected') AND batch_id IN (SELECT id FROM proactive_batches WHERE state='invalidated')").run(now + 60_000, now);
      this.db.prepare("UPDATE proactive_findings SET state='expired',updated_at=? WHERE state IN ('pending','claimed','selected') AND expires_at<=?").run(now, now);
      // Bounded sensitive working set, preserving dedup longer than source replay (3 days).
      this.db.prepare("DELETE FROM proactive_findings WHERE expires_at<? AND state NOT IN ('pending','claimed','selected')").run(now - 7 * 86400_000);
      this.db.prepare("DELETE FROM proactive_batches WHERE created_at<? AND state NOT IN ('reviewing','ready','handed_off')").run(now - 14 * 86400_000);
    })();
  }
  claim(actorId: string, ids: string[], revision: string, now: number): ReviewBatch | undefined {
    return this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM proactive_batches WHERE actor_id=? AND state IN ('reviewing','ready','handed_off')").get(actorId)) return undefined;
      const available = this.pending(now).filter((f) => f.actorId === actorId && ids.includes(f.id));
      if (!available.length) return undefined;
      const id = `b_${randomUUID()}`;
      this.db.prepare("INSERT INTO proactive_batches VALUES (?,?,?,'reviewing',?,NULL,NULL,?)").run(id, actorId, revision, now + 90_000, now);
      for (const f of available) this.db.prepare("UPDATE proactive_findings SET state='claimed',batch_id=?,attempts=attempts+1,updated_at=? WHERE id=?").run(id, now, f.id);
      return { id, actorId, revision, findings: available };
    })();
  }
  valid(batchId: string, now: number): boolean {
    const batch = this.db.prepare("SELECT state FROM proactive_batches WHERE id=?").get(batchId) as { state: string } | undefined;
    if (!batch || !["reviewing", "ready", "handed_off"].includes(batch.state)) return false;
    return !this.db.prepare("SELECT 1 FROM proactive_findings WHERE batch_id=? AND state IN ('claimed','selected') AND expires_at<=?").get(batchId, now);
  }
  finish(batch: ReviewBatch, dispositions: Record<string, FindingDisposition>, proposal: ProactiveProposal | undefined, now: number): boolean {
    return this.db.transaction(() => {
      if (!this.valid(batch.id, now)) return false;
      for (const f of batch.findings) {
        const d = dispositions[f.id]!;
        this.db.prepare("UPDATE proactive_findings SET state=CASE WHEN ?='defer' THEN CASE WHEN attempts>=3 THEN 'silent' ELSE 'pending' END ELSE ? END,reason=?,available_at=?,updated_at=? WHERE id=? AND state='claimed'")
          .run(d, d, d, now + 10 * 60_000, now, f.id);
      }
      this.db.prepare("UPDATE proactive_batches SET state=?,proposal=? WHERE id=?")
        .run(proposal ? "ready" : "silent", proposal ? JSON.stringify(proposal) : null, batch.id);
      return true;
    })();
  }
  fail(batch: ReviewBatch, error: string, now: number): void {
    // 模型/端点配置错误不能被当成业务 silent/drop：那会把真实事实永久吞掉，
    // 也会让后台看起来像「Agent 判断不值得说」。先隔离批次和 finding，待模型
    // 修好后再人工/运维重试；网络超时、上下文变化仍按有限次数自动重试。
    const quarantine = isModelConfigurationFailure(error);
    this.db.transaction(() => {
      this.db.prepare("UPDATE proactive_batches SET state=?,error=? WHERE id=? AND state='reviewing'")
        .run(quarantine ? "quarantined" : "failed", error.slice(0, 500), batch.id);
      this.db.prepare("UPDATE proactive_findings SET state=CASE WHEN ? THEN 'quarantined' WHEN attempts>=3 THEN 'drop' ELSE 'pending' END,batch_id=NULL,reason=?,available_at=?,updated_at=? WHERE batch_id=? AND state='claimed'")
        .run(quarantine ? 1 : 0, error.slice(0, 200), now + 60_000, now, batch.id);
    })();
  }
  messages(): ReviewMessage[] {
    return (this.db.prepare("SELECT id,actor_id,proposal,state,revision FROM proactive_batches WHERE state IN ('ready','handed_off') AND proposal IS NOT NULL ORDER BY created_at").all() as Array<{ id: string; actor_id: string; proposal: string; state: string; revision: string }>).map((r) => ({ batchId: r.id, actorId: r.actor_id, proposal: JSON.parse(r.proposal) as ProactiveProposal, state: r.state, revision: r.revision }));
  }
  selected(batchId: string): ReviewFinding[] {
    return (this.db.prepare("SELECT * FROM proactive_findings WHERE batch_id=? AND state='selected'").all(batchId) as FindingRow[]).map(finding);
  }
  receipt(batchId: string, state: "handed_off" | "delivered" | "dropped"): void {
    this.db.transaction(() => {
      const result = this.db.prepare("UPDATE proactive_batches SET state=? WHERE id=? AND state IN ('ready','handed_off')").run(state, batchId);
      if (result.changes && state !== "handed_off") this.db.prepare("UPDATE proactive_findings SET state=? WHERE batch_id=? AND state='selected'").run(state === "delivered" ? "reported" : "drop", batchId);
    })();
  }
  inspect(): { findings: unknown[]; batches: unknown[] } {
    return { findings: this.db.prepare("SELECT id,actor_id,source_key,origin_at,expires_at,state,batch_id,reason,attempts FROM proactive_findings ORDER BY origin_at DESC LIMIT 200").all(),
      batches: this.db.prepare("SELECT id,actor_id,state,revision,error,json_extract(proposal,'$.usedFindingIds') AS used_finding_ids,json_extract(proposal,'$.usedMemoryIds') AS used_memory_ids FROM proactive_batches ORDER BY created_at DESC LIMIT 100").all() };
  }
}

function isModelConfigurationFailure(error: string): boolean {
  return /proactive_review_model_unavailable|unknown model|invalid model|model.{0,40}(not supported|不可用|不存在)|\bHTTP\s*400\b|status\s*code\s*400|provider.{0,30}(mismatch|不匹配|unavailable)/i.test(error);
}
