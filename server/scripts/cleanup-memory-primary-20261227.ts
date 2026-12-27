/**
 * memory-primary 历史污染数据清理（2026-12-27，一次性可重复执行的离线脚本）。
 *
 * 背景：旧抽取把一句话拆成自由谓词事实，多值槽位（爱好/沟通偏好/备注）同义改写反复堆积，
 * 临时状态/任务结果/过期计划/地址误归爱好也留在了 active current；导致画像与按需召回都被噪音干扰。
 *
 * 本脚本只做两件事：
 *  1. 主用户：按人工审核过的最终清单保留/重建 canonical 事实（保留原 id/证据；新规范条走
 *     MemoryWriteGateway.manual 写入并挂 manual L0 证据），其余 active current 事实 archived
 *     （不删除、证据保留；同步清 FTS / 向量 / outbox 投影并关闭关系投影）；
 *  2. 其他用户：仅清理已确认的「地址误归爱好」两条。
 * 详细记忆没有丢：被归档条仍以 status=archived 留在主库，可追溯/可恢复。
 *
 * 用法（先在副本上 dry-run / apply 验证，再替换线上库）：
 *   npx tsx server/scripts/cleanup-memory-primary-20261227.ts --db=.tmp_test/prod-mem-before-20261227.db --audit=.tmp_test/memory-cleanup-audit-20261227.json
 *   npx tsx server/scripts/cleanup-memory-primary-20261227.ts --db=... --audit=... --apply
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildResidentCoreProfile } from "../src/agent/resident-profile.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { getMemoryWriteGateway } from "../src/memory-primary/write-gateway.js";
import { canonicalSlotForPredicate } from "../src/memory-primary/profile-slots.js";
import type { MemoryFact } from "../src/memory-primary/types.js";

const args = process.argv.slice(2);
const argOf = (name: string): string | undefined => {
  const raw = args.find((a) => a.startsWith(`--${name}=`));
  return raw ? raw.slice(name.length + 3) : undefined;
};
const dbPath = resolve(argOf("db") || process.env.MEMORY_PRIMARY_DB || ".tmp_test/prod-mem-before-20261227.db");
const auditPath = resolve(argOf("audit") || ".tmp_test/memory-cleanup-audit-20261227.json");
const apply = args.includes("--apply");

const MAIN_ACTOR = "2378709729@qq.com";
const BATCH = "cleanup-20261227";
const NOW = new Date().toISOString();

/** 保留的已有规范事实（predicate + value 精确匹配，保留原 id 与证据）。 */
const KEEP_EXISTING: ReadonlyArray<{ predicate: string; value: string }> = [
  { predicate: "称呼", value: "大哥" },
  { predicate: "姓名", value: "王铭川" },
  { predicate: "年龄", value: "20岁" },
  { predicate: "生日", value: "6月18" },
  { predicate: "居住地", value: "贵州兴义下午屯九华苑" },
  { predicate: "考驾照", value: "已考一年多" },
  { predicate: "项目", value: "next Bot" },
  { predicate: "公司", value: "next Bot" },
  { predicate: "技术栈", value: "AI开发" },
  { predicate: "老婆", value: "刘浩存" },
  { predicate: "沟通偏好", value: "称呼Agent为‘king’，也常喊他‘小弟’" },
  { predicate: "沟通偏好", value: "用语音回复" },
  { predicate: "爱好", value: "喜欢GTA6，关注主机版上线进度" },
  { predicate: "备注", value: "曾给Agent看过自己的照片，照片中右边的人是他" },
  { predicate: "备注", value: "在做 next Bot 项目，注册企业名中，计划成立AI科技公司" },
  { predicate: "持仓", value: "航天电子，近期亏损腰斩、闲钱紧张" },
];

