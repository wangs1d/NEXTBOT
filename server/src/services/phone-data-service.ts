import { createHash } from "node:crypto";
import { isEphemeralActorId } from "../agent/actor-id.js";
import type { SourceStore } from "../proactivity/source-store.js";
import type { Signal } from "../proactivity/sensors/types.js";
import type { PhoneBridgeCoordinator, PhoneBridgeResult } from "./phone-bridge-coordinator.js";

export type PhoneDataKind = "sms" | "call_log";
const PAGE_SIZE = 200;
const MAX_SYNC_PAGES = 100;
const DAY_MS = 86_400_000;

export function phoneDataItems(kind: PhoneDataKind, result: Record<string, unknown>): Record<string, unknown>[] {
  const raw = result.items ?? (kind === "sms" ? result.messages ?? result.sms : result.calls);
  return Array.isArray(raw)
    ? raw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
    : [];
}

/** Native dateMs/durationSec and legacy aliases converge before persistence. */
export function normalizePhoneRecord(kind: PhoneDataKind, actorId: string, item: Record<string, unknown>): Signal | null {
  const rawDate = item.dateMs ?? item.date ?? item.ts ?? item.timestamp;
  const at = typeof rawDate === "string" && !Number.isFinite(Number(rawDate)) ? Date.parse(rawDate) : Number(rawDate);
  if (!Number.isFinite(at) || at <= 0) return null;
  const number = String(item.number ?? item.address ?? item.phone ?? "").trim();
  if (!number) return null;
  const body = String(item.body ?? item.text ?? "");
  const type = String(item.type ?? item.callType ?? item.direction ?? "");
  const name = String(item.name ?? "");
  const durationSec = Math.max(0, Number(item.durationSec ?? item.duration) || 0);
  const payload: Record<string, unknown> = kind === "sms"
    ? { recordType: "record", id: item.id, address: number, body, text: body, dateMs: at, direction: type, syncedAt: Date.now() }
    : { recordType: "record", id: item.id, number, name, type, durationSec, dateMs: at, date: new Date(at).toISOString(), syncedAt: Date.now() };
  const identity = JSON.stringify([actorId, kind, item.id ?? "", number, type, at, kind === "sms" ? body : durationSec]);
  return {
    stream: kind, actorId, at, salience: "low",
    fingerprint: `${kind}:${createHash("sha256").update(identity).digest("hex")}`,
    delta: kind === "sms" ? `短信 ${number}: ${body}` : `通话 ${name} ${number} ${type} ${durationSec}s`,
    payload,
  };
}

/** 未接来电主动扫描窗口：只跟最近 24h，过期未接没有再提醒的价值 */
export const MISSED_CALL_SCAN_WINDOW_MS = 24 * 60 * 60_000;

/**
 * 从增量同步到的通话记录里挑出「值得进主动扫描」的未接来电。
 *
 * 规则（用户定稿）：
 *   - 首次/重新全量同步（incremental=false）只入库不扫描，避免补授权时
 *     被几个月前的历史未接电话刷屏；
 *   - 只有未接（Android MISSED_TYPE = "missed"/3）才进扫描，已接/呼出不扫；
 *   - 只跟最近 24h，离线多天回来后的陈年未接不再提醒。
 */
export function missedCallScanSignals(
  actorId: string,
  kind: PhoneDataKind,
  records: Signal[],
  meta: { incremental: boolean; now?: number; windowMs?: number },
): Array<Omit<Signal, "stream">> {
  if (kind !== "call_log" || !meta.incremental) return [];
  const cutoff = (meta.now ?? Date.now()) - (meta.windowMs ?? MISSED_CALL_SCAN_WINDOW_MS);
  const out: Array<Omit<Signal, "stream">> = [];
  for (const signal of records) {
    const payload = (signal.payload ?? {}) as Record<string, unknown>;
    if (payload.recordType !== "record") continue;
    if (!/^(missed|3)$/i.test(String(payload.type ?? ""))) continue;
    if (signal.at < cutoff) continue;
    const name = String(payload.name ?? "").trim();
    const number = String(payload.number ?? "").trim();
    const who = name && number ? `${name}（${number}）` : name || number || "未知号码";
    out.push({
      actorId,
      at: signal.at,
      fingerprint: signal.fingerprint,
      salience: "high",
      delta: `未接来电：${who}`,
      payload: { ...payload, caller: who },
    });
  }
  return out;
}

