/**
 * 2026-12-31 夜本轮改动效果基准：常驻画像瘦身 + 动态块稳定性排序 + 召回索引/评测口径说明。
 * 运行：cd server && npx tsx ../scratch/bench-round-prompt.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildResidentCoreProfile,
  RESIDENT_SUMMARY_SECTIONS,
  residentSummaryMaxChars,
} from "../server/src/agent/resident-profile.js";
import { estimateTextTokens } from "../server/src/agent/context-trace.js";
import {
  assembleLayeredSections,
  DYNAMIC_BLOCK_STABILITY,
  type DynamicBlockKey,
} from "../server/src/agent/prompt-assembler.js";
import type { MemoryFact } from "../server/src/memory-primary/types.js";

function fact(id: string, predicate: string, value: string): MemoryFact {
  return {
    id,
    actorId: "u-bench",
    entity: "user",
    predicate,
    value,
    valueKey: value,
    polarity: "positive",
    category: null,
    valueArity: "single",
    temporal: "current",
    status: "active",
    validFrom: null,
    validTo: null,
    observedAt: "2026-12-20T00:00:00.000Z",
    confidence: 0.95,
    epistemic: "self_reported",
    usagePolicy: "background",
    pinned: false,
    supersedesId: null,
    supersededBy: null,
    supersededAt: null,
    sourceEventId: null,
    sourceRef: null,
    metadata: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  } as MemoryFact;
}

// 模拟一个用了很久的真实用户主库：各槽位都有多条记录（共 46 条）
const facts: MemoryFact[] = [
  fact("f-addr", "称呼", "大刘"),
  fact("f-name", "姓名", "刘明"),
  fact("f-age", "年龄", "34"),
  fact("f-city", "居住地", "深圳"),
  fact("f-job", "职业", "产品经理"),
  fact("f-comm1", "沟通偏好", "回复尽量简短直接"),
  fact("f-comm2", "沟通偏好", "先给结论再展开"),
  fact("f-comm3", "沟通偏好", "不要用敬语和客套话"),
  fact("f-comm4", "沟通偏好", "不确定时先说不确定"),
  fact("f-comm5", "沟通偏好", "用中文回答"),
  fact("f-comm6", "沟通偏好", "代码问题直接给可运行示例"),
  fact("f-comm7", "沟通偏好", "少用 emoji"),
  fact("f-rel1", "配偶", "王蕾"),
  fact("f-rel2", "配偶", "爱称：蕾蕾"),
  fact("f-rel3", "宠物", "三花猫团子"),
  fact("f-rel4", "宠物", "柯基土豆"),
  fact("f-rel5", "父母", "爸爸 62 岁"),
  fact("f-rel6", "父母", "妈妈 60 岁"),
  fact("f-hob1", "爱好", "徒步"),
  fact("f-hob2", "爱好", "摄影"),
  fact("f-hob3", "爱好", "吉他"),
  fact("f-hob4", "爱好", "篮球"),
  fact("f-hob5", "爱好", "做饭"),
  fact("f-hob6", "爱好", "骑行"),
  fact("f-hob7", "爱好", "看电影"),
  fact("f-hob8", "爱好", "逛菜市场"),
  fact("f-hob9", "兴趣", "人工智能"),
  fact("f-hob10", "兴趣", "新能源车"),
  fact("f-life1", "作息", "每天 7:30 起床"),
  fact("f-life2", "作息", "晚上 11 点半睡觉"),
  fact("f-life3", "作息", "午休 20 分钟"),
  fact("f-life4", "饮食偏好", "美式不加糖"),
  fact("f-life5", "饮食偏好", "不吃香菜"),
  fact("f-life6", "饮食偏好", "对花生过敏"),
  fact("f-life7", "消费", "预算敏感，爱比价"),
  fact("f-life8", "消费", "大件买前会查评测"),
  fact("f-life9", "计划", "下个月换机械键盘"),
  fact("f-life10", "计划", "春节回老家"),
  fact("f-life11", "计划", "明年考驾照"),
  fact("f-note1", "备注", "弟弟在南京读大学"),
  fact("f-note2", "备注", "公司楼下新开咖啡店"),
  fact("f-note3", "备注", "手机套餐月底到期"),
  fact("f-note4", "备注", "习惯用语音回复"),
  fact("f-note5", "备注", "周末常去菜市场"),
  fact("f-note6", "备注", "最近在追三体电视剧"),
  fact("f-note7", "备注", "对极简设计有偏好"),
  fact("f-note8", "备注", "每年冬天去一次温泉"),
];

const resident = (() => {
  const prev = process.env.RESIDENT_PROFILE_SLIM;
  try {
    process.env.RESIDENT_PROFILE_SLIM = "0";
    const legacy = buildResidentCoreProfile(facts);
    delete process.env.RESIDENT_PROFILE_SLIM;
    const slim = buildResidentCoreProfile(facts);
    const rows = {};
    for (const s of RESIDENT_SUMMARY_SECTIONS) rows[s.key] = { slim: s.perSlot, legacy: s.perSlotLegacy ?? s.perSlot };
    const out = {
      maxChars: { legacy: 1200, slim: residentSummaryMaxChars() },
      perSlot: rows,
      legacy: {
        chars: legacy.block?.length ?? 0,
        estTokens: estimateTextTokens(legacy.block ?? ""),
        lines: (legacy.block ?? "").split("\n").length - 2,
        factsIncluded: legacy.factIds.length,
        revision: legacy.revision,
      },
      slim: {
        chars: slim.block?.length ?? 0,
        estTokens: estimateTextTokens(slim.block ?? ""),
        lines: (slim.block ?? "").split("\n").length - 2,
        factsIncluded: slim.factIds.length,
        revision: slim.revision,
      },
    };
    return prev === undefined ? out : { ...out, prevEnv: prev };
  } finally {
    if (prev === undefined) delete process.env.RESIDENT_PROFILE_SLIM;
    else process.env.RESIDENT_PROFILE_SLIM = prev;
  }
})();

// 动态层：同一组输入下，旧顺序（改造前源码里的 push 顺序）vs 新顺序（稳定性排序）
const OLD_ORDER: DynamicBlockKey[] = [
  "memoryCurrentState",
  "memoryRecall",
  "personaMood",
  "emotionState",
  "semanticIntent",
  "forcedSkillDirective",
  "turnAddressing",
  "temporalAddressing",
  "taskPlan",
  "travelState",
  "webEvidence",
  "taskBlock",
  "currentUserState",
  "userLocation",
  "turnAside",
  "onboardingHint",
  "interruptedContext",
  "currentTime",
  "deviceEnvironment",
  "clientSurfaces",
  "conversationTimeline",
  "replyStyleGuide",
];

const H = {
  memoryCurrentState: "【当前状态】\n用户此刻在深圳，设备手机在线，最近话题是换键盘。",
  memoryRecall: "【回忆证据】\n[epi#3] 用户：下周三早上去杭州出差。",
  personaMood: "【人格情绪】\n稳健、务实。",
  emotionState: "对方情绪：平稳",
  semanticIntent: "想比较几款机械键盘的差异。",
  forcedSkillDirective: "【强制技能】\n使用 x 技能。",
  turnAddressing: "【本轮寻址】\n命中：偏好·极简设计",
  temporalAddressing: "【时间定位】\n2026-12-31 对应本周四。",
  taskPlan: "【任务步骤】\n1. 收窄候选 2. 给结论",
  travelState: "【行程状态】\n下周三杭州出差，未出发。",
  webEvidence: "【前置检索证据】\n检索结果：某键盘评测 92 分。",
  taskContext: "用户在挑键盘，预算 500 左右。",
  toolPlan: "建议工具：无",
  currentUserState: "屏幕焦点在购物 App；刚复制了型号 K8。",
  userLocation: "深圳南山",
  turnAside: "（可顺嘴提一句：上次说的咖啡店离你公司很近）",
  onboardingHint: "（可顺带了解用户常用的输入设备）",
  interruptedContext: "（上一轮被打断：正在说键盘轴体）",
  currentTime: "2026年12月31日 周四 21:30",
  deviceEnvironment: "运行环境：Android 手机",
  clientSurfaces: "可用界面：聊天、卡片",
  conversationTimeline: "【对话时间轴】\n19:00 开始会话；21:10 提到换键盘",
  modeRoleGuidance: "模式：日常聊天",
  toneGuidance: "语气：轻松但不敷衍",
  relationshipGuidance: "关系：熟悉的朋友",
};

function stats(order: DynamicBlockKey[]) {
  let inversions = 0;
  const pairs = order.length * (order.length - 1) / 2;
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      if (DYNAMIC_BLOCK_STABILITY[order[i]!] > DYNAMIC_BLOCK_STABILITY[order[j]!]) inversions++;
    }
  }
  const rankOf = (k: DynamicBlockKey) => order.indexOf(k) + 1;
  const avgRank = (pred: (k: DynamicBlockKey) => boolean) => {
    const xs = order.filter(pred).map((k) => rankOf(k));
    return Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10;
  };
  // Spearman 相关系数：位次 vs 稳定性（理想 = +1，越不稳定越靠后）
  const n = order.length;
  const meanR = (n + 1) / 2;
  const stab = order.map((k) => DYNAMIC_BLOCK_STABILITY[k]);
  const meanS = stab.reduce((a, b) => a + b, 0) / n;
  const xs = order.map((_k, i) => i + 1 - meanR);
  const ys = stab.map((v) => v - meanS);
  const num = xs.reduce((a, x, i) => a + x * ys[i]!, 0);
  const den = Math.sqrt(xs.reduce((a, x) => a + x * x, 0) * ys.reduce((a, y) => a + y * y, 0));
  return {
    inversions,
    inversionsPct: Math.round((inversions / pairs) * 1000) / 10,
    spearman: Math.round((num / den) * 1000) / 1000,
    firstBlock: order[0],
    lastBlock: order[order.length - 1],
    positionOfCurrentTime: rankOf("currentTime"),
    positionOfMemoryRecall: rankOf("memoryRecall"),
    positionOfPersonaMood: rankOf("personaMood"),
    avgRankStableBand: avgRank((k) => DYNAMIC_BLOCK_STABILITY[k] <= 40),
    avgRankVolatileBand: avgRank((k) => DYNAMIC_BLOCK_STABILITY[k] >= 70),
  };
}

const sections = assembleLayeredSections({
  ...H,
  memoryRecall: H.memoryRecall,
  personaMood: H.personaMood,
} as never);
const headerOf = (b: string) => {
  const m = b.match(/^【?([^】\n]+)】?/);
  return (m?.[1] ?? b.slice(0, 12)).trim();
};
const newOrderHeaders = sections.dynamicContext.map(headerOf);
// 新顺序（按块头反查 key，用于统计）
const KEY_HINTS: Array<[DynamicBlockKey, RegExp]> = [
  ["memoryCurrentState", /当前状态/],
  ["memoryRecall", /回忆证据/],
  ["personaMood", /人格情绪/],
  ["emotionState", /当下情绪/],
  ["semanticIntent", /意图理解/],
  ["forcedSkillDirective", /强制技能/],
  ["turnAddressing", /本轮寻址/],
  ["temporalAddressing", /时间定位/],
  ["taskPlan", /任务步骤/],
  ["travelState", /行程状态/],
  ["webEvidence", /前置检索证据/],
  ["taskBlock", /Turn Task Context/],
  ["currentUserState", /当下状态/],
  ["userLocation", /用户位置/],
  ["turnAside", /顺嘴|可顺嘴|上次说的咖啡店/],
  ["onboardingHint", /输入设备/],
  ["interruptedContext", /被打断/],
  ["currentTime", /当前时间/],
  ["deviceEnvironment", /运行环境/],
  ["clientSurfaces", /可用界面/],
  ["conversationTimeline", /对话时间轴/],
  ["replyStyleGuide", /说话适配/],
];
const newOrder: DynamicBlockKey[] = newOrderHeaders
  .map((h) => KEY_HINTS.find(([, re]) => re.test(h))?.[0])
  .filter((x): x is DynamicBlockKey => Boolean(x));

const out = {
  generatedAt: new Date().toISOString(),
  residentProfile: resident,
  dynamicOrder: {
    old: stats(OLD_ORDER),
    new: stats(newOrder),
    newOrderHeaders,
    oldOrder: OLD_ORDER.map((k) => k),
    newOrder: newOrder,
    sameTokens: estimateTextTokens(
      sections.dynamicContext.join("\n\n"),
    ) === estimateTextTokens(
      assembleLayeredSections({ ...H } as never).dynamicContext.join("\n\n"),
    ),
  },
};
console.log(JSON.stringify(out, null, 2));
writeFileSync(join(process.cwd(), "..", "scratch", "bench-round-prompt-result.json"), JSON.stringify(out, null, 2), "utf8");
// 避免 unused import 警告
void mkdirSync;
void mkdtempSync;
void rmSync;