/** 合并后的 canonical 新事实（由同一批旧事实去重归并而来；写入走网关 manual）。 */
const CREATE_CANONICAL: ReadonlyArray<{
  predicate: string;
  value: string;
  reason: string;
  replaces: readonly string[];
}> = [
  {
    predicate: "沟通偏好",
    value: "希望助手有主见、敢直接顶撞，认真不看脸色说真话，不撒谎不敷衍；反感一味顺从讨好、被催促、啰嗦和答非所问",
    reason: "merge_comm_preferences",
    replaces: [
      "不喜欢一味顺从道歉，希望Agent有主见、敢顶他，反感“舔”式回应",
      "用户喜欢被直接顶撞、不喜欢助手过度顺从讨好",
      "用户偏好助手不撒谎、说实话",
      "用户偏好助手认真、不看脸色地给出真实评价",
      "用户不喜欢被催促，反感啰嗦和敷衍",
      "用户讨厌助手乱回复、答非所问",
    ],
  },
  {
    predicate: "沟通偏好",
    value: "处理圈选文字时先用一句话说明会变成什么（日程/待办/账单/收藏/记住一件事），再直接执行、不要反问",
    reason: "normalize_comm_preference",
    replaces: ["用户偏好助手处理其圈选的文字时，先用一句话说明会把它变成什么（日程/待办/账单/收藏/记住一件事），然后直接执行、不要反问"],
  },
  {
    predicate: "爱好",
    value: "喜欢刘浩存、刘亦菲、鞠婧祎、卢昱晓等女星照片，粉丝式调侃",
    reason: "merge_hobbies_actress",
    replaces: [
      "爱看刘浩存、刘亦菲、鞠婧祎等女星照片，粉丝式调侃",
      "用户喜欢卢昱晓的照片",
      "用户把刘浩存视为「老婆」（偶像/理想型）",
      "用户称刘浩存是自己老婆",
      "用户喜欢鞠婧祎和刘浩存，称刘浩存为「老婆」",
    ],
  },
  {
    predicate: "爱好",
    value: "关注科技圈动态（马斯克、黄仁勋等）",
    reason: "merge_hobbies_tech",
    replaces: ["关注科技圈动态与马斯克相关消息", "用户关注黄仁勋的消息"],
  },
  {
    predicate: "爱好",
    value: "关注A股、全球资产下跌、救市与融资保证金比例等财经动向",
    reason: "merge_hobbies_finance",
    replaces: ["关注A股行情与救市、融资保证金比例等政策动向", "用户关注全球资产下跌与金融危机话题"],
  },
  {
    predicate: "爱好",
    value: "喜欢周杰伦的歌曲，尤其是《等你下课》",
    reason: "normalize_hobby",
    replaces: ["用户喜欢周杰伦的歌曲，尤其是《等你下课》"],
  },
  {
    predicate: "爱好",
    value: "喜欢法拉利Roma",
    reason: "normalize_hobby",
    replaces: ["用户喜欢法拉利Roma，觉得它很帅"],
  },
  {
    predicate: "作息",
    value: "每天早上11点左右去游泳",
    reason: "merge_habit_swim",
    replaces: [
      "用户每天早上11点左右要去游泳",
      "用户有游泳的习惯，当天早上十点去游泳",
    ],
  },
  {
    predicate: "备注",
    value: "哥哥，偶尔一起吃饭、陪同出行",
    reason: "normalize_relation",
    replaces: ["有个哥哥，偶尔一起吃饭、陪同出行", "用户有一个哥哥"],
  },
  {
    predicate: "备注",
    value: "喜欢「奈斯特」这一中文名，偏好带谐音的中文命名方案",
    reason: "normalize_note",
    replaces: ["用户喜欢「奈斯特」这一中文名，并偏好带谐音的中文命名方案"],
  },
  {
    predicate: "备注",
    value: "喜欢并希望有一个机器人陪伴，想把助手装进机器人里陪自己",
    reason: "normalize_note",
    replaces: ["用户喜欢并希望有一个机器人陪伴，想把助手装进机器人里陪自己"],
  },
  {
    predicate: "备注",
    value: "出行有专车接送",
    reason: "normalize_note",
    replaces: ["用户出行有专车接送"],
  },
  {
    predicate: "备注",
    value: "常去街心花园",
    reason: "normalize_note",
    replaces: ["用户常去街心花园"],
  },
  {
    predicate: "备注",
    value: "去过加州海边和拉斯维加斯酒店",
    reason: "normalize_note",
    replaces: ["用户去过加州海边和拉斯维加斯酒店"],
  },
  {
    predicate: "消费",
    value: "有qoder会员，首月9.9美元",
    reason: "normalize_membership",
    replaces: ["用户有 qoder 会员，首月 9.9 美元"],
  },
];

