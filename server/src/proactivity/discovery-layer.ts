// DiscoveryLayer —— 共享发现层（2026-10-19，架构收口）。
//
// 病根：四套存储（SourceStore 传感原料 / WorldBoard 整理后的"现在" / GoalBoard 长期目标 /
// 会话拆步）+ 三个出口（arbiterV2.admit / proactivityHub.submitIntent /
// proactivePipeline.submitProposal），彼此没有共同键。源数一旦从 3 涨到 N，
// "谁读到谁"的连线数就按 N² 涨——于是邮件说"提到搬家"、GoalRunner 说"搬家卡在第 3 步
// 等确认"，两句话谁也读不到对方，同一个目标被两层各说一遍。
//
// 修法（不是补丁，是架构）：
//  1. **一条总线 = SourceStore，不新建存储**。发现作为 `finding` 条目进同一条流，
//     白拿指纹去重、按天分区、实体倒排 findByEntity、保留期与 LRU。
//  2. **共同键 = subject**（目标用 goalId；其余用主体词），三源天然汇聚。
//  3. **"联系"由 findByEntity 自然产生**：findByEntity("搬家") 同时命中邮件里提到搬家和
//     GoalRunner 说卡在第 3 步——不需要任何两两耦合。
//  4. **单开口闸 = composeBeforeOpen**：任何出口在开口前读同 subject 的可读 finding +
//     实体命中上下文，零 LLM，并把读过的发现**预留**走（旁注不拼进正文，用户看到的是
//     出口自己那句话）。于是同一发现
//     在开口瞬间就不会被两个出口各说一遍；但"预留 ≠ 消费"——真说出口（delivered）才
//     结算成消费，被抑制/静默/丢弃则释放回总线（信息不蒸发）。"重复降档"从"另加一条
//     规则"变成"发现已被读走"的副作用。
//
// 边界：零 LLM；不新建存储；不动执行边界（launchTask / TaskHub 终态回调），执行仍由
// 既有链路负责，本层只管"发现怎么汇总、开口前读什么"。
import type { ProactiveImportance } from "./pipeline-types.js";
import { downgradeImportanceForRepeat, isCrossSourceRepeat } from "./goal-signal-bridge.js";
import type { DiscoveryFinding, SourceStore } from "./source-store.js";

/** 开口前读合成时的来源标签（把流名说成人话，正文里可读） */
const STREAM_LABEL: Record<string, string> = {
  mail: "邮件",
  schedule: "日历",
  message: "消息",
  finance: "账单",
  weather: "天气",
  shopping: "购物",
  location: "位置",
  screen: "屏幕",
  conversation: "对话",
  rhythm: "节律",
  file: "文件",
  goal: "目标",
  interest: "兴趣",
};

/** 主体词候选：连续汉字 2-6 字 / 拉丁-数字 ≥3 字符 */
const SUBJECT_RE = /[\u4e00-\u9fa5]{2,6}|[A-Za-z][A-Za-z0-9]{2,}/g;
/** 主体词停用（这些词当共同键毫无区分度，会把不相干的事绑到一起） */
const SUBJECT_STOP = new Set([
  "用户", "今天", "明天", "本周", "这周", "我的", "帮你", "帮忙", "一下", "现在", "已经",
  "消息", "提醒", "通知", "建议", "要不要", "可以", "需要", "正在", "目前",
]);
/** 主体词前缀噪声（"邮件提到三亚" 的主体词是「三亚」，不是「邮件提到三亚」） */
const SUBJECT_NOISE_PREFIX_RE =
  /^(?:邮件|消息|收到|来自|提到|关于|提醒|需要|发现|正在|已经|今天|明天|本周|这周|我的|帮你|帮忙|用户|计划|目标|要不要|有个|一个)+/;

/** 一次发现写入（缺 subject 时由 content 推主体词；推不出则不落账） */
export type DiscoveryWrite = {
  subject?: string;
  actorId?: string;
  /** 产出者标识（也是 composeBeforeOpen 里判定"是不是自己那句"的键） */
  source: string;
  content: string;
  at?: number;
  ttlMs?: number;
  entities?: string[];
};

