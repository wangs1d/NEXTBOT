import type { ResourceRecord } from "./registry/models.js";
import {
  DEFAULT_QUERY_CONSTRAINTS,
  type ParsedIntent,
  type QueryConstraints,
} from "./retrieval-intent.js";
import { clamp } from "../../kernel/math.js";

export type RetrievalIntent = ParsedIntent & {
  domain_scores: Record<string, number>;
  capability_scores: Record<string, number>;
};

type IntentRule = {
  intent: string;
  pattern: RegExp;
  domains: Record<string, number>;
  capabilities?: Record<string, number>;
  confidence: number;
  read_only?: boolean;
};

const RULES: IntentRule[] = [
  {
    intent: "当前位置查询",
    pattern: /我现在|重新定位|我的位置|当前位置|我目前.*(在哪|位置)/,
    domains: { clock: 1 },
    capabilities: { "clock.get_user_location": 1 },
    confidence: 0.97,
    read_only: true,
  },
  {
    intent: "地点距离查询",
    pattern: /相距多远|距离多远|隔多远|有多远|几公里|多远/,
    domains: { travel: 1 },
    confidence: 0.96,
    read_only: true,
  },
  {
    intent: "本地天气查询",
    pattern: /天气|下雨|下雪|冷不冷|热不热|带伞|气温|室外温度|外边.*(冷|热)/,
    domains: { weather: 1 },
    capabilities: { "weather.get_local": 1 },
    confidence: 0.97,
    read_only: true,
  },
  {
    intent: "网页正文读取",
    pattern: /网页|网址|链接|页面.*(正文|内容)|提取.*页面/,
    domains: { search: 0.55, browser: 0.45 },
    capabilities: { "search.fetch": 1 },
    confidence: 0.94,
    read_only: true,
  },
  {
    intent: "热搜查询",
    pattern: /热搜|热榜|热点|大家都在看/,
    domains: { search: 1 },
    capabilities: { "search.query": 1 },
    confidence: 0.95,
    read_only: true,
  },
  {
    intent: "联网搜索",
    pattern: /搜一下|搜索|查找|最新新闻|新闻/,
    domains: { search: 0.85, browser: 0.15 },
    capabilities: { "search.query": 1 },
    confidence: 0.9,
    read_only: true,
  },
  {
    intent: "日程与提醒",
    pattern: /日程|会议|日历|闹钟|提醒我|定个.*提醒|有哪些安排|有什么安排|待办/,
    domains: { calendar: 1 },
    confidence: 0.93,
  },
  {
    intent: "主动任务查询",
    pattern: /主动任务|你.*设了.*任务|主动.*哪些|提议.*批准/,
    domains: { proactivity: 1 },
    capabilities: { "commitment.list": 1 },
    confidence: 0.95,
    read_only: true,
  },
  {
    intent: "财务账单查询",
    pattern: /花了多少|账单明细|记账|收支|消费记录/,
    domains: { finance: 1 },
    confidence: 0.95,
    read_only: true,
  },
  {
    intent: "钱包与支付",
    pattern: /钱包付款|支付授权|付款|余额/,
    domains: { wallet: 0.65, payment: 0.35 },
    confidence: 0.93,
  },
  {
    intent: "购物推荐",
    pattern: /推荐.*(耳机|手机|笔记本)|预算.*(挑|买)|买什么|性价比/,
    domains: { shopping: 1 },
    confidence: 0.95,
    read_only: true,
  },
  {
    intent: "打车与行程",
    pattern: /打车|叫车|网约车|司机到哪|行程状态/,
    domains: { ride_hailing: 1 },
    confidence: 0.96,
  },
  {
    intent: "发送语音消息",
    pattern: /发.*语音消息|语音消息.*发/,
    domains: { voice: 1 },
    capabilities: { "voice.send_message": 1 },
    confidence: 0.97,
  },
  {
    intent: "语音输出",
    pattern: /用语音|语音跟我说|对我说|念给我听|读给我听|播报|背诵/,
    domains: { voice: 1 },
    capabilities: { "voice.send_message": 1 },
    confidence: 0.96,
  },
  {
    intent: "浏览器登录态",
    pattern: /浏览器登录态|登录态/,
    domains: { browser: 1 },
    capabilities: { "browser.session.list": 1 },
    confidence: 0.95,
    read_only: true,
  },
  {
    intent: "助手能力查询",
    pattern: /你都能帮我做什么|你能做什么|你会什么|能力边界/,
    domains: { agent: 1 },
    confidence: 0.95,
    read_only: true,
  },
];

