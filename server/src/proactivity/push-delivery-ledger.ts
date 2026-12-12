/**
 * 系统推送幂等账本（统一汇聚点，2026-12-10）。
 *
 * 根因（生产实证）：手机系统推送的所有出口——离线必达、灰区补推、到点提醒直投、
 * 分级触达、离线事件镜像——最终都汇聚到 MobilePushService.push()，但那一层
 * 零去重。去重散落在各链路自己实现、口径不一；到点提醒的 deliveryId 还每次
 * 随机生成，通知 id 跟着变，于是同一件事触发两次就是两条一模一样的系统弹窗。
 *
 * 本模块是推送「已推过」的唯一事实源：
 *   - 身份 = stableKey ?? deliveryId。stableKey 由调用方给语义身份（提案 dedupKey /
 *     提醒 reminderStableMessageId / 事件稳定键），同一件事跨重试、跨链路恒定。
 *   - 只在 provider **受理成功**后记账：失败不记，保留既有退避重试语义。
 *   - 已被判重时 push() 直接短路，不再打厂商通道——这才是「不再推第二次」。
 *
 * 与 reminder-delivery-ledger 的区别：那个记「触达事实」给 Agent 读（防止重提），
 * 是本账本的下游语义；本账本管的是厂商通道「别再调用」，两者不重复。
 */
import { readJson, writeJson } from "../kernel/json-store.js";

export interface PushDeliveryLedgerDeps {
  statePath?: string;
  ttlMs?: number;
  now?: () => number;
}

type Persisted = {
  version: number;
  savedAt: string;
  /** key → 首次受理成功时刻（ms） */
  entries: Record<string, number>;
};

/** 默认保留 7 天：足以覆盖任何重试/重连补投窗口，又不会永久累积。 */
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60_000;

export class PushDeliveryLedger {
  private readonly entries = new Map<string, number>();
  private readonly deps: PushDeliveryLedgerDeps;
  private loaded = false;

  constructor(deps: PushDeliveryLedgerDeps = {}) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const path = this.deps.statePath;
    if (!path) return;
    const raw = readJson<Persisted>(path, { version: 1, savedAt: "", entries: {} });
    for (const [key, at] of Object.entries(raw.entries ?? {})) {
      if (typeof key === "string" && typeof at === "number" && Number.isFinite(at)) {
        this.entries.set(key, at);
      }
    }
    this.prune();
  }

  /** 该语义键是否已成功推送过（读前先过 TTL）。 */
  wasPushed(key: string | undefined): boolean {
    if (!key) return false;
    this.ensureLoaded();
    const at = this.entries.get(key);
    if (at === undefined) return false;
    if (this.now() - at > this.ttl()) {
      this.entries.delete(key);
      this.persist();
      return false;
    }
    return true;
  }

  /** provider 受理成功后记账。重复记同一键不改变首次时刻。 */
  markPushed(key: string | undefined): void {
    if (!key) return;
    this.ensureLoaded();
    if (!this.entries.has(key)) {
      this.entries.set(key, this.now());
      this.persist();
    }
  }

  private ttl(): number {
    return this.deps.ttlMs ?? DEFAULT_TTL_MS;
  }

  private prune(): void {
    const now = this.now();
    const ttl = this.ttl();
    let dirty = false;
    for (const [key, at] of this.entries) {
      if (now - at > ttl) {
        this.entries.delete(key);
        dirty = true;
      }
    }
    if (dirty) this.persist();
  }

  private persist(): void {
    const path = this.deps.statePath;
    if (!path) return;
    const out: Persisted = {
      version: 1,
      savedAt: new Date(this.now()).toISOString(),
      entries: Object.fromEntries(this.entries),
    };
    writeJson(path, out);
  }

  /** 当前在账条目数（诊断用）。 */
  size(): number {
    this.ensureLoaded();
    return this.entries.size;
  }
}

/**
 * 推送身份键的唯一口径（2026-12-12 账号隔离根修）。
 *
 * 为什么必须在最底层统一：stableKey / deliveryId 是**跨账号共享**的语义键
 * （evening-digest-2026-12-12、board-<hash> 等），此前幂等账本、系统通知 id
 * 都只按语义键算——多账号同晚触发时先推的账号写账本，后一个账号被判 dedup
 * 静默吞掉；同一台手机换号后通知还会互相覆盖。账号维度只能在这一层加，
 * 上层任何一处漏拼都会退回共享口径。
 */
export function actorScopedPushKey(actorId: string, key: string): string {
  return `${(actorId ?? "").trim()}\u0000${key}`;
}

/** 幂等身份：账号 + （语义键优先，回落 deliveryId）。 */
export function pushDedupeKey(
  actorId: string,
  input: { stableKey?: string; deliveryId: string },
): string {
  return actorScopedPushKey(actorId, input.stableKey?.trim() || input.deliveryId);
}
