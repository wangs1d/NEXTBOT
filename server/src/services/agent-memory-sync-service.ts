import { getDataDir } from "../config/data-dir.js";
import { readFile } from "node:fs/promises";
import { writeJsonAtomic } from "../storage/atomic-json.js";
import { join } from "node:path";

import { assertMemoryWriter } from "../memory/memory-authority.js";
import { AGENT_NAME_KV_KEY } from "./agent-identity.js";

type SessionMemory = {
  revision: number;
  entries: Record<string, unknown>;
};

type PersistedShape = {
  sessions: Record<string, SessionMemory>;
};

export type MemoryPatchResult =
  | { ok: true; revision: number }
  | { ok: false; reason: string; currentRevision: number };

type MemoryPatchOp = { key: string; op: "put" | "delete"; value?: unknown };


export class AgentMemorySyncService {
  private readonly filePath: string;
  private data: PersistedShape = { sessions: {} };
  private persistChain: Promise<void> = Promise.resolve();
  private readonly writeQueues = new Map<string, Promise<unknown>>();
  /** 磁盘快照只加载一次：重复 load 会覆盖内存态，导致已入队未落盘的写入被旧快照冲掉 */
  private loadPromise: Promise<void> | null = null;

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? process.env.AGENT_MEMORY_SYNC_FILE ?? join(getDataDir(), "agent-memory-sync.json");
  }

  load(): Promise<void> {
    this.loadPromise ??= (async () => {
      try {
        const raw = await readFile(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as PersistedShape;
        if (parsed?.sessions && typeof parsed.sessions === "object") {
          this.data = parsed;
          this.retireLegacySlots();
        }
      } catch (e: unknown) {
        const code = e && typeof e === "object" && "code" in e ? String((e as NodeJS.ErrnoException).code) : "";
        if (code !== "ENOENT") throw e;
      }
    })();
    return this.loadPromise;
  }

  /**
   * 退役 KV 槽位物理清理。
   *
   * memory_facts / memory_preferences / memory_open_loops / memory_commitments 早已停写；
   * memory_summary / memory_summary_forgotten / session_recap 也已下线（2026-11-30 读路径下线，
   * 2026-12-27 彻底退役），当前状态由 ContextCompiler 从权威库重建。
   * 启动时把这些历史残留键从磁盘删掉，避免旧副本被后续路径重新读回。
   */
  private retireLegacySlots(): void {
    const retired = [
      "memory_facts",
      "memory_preferences",
      "memory_open_loops",
      "memory_commitments",
      "memory_summary",
      "memory_summary_forgotten",
      "session_recap",
    ] as const;
    let sessions = 0;
    let removed = 0;
    for (const session of Object.values(this.data.sessions)) {
      const entries = session?.entries;
      if (!entries) continue;
      let dirty = false;
      for (const key of retired) {
        if (key in entries) {
          delete entries[key];
          removed += 1;
          dirty = true;
        }
      }
      if (dirty) {
        session.revision += 1;
        sessions += 1;
      }
    }
    if (removed > 0) {
      console.warn(
        `[agent-memory-sync] 退役槽位清理：删除 ${removed} 个残留键（${sessions} 个会话）` +
          `——事实/在办/摘要分别由 memory-primary、commitments 与读侧编译器承载`,
      );
      this.schedulePersist();
    }
  }

  /**
   * 等待所有挂起的写入落盘（脚本 / 测试 / 关停用）。
   * setEntry / appendXxx 系列是 fire-and-forget 入队，外部脚本读盘前须先 flush。
   */
  async flush(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await Promise.all([...this.writeQueues.values()]);
      await this.persistChain;
      if (this.writeQueues.size === 0) return;
    }
  }

  private schedulePersist(): void {
    this.persistChain = this.persistChain.then(() => this.flushToDisk());
  }

  private async flushToDisk(): Promise<void> {
    await writeJsonAtomic(this.filePath, this.data);
  }

  getSnapshot(sessionId: string, keys?: string[]): { revision: number; entries: Record<string, unknown> } {
    const session = this.data.sessions[sessionId] ?? { revision: 0, entries: {} };
    if (!keys?.length) {
      return { revision: session.revision, entries: { ...session.entries } };
    }

    const entries: Record<string, unknown> = {};
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(session.entries, key)) {
        entries[key] = session.entries[key];
      }
    }
    return { revision: session.revision, entries };
  }

  listSessionIds(): string[] {
    return Object.keys(this.data.sessions);
  }

  /**
   * 清空指定 actor（sessionId/actorId）的全部结构化记忆条目并落盘。
   * 供“删除全部聊天记录 / 清空 Agent 记忆”类功能使用。
   */
  clearActor(actorId: string): boolean {
    if (!this.data.sessions[actorId]) {
      return false;
    }
    delete this.data.sessions[actorId];
    // 丢弃该 actor 的排队写入，避免清空后又被旧动作回写。
    this.writeQueues.delete(actorId);
    this.schedulePersist();
    console.log(`[AgentMemorySync] clearActor 完成 (actorId=${actorId})`);
    return true;
  }

  private enqueueActorWrite<T>(actorId: string, fn: () => T | Promise<T>): Promise<T> {
    const prev = this.writeQueues.get(actorId) ?? Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    this.writeQueues.set(actorId, next);
    next.finally(() => {
      if (this.writeQueues.get(actorId) === next) {
        this.writeQueues.delete(actorId);
      }
    });
    return next;
  }

  private applyPatchUnsafe(
    sessionId: string,
    basisRevision: number,
    patches: MemoryPatchOp[],
  ): MemoryPatchResult {
    const current = this.data.sessions[sessionId] ?? { revision: 0, entries: {} };
    if (current.revision !== basisRevision) {
      return { ok: false, reason: "REVISION_MISMATCH", currentRevision: current.revision };
    }

    const nextEntries = { ...current.entries };
    for (const patch of patches) {
      if (patch.op === "delete") {
        delete nextEntries[patch.key];
      } else {
        nextEntries[patch.key] = patch.value;
      }
    }

    const next: SessionMemory = { revision: current.revision + 1, entries: nextEntries };
    this.data.sessions[sessionId] = next;
    this.schedulePersist();
    return { ok: true, revision: next.revision };
  }

  applyPatch(sessionId: string, basisRevision: number, patches: MemoryPatchOp[]): Promise<MemoryPatchResult> {
    return this.enqueueActorWrite(sessionId, () => this.applyPatchUnsafe(sessionId, basisRevision, patches));
  }

  /**
   * 写入单个 KV 条目（乐观并发重试，最多 12 次）。
   * 供 MemoryCortex 的 personality 域等结构化特质持久化使用。
   */
  setEntry(actorId: string, key: string, value: unknown): void {
    void this.enqueueActorWrite(actorId, () => {
      for (let i = 0; i < 12; i++) {
        const { revision } = this.getSnapshot(actorId, [key]);
        const result = this.applyPatchUnsafe(actorId, revision, [{ key, op: "put", value }]);
        if (result.ok) return true;
      }
      return false;
    });
  }

  /**
   * 写入单个 KV 条目并等待落盘队列完成（返回是否写入成功）。
   * 与 setEntry 同款乐观并发重试，但返回 Promise——改名这类「要么全写、
   * 要么全失败」的原子操作必须用它：setEntry 是 fire-and-forget，进程退出
   * 前可能还没落盘，会留下「账号/界面有名字、prompt 里却没名字」的半截态。
   */
  async setEntryAndWait(actorId: string, key: string, value: unknown): Promise<boolean> {
    // Agent 自我身份（KV agent.name）有自己的权威契约条目——改名是「要么全写、
    // 要么全失败」的原子操作，第二个写者会让 prompt 里的名字与账号名打架。
    if (key === AGENT_NAME_KV_KEY) {
      assertMemoryWriter("agent_name", "AgentIdentityTools");
    }
    const ok = await this.enqueueActorWrite(actorId, () => {
      for (let i = 0; i < 12; i++) {
        const { revision } = this.getSnapshot(actorId, [key]);
        const result = this.applyPatchUnsafe(actorId, revision, [{ key, op: "put", value }]);
        if (result.ok) return true;
      }
      return false;
    });
    if (ok) await this.persistChain;
    return ok;
  }

  /**
   * 幂等种子：仅当目标 KV 键尚不存在时写入（返回 true），否则跳过（返回 false）。
   * 供身份/记忆 Markdown 文档加载使用——绝不覆盖运行时学习到的人格/画像/事实，
   * 只在下层为空时把文档作为默认基底填入。
   */
  seedIfAbsent(actorId: string, key: string, value: unknown): Promise<boolean> {
    return this.enqueueActorWrite(actorId, () => {
      for (let i = 0; i < 12; i++) {
        const { revision, entries } = this.getSnapshot(actorId, [key]);
        if (Object.prototype.hasOwnProperty.call(entries, key)) return false;
        const result = this.applyPatchUnsafe(actorId, revision, [{ key, op: "put", value }]);
        if (result.ok) return true;
      }
      return false;
    });
  }


}