// Source Store —— 跨源统一采集库（"自己的数据库"，对齐 Muse「跨源汇聚到一个库」）。
//
// 背景（2026-10-10 定稿）：此前各外部信源（邮件/财务/ICS/购物…）各扫各的、
// 各存各的目录，数据散落 6 处 → 无法做跨源查询（"我这月钱花在哪""提到三亚的
// 所有来源"）。本模块把 **SensorKernel 分发出来的 Signal** 汇聚到一个库。
//
// 持久化形态（2026-10-10 二次改造，对齐 Muse「扫进自己的库、随时可查」）：
//  - 落盘 **按天分区**：`data/sensor-fabric/streams/<stream>/<YYYY-MM-DD>.ndjson`
//    （单日超 4MB 追加序号分片 `.1.ndjson` / `.2.ndjson`，不再"单代轮转覆盖"）。
//  - **保留 N 天**：`SENSOR_SOURCE_RETENTION_DAYS`（2026-11-26 由 30 缩到 3：
//    扫描类数据流只需近几天可查，保留搜索能力即可；0=永久保留。流级可用
//    `SENSOR_SOURCE_RETENTION_DAYS_<STREAM>` 覆盖，如通话记录；mail/sms 缺省
//    至少 7 天，与动态页「邮件要事 / 短信要事」窗口对齐，避免卡片随保留期突然消失）。
//    写入时每日惰性清理 + 公开 `pruneExpired()`（可被定时任务/诊断调用）。
//  - **启动分段加载**：`loadRecent()` 读最近 `SENSOR_SOURCE_LOAD_DAYS`（2026-11-26
//    由 7 缩到 3，与保留期对齐）天的日分区，重建内存窗口与实体倒排 → 重启后历史
//    仍可跨源查询（不再"重启即失忆"）。
//  - 内存窗口（2000 条 FIFO）只服务于按 stream 的**热查询**；跨源实体检索走索引。
//  - 实体索引满 `ENTITY_INDEX_MAX_KEYS` 时按 **LRU 淘汰最旧键**（不再"满则拒新"——
//    拒新会让索引老化，新实体进不来、旧实体永久占位）。
//
// 边界纪律：
//  - 外部服务**自己的业务状态**（IMAP 去重游标 processed-uids.json 等）**不搬**——
//    那是"服务的账本"；这里只汇聚"产出的、可供消费的信号"。
//  - 零 LLM：只做存储、分区与倒排，不做任何语义判断。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Signal, SignalStream } from "./sensors/types.js";
import { readJson, writeJsonStrict } from "./persist-file.js";

/** 单个分区文件落盘上限（超过则同日追加序号分片） */
const PARTITION_MAX_BYTES = 4 * 1024 * 1024;
/** 内存环形缓冲条数（按 stream 热查询窗口；跨源查询走索引） */
const MEMORY_WINDOW = 2000;
/** 单条信号并入索引的实体词上限（防超长正文把索引撑爆） */
/** 每信号实体上限（2026-10-11 由 12 提到 20：2 字滑窗后词元变多，避免长文本尾部被截断） */
const MAX_ENTITIES_PER_SIGNAL = 20;
/** 实体倒排索引键上限（满则 LRU 淘汰最旧键） */
const ENTITY_INDEX_MAX_KEYS = 5000;
/** 单个实体桶命中上限（保留最近 N 条） */
const ENTITY_BUCKET_MAX = 200;
/** 保留天数缺省（0=永久保留） */
const DEFAULT_RETENTION_DAYS = 3;
/**
 * 流级缺省保留天数（env 未显式覆盖时生效，且不会低于全局值）：
 * mail 是「动态」页要事卡的数据源，展示窗口 7 天，留档必须同口径。
 */
// 流级保留期下限：邮件与短信共用「动态页 7 天要事」窗口，别让卡片随全局 3 天
// 保留期突然少一半；其余流仍按全局值。
const STREAM_RETENTION_DEFAULTS: Record<string, number> = { mail: 7, sms: 7 };
/** 启动加载天数缺省（0=不加载历史） */
const DEFAULT_LOAD_DAYS = 3;
/** 启动加载时单文件最多读的行数（尾部 N 行，防大文件拖慢启动） */
const MAX_LINES_PER_FILE_ON_LOAD = 2000;
/** 启动加载时跳过的超大文件阈值（异常增长的文件不解析） */
const MAX_FILE_BYTES_ON_LOAD = 32 * 1024 * 1024;
/** 一天毫秒数 */
const DAY_MS = 86_400_000;

/**
 * 共享发现层的一条 finding（2026-10-19）。
 *
 * 与"传感原料"不同：finding 是**已经被某一层消化过、可读、待开口**的结论
 * （"邮件里提到搬家"、"GoalRunner 说卡在第 3 步等确认"）。落进同一条总线后，
 * 共同键 `subject` 让不同层能互相读到，实体倒排让 findByEntity 自然产生"联系"。
 */
export type DiscoveryFinding = {
  /** 共同键：目标用 goalId；其余用"主体词"（三亚 / 搬家 / 年度体检） */
  subject: string;
  /** 产出者标识（"goal_runner" / "goal_nightly" / "hub:email" / "sensor_bridge"…） */
  source: string;
  /** 人话正文（零 LLM 模板拼接产物） */
  content: string;
  at: number;
  /** 保质期：过期未开口即作废（发现是"当下值得一提"，不是账本） */
  ttlMs: number;
  fingerprint: string;
  actorId?: string;
};