export function resolveRetrievalIntent(
  query: string,
  lexicalLeaders: Array<{ record: ResourceRecord; score: number }>,
): RetrievalIntent {
  const lexicalDomains = lexicalDomainPosterior(lexicalLeaders);
  const rule = RULES.find((candidate) => candidate.pattern.test(query));
  const lexicalConfidence = lexicalEvidenceConfidence(lexicalLeaders);
  const domainScores = rule
    ? normalizeScores(mergeScores(lexicalDomains, rule.domains, 0.25, 0.75))
    : lexicalDomains;
  const capabilityScores = normalizeScores(rule?.capabilities ?? {});
  const domainCandidates = rankedKeys(domainScores, 4, 0.02);
  const capabilityCandidates = rankedKeys(capabilityScores, 3, 0.02);
  const constraints: QueryConstraints = rule
    ? { ...DEFAULT_QUERY_CONSTRAINTS, read_only: rule.read_only ?? false }
    : DEFAULT_QUERY_CONSTRAINTS;

  return {
    intent: rule?.intent ?? query,
    domain_candidates: domainCandidates,
    primary_capability: capabilityCandidates[0] ?? (domainCandidates[0] ? `${domainCandidates[0]}.query` : ""),
    confidence: rule
      ? clamp(rule.confidence * 0.7 + lexicalConfidence * 0.3, 0.35, 0.97)
      : lexicalConfidence,
    query_constraints: constraints,
    param_extract: {},
    is_compound_task: false,
    sub_intents: [],
    domain_scores: domainScores,
    capability_scores: capabilityScores,
  };
}

function lexicalDomainPosterior(
  leaders: Array<{ record: ResourceRecord; score: number }>,
): Record<string, number> {
  const scores = new Map<string, number>();
  const total = leaders.reduce((sum, leader) => sum + Math.max(0, leader.score), 0);
  if (total <= 0) return {};
  for (const leader of leaders) {
    const domains = leader.record.level1.domain;
    if (domains.length === 0) continue;
    const share = Math.max(0, leader.score) / total / domains.length;
    for (const domain of domains) scores.set(domain, (scores.get(domain) ?? 0) + share);
  }
  return normalizeScores(Object.fromEntries(scores));
}

function lexicalEvidenceConfidence(
  leaders: Array<{ record: ResourceRecord; score: number }>,
): number {
  const first = leaders[0]?.score ?? 0;
  const second = leaders[1]?.score ?? 0;
  if (first <= 0) return 0.35;
  const margin = Math.max(0, (first - second) / first);
  const evidence = clamp(first / 0.7, 0, 1);
  return clamp(0.3 + evidence * 0.45 + margin * 0.25, 0.35, 0.97);
}

function mergeScores(
  first: Record<string, number>,
  second: Record<string, number>,
  firstWeight: number,
  secondWeight: number,
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const [key, value] of Object.entries(first)) merged[key] = (merged[key] ?? 0) + value * firstWeight;
  for (const [key, value] of Object.entries(second)) merged[key] = (merged[key] ?? 0) + value * secondWeight;
  return merged;
}

function normalizeScores(scores: Record<string, number>): Record<string, number> {
  const entries = Object.entries(scores).filter(([, value]) => Number.isFinite(value) && value > 0);
  const total = entries.reduce((sum, [, value]) => sum + value, 0);
  if (total <= 0) return {};
  return Object.fromEntries(entries.map(([key, value]) => [key, value / total]));
}

function rankedKeys(scores: Record<string, number>, limit: number, floor: number): string[] {
  return Object.entries(scores)
    .filter(([, value]) => value >= floor)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key]) => key);
}