/** 开口前读合成的入参 */
export type ComposeOpenInput<T extends ProactiveImportance> = {
  /** 共同键（缺省由 body 推主体词；推不出则跳过 finding 合并，只做实体联系） */
  subject?: string;
  /** 本次开口的产出者标识：同源的 finding 不再重复拼进正文（它就是要说的那句话本身） */
  ownSource?: string;
  actorId?: string;
  body: string;
  importance: T;
  /** 是否在请用户拍板（是则不参与重复降档——用户是阻塞点，价值不由"刚不刚说过"决定） */
  needsUser?: boolean;
  /** 显式实体词（缺省由 body 分词） */
  entities?: string[];
  /** 实体联系条数上限（缺省 2） */
  linkLimit?: number;
};

/** 开口前读合成的结果 */
export type ComposeOpenResult<T extends ProactiveImportance> = {
  /** 合成后的正文（零 LLM 模板拼接） */
  body: string;
  /** 合成后的等级（重复开口 + 非 needsUser → 降一档；否则原样） */
  importance: T;
  /** 实际使用的共同键（空串 = 没有共同键，本次只做了实体联系） */
  subject: string;
  /** 本次是不是"同一 subject 窗口内重复开口" */
  repeat: boolean;
  /** 被合并进来的他人发现（诊断/对比用） */
  merged: Array<{ source: string; content: string }>;
  /** 被合并进来的跨源实体联系（诊断/对比用） */
  linked: string[];
  /**
   * 本次读到的 finding 指纹（已在开口瞬间**预留**）。**没有消费**——消费/释放由
   * settle 决定：真说出口（delivered）→ commit；被抑制/丢弃/过期 → release 回总线；
   * deferred（入队等时刻）→ 维持预留，等那次真的投出去再 commit。
   * 语义差异很重要：被频控/静默挡下、或 deferred 后被丢弃的开口等于没说，
   * 它读走的发现应当回到总线上让下一个出口顺带说出来，而不是人间蒸发。
   */
  pendingFingerprints: string[];
};

// ─── 唯一开口入口（2026-10-19 三期）：把"登记 + 读合成 + 预留"收成一个动作 ───

declare const OPENED_BODY: unique symbol;
/**
 * 已过开口闸的正文（branded）。**唯一**值产出口是 openMouth()；投递出口
 * `ProactiveDeliveryService.deliver` 只接受它——于是"拿一句裸 string 直接发出去"
 * 在这一步**编译不过**：想主动开口，就只有先过 openMouth 这一条路。
 */
export type OpenedBody = string & { readonly [OPENED_BODY]: true };

/** 唯一开口入口入参：一次把"本次发现"写进总线 + 读合成（读走即预留） */
export type OpenMouthInput<T extends ProactiveImportance> = {
  subject?: string;
  actorId?: string;
  /** 本次开口的产出者标识（= composeBeforeOpen 的 ownSource） */
  source: string;
  /** 写进总线的本次发现正文（缺省 = body） */
  content?: string;
  /** 本次开口正文 */
  body: string;
  importance: T;
  needsUser?: boolean;
};

/** 开口句柄：branded 正文 + 读走的指纹 + 唯一结算通道（说不出 / 丢弃都必须经它） */
export type OpenMouth<T extends ProactiveImportance> = {
  readonly body: OpenedBody;
  readonly importance: T;
  readonly subject: string;
  readonly fingerprints: readonly string[];
  settle(disposition: "delivered" | "pending" | "dropped"): number;
};

/** 真的说出口的裁决结论（只有这个把预留转成"消费"）。
 *  与旧版的差别：**deferred 不再算消费**——它只是"入队等时刻"，队列里后续可能被静默
 *  清理/僵尸丢弃/去重顶掉；那些情况下发现必须回到总线，而不是被过早吞掉=蒸发。 */
const COMMIT_VERDICTS = new Set(["delivered"]);
/** 维持预留的裁决结论："还没说出去，但也不是失败"（入队等时机），预留继续挂着等真投递 */
const HOLD_VERDICTS = new Set(["deferred"]);

/** 开口时刻记账（目标侧接 GoalBoard.lastOpenedAt 以保跨重启语义；其余留在内存） */
export type OpenMarkStore = {
  lastOpenedAt(subject: string): number | undefined;
  markOpened(subject: string, at: number): void;
};

export type DiscoveryLayerDeps = {
  store: SourceStore;
  /** 目标侧开口记账（可选）：接上后 goalId 的"上次开口"跨重启仍有效 */
  goalOpens?: OpenMarkStore;
  nowFn?: () => number;
};

export class DiscoveryLayer {
  private readonly nowFn: () => number;
  /** 非目标 subject 的开口时刻（内存记账：跨源重复判定只在同进程内才有意义） */
  private readonly openedAt = new Map<string, number>();