/** noteFinding 入参 */
export type DiscoveryFindingInput = {
  subject: string;
  source: string;
  content: string;
  at?: number;
  ttlMs?: number;
  actorId?: string;
  salience?: Signal["salience"];
  /** 显式实体词（跨源联系用；缺省只靠正文分词） */
  entities?: string[];
};

/** finding 缺省保质期：6h（跨源去重窗口 2h 的 3 倍，够一次"合并开口"消化完） */
export const DEFAULT_FINDING_TTL_MS = 6 * 3600_000;
/** 已消费标记表上限（防长进程无界增长；超出按插入序淘汰最旧） */
const CONSUMED_MAP_MAX = 5000;
/** 预留标记表上限（同上） */
const RESERVE_MAP_MAX = 5000;

/** 跨源实体索引里的一条命中 */
export type SourceHit = {
  stream: SignalStream;
  at: number;
  actorId?: string;
  /** 命中的实体词 */
  entity: string;
  /** 信号的自然语言描述（若有） */
  delta?: string;
  fingerprint: string;
  payload?: Record<string, unknown>;
};

export type SourceStoreOptions = {
  dataPath: string;
  /** 测试注入时钟 */
  nowFn?: () => number;
  /** 测试禁用落盘 */
  disablePersist?: boolean;
  /** 环境开关读取器（缺省读 process.env）。SENSOR_SOURCE_STORE=0 关。 */
  env?: Record<string, string | undefined>;
};

export class SourceStore {
  private readonly dataPath: string;
  private readonly rootDir: string;
  /** 分区根目录：<dataPath>/sensor-fabric/streams */
  private readonly streamsDir: string;
  private readonly nowFn: () => number;
  private readonly disablePersist: boolean;
  private readonly env: Record<string, string | undefined>;
  /** 内存环形窗口（按到达顺序） */
  private readonly window: Signal[] = [];
  /** 实体词 → 命中的信号（倒排索引；Map 迭代序 = LRU 序，尾=最近访问） */
  private readonly entityIndex = new Map<string, SourceHit[]>();
  /**
   * 事件键 → 主信号指纹（2026-11-25 跨源汇聚）。
   * 同一 eventKey 的后续信号不再入窗，而是把来源作为 refs 并到主信号上——
   * "一封邮件 + 一个日历项 = 一件事"，判断与开口只面对一条。
   */
  private readonly eventIndex = new Map<string, string>();
  /** 被事件键合并掉的信号条数（诊断指标） */
  private mergedByEventKey = 0;
  /** 因索引容量被淘汰的实体键计数 */
  private evicted = 0;
  /** 最近一次按天清理的日期键（每日至多一次，避免每写都扫目录） */
  private lastPruneDay = "";
  /** 累计被保留策略删除的分区文件数 */
  private prunedFiles = 0;
  /** 最近一次启动加载命中的信号条数 */
  private loadedCount = 0;
  /** finding 已消费标记：fingerprint → 消费时刻（"这条发现已经被某次开口真的说走了"） */
  private readonly consumedFindings = new Map<string, number>();
  /** finding 预留标记：fingerprint → 预留到期时刻（"这条发现被某次开口读走、等裁决"）。
   *  预留 ≠ 消费：被抑制/丢弃/过期时释放（信息回到总线上），真 delivered 才转消费。
   *  于是"跨源的他人发现被某次开口读走"与"那次开口真的说出去了"不再混为一谈。 */
  private readonly reservedFindings = new Map<string, number>();
  /** 各 subject 最近一次开口时刻（跨源重复开口判定；进程内记账，不落盘） */
  private readonly openedAt = new Map<string, number>();

  constructor(opts: SourceStoreOptions) {
    this.dataPath = opts.dataPath;
    this.rootDir = join(opts.dataPath, "sensor-fabric");
    this.streamsDir = join(this.rootDir, "streams");
    this.nowFn = opts.nowFn ?? Date.now;
    this.disablePersist = opts.disablePersist === true;
    this.env = opts.env ?? process.env;
    if (!this.disablePersist) {
      const state = readJson<{ consumed: Array<[string, number]>; reserved: Array<[string, number]> }>(join(this.rootDir, "finding-state.json"), { consumed: [], reserved: [] });
      for (const [fp, at] of state.consumed ?? []) if (Number.isFinite(at) && this.nowFn() - at <= 7 * DAY_MS) this.consumedFindings.set(fp, at);
      for (const [fp, until] of state.reserved ?? []) if (until > this.nowFn()) this.reservedFindings.set(fp, until);
    }
  }

  /** 总开关（SENSOR_SOURCE_STORE=0 关；缺省开） */
  enabled(): boolean {
    return this.env.SENSOR_SOURCE_STORE !== "0";
  }

  /** 保留天数（SENSOR_SOURCE_RETENTION_DAYS；0 或负=永久保留） */
  retentionDays(): number {
    return this.numEnv("SENSOR_SOURCE_RETENTION_DAYS", DEFAULT_RETENTION_DAYS);
  }

