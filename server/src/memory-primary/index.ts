/**
 * 独立记忆主库单例与装配入口。
 *
 * 数据库文件：AGENT_MEMORY_PRIMARY_DB（缺省 data/agentic_memory/memory-primary.db）。
 * 开关：AGENT_MEMORY_PRIMARY_ENABLED=0 可关闭主库（回滚用；默认开启）。
 */

import { join } from "node:path";

import { getAgenticMemoryDir } from "../agentic-memory/env.js";
import { MemoryPrimaryService, type EmbedFn } from "./service.js";
import { MemoryPrimaryStore } from "./store.js";

export * from "./types.js";
export * from "./service.js";
export { MemoryPrimaryStore, encodeVector, decodeVector } from "./store.js";
export * from "./manual-sync.js";
export * from "./profile-slots.js";
export * from "./profile-view.js";
export * from "./recall-kernel.js";
export * from "./write-gateway.js";

export function resolvePrimaryMemoryDbPath(): string {
  return process.env.AGENT_MEMORY_PRIMARY_DB?.trim() || join(getAgenticMemoryDir(), "memory-primary.db");
}

export function isMemoryPrimaryEnabled(): boolean {
  return process.env.AGENT_MEMORY_PRIMARY_ENABLED?.trim() !== "0";
}

let _service: MemoryPrimaryService | null = null;

export function getMemoryPrimaryService(): MemoryPrimaryService {
  if (!_service) {
    _service = new MemoryPrimaryService(new MemoryPrimaryStore(resolvePrimaryMemoryDbPath()));
  }
  return _service;
}

/** 测试/脚本用：显式创建独立实例（不污染全局单例）。 */
export function createMemoryPrimaryService(
  dbPath: string,
  opts: { embed?: EmbedFn; now?: () => string } = {},
): MemoryPrimaryService {
  return new MemoryPrimaryService(new MemoryPrimaryStore(dbPath), opts);
}

/** 测试用：重置单例并关闭连接。 */
export function resetMemoryPrimaryServiceForTests(): void {
  try {
    _service?.store.close();
  } catch {
    /* ignore */
  }
  _service = null;
}