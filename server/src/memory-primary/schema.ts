/**
 * 独立记忆主库 DDL（SQLite）。
 *
 * 约束设计要点：
 *   1. 所有表均以 actor_id 为第一列，并建立以 actor_id 开头的索引——所有读写都按
 *      用户隔离；跨账号串数据在 SQL 层就不可能（不存在不带 actor_id 的查询入口）。
 *   2. L1 单值事实（value_arity='single' 且 temporal='current'）用【部分唯一索引】
 *      强制同一 (actor_id, entity, predicate) 只能有一条 active 当前值。
 *   3. 多值事实（喜欢/爱好等）按 (value_key, polarity) 允许并存；极性翻转时显式
 *      supersede 旧值，不靠向量相似度猜。
 *   4. FTS5 与向量表只是 owner_id 外键式投影：查询永远 JOIN 主表并带 status /
 *      expires_at / actor_id 过滤，过期或退役数据无法从投影单独漏出。
 */

export const MEMORY_PRIMARY_SCHEMA_VERSION = 1;

export const MEMORY_PRIMARY_DDL = `
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ============ L0：来源证据事件（不可变） ============
CREATE TABLE IF NOT EXISTS memory_source_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  session_id TEXT,
  channel TEXT NOT NULL DEFAULT 'chat',
  speaker_role TEXT NOT NULL CHECK (speaker_role IN ('user','assistant','tool','system','unknown')),
  message_kind TEXT NOT NULL DEFAULT 'chat',
  text TEXT NOT NULL,
  event_time TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mse_actor_time ON memory_source_events(actor_id, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_mse_actor_kind ON memory_source_events(actor_id, message_kind);

-- ============ L1：语义事实主库（唯一权威） ============
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT 'user',
  predicate TEXT NOT NULL,
  value TEXT NOT NULL,
  value_key TEXT NOT NULL,
  polarity TEXT NOT NULL DEFAULT 'positive' CHECK (polarity IN ('positive','negative')),
  category TEXT,
  value_arity TEXT NOT NULL DEFAULT 'single' CHECK (value_arity IN ('single','multi')),
  temporal TEXT NOT NULL DEFAULT 'current' CHECK (temporal IN ('current','past','upcoming')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','archived','forgotten')),
  valid_from TEXT,
  valid_to TEXT,
  observed_at TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.9,
  epistemic TEXT NOT NULL DEFAULT 'self_reported' CHECK (epistemic IN ('self_reported','inferred','unconfirmed')),
  usage_policy TEXT NOT NULL DEFAULT 'background' CHECK (usage_policy IN ('background','only_when_asked')),
  pinned INTEGER NOT NULL DEFAULT 0,
  supersedes_id TEXT,
  superseded_by TEXT,
  superseded_at TEXT,
  source_event_id TEXT,
  source_ref TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_actor_status ON memory_facts(actor_id, status, temporal);
CREATE INDEX IF NOT EXISTS idx_facts_actor_entity_pred ON memory_facts(actor_id, entity, predicate, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_facts_single_current
  ON memory_facts(actor_id, entity, predicate)
  WHERE status = 'active' AND value_arity = 'single' AND temporal = 'current';
CREATE UNIQUE INDEX IF NOT EXISTS uq_facts_multi_active
  ON memory_facts(actor_id, entity, predicate, value_key, polarity)
  WHERE status = 'active' AND value_arity = 'multi';

CREATE TABLE IF NOT EXISTS memory_fact_evidence (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  event_id TEXT,
  quote TEXT NOT NULL,
  quote_start INTEGER,
  quote_end INTEGER,
  source_role TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mfe_fact ON memory_fact_evidence(actor_id, fact_id);
CREATE INDEX IF NOT EXISTS idx_mfe_event ON memory_fact_evidence(actor_id, event_id);

-- ============ L2：情景 / 事件记忆 ============
CREATE TABLE IF NOT EXISTS memory_episodes (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  participants_json TEXT,
  topics_json TEXT,
  salience REAL NOT NULL DEFAULT 0.5,
  permanent INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','forgotten')),
  consolidated_into TEXT,
  source_event_ids_json TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodes_actor_status_time ON memory_episodes(actor_id, status, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_episodes_actor_expires ON memory_episodes(actor_id, expires_at);

-- ============ L3：派生实体与关系（由 L1 确定性生成，读侧投影） ============
CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other',
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(actor_id, entity_key)
);
CREATE TABLE IF NOT EXISTS memory_entity_aliases (
  actor_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(actor_id, entity_id, alias)
);
CREATE TABLE IF NOT EXISTS memory_relations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  from_entity TEXT NOT NULL,
  predicate TEXT NOT NULL,
  to_entity TEXT NOT NULL,
  fact_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','forgotten')),
  valid_from TEXT,
  valid_to TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relations_actor_from ON memory_relations(actor_id, from_entity, status);

-- ============ 遗忘墓碑（跨投影的硬闸门） ============
CREATE TABLE IF NOT EXISTS memory_tombstones (
  actor_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('predicate','payload','entity','episode','all')),
  target_key TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(actor_id, target_kind, target_key)
);

-- ============ 读侧投影：FTS5（词法） ============
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  owner_kind UNINDEXED,
  owner_id UNINDEXED,
  actor_id UNINDEXED,
  tokens,
  text UNINDEXED,
  tokenize='unicode61'
);
CREATE INDEX IF NOT EXISTS idx_facts_actor_updated ON memory_facts(actor_id, updated_at DESC);

-- ============ 读侧投影：向量（按模型命名空间隔离） ============
CREATE TABLE IF NOT EXISTS memory_vectors (
  actor_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  text_revision TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_kind, owner_id, model)
);
CREATE INDEX IF NOT EXISTS idx_vectors_actor_model ON memory_vectors(actor_id, model);

-- 向量补算队列（后台 worker 用；同步检索时向量缺失自动走 BM25/精确寻址）
CREATE TABLE IF NOT EXISTS memory_vector_outbox (
  actor_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  text TEXT NOT NULL,
  text_revision TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_kind, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_vector_outbox_status ON memory_vector_outbox(status, updated_at);

-- ============ 程序性记忆：可学习的做事规则 / SOP（用户证据驱动） ============
CREATE TABLE IF NOT EXISTS memory_procedures (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  trigger_text TEXT NOT NULL,
  trigger_key TEXT NOT NULL,
  instruction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('candidate','active','superseded','archived')),
  support_count INTEGER NOT NULL DEFAULT 1,
  confidence REAL NOT NULL DEFAULT 0.85,
  source_event_id TEXT,
  evidence_quote TEXT NOT NULL DEFAULT '',
  source_role TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_matched_at TEXT,
  metadata_json TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_procedures_actor_trigger_instruction
  ON memory_procedures(actor_id, trigger_key, instruction);
CREATE INDEX IF NOT EXISTS idx_procedures_actor_status ON memory_procedures(actor_id, status);
`;