function permissionKey(kind: PhoneDataKind): string {
  return kind === "sms" ? "smsReadGranted" : "callLogReadGranted";
}

function isPermissionFailure(result: Record<string, unknown>): boolean {
  return /permission|denied|unauthoriz/i.test(String(result.error ?? ""));
}

/** One path for on-connect sync, scheduled sync and Agent reads. Never requests permissions. */
export class PhoneDataService {
  private readonly inFlight = new Map<string, Promise<PhoneBridgeResult>>();

  constructor(
    private readonly bridge: PhoneBridgeCoordinator,
    private readonly store: SourceStore,
    /**
     * 新同步到的记录回调（2026-12-03）：短信同步落库后，账单/快递识别链路要
     * 跟进落台账——否则「短信里的取件码」只进了检索流，动态页的快递卡看不到。
     * 只回调**本次新增**的记录；历史存量首次同步由调用方按时间窗自行截断。
     */
    private readonly deps: {
      /**
       * 本次新增记录回调。`incremental=false` 表示这是首次/重新全量同步（历史存量），
       * 下游据此区分「动态新增」与「首次回填」——未接来电只扫前者，授权时不会被
       * 几个月前的历史未接电话刷屏。
       */
      onNewRecords?: (
        actorId: string,
        kind: PhoneDataKind,
        records: Signal[],
        meta: { incremental: boolean },
      ) => void;
      /** 同步观测日志（成功拉取条数 / 失败原因）——排查手机端返回空或序列化失败用 */
      logger?: (level: "info" | "warn", message: string) => void;
    } = {},
  ) {}

  /**
   * 全量同步（授权/手机桥上线用）：短信与通话记录并行各同步一次。
   * 数据源变化 hook 请走 {@link syncKind}，只拉变化的那一路。
   */
  async syncActor(actorId: string): Promise<void> {
    await Promise.all((["sms", "call_log"] as const).map((kind) => this.syncKind(actorId, kind)));
  }

  /**
   * 单个数据源同步（统一 hook 入口）：phone.data.changed 的 kind 直接分发到这里。
   * 自动采集仍是 opt-in——未授权/无执行端时如实 no-op，不假装同步。
   */
  async syncKind(actorId: string, kind: PhoneDataKind): Promise<void> {
    if (isEphemeralActorId(actorId) || !this.store.enabled() || !this.bridge.hasExecutor(actorId)) return;
    // Automatic collection is opt-in; old clients still work via explicit Agent reads.
    const granted = this.bridge.getDeviceInfo(actorId)?.[permissionKey(kind)];
    if (granted === false) this.recordPermissionDenied(actorId, kind);
    if (granted !== true) return;
    const result = await this.refresh(actorId, kind);
    if (!result.ok && isPermissionFailure(result)) this.recordPermissionDenied(actorId, kind);
  }

  private cached(actorId: string, kind: PhoneDataKind): Signal[] {
    return this.store.queryStream(kind, { actorId, limit: Number.MAX_SAFE_INTEGER });
  }

  private recordPermissionDenied(actorId: string, kind: PhoneDataKind): void {
    const previous = this.cached(actorId, kind).find((s) => s.payload?.recordType === "permission" || s.payload?.recordType === "sync");
    const at = Math.max(Date.now(), (previous?.at ?? 0) + 1);
    this.store.feed({ stream: kind, actorId, at, salience: "low", fingerprint: `${kind}:permission:${actorId}:${at}`, payload: { recordType: "permission", granted: false } });
  }