  /**
   * 按流保留天数：流级 env `SENSOR_SOURCE_RETENTION_DAYS_<STREAM>`（如
   * `..._CALL_LOG`）覆盖全局值，0=该流永久保留。通话记录只需近几天可查，
   * 全局 30 天对它是浪费；邮件有 7 天缺省下限（见 STREAM_RETENTION_DEFAULTS）。
   */
  retentionDaysFor(stream: string): number {
    const raw = this.env[`SENSOR_SOURCE_RETENTION_DAYS_${stream.toUpperCase()}`];
    if (raw !== undefined && String(raw).trim() !== "") {
      const v = Number(String(raw).trim());
      if (Number.isFinite(v) && v >= 0) return Math.trunc(v);
    }
    const global = this.retentionDays();
    // 全局 0 = 永久保留，流级缺省不得把它改成有限天数
    if (global <= 0) return 0;
    const floor = STREAM_RETENTION_DEFAULTS[stream];
    return floor !== undefined ? Math.max(global, floor) : global;
  }

  /** 启动加载天数（SENSOR_SOURCE_LOAD_DAYS；0=不加载历史） */
  loadDays(): number {
    return this.numEnv("SENSOR_SOURCE_LOAD_DAYS", DEFAULT_LOAD_DAYS);
  }

  /**
   * 汇聚一条信号（SensorKernel.onSignal 桥接调用）。
   * 落盘按天分区；索引按实体词建倒排。同一指纹重复到达直接忽略（内核已去重，
   * 这里是二次保险 + 支持直接喂）。
   */
  feed(signal: Signal): boolean {
    if (!this.enabled()) return false;
    // 跨源同一件事：后到的信号并进主信号（refs 记来源），不再各存一条。
    // 合并也要落一份原始记录（审计/重启后重建 refs 用）；窗口里只留主信号。
    // SENSOR_EVENT_KEY_MERGE=0 可一键回退旧行为（每条各存）。
    if (this.env.SENSOR_EVENT_KEY_MERGE !== "0" && this.mergeByEventKey(signal)) {
      return !this.disablePersist && this.appendPartition(signal);
    }
    const persisted = this.ingest(signal, !this.disablePersist);
    if (!this.disablePersist) this.maybePrune();
    return persisted;
  }

  /** 事件键合并（零 LLM）：命中已有主信号 → 并 refs/sources、补索引，返回 true。 */
  private mergeByEventKey(signal: Signal): boolean {
    const eventKey = signal.eventKey?.trim();
    if (!eventKey) return false;
    const idxKey = `${signal.actorId ?? "*"}|${eventKey}`;
    const primaryFp = this.eventIndex.get(idxKey);
    if (!primaryFp || primaryFp === signal.fingerprint) return false;
    const at = this.window.findIndex((s) => s.fingerprint === primaryFp);
    if (at < 0) {
      // 主信号已被 FIFO 挤出窗口：撤销映射，让本信号正常入库
      this.eventIndex.delete(idxKey);
      return false;
    }
    const primary = this.window[at]!;
    const refs = new Set<string>(stringArray(primary.payload?.refs));
    refs.add(primary.fingerprint);
    refs.add(signal.fingerprint);
    const sources = new Set<string>(stringArray(primary.payload?.sources));
    sources.add(primary.stream);
    sources.add(signal.stream);
    primary.payload = {
      ...primary.payload,
      refs: [...refs],
      sources: [...sources],
      lastSeenAt: Math.max(Number(primary.payload?.lastSeenAt ?? 0), signal.at),
    };
    // 后到信号的实体也要能被跨源检索到：以主信号指纹入索引（命中即主事件）
    this.indexSignal({ ...signal, fingerprint: primary.fingerprint });
    this.mergedByEventKey += 1;
    return true;
  }

  /** 按事件键取主信号（同一件事只有一条；refs 里是它的所有来源指纹） */
  findByEventKey(eventKey: string, opts: { actorId?: string; limit?: number } = {}): Signal[] {
    const key = String(eventKey ?? "").trim();
    if (!key) return [];
    const out: Signal[] = [];
    for (const s of this.window) {
      if (s.eventKey !== key) continue;
      if (opts.actorId !== undefined && s.actorId !== opts.actorId) continue;
      out.push(s);
    }
    return opts.limit !== undefined ? out.slice(-opts.limit) : out;
  }

  /** 批量汇聚 */
  feedAll(signals: Signal[]): void {
    for (const s of signals) this.feed(s);
  }

