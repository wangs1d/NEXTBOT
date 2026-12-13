/**
 * 快递追踪存储（2026-12-13）：**每个用户一个文件**。
 *
 * 路径：`<dataPath>/parcel-tracking/<sanitizeActorKey(actorId)>.json`
 *
 * 账号隔离（硬性原则）：
 *   - 文件名走 `sanitizeActorKey`，与项目里其它按用户的存储同一套规则；
 *   - 文件内容里冗余 `actorId`，**读路径一律先核对**——文件名被手工改过、被拷错
 *     目录时，内容属于别人就整份不认（返回空态），绝不让 A 的数据出现在 B 名下；
 *   - `save` 时 actorId 不一致直接拒绝；
 *   - 无身份（`isEphemeralActorId`）的写入一律拒绝，不落共享桶。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sanitizeActorKey } from "../../agentic-memory/actor-key.js";
import { isEphemeralActorId } from "../../agent/actor-id.js";
import type { ParcelTrackingState } from "./parcel-record.js";

/** 目录名（data/parcel-tracking/） */
export const PARCEL_TRACKING_DIR = "parcel-tracking";

function emptyState(actorId: string): ParcelTrackingState {
  return { version: 1, actorId, settings: {}, records: [] };
}

export type ParcelTrackingStoreOptions = {
  /** 数据根目录（通常 getDataDir()） */
  dataPath: string;
  /** 测试注入时钟 */
  now?: () => number;
  /** 每用户最多盯多少个单号（默认 50；超出时最旧的终态记录先淘汰） */
  maxRecordsPerActor?: number;
};

const DEFAULT_MAX_RECORDS = 50;

export class ParcelTrackingStore {
  private readonly dir: string;
  private readonly nowFn: () => number;
  private readonly maxRecords: number;
  /** actorId → 状态（内存缓存，避免每次读写都解析 JSON） */
  private readonly cache = new Map<string, ParcelTrackingState>();

  constructor(opts: ParcelTrackingStoreOptions) {
    this.dir = join(opts.dataPath, PARCEL_TRACKING_DIR);
    this.nowFn = opts.now ?? Date.now;
    this.maxRecords = opts.maxRecordsPerActor ?? DEFAULT_MAX_RECORDS;
  }

  /** 数据目录（诊断 / 测试用） */
  get directory(): string {
    return this.dir;
  }

  /** 该用户一个单号对应的文件名（测试与诊断用） */
  fileNameFor(actorId: string): string {
    return `${sanitizeActorKey(actorId)}.json`;
  }

  /**
   * 读一个用户的状态。归属不符（文件内容里的 actorId 不是本人）→ 返回空态。
   * 不抛错：读盘失败按空态处理，启动链路不能因为一个坏文件断掉。
   */
  load(actorId: string): ParcelTrackingState {
    const key = String(actorId ?? "").trim();
    if (!key) return emptyState("");
    const cached = this.cache.get(key);
    if (cached) return cached;
    const path = join(this.dir, this.fileNameFor(key));
    let state = emptyState(key);
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as ParcelTrackingState;
      if (
        raw &&
        raw.version === 1 &&
        raw.actorId === key &&
        Array.isArray(raw.records)
      ) {
        state = {
          version: 1,
          actorId: key,
          settings: raw.settings && typeof raw.settings === "object" ? raw.settings : {},
          records: raw.records
            .filter((r) => r && r.actorId === key && typeof r.trackingNo === "string" && r.trackingNo)
            .map((r) => ({ ...r })),
        };
      } else if (raw && raw.actorId !== key) {
        // 文件名被改过 / 拷错目录：内容属于别人，整份不认
        console.log(
          `[ParcelTracking] 存储归属不符（忽略该文件）file=${this.fileNameFor(key)} owner=${String(raw.actorId)}`,
        );
      }
    } catch {
      /* 文件不存在 / 坏 JSON：空态 */
    }
    this.cache.set(key, state);
    return state;
  }

  /**
   * 写一个用户的状态。归属不符 / 无身份 → false（不落盘）。
   * 超过每用户上限时淘汰「已经结束的、最久没更新的」记录。
   */
  save(state: ParcelTrackingState): boolean {
    const actorId = String(state?.actorId ?? "").trim();
    if (!actorId || isEphemeralActorId(actorId)) return false;
    if (state.version !== 1) return false;
    const records = state.records.filter((r) => r.actorId === actorId);
    if (records.length > this.maxRecords) {
      const finished = (r: (typeof records)[number]) => r.pickedUpAt || r.status === "delivered" || r.status === "returned";
      const sorted = [...records].sort((a, b) => {
        const fa = finished(a) ? 0 : 1;
        const fb = finished(b) ? 0 : 1;
        if (fa !== fb) return fa - fb; // 已结束的排前面（先淘汰）
        return a.updatedAt - b.updatedAt;
      });
      const drop = new Set(sorted.slice(0, records.length - this.maxRecords).map((r) => r.trackingNo));
      state = { ...state, records: records.filter((r) => !drop.has(r.trackingNo)) };
    } else if (records.length !== state.records.length) {
      state = { ...state, records };
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      // 原子性由「先写临时文件再 rename」保证（与项目其它状态文件一致的最小实现）
      const path = join(this.dir, this.fileNameFor(actorId));
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      renameSyncRetry(tmp, path);
      this.cache.set(actorId, state);
      return true;
    } catch (err) {
      console.log(`[ParcelTracking] 写盘失败 actor=${actorId}: ${err}`);
      return false;
    }
  }

  /**
   * 有追踪数据的账号（扫描器枚举用）。
   *
   * 只按**文件名**枚举，逐个 `load` 时仍会核对内容归属——文件名被改成别人名字的
   * 文件读出来是空态，不会被当成那个人的数据。
   */
  actorIds(): string[] {
    let files: string[] = [];
    try {
      files = readdirSync(this.dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const file of files) {
      try {
        const raw = JSON.parse(readFileSync(join(this.dir, file), "utf8")) as Partial<ParcelTrackingState>;
        const actorId = String(raw?.actorId ?? "").trim();
        if (!actorId || sanitizeActorKey(actorId) !== file.replace(/\.json$/, "")) continue;
        if (Array.isArray(raw.records) && raw.records.length > 0) out.push(actorId);
      } catch {
        /* 坏文件跳过 */
      }
    }
    return out;
  }

  /** 丢弃内存缓存（测试切换时钟/手工改文件后调用） */
  invalidate(actorId?: string): void {
    if (actorId) this.cache.delete(actorId);
    else this.cache.clear();
  }

  /** 测试/诊断：当前时钟 */
  now(): number {
    return this.nowFn();
  }
}

/** Windows 上 rename 偶发 EPERM（杀软/索引占用）：短暂重试几次 */
function renameSyncRetry(from: string, to: string): void {
  const delays = [0, 10, 25, 50, 100];
  for (let i = 0; i < delays.length; i += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY") || i === delays.length - 1) throw err;
      // 同步自旋：只是几毫秒的占用窗口，不值得把整个写路径改成异步
      const end = Date.now() + delays[i]!;
      while (Date.now() < end) {
        /* busy wait */
      }
    }
  }
}