  refresh(actorId: string, kind: PhoneDataKind): Promise<PhoneBridgeResult> {
    const key = `${actorId}:${kind}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const job = this.pull(actorId, kind).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  private async pull(actorId: string, kind: PhoneDataKind): Promise<PhoneBridgeResult> {
    if (isEphemeralActorId(actorId)) return { ok: false, error: "actorId is missing" };
    const existing = this.cached(actorId, kind);
    const previous = existing.find((s) => s.payload?.recordType === "sync");
    const fingerprints = new Set(previous?.payload?.persisted === false ? [] : existing.map((s) => s.fingerprint));
    const retentionDays = this.store.retentionDaysFor(kind);
    const retentionSince = retentionDays > 0 ? Date.now() - retentionDays * DAY_MS : 0;
    const coverageSinceMs = Number(previous?.payload?.coverageSinceMs ?? previous?.payload?.sinceMs ?? Infinity);
    const incremental = previous?.payload?.complete === true && previous.payload.persisted !== false && coverageSinceMs <= retentionSince;
    const sinceMs = incremental ? Math.max(retentionSince, previous.at - 60_000) : retentionSince;
    const startedAt = Date.now();
    const live: Signal[] = [];
    /** 本次真正新增的信号（账单/快递识别只吃新增，避免每次同步重复入账） */
    const added: Signal[] = [];
    let cursor: unknown;
    let complete = false;
    let persisted = this.store.enabled();
    for (let page = 0; page < MAX_SYNC_PAGES; page++) {
      if (!this.bridge.hasExecutor(actorId)) return { ok: false, error: "phone bridge offline" };
      if (this.bridge.getDeviceInfo(actorId)?.[permissionKey(kind)] === false) return { ok: false, error: `${kind}_permission_denied` };
      const result = await this.bridge.invoke(actorId, kind === "sms" ? "sms_list" : "call_log", { limit: PAGE_SIZE, sinceMs, ...(cursor ? { cursor } : {}) });
      if (!result.ok) {
        this.deps.logger?.("warn", `[phone-data] ${actorId} ${kind} 同步失败：${String(result.error ?? "unknown")}`);
        return result;
      }
      if (this.bridge.getDeviceInfo(actorId)?.[permissionKey(kind)] === false) return { ok: false, error: `${kind}_permission_denied` };
      const raw = phoneDataItems(kind, result);
      for (const item of raw) {
        const signal = normalizePhoneRecord(kind, actorId, item);
        if (!signal) continue;
        live.push(signal);
        if (!fingerprints.has(signal.fingerprint)) {
          persisted = this.store.feed(signal) && persisted;
          fingerprints.add(signal.fingerprint);
          added.push(signal);
        }
      }
      if (!result.nextCursor || JSON.stringify(result.nextCursor) === JSON.stringify(cursor)) {
        // Legacy clients return a bounded recent list and no pagination metadata.
        complete = result.hasMore === false;
        break;
      }
      cursor = result.nextCursor;
    }
    const lastMetadata = existing.find((s) => s.payload?.recordType === "permission" || s.payload?.recordType === "sync");
    const syncAt = Math.max(startedAt, (lastMetadata?.at ?? 0) + 1);
    // granted 必须反映设备实时上报状态，不能写死 true（2026-12-12 排查教训：
    // 手机上报 smsReadGranted=false 时心跳仍标 granted:true，误导排查整整一天）。
    // 只有设备明确上报 granted（true）才记 true；老客户端未上报（undefined）记 false
    // ——离线查询闸只认 recordType:"permission" 的显式拒绝记录，不受此影响。
    const deviceGranted = this.bridge.getDeviceInfo(actorId)?.[permissionKey(kind)] === true;
    const syncSignal: Signal = {
      stream: kind, actorId, at: syncAt, salience: "low",
      fingerprint: `${kind}:sync:${actorId}:${syncAt}`,
      payload: { recordType: "sync", complete, sinceMs, coverageSinceMs: incremental ? coverageSinceMs : retentionSince, granted: deviceGranted, persisted },
    };
    persisted = this.store.feed(syncSignal) && persisted;
    if (!persisted) syncSignal.payload!.persisted = false;
    // 观测：拉取 0 条且设备上报已授权，通常是系统层「授权但返回空」（如小米空白通行证 /
    // 仅在使用中允许）——单看 sync 心跳 complete:true 无法区分，必须有这行日志。
    this.deps.logger?.(
      "info",
      `[phone-data] ${actorId} ${kind} 同步完成：拉取 ${live.length} 条，新增 ${added.length} 条` +
        `（sinceMs=${sinceMs}，incremental=${incremental}，complete=${complete}，granted=${deviceGranted}）`,
    );
    if (added.length > 0 && this.deps.onNewRecords) {
      try {
        this.deps.onNewRecords(actorId, kind, added, { incremental });
      } catch {
        /* 下游识别失败不影响同步主链路 */
      }
    }
    return { ok: true, complete, syncedAt: syncAt, persisted, live };
  }

  async query(actorId: string, kind: PhoneDataKind, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (isEphemeralActorId(actorId)) return { ok: false, error: "actorId is missing" };
    const limit = Number(params.limit ?? 20);
    const parseTime = (raw: unknown): number | undefined => raw === undefined ? undefined
      : typeof raw === "number" ? raw : Date.parse(String(raw));
    const since = parseTime(params.since);
    const until = parseTime(params.until);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || (since !== undefined && !Number.isFinite(since)) || (until !== undefined && !Number.isFinite(until)) || (since !== undefined && until !== undefined && since > until)) {
      return { ok: false, error: "invalid_query", message: "limit 需为 1-200；since/until 需为合法时间且 since <= until" };
    }
    const knownGrant = this.bridge.getDeviceInfo(actorId)?.[permissionKey(kind)];
    // 拒绝闸语义（保持原行为）：取**最新一条**元数据（queryStream 按 at 降序），
    // 只有当它是一条显式拒绝记录（recordPermissionDenied 专属）时才拒绝。
    // 新的 sync 心跳会自然"洗掉"旧的拒绝（重新授权后恢复访问，见测试 9）；
    // sync 心跳自身的 granted 现在反映设备真实上报（老客户端 undefined → false），
    // 未知态不能当拒绝依据。
    const priorMeta = this.cached(actorId, kind).find((s) => s.payload?.recordType === "permission" || s.payload?.recordType === "sync");
    if (knownGrant === false || (!this.bridge.hasExecutor(actorId) && priorMeta?.payload?.recordType === "permission" && priorMeta?.payload?.granted === false)) {
      return { ok: false, error: `${kind}_permission_denied`, message: "请先在手机能力接入页授权；授权被撤销时不会继续读取历史缓存。" };
    }
    let refresh: PhoneBridgeResult = { ok: false, error: "phone bridge offline" };
    if (this.bridge.hasExecutor(actorId)) {
      try { refresh = await this.refresh(actorId, kind); }
      catch { refresh = { ok: false, error: "phone sync failed" }; }
      if (!refresh.ok && isPermissionFailure(refresh)) {
        this.recordPermissionDenied(actorId, kind);
        return refresh;
      }
    }
    const cached = this.cached(actorId, kind);
    const sync = cached.find((s) => s.payload?.recordType === "sync");
    // 同上：取最新一条元数据，只有显式拒绝记录才拒绝；新 sync 心跳洗掉旧拒绝。
    const lastMeta = cached.find((s) => s.payload?.recordType === "permission" || s.payload?.recordType === "sync");
    if (lastMeta?.payload?.recordType === "permission" && lastMeta?.payload?.granted === false) {
      return { ok: false, error: `${kind}_permission_denied` };
    }
    const live = Array.isArray(refresh.live) ? refresh.live as Signal[] : [];
    if (!refresh.ok && !sync && cached.length === 0) {
      return { ok: false, error: "phone_data_not_synced", cause: refresh.error, message: "后台尚无已同步记录，请在手机授权并上线后重试。" };
    }
    const records = new Map<string, Signal>();
    const query = String(params.query ?? "").trim().toLowerCase();
    for (const signal of [...cached, ...live]) {
      if (signal.payload?.recordType === "sync" || signal.payload?.recordType === "permission") continue;
      if ((since !== undefined && signal.at < since) || (until !== undefined && signal.at > until)) continue;
      if (query && !`${signal.delta ?? ""} ${JSON.stringify(signal.payload ?? {})}`.toLowerCase().includes(query)) continue;
      records.set(signal.fingerprint, signal);
    }
    const items = [...records.values()].sort((a, b) => b.at - a.at).slice(0, limit).map((s) => s.payload);
    const persisted = refresh.persisted ?? sync?.payload?.persisted ?? null;
    return {
      ok: true, items, [kind === "sms" ? "messages" : "calls"]: items, count: items.length,
      source: refresh.ok ? (persisted ? "phone_and_server" : "phone") : persisted === false ? "server_memory" : "server", stale: !refresh.ok,
      persisted,
      ...(persisted === false ? { storageWarning: "后台持久化不可用，当前数据可能只在内存中，重启后不能保证可查。" } : {}),
      syncedAt: refresh.syncedAt ?? sync?.at ?? null,
      complete: refresh.complete ?? sync?.payload?.complete ?? false,
      retentionDays: this.store.retentionDaysFor(kind),
      ...(!refresh.ok ? { refreshError: refresh.error } : {}),
    };
  }
}