  constructor(private readonly deps: DiscoveryLayerDeps) {
    this.nowFn = deps.nowFn ?? Date.now;
  }

  /** 登记一条发现（同 subject 未消费的同内容幂等）。返回是否落账 */
  write(input: DiscoveryWrite): boolean {
    const subject = (input.subject ?? primarySubjectOf(input.content) ?? "").trim();
    if (!subject) return false;
    return (
      this.deps.store.noteFinding({
        subject,
        source: input.source,
        content: input.content,
        ...(input.actorId ? { actorId: input.actorId } : {}),
        ...(input.at !== undefined ? { at: input.at } : {}),
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
        ...(input.entities?.length ? { entities: input.entities } : {}),
      }) !== null
    );
  }

  /** 读某 subject 未消费的发现（三源互读的唯一入口） */
  findingsFor(subject: string, opts: { actorId?: string } = {}): DiscoveryFinding[] {
    return this.deps.store.unconsumedFindings(subject, opts);
  }

  /** 全量未消费发现（不分主题；agent pulse 审阅材料读点，可见性口径同 findingsFor） */
  allUnconsumed(actorId?: string, limit = 6): DiscoveryFinding[] {
    return this.deps.store.allUnconsumedFindings(actorId, limit);
  }

  /** 跨源实体联系：给定实体词，一次拿到**所有来源**里提到它的条目 */
  linksFor(entity: string, limit = 3, actorId?: string): Array<{ stream: string; text: string }> {
    return this.deps.store
      .findByEntity(entity, { limit, ...(actorId ? { actorId } : {}) })
      .filter((h) => h.stream !== "finding")
      .map((h) => ({ stream: h.stream, text: (h.delta ?? h.entity).slice(0, 60) }));
  }

  /**
   * 单开口闸：开口前读合成。
   *
   * 顺序很关键：调用方**先 write 自己的发现，再 compose**——这样别的源刚登记的发现
   * 会被这一次开口一并带走（读走即标记，下一个出口不会再说一遍）。
   *
   * 合成是纯模板：正文原样输出，零 LLM；读到的发现只做预留，不拼成旁注。
   */
  composeBeforeOpen<T extends ProactiveImportance>(input: ComposeOpenInput<T>): ComposeOpenResult<T> {
    const now = this.nowFn();
    const base = String(input.body ?? "");
    const subject = (input.subject ?? primarySubjectOf(base) ?? "").trim();
    const entities = input.entities?.length ? input.entities : entitiesOf(base);

    // 汇总口径（共享发现层的核心）：**共同键 + 实体词**两条路一起走。
    //  - 同 subject：目标三源天然汇聚（goalId 一致）；
    //  - 实体命中：跨键联系（邮件的 subject 是「房东」、目标是 goalId，靠「搬家」相遇）。
    const gathered = new Map<string, DiscoveryFinding>();
    if (subject) {
      for (const f of this.deps.store.unconsumedFindings(subject, input.actorId ? { actorId: input.actorId } : {})) {
        gathered.set(f.fingerprint, f);
      }
    }
    for (const entity of entities.slice(0, 4)) {
      for (const f of this.deps.store.findingsByEntity(entity, {
        limit: 3,
        ...(input.actorId ? { actorId: input.actorId } : {}),
      })) {
        // 可读 = 既没被消费、也没被别的开口预留（"读走等裁决"期间对第二个口不可见）
        if (!this.deps.store.isFindingAvailable(f.fingerprint)) continue;
        if (f.at + f.ttlMs <= now) continue;
        if (!gathered.has(f.fingerprint)) gathered.set(f.fingerprint, f);
      }
    }
    const findings = [...gathered.values()];

    // 他人发现：同源的（自己那句本身）不重复拼；正文里已有的也不重复拼；并入条数设上限
    const merged: Array<{ source: string; content: string }> = [];
    const mergeLimit = input.linkLimit ?? 2;
    for (const f of findings) {
      if (merged.length >= mergeLimit) break;
      if (input.ownSource && f.source === input.ownSource) continue;
      if (base.includes(f.content)) continue;
      merged.push({ source: f.source, content: f.content });
    }

    // 实体联系：正文里出现的实体词，去别的流查"还有谁提过它"
    const linked: string[] = [];
    const limit = input.linkLimit ?? 2;
    for (const entity of (input.entities?.length ? input.entities : entitiesOf(base)).slice(0, 4)) {
      if (linked.length >= limit) break;
      for (const hit of this.linksFor(entity, 2, input.actorId)) {
        const line = `${STREAM_LABEL[hit.stream] ?? hit.stream}提到「${hit.text}」`;
        if (base.includes(line) || linked.includes(line) || merged.some((m) => m.content.includes(hit.text))) continue;
        linked.push(line);
        if (linked.length >= limit) break;
      }
    }

    // 合并进来的发现/实体联系只用于预留与诊断，**不拼进正文**：用户不该看到
    // 「（另：消息提到「…」）」这类系统旁注。读走即预留仍然生效（同一发现在
    // 开口瞬间对别的出口不可见），只是它不再以脚注形式出现在用户眼前。
    const body = base;

    // 重复开口判定：该 subject 刚被说过 + 这次不是请用户拍板 → 降一档
    // （previewOpen 只读「是否重复」，必须在 markOpened 之前调用）
    const { importance, repeat } = this.previewOpen(subject, input.importance, input.needsUser === true);
    if (subject) this.markOpened(subject, now);

    // 读走即**预留**（不等裁决）：读到的他人发现在本次开口裁决期间对别的出口不可见，
    // 于是"同一发现被两个出口各说一遍"在开口瞬间就挡住了；但预留≠消费——真说出口才
    // 由 settle（commit）转消费，被抑制/丢弃/过期则 release 回总线（信息不蒸发）。
    // Diagnostics/association are not expression. Legacy direct lanes may only
    // settle evidence literally present in their body. Reviewed batches pass
    // explicit used IDs through the pipeline and do not enter this inference path.
    const fingerprints = findings.filter((f) => base.includes(f.content)).map((f) => f.fingerprint);
    if (fingerprints.length) this.deps.store.reserveFindings(fingerprints);
    return { body, importance, subject, repeat, merged, linked, pendingFingerprints: fingerprints };
  }

