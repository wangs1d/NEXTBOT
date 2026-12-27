/**
 * agentic-memory：记忆组件注册表与通用导出（2026-12-27 收敛）。
 *
 * 历史：本目录此前还承载 Mem0 时代的第二套长期索引（native-index.db +
 * ingest/retrieval/lifecycle/recall-compressor/fts/ledger/provenance/reinforcement/
 * forget-closure/fact-supersede/write-policy）。2026-12-27 起整套退役：
 * 长期记忆唯一权威是 memory-primary（L0 证据 / L1 事实 / L2 情景 / L3 关系），
 * 不再有第二套索引、FTS 副本、账本或溯源表。
 *
 * 现存内容：结构化事实库（按字段的显式档案事实）、用户理解库、生活模型库，
 * 以及指向 memory-primary 的服务引用。测试环境默认全 null。
 */

export { LifeModelStore } from "./life-model-store.js";
export {
  getAgenticMemoryCollection,
  getAgenticMemoryDir,
  getAgenticMemoryTopK,
  isAgenticMemoryEnabled,
} from "./env.js";

export interface AgenticMemoryComponents {
  understandingStore: import("./user-understanding-store.js").UserUnderstandingStore | null;
  factStore: import("./structured-fact-store.js").StructuredFactStore | null;
  /** 用户生活模型（实体/关系/图式/信念）——purge 级联与 prompt 注入消费 */
  lifeModel: import("./life-model-store.js").LifeModelStore | null;
  /** 独立事实主库（memory-primary）：唯一权威源，L0 证据 / L1 事实 / L2 情景 / L3 关系 */
  primary: import("../memory-primary/index.js").MemoryPrimaryService | null;
}

const components: AgenticMemoryComponents = {
  understandingStore: null,
  factStore: null,
  lifeModel: null,
  primary: null,
};

export function registerMemoryComponents(part: Partial<AgenticMemoryComponents>): void {
  Object.assign(components, part);
}

export function getMemoryComponents(): AgenticMemoryComponents {
  return components;
}