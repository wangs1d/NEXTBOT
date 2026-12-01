import { extractTemporalIntent } from "./memory-temporal-intent.js";
import { matchProfileQuestionFields } from "../agentic-memory/structured-fact-store.js";
/** Query decomposition is a retrieval hint, never evidence about the user. */
export interface MemoryNeeds {
  queries: string[];
  personalized: boolean;
  temporal: "current" | "past" | "upcoming";
  explicit: boolean;
  asOf?: string;
}

export function deriveMemoryNeeds(text: string): MemoryNeeds {
  const query = text.trim().slice(0, 1800);
  const personalized = /我|适合|偏好|习惯|记得|上次|之前|以前|推荐|建议|安排|计划|攻略|饮食|吃什么|怎么回复|personal|recommend|prefer|my\b|for me/i.test(query);
  const clauses = query.split(/[。！？!?；;\n]|以及|同时|另外/).map((s) => s.trim()).filter((s) => s.length >= 3);
  const queries = [...new Set(clauses.length > 1 ? clauses : [query])].slice(0, 4);
  // Observation time ("之前告诉你") is not the fact's validity time.
  const validityQuery = query.replace(/(?:之前|以前|上次)(?:我)?(?:已经)?(?:告诉|跟|和|对|说过|提过|提到)[^，,；;。]{0,8}?(?:你|您)/g, "");
  const time = /当时|那年|那时|去年|前年|住|工作|职业|公司|居住|曾经/.test(validityQuery) ? extractTemporalIntent(validityQuery, new Date()) : null;
  const asOf = time?.from && time.kind !== "recent" && time.kind !== "past_open" ? time.from : undefined;
  const upcoming = /(?:计划|打算|准备|想|将来).{0,8}(?:搬|迁)|将来|planned/i.test(validityQuery);
  const past = !!asOf || /以前|曾经|过去|之前|当时|last year|used to/i.test(validityQuery);
  return { queries: query ? queries : [], personalized,
    explicit: /我|记得|上次|以前|曾经|my\b|remember/i.test(query),
    ...(asOf ? { asOf } : {}), temporal: upcoming ? "upcoming" : past ? "past" : "current" };
}

/** Transparent domain hints supplement embeddings; they select fields, never invent values. */
export function profileFieldMatchesNeed(field: string, query: string, availableFields: ReadonlySet<string>): boolean {
  const fields = matchProfileQuestionFields(query);
  if (fields.includes(field) || query.includes(field)) return true;
  if (field === "生日" && fields.includes("年龄") && !availableFields.has("年龄")) return true;
  if (field === "居住地" && /(?:我|本人).{0,12}(?:住哪|住在哪|搬去|搬到|搬哪|哪座城市)/.test(query)) return true;
  if (/饮食|口味|食物偏好/.test(field) && /口味|晚餐|早餐|午餐|吃什么|饮食|菜单|菜谱/.test(query)) return true;
  return false;
}

/** A composite turn can ask about current and past state simultaneously. */
export function requestedProfileTimes(text: string): ReadonlySet<MemoryNeeds["temporal"]> {
  return new Set(deriveMemoryNeeds(text).queries.map((part) => deriveMemoryNeeds(part).temporal));
}

export function sensitiveMemoryAllowed(category: string | null | undefined, field: string, text: string): boolean {
  if (!/health|finance|relations|relationship|sensitive/i.test(category ?? "") && !/疾病|病史|诊断|过敏|用药|抑郁|焦虑症|收入|薪资|年薪|债务|资产|婚姻|配偶|老婆|老公|男友|女友|宗教|性取向/.test(field)) return true;
  if (text.includes(field)) return true;
  if (/health/i.test(category ?? "") || /疾病|病史|诊断|过敏|用药|抑郁|焦虑症/.test(field)) return /过敏|疾病|病史|诊断|健康|吃药|用药/.test(text);
  if (/finance/i.test(category ?? "") || /收入|薪资|年薪|债务|资产/.test(field)) return /收入|工资|薪资|年薪|债务|资产/.test(text);
  return /配偶|妻子|丈夫|老婆|老公|婚姻|男友|女友/.test(text);
}
