/**
 * 快递追踪服务（2026-12-13）—— 这一个服务是「单号 → 状态 → 推送」的唯一真相源。
 *
 * 四件事：
 *   1. **登记**：动态页贴单号或被动短信/通知里识别到 → 建记录，
 *      立刻查一次。认不出承运商时走智能识别；顺丰/中通缺手机号后四位就如实要。
 *   2. **刷新**：扫描（事件驱动 + 低频兜底）或用户打开动态页时查询 → 更新节点、
 *      状态、取件码、柜机、快递员，并决定「这是不是一个值得说的新变化」。
 *   3. **被动并入**：同一单号的后续短信（「已签收」）不再被台账去重丢掉，
 *      而是并进记录；文本能推出的状态**只往前走**（不回退），推不出的不瞎猜。
 *   4. **广播**：状态变化写进 `pendingPush`，由 ParcelStatusReporter 转成提案；
 *      推送成功才把状态记进 `pushedStatuses`（一个状态只推一次）。
 *
 * 账号隔离：每条记录都带 actorId；所有读路径先核对归属，写路径归属不符返回 null。
 */
import { actorScopedKey } from "../../agent/actor-scope.js";
import { isEphemeralActorId } from "../../agent/actor-id.js";
import type { ParcelTrackingProvider } from "./provider.js";
import type { ParcelQueryResult } from "./kuaidi100-client.js";
import type {
  ParcelTrackingRecord,
  ParcelTrackingState,
  ParcelTrackedView,
  ParcelNode,
} from "./parcel-record.js";
import type { ParcelTrackingStore } from "./parcel-tracking-store.js";
import {
  CARRIERS_REQUIRING_PHONE,
  PARCEL_STATUS_LABEL,
  isParcelStatusRegression,
  parcelCarrierStyle,
  type ParcelStatus,
} from "./parcel-status.js";
import {
  computeNextScanAt,
  DEFAULT_PARCEL_SCAN_POLICY,
  isDailyCapReached,
  localDayKey,
  pickDueRecords,
  readParcelScanPolicyFromEnv,
  todayQueries,
  actorQueriesToday,
  type ParcelScanPolicy,
} from "./scan-policy.js";
import {
  extractParcelTextSignals,
  looksLikeTrackingNo,
  normalizeTrackingNo,
} from "./parcel-text-signals.js";

/** 一次登记 / 刷新之后的结论（工具回执、被动入口、扫描器都读它） */
export type ParcelUpdateOutcome = {
  ok: boolean;
  record: ParcelTrackingRecord | null;
  /** 状态是否变了（变了才有推送） */
  statusChanged: boolean;
  /** 新状态（statusChanged 时） */
  previousStatus?: ParcelStatus;
  /** 是否第一次登记 */
  created?: boolean;
  /** 查询失败时的类型化原因（need_phone / no_track / rate_limited / balance_exhausted / network / not_configured） */
  error?:
    | "need_phone"
    | "no_track"
    | "rate_limited"
    | "balance_exhausted"
    | "not_configured"
    | "not_found"
    | "network"
    | "disabled"
    | "invalid_tracking_no";
  /** 人话说明（回执与界面提示用） */
  message?: string;
};

export type ParcelTrackingServiceOptions = {
  store: ParcelTrackingStore;
  /** 数据源（null = 追踪整体关闭；被动台账仍工作） */
  provider: ParcelTrackingProvider | null;
  now?: () => number;
  policy?: ParcelScanPolicy;
  /** 日志 */
  log?: (message: string) => void;
};

export class ParcelTrackingService {
  private readonly store: ParcelTrackingStore;
  private readonly provider: ParcelTrackingProvider | null;
  private readonly nowFn: () => number;
  readonly policy: ParcelScanPolicy;
  private readonly log: (message: string) => void;
  /** 「余额耗尽」全局熔断：快递100 没钱了，所有账号都别再打接口（每 30 分钟重试一次探活） */
  private balanceExhaustedUntil = 0;