  /**
   * 无副作用的等级预览（开口闸**之前**派生 urgency 用）：只读"该 subject 是否刚说过"，
   * 不登记开口、不读发现。真实合成与记账只在 composeBeforeOpen（单一入口）发生一次。
   */
  previewOpen<T extends ProactiveImportance>(
    subject: string,
    importance: T,
    needsUser = false,
  ): { importance: T; repeat: boolean } {
    const key = String(subject ?? "").trim();
    const repeat = key ? isCrossSourceRepeat(this.lastOpenedAt(key), this.nowFn()) : false;
    // 收窄断言安全：降档只沿阶梯向下走一格（critical→high→medium→low），绝不升档
    const graded = (repeat && !needsUser
      ? downgradeImportanceForRepeat(importance, { needsUser: false })
      : importance) as T;
    return { importance: graded, repeat };
  }

  /**
   * 按"开口最终去向"结算预留（管道 decide 在提案落定后调用）：
   *   delivered → 转消费（下次不再说）；pending → 维持预留（等真投递）；dropped → 释放回总线。
   * 这是"读走 ≠ 说出"的解耦落点。
   */
  settle(fingerprints: string[], disposition: "delivered" | "pending" | "dropped"): number {
    if (!fingerprints.length) return 0;
    if (disposition === "delivered") return this.deps.store.commitFindings(fingerprints);
    if (disposition === "pending") return 0;
    return this.deps.store.releaseFindings(fingerprints);
  }

  /**
   * 唯一开口入口（2026-10-19 三期）：登记本次发现 → 读合成（读走即预留）→ 返回句柄。
   * 管道出口与顺嘴搭车出口**都只调它**；返回的 body 是 branded 的 OpenedBody，投递出口
   * 只接受它。于是"绕开这道闸把主动内容说给用户"在编译层就不成立——不是靠约定，
   * 是类型上根本拿不到可以投递的正文。结算同样只能经句柄（说不出/丢弃都要归位）。
   */
  openMouth<T extends ProactiveImportance>(input: OpenMouthInput<T>): OpenMouth<T> {
    const subject = (input.subject ?? primarySubjectOf(input.body) ?? "").trim();
    this.write({
      subject,
      actorId: input.actorId,
      source: input.source,
      content: input.content ?? input.body,
    });
    const composed = this.composeBeforeOpen({
      subject,
      ownSource: input.source,
      actorId: input.actorId,
      body: input.body,
      importance: input.importance,
      needsUser: input.needsUser === true,
    });
    const fingerprints = composed.pendingFingerprints;
    return {
      // 收窄断言：brand 是名义类型，值不变量由"只有本方法产出"保证
      body: composed.body as OpenedBody,
      importance: composed.importance,
      subject: composed.subject,
      fingerprints,
      settle: (disposition) => this.settle(fingerprints, disposition),
    };
  }