/** 临时状态/任务结果/过期计划/重复与错槽等明确应归档的旧事实（若不匹配也按非 canonical 归档）。 */
const JUNK_REASONS: ReadonlyArray<{ value: string; reason: string }> = [
  { value: "用户关注并想比价 iPhone 18 Pro", reason: "task_result_stale" },
  { value: "用户计划下周一出发旅行至周日，预算约1万元，偏好轻松行程", reason: "expired_plan" },
  { value: "用户从新沂出发，独自一人出行", reason: "trip_episode_stale" },
  { value: "用户可能在南宁活动（提及南宁站、北海站）", reason: "trip_episode_stale" },
  { value: "用户计划去北海旅游三天，下周二返回", reason: "expired_plan" },
  { value: "[比价] iPhone 18 Pro → 未取得同规格可比最低价", reason: "task_result_junk" },
  { value: "用户感冒了", reason: "temporary_state" },
  { value: "用户今天早上游泳后感冒，症状为头晕、四肢无力，体温正常", reason: "temporary_state" },
  { value: "用户感冒期间暂停游泳，打算过几天再去", reason: "temporary_state" },
  { value: "用户二十岁", reason: "duplicate_of_age" },
  { value: "用户所在地区为贵州省黔西南布依族苗族自治州兴义市", reason: "duplicate_of_location" },
  { value: "用户考某件事已考了一年多", reason: "ambiguous_duplicate_of_driver_license" },
  { value: "公司=贵州省黔西南布依族苗族自治州兴义市下五屯街道九华苑", reason: "address_misclassified_hobby" },
  { value: "贵州省黔西南布依族苗族自治州兴义市下五屯街道九华苑", reason: "address_misclassified_hobby" },
];

const OTHER_CLEANUP: ReadonlyArray<{ actorId: string; predicate: string; value: string; reason: string }> = [
  {
    actorId: "2377228989@qq.com",
    predicate: "爱好",
    value: "四川省成都市双流区华阳街道荣华苑",
    reason: "address_misclassified_hobby",
  },
  {
    actorId: "2377228989@qq.com",
    predicate: "爱好",
    value: "四川省成都市双流区华阳街道华文巷荣华苑",
    reason: "address_misclassified_hobby",
  },
];

const keyOf = (predicate: string, value: string) => `${predicate.trim()}\u0000${value.trim()}`;
// 精确保留 = 原有 canonical + 合并后的 canonical（脚本可重复执行：已迁移的 canonical 不再被归档/重建）。
const keepKeys = new Set([
  ...KEEP_EXISTING.map((f) => keyOf(f.predicate, f.value)),
  ...CREATE_CANONICAL.map((f) => keyOf(f.predicate, f.value)),
]);
const replacementMap = new Map<string, string>();
for (const item of CREATE_CANONICAL) {
  for (const oldValue of item.replaces) replacementMap.set(oldValue.trim(), `${item.predicate}：${item.value}`);
}
const junkReasonMap = new Map(JUNK_REASONS.map((x) => [x.value.trim(), x.reason]));

function activeCurrentFacts(service: MemoryPrimaryService, actorId: string): MemoryFact[] {
  return service
    .listFacts(actorId, { status: "active", limit: 1000 })
    .filter((f) => f.temporal === "current");
}