  constructor(opts: ParcelTrackingServiceOptions) {
    this.store = opts.store;
    this.provider = opts.provider;
    this.nowFn = opts.now ?? Date.now;
    this.policy = opts.policy ?? readParcelScanPolicyFromEnv();
    this.log = opts.log ?? ((m) => console.log(m));
  }

  /** 追踪是否可用（没配数据源 / 被关闭 → false，被动台账照旧） */
  get enabled(): boolean {
    return this.provider !== null && this.provider.isConfigured();
  }

  get providerName(): string | null {
    return this.provider?.name ?? null;
  }

  /** 读一个用户的状态（归属不符返回空态） */
  state(actorId: string): ParcelTrackingState {
    return this.store.load(actorId);
  }

  /** 列出该用户正在盯的运单（新→旧） */
  list(actorId: string): ParcelTrackingRecord[] {
    return [...this.store.load(actorId).records].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 找一条记录（归属必须一致） */
  get(actorId: string, trackingNo: string): ParcelTrackingRecord | null {
    const key = normalizeTrackingNo(trackingNo);
    return this.store.load(actorId).records.find((r) => r.trackingNo === key) ?? null;
  }

  /** 有追踪数据的账号（扫描器枚举） */
  actorIds(): string[] {
    return this.store.actorIds();
  }

  /** 设置默认手机号后四位（用户「我的是 1234」） */
  setPhoneTail(actorId: string, phoneTail: string | null): boolean {
    const state = this.store.load(actorId);
    if (!state.actorId) return false;
    const tail = (phoneTail ?? "").replace(/\D/g, "").slice(-4);
    return this.store.save({
      ...state,
      settings: { ...state.settings, ...(tail ? { phoneTail: tail } : { phoneTail: null }) },
    });
  }

  /**
   * 登记一个单号并立刻查一次（动态页「加一个」）。
   *
   * @param input.com 可选：用户直接给了快递公司（中文名或代号）
   * @param input.phoneTail 可选：收/寄件人手机号后四位（顺丰/中通必须）
   */
  async track(
    actorId: string,
    input: { trackingNo: string; com?: string | null; phoneTail?: string | null; source?: ParcelTrackingRecord["source"]; itemLabel?: string | null },
  ): Promise<ParcelUpdateOutcome> {
    const key = normalizeTrackingNo(input.trackingNo);
    if (!looksLikeTrackingNo(key)) {
      return { ok: false, record: null, statusChanged: false, error: "invalid_tracking_no", message: "这不像快递单号（至少 6 位数字字母）" };
    }
    if (isEphemeralActorId(actorId)) {
      return { ok: false, record: null, statusChanged: false, error: "invalid_tracking_no", message: "当前身份不能长期保存快递信息，请先登录" };
    }
    const existing = this.get(actorId, key);
    const state = this.store.load(actorId);
    const phoneTail =
      (input.phoneTail ?? "").replace(/\D/g, "").slice(-4) ||
      existing?.phoneTail ||
      state.settings.phoneTail ||
      null;

    const created = !existing;
    const record: ParcelTrackingRecord =
      existing ?? {
        actorId,
        trackingNo: key,
        displayNo: key,
        carrierCode: null,
        carrierName: null,
        status: "pending",
        statusChangedAt: this.nowFn(),
        pushedStatuses: [],
        nodes: [],
        nextScanAt: this.nowFn(),
        dailyQueries: 0,
        dailyKey: localDayKey(this.nowFn()),
        createdAt: this.nowFn(),
        updatedAt: this.nowFn(),
        source: input.source ?? "chat",
        pendingPush: null,
      };
    if (input.com) {
      const style = parcelCarrierStyle(input.com, input.com);
      record.carrierCode = this.carrierCodeOf(input.com);
      record.carrierName = style.name;
    }
    if (phoneTail) record.phoneTail = phoneTail;

    const outcome = await this.refresh(actorId, record, { force: true, fromTrack: created });
    const savedRaw = outcome.record ?? record;
    // 商品/备注名：给了才写（空值不覆盖既有备注）；登记失败留记录时也带上，补查不再丢
    const label = (input.itemLabel ?? "").trim().slice(0, 30);
    if (label) savedRaw.itemLabel = label;
    const saved = this.upsert(actorId, savedRaw);
    return { ...outcome, record: saved, created };
  }

  /**
   * 被动信号并入（onParcelSignal）：短信/邮件/通知里识别到的快递内容。
   *
   * 与台账去重的关键差别：**同单号的后续短信也要处理**。所以这里不看条目是否新增，
   * 只看：
   *   - 该单号已在追踪里 → 并入最新节点/取件码/柜机，状态只往前走；
   *   - 没在追踪里 → 建一条记录（这样「已签收」短信也能让追踪知道这件事结束了）。
   */
  ingestSignal(input: {
    actorId: string;
    trackingNo?: string | null;
    pickupCode?: string | null;
    carrier?: string | null;
    text: string;
    at?: number;
    source: ParcelTrackingRecord["source"];
    /** 台账条目 id（「已取件」时一并划掉台账） */
    ledgerEntryId?: string | null;
  }): ParcelUpdateOutcome | null {
    const at = input.at ?? this.nowFn();
    const signals = extractParcelTextSignals(input.text, at);
    const rawNo = normalizeTrackingNo(input.trackingNo ?? "");
    if (!looksLikeTrackingNo(rawNo)) {
      // 没有单号的取件通知：不建追踪记录（动态页把它们排在追踪卡后面单列），
      // 但如果用户有唯一一个待取运单，把取件码补给它——这是最有用的猜测，且可撤销。
      if (input.pickupCode) this.attachPickupCodeToSingleAwaiting(input.actorId, input.pickupCode, signals);
      return null;
    }
    if (isEphemeralActorId(input.actorId)) return null;

    const existing = this.get(input.actorId, rawNo);
    const pickupCode = input.pickupCode?.trim() || signals.pickupCode;
    if (!existing) {
      const now = this.nowFn();
      const style = parcelCarrierStyle(null, input.carrier ?? null);
      const status = signals.status ?? "pending";
      const record: ParcelTrackingRecord = {
        actorId: input.actorId,
        trackingNo: rawNo,
        displayNo: rawNo,
        carrierCode: null,
        carrierName: input.carrier ? style.name : null,
        status,
        statusChangedAt: at,
        // 被动短信只会「第一次知道这个单号」，这一条本身就是新的——算已推送，
        // 真正的状态变化交给后续查询来发现（否则一条短信就能触发两次开口）
        pushedStatuses: [status],
        nodes: [{ at: new Date(at).toISOString(), text: input.text.slice(0, 300) }],
        ...(pickupCode ? { pickupCode } : {}),
        ...(signals.locker ? { locker: signals.locker } : {}),
        ...(signals.courier ? { courier: signals.courier } : {}),
        nextScanAt: at,
        dailyQueries: 0,
        dailyKey: localDayKey(at),
        createdAt: now,
        updatedAt: now,
        source: input.source,
        ...(input.ledgerEntryId ? { ledgerEntryId: input.ledgerEntryId } : {}),
        pendingPush: null,
      };
      this.upsert(input.actorId, record);
      return { ok: true, record, statusChanged: false, created: true };
    }

    // 已在追踪里：并入文本信号（同单号的「已签收」不会再被台账去重挡掉）
    const before = existing.status;
    let next = existing;
    if (pickupCode && !next.pickupCode) next = { ...next, pickupCode };
    if (signals.locker) next = { ...next, locker: { ...next.locker, ...signals.locker } };
    if (signals.courier && !next.courier) next = { ...next, courier: signals.courier };
    if (input.ledgerEntryId && !next.ledgerEntryId) next = { ...next, ledgerEntryId: input.ledgerEntryId };
    if (signals.status && signals.status !== next.status) {
      const regression = isParcelStatusRegression(next.status, signals.status);
      next = this.applyStatus(next, signals.status, at, { allowRegression: regression && signals.status === "returned" });
    }
    const latestNode = next.nodes[0];
    const textIso = new Date(at).toISOString();
    if (!latestNode || Math.abs(Date.parse(latestNode.at) - at) > 60_000) {
      next = { ...next, nodes: [{ at: textIso, text: input.text.slice(0, 300) }, ...next.nodes].slice(0, 40) };
    }
    next = { ...next, updatedAt: this.nowFn() };
    const saved = this.upsert(input.actorId, next);
    const statusChanged = !!saved && saved.status !== before;
    return {
      ok: true,
      record: saved,
      statusChanged,
      ...(statusChanged ? { previousStatus: before } : {}),
    };
  }

  /**
   * 刷新一条运单（查一次数据源并合并）。
   *
   * @param force 忽略 nextScanAt / 每日上限（用户刚登记、刚点开页面）；仍受「终态不再查」约束
   * @param fromTrack 这是「用户刚登记后的第一次查询」：查到的状态就是用户眼下看到的状态，
   *                  记成已推送——不当成需要主动开口的新变化（否则第一次扫描会为同一个
   *                  状态再弹一条「你的快递在运输中」，而用户刚刚才让它查过）
   */
  async refresh(
    actorId: string,
    record: ParcelTrackingRecord,
    opts: { force?: boolean; fromTrack?: boolean } = {},
  ): Promise<ParcelUpdateOutcome> {
    if (record.actorId !== actorId) {
      return { ok: false, record: null, statusChanged: false, error: "invalid_tracking_no", message: "这个快递不属于当前账号" };
    }
    if (!this.provider) {
      return { ok: false, record, statusChanged: false, error: "disabled", message: "快递追踪已关闭" };
    }
    if (!this.provider.isConfigured()) {
      return { ok: false, record, statusChanged: false, error: "not_configured", message: "快递查询未配置（没有可用的数据源）" };
    }
    const now = this.nowFn();
    const wasDone = this.isDone(record);
    if (wasDone && !opts.force) {
      return { ok: true, record, statusChanged: false };
    }
    if (!opts.force) {
      const actorToday = actorQueriesToday(this.store.load(actorId).records, now);
      if (actorToday >= this.policy.perActorDailyCap || isDailyCapReached(record, now, this.policy)) {
        // 查够了：不失败、不改状态，只把下次扫描推到明天（避免每轮都到期）
        const tomorrow = new Date(now);
        tomorrow.setHours(24, 0, 5, 0);
        return { ok: true, record: { ...record, nextScanAt: tomorrow.getTime(), updatedAt: now }, statusChanged: false };
      }
    }
    if (this.balanceExhaustedUntil > now) {
      return { ok: false, record, statusChanged: false, error: "balance_exhausted", message: "快递100 查询余额已耗尽，已暂停自动查询" };
    }
    return this.queryAndMerge(actorId, record, now, { force: opts.force === true, fromTrack: opts.fromTrack === true });
  }

  /**
   * 查询并合并一条运单（不判到期/上限——那些在 refresh 里，这里只管「查一次 + 合并」）。
   * 被动入口（短信里有新进展）走这条：不烧每日查询额度，也不推进扫描节奏。
   */
  private async queryAndMerge(
    actorId: string,
    record: ParcelTrackingRecord,
    now: number,
    opts: { force: boolean; fromTrack: boolean },
  ): Promise<ParcelUpdateOutcome> {
    const phone = record.phoneTail ?? this.store.load(actorId).settings.phoneTail ?? null;
    let result: ParcelQueryResult;
    try {
      result = await this.provider!.query({ com: record.carrierCode, num: record.trackingNo, phone });
    } catch (err) {
      result = { ok: false, error: "network", message: err instanceof Error ? err.message : String(err) };
    }

    const dailyKey = localDayKey(now);
    const counted: ParcelTrackingRecord = {
      ...record,
      dailyKey,
      dailyQueries: (record.dailyKey === dailyKey ? record.dailyQueries : 0) + 1,
    };

    if (!result.ok) {
      if (result.error === "balance_exhausted") {
        // 全局熔断 30 分钟，并告警一次
        this.balanceExhaustedUntil = now + 30 * 60_000;
        this.log("[ParcelTracking] 快递100 查询余额耗尽：已暂停所有自动查询 30 分钟，请充值");
      }
      const nextScanAt =
        result.error === "rate_limited" || result.error === "balance_exhausted"
          ? computeNextScanAt(now, counted.status, this.policy, { pickedUpAt: counted.pickedUpAt, failed: false })
          : computeNextScanAt(now, counted.status, this.policy, { pickedUpAt: counted.pickedUpAt, failed: true });
      const failed: ParcelTrackingRecord = {
        ...counted,
        nextScanAt,
        updatedAt: now,
        lastQuery: { at: new Date(now).toISOString(), result: result.error, message: result.message },
      };
      return {
        ok: false,
        record: failed,
        statusChanged: false,
        error: result.error,
        message: result.message,
      };
    }

    // ── 成功：合并节点 / 状态 / 快递员 / 承运商 ──
    let next: ParcelTrackingRecord = {
      ...counted,
      carrierCode: counted.carrierCode ?? (result.com || null),
      carrierName: counted.carrierName ?? parcelCarrierStyle(result.com, result.com).name,
      lastQuery: { at: new Date(now).toISOString(), result: "ok" },
    };
    if (result.courier) next = { ...next, courier: { ...next.courier, ...result.courier } };
    // 品牌 logo / 当前城市：通道给了就更新，没给保留上一次的值（快递100 通道没有这两个字段）
    if (result.carrierLogo && result.carrierLogo !== next.carrierLogo) {
      next = { ...next, carrierLogo: result.carrierLogo };
    }
    if (result.currentCity && result.currentCity !== next.currentCity) {
      next = { ...next, currentCity: result.currentCity };
    }
    next = this.mergeNodes(next, result.nodes);
    // 轨迹原文里的取件码/柜机：查询结果比短信更新，覆盖旧的空值
    const combined = result.nodes.slice(0, 3).map((n) => n.text).join("\n");
    const textSignals = extractParcelTextSignals(combined, now);
    if (textSignals.pickupCode) next = { ...next, pickupCode: textSignals.pickupCode };
    if (textSignals.locker) next = { ...next, locker: { ...next.locker, ...textSignals.locker } };

    const before = record.status;
    const changed = result.status !== before;
    if (changed) next = this.applyStatus(next, result.status, now);
    if (opts.fromTrack) {
      // 登记后的第一次查询：用户眼前拿到的就是这个状态，记成已推送
      next = { ...next, pushedStatuses: [...new Set([...next.pushedStatuses, next.status])], pendingPush: null };
    }
    next = {
      ...next,
      nextScanAt: computeNextScanAt(now, next.status, this.policy, { pickedUpAt: next.pickedUpAt }),
      updatedAt: now,
    };
    return {
      ok: true,
      record: next,
      // 终态（签收/退回）本身就是这条运单的最后一次变化，值得说一次；
      // 已取件之后的状态变化不再开口（用户已经把包裹拿走了）。所以这里用
      // 更新后的记录判终态，只有「已取件」才压掉推送。
      statusChanged: changed && !opts.fromTrack && !next.pickedUpAt,
      ...(changed ? { previousStatus: before } : {}),
    };
  }

  /**
   * 扫描一批到期运单（ParcelTrackingSensor 的 collect 调它）。
   * 返回状态发生变化的运单（含所属账号），由汇报器转成提案。
   *
   * 除了记录本身，还带回「该状态是否已推送」的判定结果（`pushed`）：
   * 汇报器据此判断，而不是回头看调用方手里那份可能已经不新鲜的快照——
   * 同一轮里前一个账号的 markPushed 写回盘之后，后一个账号手里的对象里
   * pushedStatuses 还是旧的；用旧快照判「没推过」会把同一状态推两遍。
   */
  async scanDue(
    actorIds: readonly string[],
  ): Promise<
    Array<{ actorId: string; record: ParcelTrackingRecord; previousStatus: ParcelStatus; pushed: boolean }>
  > {
    const now = this.nowFn();
    const changed: Array<{
      actorId: string;
      record: ParcelTrackingRecord;
      previousStatus: ParcelStatus;
      pushed: boolean;
    }> = [];
    for (const actorId of actorIds) {
      const state = this.store.load(actorId);
      if (state.actorId !== actorId || state.records.length === 0) continue;
      const due = pickDueRecords(state.records, now, this.policy);
      if (due.length === 0) continue;
      let quota = this.policy.perActorDailyCap - actorQueriesToday(state.records, now);
      for (const candidate of due) {
        if (quota <= 0) break;
        // 每次查询前**重新读一次**这条记录：同一轮里别的账号/汇报器可能已经写过盘。
        const record = this.get(actorId, candidate.trackingNo);
        if (!record || this.isDone(record) || record.nextScanAt > now) continue;
        const outcome = await this.refresh(actorId, record);
        quota -= 1;
        const saved = outcome.record ? this.upsert(actorId, outcome.record) : null;
        if (saved && outcome.statusChanged && outcome.previousStatus) {
          // 落盘之后再看一眼：这个状态是否已经被推送过（含本轮更早的写入）
          const latest = this.get(actorId, saved.trackingNo) ?? saved;
          changed.push({
            actorId,
            // 带最新的 pushedStatuses 给汇报器（它拿这条 markPushed 写回）
            record: latest,
            previousStatus: outcome.previousStatus,
            pushed: latest.pushedStatuses.includes(latest.status),
          });
        }
      }
    }
    return changed;
  }

  /**
   * 用户点「已取件」（通知按钮 / 动态页按钮）：写已取件标记 + 终止扫描。
   * 归属不符返回 null（路由层据此 403）。
   */
  markPickedUp(actorId: string, trackingNo: string): ParcelTrackingRecord | null {
    const record = this.get(actorId, trackingNo);
    if (!record) return null;
    if (record.pickedUpAt) return record;
    const now = this.nowFn();
    const next: ParcelTrackingRecord = {
      ...record,
      pickedUpAt: now,
      statusChangedAt: now,
      nextScanAt: now + 365 * 24 * 60 * 60_000,
      updatedAt: now,
    };
    return this.upsert(actorId, next);
  }

  /** 用户不盯了（删掉一条） */
  remove(actorId: string, trackingNo: string): boolean {
    const state = this.store.load(actorId);
    const key = normalizeTrackingNo(trackingNo);
    const records = state.records.filter((r) => r.trackingNo !== key);
    if (records.length === state.records.length) return false;
    return this.store.save({ ...state, records });
  }

  /**
   * 推送成功回调：把该状态记进 pushedStatuses（一个状态只推一次），清掉 pendingPush。
   *
   * `record` 传调用方手里的那条（扫描器 `scanDue()` 刚刷新出来的）——它带着新状态，
   * 而存储里还是旧的；回头 `get()` 重新读一条旧记录再叠加会把新状态丢掉。
   * 归属不符静默返回 false。
   */
  markPushed(
    actorId: string,
    trackingNo: string,
    status: ParcelStatus,
    record?: ParcelTrackingRecord,
  ): boolean {
    const base = record && record.actorId === actorId ? record : this.get(actorId, trackingNo);
    if (!base) return false;
    const pushed = base.pushedStatuses.includes(status)
      ? base.pushedStatuses
      : [...base.pushedStatuses, status].slice(-12);
    const saved = this.upsert(actorId, {
      ...base,
      pushedStatuses: pushed,
      pendingPush: null,
      updatedAt: this.nowFn(),
    });
    return !!saved;
  }

  /** 把一条（可能还没落盘的）记录写回；归属不符返回 null */
  saveRecord(record: ParcelTrackingRecord): ParcelTrackingRecord | null {
    return this.upsert(record.actorId, record);
  }

  /** 已经推送过的状态（汇报器据此判「这条是不是新变化」） */
  hasPushed(record: ParcelTrackingRecord, status: ParcelStatus): boolean {
    return record.pushedStatuses.includes(status);
  }

  /**
   * 客户端投影（动态页 `parcels.tracked[]` 与推送卡 `extra.parcel` 共用）。
   * 时间是 ISO；时间轴最多 8 条；没有坐标就明确给 null（前端据此不画地图卡）。
   */
  toView(record: ParcelTrackingRecord, opts: { timeline?: number } = {}): ParcelTrackedView {
    const style = parcelCarrierStyle(record.carrierCode, record.carrierName);
    const latest = record.nodes[0];
    // 坐标算不出就不给（计划：算不出距离/位置就不显示地图卡）——
    // 最新节点没坐标时沿时间轴往前找一个有坐标的，仍找不到才是 null
    const withCoord = record.nodes.find((n) => typeof n.lat === "number" && typeof n.lng === "number");
    const lat = typeof record.latestLat === "number" ? record.latestLat : (withCoord?.lat ?? null);
    const lng = typeof record.latestLng === "number" ? record.latestLng : (withCoord?.lng ?? null);
    return {
      trackingNo: record.trackingNo,
      displayNo: record.displayNo || record.trackingNo,
      carrierCode: record.carrierCode,
      carrierName: record.carrierName ?? (record.carrierCode ? style.name : null),
      carrierLogo: record.carrierLogo ?? null,
      currentCity: record.currentCity ?? null,
      status: record.status,
      statusLabel: PARCEL_STATUS_LABEL[record.status],
      statusChangedAt: new Date(record.statusChangedAt).toISOString(),
      pickupCode: record.pickupCode ?? null,
      pickedUp: !!record.pickedUpAt,
      locker: record.locker ?? null,
      courier: record.courier ?? null,
      latestLat: lat,
      latestLng: lng,
      latestText: latest?.text ?? null,
      latestAt: latest?.at ?? null,
      timeline: record.nodes.slice(0, opts.timeline ?? 8).map((n) => ({
        at: n.at,
        text: n.text,
        ...(n.area ? { area: n.area } : {}),
        ...(n.statusText ? { statusText: n.statusText } : {}),
      })),
      freeUntil: record.locker?.freeUntil ?? null,
      updatedAt: new Date(record.updatedAt).toISOString(),
      itemLabel: record.itemLabel ?? null,
    };
  }

  /** 该用户是否已经在盯这个单号（被动汇报器据此决定要不要让出快递通知） */
  isTracking(actorId: string, trackingNo: string | null | undefined): boolean {
    if (!trackingNo) return false;
    return !!this.get(actorId, trackingNo);
  }

  /** 推送去重键（带用户：同一单号在两个账号下各推各的） */
  dedupKeyOf(actorId: string, trackingNo: string, status: ParcelStatus): string {
    return `parcel_status:${actorScopedKey(actorId, normalizeTrackingNo(trackingNo), status)}`;
  }

  /** 扫描间隔的「最早到期」（传感器 nextIntervalMs 用） */
  earliestDueAt(): number | null {
    let earliest: number | null = null;
    for (const actorId of this.store.actorIds()) {
      for (const r of this.store.load(actorId).records) {
        if (this.isDone(r)) continue;
        if (earliest === null || r.nextScanAt < earliest) earliest = r.nextScanAt;
      }
    }
    return earliest;
  }

  // ───────────────────────── 内部 ─────────────────────────

  private isDone(record: ParcelTrackingRecord): boolean {
    return !!record.pickedUpAt || record.status === "delivered" || record.status === "returned";
  }

  /** 写回一条记录（归属核验 + 持久化）；失败返回 null */
  private upsert(actorId: string, record: ParcelTrackingRecord): ParcelTrackingRecord | null {
    if (record.actorId !== actorId) return null;
    const state = this.store.load(actorId);
    if (state.actorId !== actorId) return null;
    const records = state.records.slice();
    const idx = records.findIndex((r) => r.trackingNo === record.trackingNo);
    if (idx >= 0) records[idx] = record;
    else records.push(record);
    const ok = this.store.save({ ...state, records });
    return ok ? record : null;
  }

  /** 应用新状态：只有「向前走」或明确允许时才改，并记 pendingPush */
  private applyStatus(
    record: ParcelTrackingRecord,
    next: ParcelStatus,
    at: number,
    opts: { allowRegression?: boolean } = {},
  ): ParcelTrackingRecord {
    if (record.status === next) return record;
    if (!opts.allowRegression && isParcelStatusRegression(record.status, next)) return record;
    return {
      ...record,
      status: next,
      statusChangedAt: at,
      // 变了但还没推出去：汇报器读这个字段决定要不要开口
      pendingPush: { status: next, at },
    };
  }

  /** 合并节点（同 at+text 视为同一条；新节点插到最前，最多 40 条），更新最新坐标 */
  private mergeNodes(record: ParcelTrackingRecord, incoming: ParcelNode[]): ParcelTrackingRecord {
    const keyOf = (n: ParcelNode) => `${n.at}|${n.text}`;
    const seen = new Set(record.nodes.map(keyOf));
    const incomingByKey = new Map(incoming.map((n) => [keyOf(n), n]));
    const fresh = incoming.filter((n) => {
      const key = keyOf(n);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // 已存的老节点没有 statusText（2026-12-31 新接入）：同一节点这次带回中文状态就补上
    const existing = record.nodes.map((n) => {
      if (n.statusText) return n;
      const statusText = incomingByKey.get(keyOf(n))?.statusText;
      return statusText ? { ...n, statusText } : n;
    });
    const nodes = [...fresh, ...existing]
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 40);
    const withCoord = nodes.find((n) => typeof n.lat === "number" && typeof n.lng === "number");
    return {
      ...record,
      nodes,
      ...(withCoord ? { latestLat: withCoord.lat, latestLng: withCoord.lng } : {}),
    };
  }

  /** 没有单号的取件短信：若用户恰好只有一个待取运单且还没取件码，把码补给它 */
  private attachPickupCodeToSingleAwaiting(
    actorId: string,
    pickupCode: string,
    signals: ReturnType<typeof extractParcelTextSignals>,
  ): void {
    if (isEphemeralActorId(actorId)) return;
    const awaiting = this.store
      .load(actorId)
      .records.filter((r) => r.status === "awaiting_pickup" && !r.pickupCode && !r.pickedUpAt);
    if (awaiting.length !== 1) return;
    const target = awaiting[0]!;
    this.upsert(actorId, {
      ...target,
      pickupCode,
      ...(signals.locker ? { locker: { ...target.locker, ...signals.locker } } : {}),
      updatedAt: this.nowFn(),
    });
  }

  /** 承运商输入（用户说「顺丰」或「shunfeng」）→ 快递100 代号 */
  private carrierCodeOf(raw: string): string | null {
    const s = String(raw ?? "").trim().toLowerCase();
    if (!s) return null;
    const known: Record<string, string> = {
      顺丰: "shunfeng",
      shunfeng: "shunfeng",
      中通: "zhongtong",
      zhongtong: "zhongtong",
      圆通: "yuantong",
      yuantong: "yuantong",
      韵达: "yunda",
      yunda: "yunda",
      申通: "shentong",
      shentong: "shentong",
      京东: "jd",
      jd: "jd",
      邮政: "youzhengguonei",
      中邮: "youzhengguonei",
      ems: "ems",
      极兔: "jtexpress",
      jtexpress: "jtexpress",
      德邦: "debangkuaidi",
      debangkuaidi: "debangkuaidi",
    };
    return known[s] ?? (/^[a-z]{2,20}$/.test(s) ? s : null);
  }

  /** 该承运商是否必须补手机号后四位（工具回执里提前提示） */
  needsPhone(record: ParcelTrackingRecord): boolean {
    return !!record.carrierCode && CARRIERS_REQUIRING_PHONE.includes(record.carrierCode) && !record.phoneTail;
  }

  /** 今日已查询次数（诊断） */
  queriesToday(actorId: string): number {
    return actorQueriesToday(this.store.load(actorId).records, this.nowFn());
  }

  /** 单条今日已查询次数（测试/诊断） */
  recordQueriesToday(record: ParcelTrackingRecord): number {
    return todayQueries(record, this.nowFn());
  }

  /** 扫描策略默认值（测试比对用） */
  static get DEFAULT_POLICY(): ParcelScanPolicy {
    return DEFAULT_PARCEL_SCAN_POLICY;
  }
}