  /**
   * 启动分段加载：读最近 N 天的日分区，重建内存窗口与实体索引。
   * 只读不写（不重复落盘），幂等可重入。返回加载条数。
   */
  loadRecent(opts: { days?: number } = {}): number {
    if (!this.enabled()) return 0;
    const days = opts.days ?? this.loadDays();
    if (days <= 0) return 0;
    const fromKey = dateKey(this.nowFn() - days * DAY_MS);
    const collected: Signal[] = [];
    try {
      if (existsSync(this.streamsDir)) {
        for (const entry of readdirSync(this.streamsDir)) {
          const full = join(this.streamsDir, entry);
          let st: ReturnType<typeof statSync>;
          try {
            st = statSync(full);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            // 按天分区目录：只取窗口内的日期文件
            for (const f of readdirSync(full)) {
              const m = /^(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.ndjson$/.exec(f);
              if (!m || m[1] < fromKey) continue;
              collected.push(...readSignalsFile(join(full, f)));
            }
          } else if (entry.endsWith(".ndjson")) {
            // 旧式扁平文件（迁移期，无日期）：整体读入，交由保留策略按 mtime 收口
            collected.push(...readSignalsFile(full));
          }
        }
      }
    } catch {
      /* 加载失败按空库处理（不阻塞启动） */
    }
    if (collected.length === 0) return 0;
    collected.sort((a, b) => a.at - b.at);
    // 加载也走合并：磁盘上每个来源各一行原始记录，重启后重建出"一件事 + refs"，
    // 否则重启就把跨源关联丢了（窗口里出现两条，判断又说两遍）。
    for (const s of collected) this.feedLoaded(s);
    this.loadedCount = collected.length;
    return collected.length;
  }

  /** 启动加载专用：只读合并 + 入窗，不重复落盘 */
  private feedLoaded(signal: Signal): void {
    if (this.env.SENSOR_EVENT_KEY_MERGE !== "0" && this.mergeByEventKey(signal)) return;
    this.ingest(signal, false);
  }

  /**
   * 保留期清理：删除超过保留天数的日分区文件（以及旧式扁平文件/旧轮转文件，
   * 按 mtime 判定）。返回删除文件数。保留天数可按流覆盖（retentionDaysFor），
   * 全局 `SENSOR_SOURCE_RETENTION_DAYS=0` 且无流级覆盖时不动。
   */
  pruneExpired(now = this.nowFn()): number {
    let removed = 0;
    try {
      if (!existsSync(this.streamsDir)) return 0;
      for (const entry of readdirSync(this.streamsDir)) {
        const full = join(this.streamsDir, entry);
        let st: ReturnType<typeof statSync>;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          // 流级保留期（call_log 等短保留流各自算 cutoff）
          const streamDays = this.retentionDaysFor(entry);
          if (streamDays <= 0) continue; // 该流永久保留
          const streamCutoffKey = dateKey(now - streamDays * DAY_MS);
          for (const f of readdirSync(full)) {
            const path = join(full, f);
            const m = /^(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.ndjson$/.exec(f);
            const expired = m ? m[1] < streamCutoffKey : fileMtimeMs(path) < now - streamDays * DAY_MS;
            if (expired && this.tryRemove(path)) removed += 1;
          }
        } else {
          // 旧式扁平文件 streams/<stream>.ndjson 或轮转 .1：按全局保留期 + mtime
          const days = this.retentionDays();
          if (days <= 0) continue;
          if (fileMtimeMs(full) < now - days * DAY_MS && this.tryRemove(full)) removed += 1;
        }
      }
    } catch {
      /* 清理失败忽略 */
    }
    this.prunedFiles += removed;
    return removed;
  }

  /** 按 stream 取最近信号（内存窗口内，可叠加时间窗与 actor 过滤） */
  byStream(stream: SignalStream, opts: { since?: number; until?: number; actorId?: string; limit?: number } = {}): Signal[] {
    const since = opts.since ?? 0;
    const until = opts.until ?? Number.MAX_SAFE_INTEGER;
    const out = this.window.filter(
      (s) =>
        s.stream === stream &&
        s.at >= since &&
        s.at <= until &&
        (opts.actorId === undefined || s.actorId === opts.actorId),
    );
    return opts.limit !== undefined ? out.slice(-opts.limit) : out;
  }

  /** Actor-scoped durable query; not limited by the shared 2,000-entry hot window. */
  queryStream(stream: SignalStream, opts: { actorId: string; since?: number; until?: number; query?: string; limit?: number }): Signal[] {
    if (!this.enabled() || !opts.actorId.trim()) return [];
    const days = this.retentionDaysFor(stream);
    const since = Math.max(opts.since ?? 0, days > 0 ? this.nowFn() - days * DAY_MS : 0);
    const query = opts.query?.trim().toLowerCase();
    const unique = new Map<string, Signal>();
    const signals = this.disablePersist ? [] : readPartition(this.dataPath, stream, -1);
    for (const signal of [...signals, ...this.byStream(stream, { actorId: opts.actorId })]) {
      if (signal.stream !== stream || signal.actorId !== opts.actorId || !Number.isFinite(signal.at)) continue;
      if (signal.at < since || signal.at > (opts.until ?? Number.MAX_SAFE_INTEGER)) continue;
      if (query && !`${signal.delta ?? ""} ${JSON.stringify(signal.payload ?? {})}`.toLowerCase().includes(query)) continue;
      unique.set(signal.fingerprint, signal);
    }
    return [...unique.values()].sort((a, b) => b.at - a.at).slice(0, opts.limit ?? 200);
  }

  /**
   * 跨源实体检索（Muse「汇聚」的核心价值）：给定实体词（如"三亚"），
   * 一次返回**所有来源**里提到它的条目 —— 邮件/日历/购物/消息可拼成完整图景。
   * 走启动加载重建的常驻索引，重启后仍可查历史。
   */
  findByEntity(
    entity: string,
    opts: { since?: number; streams?: SignalStream[]; limit?: number; actorId?: string } = {},
  ): SourceHit[] {
    const key = entity.trim().toLowerCase();
    if (!key) return [];
    const since = opts.since ?? 0;
    const allow = opts.streams ? new Set(opts.streams) : null;
    const hits = (this.entityIndex.get(key) ?? []).filter(
      (h) =>
        h.at >= since &&
        (!allow || allow.has(h.stream)) &&
        (opts.actorId === undefined || h.actorId === opts.actorId),
    );
    return opts.limit !== undefined ? hits.slice(-opts.limit) : hits;
  }

  /** 窗口内出现过的实体词（按出现次数降序；诊断/发现用） */
  topEntities(limit = 20): Array<{ entity: string; count: number }> {
    const counts = new Map<string, number>();
    for (const sig of this.window) {
      for (const e of extractEntities(sig)) counts.set(e, (counts.get(e) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([entity, count]) => ({ entity, count }));
  }

  /** 库健康快照（/api/proactivity/sources 面板） */
  stats(): {
    enabled: boolean;
    windowSize: number;
    entityKeys: number;
    streams: Record<string, number>;
    evicted: number;
    loaded: number;
    prunedFiles: number;
    retentionDays: number;
    loadDays: number;
    /** @deprecated 保留旧字段名（语义=evicted），兼容既有消费方 */
    dropped: number;
    /** 共享发现层台账（subjects=有发现的共同键数 / pending=待开口 / consumed=已说出 / reserved=被读走等裁决） */
    findings: { subjects: number; pending: number; consumed: number; reserved: number };
    /** 跨源事件合并台账（keys=在册事件键数 / merged=被合并掉的信号条数） */
    eventMerge: { keys: number; merged: number };
  } {
    const streams: Record<string, number> = {};
    for (const s of this.window) streams[s.stream] = (streams[s.stream] ?? 0) + 1;
    return {
      enabled: this.enabled(),
      windowSize: this.window.length,
      entityKeys: this.entityIndex.size,
      streams,
      evicted: this.evicted,
      loaded: this.loadedCount,
      prunedFiles: this.prunedFiles,
      retentionDays: this.retentionDays(),
      loadDays: this.loadDays(),
      dropped: this.evicted,
      findings: this.findingStats(),
      eventMerge: { keys: this.eventIndex.size, merged: this.mergedByEventKey },
    };
  }

  // ─── 共享发现层（finding 条目；2026-10-19）───
  //
  // 设计要点：**不新建存储**。finding 走同一条总线（stream="finding"），于是白拿
  // 指纹去重、按天分区、实体倒排 findByEntity、保留期与 LRU。共同键是 subject：
  // 目标用 goalId（三源天然汇聚），其余用主体词（"三亚"/"搬家"，跨源天然汇聚）。

  /**
   * 登记一条发现。同 subject 下已存在**未消费**的同一指纹 → 忽略（幂等）。
   * 返回落账的 finding（被去重/未启用/内容为空时返回 null）。
   */
  noteFinding(input: DiscoveryFindingInput): DiscoveryFinding | null {
    if (!this.enabled()) return null;
    const subject = String(input.subject ?? "").trim();
    const content = String(input.content ?? "").trim();
    if (!subject || !content) return null;
    const at = input.at ?? this.nowFn();
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : DEFAULT_FINDING_TTL_MS;
    const fingerprint = `finding:v2:${encodeURIComponent(input.actorId ?? "*")}:${subject}:${hashText(content)}`;
    if (this.findingsFor(subject, { actorId: input.actorId, includeConsumed: true }).some((f) => f.content === content)) return null;
    const signal: Signal = {
      stream: "finding",
      ...(input.actorId ? { actorId: input.actorId } : {}),
      at,
      fingerprint,
      salience: input.salience ?? "medium",
      delta: content,
      payload: {
        subject,
        source: input.source,
        ttlMs,
        // 显式实体：让 findByEntity("搬家") 同时命中邮件与目标两边的 finding
        entities: input.entities?.length ? input.entities : extractEntities({ stream: "finding", at, fingerprint, salience: "medium", delta: content }),
      },
    };
    this.ingest(signal, !this.disablePersist);
    if (!this.disablePersist) this.maybePrune();
    return {
      subject,
      source: input.source,
      content,
      at,
      ttlMs,
      fingerprint,
      ...(input.actorId ? { actorId: input.actorId } : {}),
    };
  }

  /**
   * 读某 subject 下的 finding（默认只给未消费、未过期的）。
   * 这是"三源互读"的唯一入口：GoalRunner / 夜间内省 / 感知规则桥都读它。
   */
  findingsFor(
    subject: string,
    opts: { actorId?: string; includeConsumed?: boolean; includeExpired?: boolean } = {},
  ): DiscoveryFinding[] {
    const key = String(subject ?? "").trim();
    if (!key) return [];
    const now = this.nowFn();
    const out: DiscoveryFinding[] = [];
    for (const s of this.window) {
      if (s.stream !== "finding") continue;
      const f = findingOf(s);
      if (!f || f.subject !== key) continue;
      if (opts.actorId !== undefined && s.actorId !== opts.actorId) continue;
      if (f.at + f.ttlMs <= now && !opts.includeExpired) continue;
      // 消费（已说出）与预留（某次开口读走、等裁决）都让这条发现对其它出口不可见
      if (!opts.includeConsumed && (this.consumedFindings.has(f.fingerprint) || this.isFindingReserved(f.fingerprint))) continue;
      out.push(f);
    }
    return out;
  }

  /** 未消费的 finding（findingsFor 的语义别名，读点更易读） */
  unconsumedFindings(subject: string, opts: { actorId?: string } = {}): DiscoveryFinding[] {
    return this.findingsFor(subject, opts);
  }

  /**
   * 全量未消费 finding（不分 subject；agent pulse 审阅材料读点）。
   * 与 findingsFor 同一套可见性口径：已消费/被预留/过期的不可见。
   * 按时间倒序（最新发现优先审阅），limit 截断。
   */
  allUnconsumedFindings(actorId?: string, limit = 6): DiscoveryFinding[] {
    const now = this.nowFn();
    const out: DiscoveryFinding[] = [];
    for (const s of this.window) {
      if (s.stream !== "finding") continue;
      const f = findingOf(s);
      if (!f) continue;
      if (actorId !== undefined && s.actorId !== actorId) continue;
      if (f.at + f.ttlMs <= now) continue;
      if (this.consumedFindings.has(f.fingerprint) || this.isFindingReserved(f.fingerprint)) continue;
      out.push(f);
    }
    out.sort((a, b) => b.at - a.at);
    return out.slice(0, Math.max(1, limit));
  }

  /**
   * 按**实体词**找发现（跨共同键的联系：邮件那边的 subject 是「房东」、目标那边的
   * subject 是 goalId，光靠 subject 永远碰不到面；倒排让它们因「搬家」而相遇）。
   * 走 findByEntity 的常驻索引，重启后仍可查。
   */
  findingsByEntity(
    entity: string,
    opts: { since?: number; limit?: number; actorId?: string } = {},
  ): DiscoveryFinding[] {
    const out: DiscoveryFinding[] = [];
    for (const hit of this.findByEntity(entity, opts)) {
      if (hit.stream !== "finding") continue;
      const f = findingOf({
        stream: "finding",
        at: hit.at,
        fingerprint: hit.fingerprint,
        salience: "medium",
        delta: hit.delta,
        payload: hit.payload,
        ...(hit.actorId ? { actorId: hit.actorId } : {}),
      });
      if (f) out.push(f);
    }
    return out;
  }

  /** 某指纹是否已被消费（真的说出口了） */
  isFindingConsumed(fingerprint: string): boolean {
    return this.consumedFindings.has(fingerprint);
  }

  /** 某指纹是否正被某次开口预留（未到期）——跨点判定用 */
  isFindingReserved(fingerprint: string): boolean {
    const until = this.reservedFindings.get(fingerprint);
    return until !== undefined && until > this.nowFn();
  }

  /** 某指纹是否可被读（既没被消费，也没被别人预留）——compose 读点用 */
  isFindingAvailable(fingerprint: string): boolean {
    return !this.consumedFindings.has(fingerprint) && !this.isFindingReserved(fingerprint);
  }

  /**
   * 预留：某次开口读走这些发现，为该开口保留（其它出口在此期间读不到）。
   * **预留不等于消费**——真说出口才 commit，被丢弃/抑制则 release，
   * 于是"读走"与"说出"解耦（病根：deferred 被丢弃时发现却已被消费=蒸发）。
   */
  reserveFindings(fingerprints: string[], until = this.nowFn() + DEFAULT_FINDING_TTL_MS): number {
    let marked = 0;
    for (const fp of fingerprints) {
      if (!fp || this.consumedFindings.has(fp)) continue;
      this.reservedFindings.set(fp, until);
      marked += 1;
    }
    this.pruneReservations();
    this.persistFindingState();
    return marked;
  }

  /** 确认消费（真的说出口）：解除预留 + 转入已消费表。返回实际新增消费数 */
  commitFindings(fingerprints: string[], at = this.nowFn()): number {
    let marked = 0;
    for (const fp of fingerprints) {
      if (!fp) continue;
      this.reservedFindings.delete(fp);
      if (this.consumedFindings.has(fp)) continue;
      this.consumedFindings.set(fp, at);
      marked += 1;
    }
    while (this.consumedFindings.size > CONSUMED_MAP_MAX) {
      const oldest = this.consumedFindings.keys().next().value;
      if (oldest === undefined) break;
      this.consumedFindings.delete(oldest);
    }
    this.persistFindingState();
    return marked;
  }

  /** 释放预留（那次开口没真的说出去）：发现重新可被别的出口读到，信息不蒸发 */
  releaseFindings(fingerprints: string[]): number {
    let released = 0;
    for (const fp of fingerprints) {
      if (fp && this.reservedFindings.delete(fp)) released += 1;
    }
    if (released) this.persistFindingState();
    return released;
  }

  private persistFindingState(): void {
    if (this.disablePersist) return;
    writeJsonStrict(join(this.rootDir, "finding-state.json"), {
      consumed: [...this.consumedFindings], reserved: [...this.reservedFindings],
    });
  }

  /** 标记若干 finding 已被消费（commitFindings 的别名，保留旧调用点语义） */
  consumeFindings(fingerprints: string[], at = this.nowFn()): number {
    return this.commitFindings(fingerprints, at);
  }

  /** 清理过期预留（懒执行：读点/写点顺手调用，无需定时器） */
  private pruneReservations(): void {
    const now = this.nowFn();
    for (const [fp, until] of this.reservedFindings) {
      if (until <= now) this.reservedFindings.delete(fp);
    }
    while (this.reservedFindings.size > RESERVE_MAP_MAX) {
      const oldest = this.reservedFindings.keys().next().value;
      if (oldest === undefined) break;
      this.reservedFindings.delete(oldest);
    }
  }

  /** 某 subject 上次开口时刻（跨源重复开口判定用） */
  lastOpenedAt(subject: string): number | undefined {
    return this.openedAt.get(String(subject ?? "").trim());
  }

  /** 记一次"为某 subject 开口" */
  markOpened(subject: string, at = this.nowFn()): void {
    const key = String(subject ?? "").trim();
    if (key) this.openedAt.set(key, at);
  }

  /** finding 台账快照（诊断面板；pending=待开口且无人预留，reserved=被某次开口读走等裁决） */
  findingStats(): { subjects: number; pending: number; consumed: number; reserved: number } {
    const now = this.nowFn();
    const subjects = new Set<string>();
    let pending = 0;
    for (const s of this.window) {
      const f = findingOf(s);
      if (!f) continue;
      subjects.add(f.subject);
      if (f.at + f.ttlMs > now && !this.consumedFindings.has(f.fingerprint) && !this.isFindingReserved(f.fingerprint)) {
        pending += 1;
      }
    }
    return { subjects: subjects.size, pending, consumed: this.consumedFindings.size, reserved: this.reservedFindings.size };
  }

  // ─── 内部 ───

  /** 并入窗口 + 索引（可选落盘）。加载路径传 persist=false。 */
  private ingest(signal: Signal, persist: boolean): boolean {
    this.window.push(signal);
    this.registerEventKey(signal);
    while (this.window.length > MEMORY_WINDOW) {
      const dropped = this.window.shift();
      if (dropped) this.unregisterEventKey(dropped);
    }
    this.indexSignal(signal);
    return persist && this.appendPartition(signal);
  }

  private registerEventKey(signal: Signal): void {
    const key = signal.eventKey?.trim();
    if (!key) return;
    this.eventIndex.set(`${signal.actorId ?? "*"}|${key}`, signal.fingerprint);
  }

  /** FIFO 挤出时清掉映射（只清仍指向这条的，避免误删后来者的映射） */
  private unregisterEventKey(signal: Signal): void {
    const key = signal.eventKey?.trim();
    if (!key) return;
    const idxKey = `${signal.actorId ?? "*"}|${key}`;
    if (this.eventIndex.get(idxKey) === signal.fingerprint) this.eventIndex.delete(idxKey);
  }

  /**
   * 实体倒排：Map 迭代序即 LRU 序。命中已有键 → delete+set 置为最近访问；
   * 新键且已达上限 → 淘汰最旧键（不再拒新，避免索引老化）。
   */
  private indexSignal(signal: Signal): void {
    for (const entity of extractEntities(signal)) {
      let bucket = this.entityIndex.get(entity);
      if (bucket) {
        this.entityIndex.delete(entity);
      } else {
        bucket = [];
        if (this.entityIndex.size >= ENTITY_INDEX_MAX_KEYS) {
          const oldest = this.entityIndex.keys().next().value;
          if (oldest !== undefined) {
            this.entityIndex.delete(oldest);
            this.evicted += 1;
          }
        }
      }
      bucket.push({
        stream: signal.stream,
        at: signal.at,
        ...(signal.actorId ? { actorId: signal.actorId } : {}),
        entity,
        ...(signal.delta ? { delta: signal.delta } : {}),
        fingerprint: signal.fingerprint,
        ...(signal.payload ? { payload: signal.payload } : {}),
      });
      if (bucket.length > ENTITY_BUCKET_MAX) bucket.shift();
      this.entityIndex.set(entity, bucket);
    }
  }

  /** 分区目录：<streamsDir>/<stream>/ */
  private partitionDir(stream: SignalStream): string {
    return join(this.streamsDir, stream);
  }

  /** 按天分区写入；单日超限则追加序号分片。 */
  private appendPartition(signal: Signal): boolean {
    try {
      const dir = this.partitionDir(signal.stream);
      mkdirSync(dir, { recursive: true });
      const key = dateKey(signal.at);
      let path = join(dir, `${key}.ndjson`);
      if (existsSync(path) && statSync(path).size > PARTITION_MAX_BYTES) {
        let seq = 1;
        let cand = join(dir, `${key}.${seq}.ndjson`);
        while (existsSync(cand) && statSync(cand).size > PARTITION_MAX_BYTES && seq < 1000) {
          seq += 1;
          cand = join(dir, `${key}.${seq}.ndjson`);
        }
        path = cand;
      }
      appendFileSync(path, `${JSON.stringify(signal)}\n`);
      return true;
    } catch {
      /* 落盘失败不影响内存查询（库降级为内存态） */
      return false;
    }
  }

  /** 每日至多一次的惰性保留清理 */
  private maybePrune(): void {
    const today = dateKey(this.nowFn());
    if (this.lastPruneDay === today) return;
    this.lastPruneDay = today;
    this.pruneExpired();
  }

  private tryRemove(path: string): boolean {
    try {
      rmSync(path, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  private numEnv(key: string, def: number): number {
    const raw = this.env[key]?.trim();
    if (!raw) return def;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : def;
  }
}

/** 从 payload 取字符串数组（refs/sources 这类内部字段的防御式读取） */
function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** 本地日期键 YYYY-MM-DD（按天分区文件名） */
export function dateKey(at: number): string {
  const d = new Date(at);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * 实体抽取（零 LLM）：把信号里"值得跨源关联"的词提出来。
 *  - 显式实体：payload.entities（传感器可直接给，最准）
 *  - 正文实体：payload.text（消息正文 / 邮件 textSnippet 摘要）里的词
 *  - 描述实体：delta 里的中文 2-4 字词 / 英文/数字 ≥3 字符词
 * 刻意保持保守（宁少勿滥），避免索引被噪声词撑爆。
 */
export function extractEntities(signal: Signal): string[] {
  const out = new Set<string>();
  const explicit = signal.payload?.entities;
  if (Array.isArray(explicit)) {
    for (const e of explicit) {
      if (typeof e === "string" && e.trim()) out.add(e.trim().toLowerCase());
    }
  }
  // 正文类字段（2026-10-14）：message 流的 payload.text（消息正文）、mail 流的
  // textSnippet 摘要——正文是实体主来源，tokenize 优先于 delta 模板词，避免长正文
  // 把「来自 X 的新消息」这类模板词元顶掉正文实体（20 上限内正文先占坑）。
  const body = signal.payload?.text;
  if (typeof body === "string" && body.trim()) {
    for (const t of tokenize(body)) out.add(t);
  }
  if (signal.delta) {
    for (const t of tokenize(signal.delta)) out.add(t);
  }
  return [...out].slice(0, MAX_ENTITIES_PER_SIGNAL);
}

/**
 * 中文串 / 拉丁-数字 3+ 词；去停用词。
 *
 * 2026-10-11 修（跨源拼图召回）：原来只取 2-4 字「贪婪整段」，于是
 * 「新邮件：三亚合同 review」里的中文段被切成「新邮件」「三亚合同」——
 * **「三亚」不是独立词元**，导致邮件的「三亚」和日历的「三亚出差」在倒排索引里
 * 永远碰不到面，Muse 式「一次查询命中所有来源」形同虚设。
 * 现改为：整段词元 + **2 字滑窗（CJK 检索惯例）**，短实体（三亚/携程/张总）必被召回。
 * 噪声由去停用词 + 每信号上限 + 索引 LRU 淘汰共同兜住。
 */
function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9]{2,}/g) ?? []) {
    const whole = raw.toLowerCase();
    if (!STOPWORDS.has(whole)) out.push(whole);
    if (raw.length >= 3 && /^[\u4e00-\u9fa5]+$/.test(raw)) {
      for (let i = 0; i + 2 <= raw.length; i++) {
        const bigram = raw.slice(i, i + 2).toLowerCase();
        if (!STOPWORDS.has(bigram)) out.push(bigram);
      }
    }
  }
  return [...new Set(out)];
}

const STOPWORDS = new Set([
  "用户",
  "当前",
  "状态",
  "已经",
  "现在",
  "新的",
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
]);

/** 从 finding 流信号还原一条发现（字段缺失/非 finding 流 → null） */
export function findingOf(signal: Signal): DiscoveryFinding | null {
  if (signal.stream !== "finding") return null;
  const p = signal.payload as Record<string, unknown> | undefined;
  const subject = typeof p?.subject === "string" ? p.subject : "";
  const content = typeof signal.delta === "string" ? signal.delta : "";
  if (!subject || !content) return null;
  return {
    subject,
    source: typeof p?.source === "string" ? p.source : "unknown",
    content,
    at: signal.at,
    ttlMs: typeof p?.ttlMs === "number" && p.ttlMs > 0 ? p.ttlMs : DEFAULT_FINDING_TTL_MS,
    fingerprint: signal.fingerprint.startsWith("finding:v2:") ? signal.fingerprint :
      `finding:v2:${encodeURIComponent(signal.actorId ?? "*")}:${subject}:${hashText(content)}`,
    ...(signal.actorId ? { actorId: signal.actorId } : {}),
  };
}

/** 轻量内容指纹（djb2 → base36）：finding 幂等去重用，不做加密 */
export function hashText(text: string): string {
  let h = 5381;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 日期分片排序：先按日期，再按序号（无序号=0） */
function comparePartitionFiles(a: string, b: string): number {
  const pa = parsePartitionName(a);
  const pb = parsePartitionName(b);
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
  if (pa.key !== pb.key) return pa.key < pb.key ? -1 : 1;
  return pa.seq - pb.seq;
}

function parsePartitionName(f: string): { key: string; seq: number } | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.ndjson$/.exec(f);
  if (!m) return null;
  return { key: m[1], seq: m[2] ? Number.parseInt(m[2], 10) : 0 };
}

function fileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** 读取一个分区文件（尾部 maxLines 行；容忍损坏行） */
function readSignalsFile(path: string, maxLines = MAX_LINES_PER_FILE_ON_LOAD): Signal[] {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_FILE_BYTES_ON_LOAD) return [];
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const tail = Number.isFinite(maxLines) ? lines.slice(-maxLines) : lines;
    const out: Signal[] = [];
    for (const l of tail) {
      if (!l) continue;
      try {
        out.push(JSON.parse(l) as Signal);
      } catch {
        /* 忽略损坏行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 读回某 stream 的信号（诊断/回放；跨天分区 + 旧扁平文件一并读，不常驻内存）。
 * 按日期升序拼接，返回最后 `limit` 条。
 */
export function readPartition(dataPath: string, stream: SignalStream, limit = 200): Signal[] {
  const root = join(dataPath, "sensor-fabric", "streams");
  const dir = join(root, stream);
  const files: string[] = [];
  try {
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      files.push(
        ...readdirSync(dir)
          .filter((f) => f.endsWith(".ndjson"))
          .sort(comparePartitionFiles)
          .map((f) => join(dir, f)),
      );
    }
  } catch {
    /* 忽略 */
  }
  const flat = join(root, `${stream}.ndjson`);
  if (existsSync(flat)) files.push(flat);
  const all: Signal[] = [];
  for (const f of files) all.push(...readSignalsFile(f, Number.POSITIVE_INFINITY));
  return limit >= 0 ? all.slice(-limit) : all;
}

/** 统一分区目录（供装配层打印/健康面板展示） */
export function sourceStoreRoot(dataPath: string): string {
  return join(dataPath, "sensor-fabric", "streams");
}

/** 写一行索引快照（跨源索引可读化；诊断用，不参与查询） */
export function persistIndexSnapshot(store: SourceStore, dataPath: string): void {
  try {
    const path = join(dataPath, "sensor-fabric", "index.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(store.topEntities(300), null, 0));
  } catch {
    /* 忽略 */
  }
}