function archiveFact(
  service: MemoryPrimaryService,
  actorId: string,
  fact: MemoryFact,
  reason: string,
  replacement?: string,
): void {
  const store = service.store;
  const meta = {
    ...(fact.metadata ?? {}),
    archiveBatch: BATCH,
    archiveReason: reason,
    ...(replacement ? { replacement } : {}),
  };
  store.updateFact(actorId, fact.id, {
    status: "archived",
    valid_to: NOW,
    updated_at: NOW,
    metadata_json: JSON.stringify(meta),
  });
  try {
    store.supersedeRelationsByFact(actorId, fact.id, NOW);
  } catch {
    /* projection */
  }
  store.deleteFts("fact", fact.id, actorId);
  for (const kind of ["fact", "fact_predicate", "fact_evidence"] as const) store.deleteVector(kind, fact.id);
  store.db
    .prepare("DELETE FROM memory_vector_outbox WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?")
    .run(fact.id);
}

/**
 * 历史非 active 事实（archived/superseded/forgotten）不再保留可检索投影：
 * FTS/向量/outbox 只服务「当前生效事实」的召回，旧值留着会挤占 BM25 名次并可能被误命中。
 * 事实本体与证据不动（仍可追溯/恢复），只清索引投影。
 */
function purgeNonActiveFactProjections(service: MemoryPrimaryService): { facts: number; fts: number; vectors: number; outbox: number } {
  const db = service.store.db;
  const ids = db.prepare("SELECT id FROM memory_facts WHERE status != 'active'").all() as Array<{ id: string }>;
  let fts = 0;
  let vectors = 0;
  let outbox = 0;
  const delFts = db.prepare("DELETE FROM memory_fts WHERE owner_kind = 'fact' AND owner_id = ?");
  const delVec = db.prepare("DELETE FROM memory_vectors WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?");
  const delOut = db.prepare("DELETE FROM memory_vector_outbox WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?");
  for (const { id } of ids) {
    fts += delFts.run(id).changes;
    vectors += delVec.run(id).changes;
    outbox += delOut.run(id).changes;
  }
  try {
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE memory_relations SET status = 'superseded', valid_to = ?, updated_at = ?
        WHERE status = 'active' AND fact_id IN (SELECT id FROM memory_facts WHERE status != 'active')`,
    ).run(now, now);
  } catch {
    /* relation projection cleanup */
  }
  return { facts: ids.length, fts, vectors, outbox };
}

function summarize(block: string | undefined) {
  if (!block) return { present: false, chars: 0, lines: 0, block: null };
  return { present: true, chars: block.length, lines: block.split("\n").length, block };
}

function main() {
  const store = new MemoryPrimaryStore(dbPath);
  const service = new MemoryPrimaryService(store);
  const beforeFacts = activeCurrentFacts(service, MAIN_ACTOR);
  const beforeSummary = buildResidentCoreProfile(service.listFacts(MAIN_ACTOR, { status: "active", limit: 500 }));
  const beforeStats = {
    mainActiveCurrent: beforeFacts.length,
    allActorsActiveCurrent: store.listActorIds().reduce((n, actor) => n + activeCurrentFacts(service, actor).length, 0),
    totalStatus: store.countFactsByStatus(),
    ftsRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as { n: number }).n,
    vectorRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_vectors").get() as { n: number }).n,
    outboxRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_vector_outbox").get() as { n: number }).n,
    relationActive: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_relations WHERE status = 'active'").get() as { n: number }).n,
  };

  const kept: Array<{ id: string; predicate: string; value: string }> = [];
  const archived: Array<{ id: string; predicate: string; value: string; reason: string; replacement?: string }> = [];
  const created: Array<{ id: string; predicate: string; value: string }> = [];

  // 1) 规划主用户归档与保留
  const keepById = new Map<string, MemoryFact>();
  for (const fact of beforeFacts) {
    const key = keyOf(fact.predicate, fact.value);
    if (keepKeys.has(key) && !keepById.has(key)) {
      keepById.set(key, fact);
    }
  }
  const missingKeep = KEEP_EXISTING.filter((f) => !keepById.has(keyOf(f.predicate, f.value)));
  if (missingKeep.length > 0) {
    console.warn("[cleanup] 注意：以下保留项在库中未精确命中（可能已清理过）：", missingKeep.map((f) => `${f.predicate}：${f.value}`));
  }
  const keepIds = new Set([...keepById.values()].map((f) => f.id));

  const archivePlans: Array<{ fact: MemoryFact; reason: string; replacement?: string }> = [];
  for (const fact of beforeFacts) {
    if (keepIds.has(fact.id)) {
      kept.push({ id: fact.id, predicate: fact.predicate, value: fact.value });
      continue;
    }
    const replacement = replacementMap.get(fact.value.trim());
    const reason = junkReasonMap.get(fact.value.trim()) ?? (replacement ? "merged_into_canonical" : "non_canonical_legacy_noise");
    archivePlans.push({ fact, reason, replacement });
  }

  // 其他用户明确清理项
  const otherPlans: Array<{ actorId: string; fact: MemoryFact; reason: string }> = [];
  for (const item of OTHER_CLEANUP) {
    const hit = activeCurrentFacts(service, item.actorId).find(
      (f) => f.predicate.trim() === item.predicate.trim() && f.value.trim() === item.value.trim(),
    );
    if (hit) otherPlans.push({ actorId: item.actorId, fact: hit, reason: item.reason });
  }

  // 2) 执行前预览
  const alreadyCanonical = CREATE_CANONICAL.filter((item) => {
    const existing = service
      .listFacts(MAIN_ACTOR, { status: "active", limit: 1000 })
      .find((f) => f.temporal === "current" && f.predicate.trim() === item.predicate && f.value.trim() === item.value.trim());
    return Boolean(existing);
  });

  console.log(`[cleanup] db=${dbPath} mode=${apply ? "APPLY" : "DRY-RUN"}`);
  console.log(`[cleanup] 主用户 active current=${beforeFacts.length} → 保留 ${kept.length} / 归档 ${archivePlans.length} / 新建 canonical ${CREATE_CANONICAL.length - alreadyCanonical.length}`);
  console.log(`[cleanup] 其他用户归档 ${otherPlans.length} 条`);
  console.log(`[cleanup] 常驻摘要 before: chars=${beforeSummary.block?.length ?? 0}, lines=${beforeSummary.block?.split("\n").length ?? 0}`);

  if (!apply) {
    const out = {
      batch: BATCH,
      mode: "dry-run",
      dbPath,
      mainActor: MAIN_ACTOR,
      beforeStats,
      planned: {
        kept,
        archived: archivePlans.map(({ fact, reason, replacement }) => ({
          id: fact.id, predicate: fact.predicate, value: fact.value, reason, ...(replacement ? { replacement } : {}),
        })),
        created: CREATE_CANONICAL,
        otherArchived: otherPlans.map(({ actorId, fact, reason }) => ({
          actorId, id: fact.id, predicate: fact.predicate, value: fact.value, reason,
        })),
      },
    };
    writeFileSync(auditPath, JSON.stringify(out, null, 2), "utf8");
    console.log(`[cleanup] dry-run audit → ${auditPath}`);
    store.close();
    return;
  }

  // 3) 真正执行：先归档非 canonical 项，再写 canonical 新事实
  store.transaction(() => {
    for (const plan of archivePlans) {
      archiveFact(service, MAIN_ACTOR, plan.fact, plan.reason, plan.replacement);
      archived.push({
        id: plan.fact.id,
        predicate: plan.fact.predicate,
        value: plan.fact.value,
        reason: plan.reason,
        ...(plan.replacement ? { replacement: plan.replacement } : {}),
      });
    }
    for (const plan of otherPlans) {
      archiveFact(service, plan.actorId, plan.fact, plan.reason);
      archived.push({
        id: plan.fact.id,
        predicate: plan.fact.predicate,
        value: plan.fact.value,
        reason: `${plan.reason} (actor=${plan.actorId})`,
      });
    }
  });

  const gateway = getMemoryWriteGateway(service);
  for (const item of CREATE_CANONICAL) {
    const existing = activeCurrentFacts(service, MAIN_ACTOR).find(
      (f) => f.predicate.trim() === item.predicate && f.value.trim() === item.value,
    );
    if (existing) {
      kept.push({ id: existing.id, predicate: existing.predicate, value: existing.value });
      continue;
    }
    const outcome = gateway.writeFact(MAIN_ACTOR, {
      entity: "user",
      predicate: item.predicate,
      value: item.value,
      temporal: "current",
      confidence: 0.95,
      manual: true,
      observedAt: NOW,
      sourceRef: `cleanup:${BATCH}`,
      metadata: { changeKind: "correction", cleanupBatch: BATCH, cleanupReason: item.reason },
    });
    if (!outcome.ok) {
      throw new Error(`写入 canonical 失败：${item.predicate}：${item.value} → ${outcome.reason}`);
    }
    created.push({ id: outcome.fact.id, predicate: outcome.fact.predicate, value: outcome.fact.value });
  }

  const purgedProjections = purgeNonActiveFactProjections(service);

  // 4) 清理后统计与快照
  const afterFacts = activeCurrentFacts(service, MAIN_ACTOR);
  const afterSummary = buildResidentCoreProfile(service.listFacts(MAIN_ACTOR, { status: "active", limit: 500 }));
  const afterStats = {
    mainActiveCurrent: afterFacts.length,
    allActorsActiveCurrent: store.listActorIds().reduce((n, actor) => n + activeCurrentFacts(service, actor).length, 0),
    totalStatus: store.countFactsByStatus(),
    ftsRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get() as { n: number }).n,
    vectorRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_vectors").get() as { n: number }).n,
    outboxRows: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_vector_outbox").get() as { n: number }).n,
    relationActive: (store.db.prepare("SELECT COUNT(*) AS n FROM memory_relations WHERE status = 'active'").get() as { n: number }).n,
  };
  const afterFactsClean = afterFacts.map((f) => ({
    id: f.id,
    predicate: f.predicate,
    value: f.value,
    slot: canonicalSlotForPredicate(f.predicate),
    category: f.category,
  }));

  const audit = {
    batch: BATCH,
    mode: "apply",
    appliedAt: NOW,
    dbPath,
    mainActor: MAIN_ACTOR,
    beforeStats,
    afterStats,
    summaryBefore: summarize(beforeSummary.block),
    summaryAfter: summarize(afterSummary.block),
    purgedProjections,
    kept,
    created,
    archived,
    afterFacts: afterFactsClean,
  };
  writeFileSync(auditPath, JSON.stringify(audit, null, 2), "utf8");
  console.log(`[cleanup] 完成：active current ${beforeStats.mainActiveCurrent} → ${afterStats.mainActiveCurrent}，全部用户 ${beforeStats.allActorsActiveCurrent} → ${afterStats.allActorsActiveCurrent}`);
  console.log(`[cleanup] 状态分布：${JSON.stringify(afterStats.totalStatus)}`);
  console.log(`[cleanup] 摘要 after: chars=${afterSummary.block?.length ?? 0}, lines=${afterSummary.block?.split("\n").length ?? 0}`);
  console.log(`[cleanup] audit → ${auditPath}`);
  if (afterSummary.block) console.log(`\n${afterSummary.block}`);

  // 清理归档/替换留下的已废弃向量 outbox done 行（仅清理本次归档涉及的 owner 已在上文删过；这里只输出统计）
  store.close();
}

main();