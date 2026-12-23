import { join } from "node:path";
import type { MemoryIndex } from "./memory-index.js";
import { SqliteMemoryIndex, memoryIndexNamespace } from "./sqlite-memory-index.js";
import { getAgenticMemoryDir } from "./env.js";
import { resolveEmbeddingEndpoint, fetchOpenAiCompatibleEmbedding } from "../services/openai-embedding-client.js";

import { isAgenticMemoryEnabled } from "./env.js";
import { AgenticMemoryIngestService } from "./ingest.js";
import { AgenticMemoryRetrievalService } from "./retrieval.js";
import { AgenticMemoryLifecycleService } from "./memory-lifecycle.js";
import { AgenticMemoryRecallCompressor } from "./recall-compressor.js";
import {
  MemoryReinforcementStore,
  configureMemoryReinforcement,
} from "./memory-reinforcement.js";
import { isMemoryReinforcementEnabled } from "./env.js";

export type AgenticMemoryRuntime = {
  memory: MemoryIndex;
  ingest: AgenticMemoryIngestService;
  retrieval: AgenticMemoryRetrievalService;
  lifecycle: AgenticMemoryLifecycleService;
  compressor: AgenticMemoryRecallCompressor;
};

let singleton: AgenticMemoryRuntime | null | undefined;

export function getAgenticMemoryRuntime(): AgenticMemoryRuntime | null {
  if (singleton !== undefined) return singleton;
  if (!isAgenticMemoryEnabled()) {
    singleton = null;
    return null;
  }

  // 2026-12-23：默认索引从 Mem0 OSS 切到内置 SQLite 索引（Mem0 已下线，不再实例化/拉取）。
  // 唯一权威源是 memory-primary 主库；这里只是旧读路径兼容的轻量索引用。
  const requested = process.env.AGENT_MEMORY_INDEX_PROVIDER?.trim();
  if (requested === "mem0") {
    console.warn("[agentic-memory] AGENT_MEMORY_INDEX_PROVIDER=mem0 已下线（2026-12-23），自动改用内置 sqlite 索引 + memory-primary 主库");
  } else if (requested && requested !== "sqlite") {
    console.warn(`[agentic-memory] 未知 AGENT_MEMORY_INDEX_PROVIDER=${requested}，使用内置 sqlite 索引`);
  }

  try {
    const endpoint = resolveEmbeddingEndpoint();
    const namespace = memoryIndexNamespace(endpoint, process.env.AGENT_MEMORY_EMBEDDING_REVISION ?? "1");
    const memory: MemoryIndex = new SqliteMemoryIndex(
      join(getAgenticMemoryDir(), "native-index.db"),
      namespace,
      endpoint
        ? async (text) =>
            (
              await fetchOpenAiCompatibleEmbedding({
                input: text,
                baseUrl: endpoint.baseUrl,
                model: endpoint.model,
                apiKey: endpoint.apiKey,
                timeoutMs: 3000,
              })
            ).vector
        : undefined,
    );

    // 召回强化侧表（SQLite）：初始化失败仅降级（TTL 回退纯时间判据），不阻塞 runtime
    let reinforcement: MemoryReinforcementStore | null = null;
    if (isMemoryReinforcementEnabled()) {
      try {
        reinforcement = new MemoryReinforcementStore();
      } catch (err) {
        console.warn(
          "[agentic-memory] reinforcement store init failed（降级）:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    configureMemoryReinforcement(reinforcement);

    const lifecycle = new AgenticMemoryLifecycleService(memory, reinforcement);
    // 内置 SQLite 索引只是读侧投影：TTL/归档/配额由 memory-primary 生命周期统一负责，
    // 不再启动第二套独立的 Mem0 TTL/去重策略。

    singleton = {
      memory,
      ingest: new AgenticMemoryIngestService(memory),
      retrieval: new AgenticMemoryRetrievalService(memory),
      lifecycle,
      compressor: new AgenticMemoryRecallCompressor(),
    };
    console.info("[agentic-memory] sqlite index ready (mem0 retired; authority = memory-primary)");
    return singleton;
  } catch (e) {
    console.warn(
      "[agentic-memory] init failed:",
      e instanceof Error ? e.message : e,
    );
    singleton = null;
    return null;
  }
}

export { AgenticMemoryIngestService } from "./ingest.js";
export { AgenticMemoryRetrievalService } from "./retrieval.js";
export { AgenticMemoryLifecycleService } from "./memory-lifecycle.js";
export { AgenticMemoryRecallCompressor } from "./recall-compressor.js";
export {
  AgenticMemoryFtsStore,
  createMemoryFtsStoreIfEnabled,
} from "./fts-store.js";
export { LifeModelStore } from "./life-model-store.js";
export {
  getAgenticMemoryCollection,
  getAgenticMemoryDir,
  getAgenticMemoryTopK,
  isAgenticMemoryEnabled,
} from "./env.js";

// ============================================================
// 组件注册表：create-app-services 装配后登记四件套实例，
// 供 memory-clear-service（级联清理）/ prompt-context /
// health 快照等无装配上下文的消费方获取。测试环境默认全 null。
// ============================================================

export interface AgenticMemoryComponents {
  ledger: import("./ledger.js").AgenticLedger | null;
  provenance: import("./provenance.js").ProvenanceService | null;
  bridge: import("./memory-bridge-service.js").MemoryBridgeService | null;
  understandingStore: import("./user-understanding-store.js").UserUnderstandingStore | null;
  factStore: import("./structured-fact-store.js").StructuredFactStore | null;
  /** FTS 关键词第三路（混合检索 P0）；bridge 融合召回的 BM25 rank 来源 */
  fts: import("./fts-store.js").AgenticMemoryFtsStore | null;
  /** 用户生活模型（实体/关系/图式/信念）——第 ④ 层建模，purge 级联与 prompt 注入消费 */
  lifeModel: import("./life-model-store.js").LifeModelStore | null;
  /** 独立事实主库（memory-primary，2026-12-23）：唯一权威源，L0 证据 / L1 事实 / L2 情景 / L3 关系 */
  primary: import("../memory-primary/index.js").MemoryPrimaryService | null;
}

const components: AgenticMemoryComponents = {
  ledger: null,
  provenance: null,
  bridge: null,
  understandingStore: null,
  factStore: null,
  fts: null,
  lifeModel: null,
  primary: null,
};

export function registerMemoryComponents(part: Partial<AgenticMemoryComponents>): void {
  Object.assign(components, part);
}

export function getMemoryComponents(): AgenticMemoryComponents {
  return components;
}