  /**
   * 按仲裁结论结算（verdict 版 API；管道之外的调用点/测试用）。映射：
   *   delivered → 消费；deferred → 维持预留；其余（suppressed/silenced/throttled/
   *   expired/merged/…）→ 释放回总线。被抑制/静默/被去重丢弃的开口等于没说。
   */
  noteSpoken(fingerprints: string[], verdict: string, at = this.nowFn()): number {
    if (!fingerprints.length) return 0;
    if (COMMIT_VERDICTS.has(verdict)) return this.deps.store.commitFindings(fingerprints, at);
    if (HOLD_VERDICTS.has(verdict)) return 0;
    return this.deps.store.releaseFindings(fingerprints);
  }

  /** 某 subject 上次开口时刻（外部记账优先，保证 goalId 跨重启语义） */
  lastOpenedAt(subject: string): number | undefined {
    const key = String(subject ?? "").trim();
    if (!key) return undefined;
    const ext = this.deps.goalOpens?.lastOpenedAt(key);
    const own = this.openedAt.get(key);
    if (ext === undefined) return own;
    if (own === undefined) return ext;
    return Math.max(ext, own);
  }

  private markOpened(subject: string, at: number): void {
    this.openedAt.set(subject, at);
    this.deps.goalOpens?.markOpened(subject, at);
  }

  /** 台账快照（诊断面板：与 SourceStore.stats().findings 同源，另附 subject 数） */
  stats(): { subjects: number; pending: number; consumed: number; openedSubjects: number } {
    return { ...this.deps.store.findingStats(), openedSubjects: this.openedAt.size };
  }
}

/**
 * 主体词推断（零 LLM）：正文里最"像实体"的词，就是这件事的共同键。
 *
 * 启发式口径：剥掉"邮件/提到/关于"这类前缀噪声后，**优先 2 字汉字**（中文实体
 * 普遍是双字：三亚 / 搬家 / 机票 / 房东），4 字以内才收，超长的一律判为句子碎片
 * 直接丢弃。丢弃是有意为之：没有共同键时只做实体联系（findByEntity 会把"谁还提过
 * 这件事"自然串起来），比给一个假键（让不相干的事被强行合并）安全得多。
 *
 * 所以调用方**能给 subject 就给**（邮件 subject 字段、目标 goalId 都是精确键），
 * 推断只兜底。
 */
export function primarySubjectOf(text: string): string | null {
  const runs = String(text ?? "").match(SUBJECT_RE) ?? [];
  const cands = runs
    .map(cleanSubjectRun)
    // 汉字只收 2-4 字：更长的一定是句子碎片（"搬家要提前"/"一周预约电梯"），
    // 拿它当共同键会把不相干的事绑到一起——宁可不给键（退回实体联系），
    // 也不给一个假键。拉丁/数字串（review / iphone15）按原样收。
    .filter((r) => (isCjk(r) ? r.length >= 2 && r.length <= 4 : r.length >= 3) && !SUBJECT_STOP.has(r));
  if (cands.length === 0) return null;
  // 汉字优先、短的优先（中文实体普遍 2 字："三亚"/"搬家"/"机票"）；拉丁串排后
  cands.sort((a, b) => Number(isCjk(b)) - Number(isCjk(a)) || a.length - b.length);
  return cands[0];
}

/** 剥前缀噪声（"邮件提到三亚" → "三亚"；剥不动则原样返回） */
function cleanSubjectRun(run: string): string {
  let r = run.trim();
  for (let i = 0; i < 3; i++) {
    const next = r.replace(SUBJECT_NOISE_PREFIX_RE, "");
    if (next === r || next.length === 1) break;
    r = next;
  }
  return r;
}

function isCjk(s: string): boolean {
  return /^[\u4e00-\u9fa5]/.test(s);
}

/** 正文实体词（与 SourceStore 倒排同源纪律：汉字 2 字滑窗 + 拉丁整词） */
export function entitiesOf(text: string): string[] {
  const out = new Set<string>();
  for (const run of String(text ?? "").match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9]{2,}/g) ?? []) {
    if (/^[A-Za-z]/.test(run)) {
      out.add(run.toLowerCase());
      continue;
    }
    if (run.length <= 2) {
      out.add(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
  }
  return [...out].filter((t) => !SUBJECT_STOP.has(t));
}
