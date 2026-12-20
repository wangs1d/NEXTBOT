/**
 * 记忆候选敏感度判定（单一判据源）。
 *
 * 背景（第五阶段评估目标）：敏感信息「未经确认自动落库」必须为 0。此前
 * `MemoryWriteService.convertFromProfileOps` 把所有画像候选一律标成
 * `sensitivity: "normal"`，策略引擎的 private/restricted 闸门因此从未对这些
 * 候选生效——评估口径直接暴露了这个缺口。
 *
 * 判据分层（与 field-taxonomy / memory-needs 的读侧口径一致，但这里是**写侧**
 * 保守判定，宁可多拦一次待确认，也不静默落库）：
 *  - restricted：证件、账户、性、病史诊断、违法记录等「泄露即伤害」的内容；
 *  - private：健康、收支、感情/婚姻、精确住址等需要用户主动提起的内容；
 *  - normal：其余。
 *
 * 注意：这只是**召回提示**，不是唯一安全边界。字段注册表与 claim metadata
 * 仍然各自承担职责（见方案 §10）。
 */

import { taxonomyTagFor } from "./field-taxonomy.js";

export type ClaimSensitivity = "normal" | "private" | "restricted";

/** 泄露即伤害：一律不自动提交，必须用户确认。 */
const RESTRICTED_RE =
  /性生活|性取向|性伴侣|身份证(?:号|号码)?|护照(?:号|号码)?|银行卡|银行账户|支付密码|登录密码|验证码|病史|诊断书|确诊|抑郁症|自杀|自残|犯罪记录|案底|服刑|网贷|裸贷/;

/** 需要用户主动提起才注入的私密内容（写侧先进待确认）。 */
const PRIVATE_RE =
  /健康|疾病|生病|手术|住院|怀孕|孕期|经期|生理期|用药|吃药|复诊|体检|过敏|收入|工资|薪资|年薪|月薪|存款|资产|负债|贷款|房贷|车贷|信用卡|花呗|白条|账单|财务|欠款|感情|恋情|恋爱|分手|离婚|婚姻|吵架|冷战|家暴|家庭矛盾|焦虑|抑郁|精确住址|家庭住址|门牌/;

/** 字段名本身即敏感（字段优先于文本，避免值里没写「病」就漏判）。 */
const SENSITIVE_FIELDS: ReadonlyArray<{ re: RegExp; level: ClaimSensitivity }> = [
  { re: /^(?:身份证|护照|银行卡|支付密码|登录密码|验证码)/, level: "restricted" },
  { re: /^(?:病史|诊断|用药|过敏原|健康状况|疾病)/, level: "restricted" },
  { re: /^(?:收入|工资|薪资|年薪|月薪|存款|资产|负债|贷款|房贷|车贷|信用卡|账单|财务|欠款)/, level: "private" },
  { re: /^(?:家庭住址|住址|门牌|感情状况|婚姻状况|恋情)/, level: "private" },
];

function maxLevel(a: ClaimSensitivity, b: ClaimSensitivity): ClaimSensitivity {
  const rank: Record<ClaimSensitivity, number> = { normal: 0, private: 1, restricted: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/**
 * 按字段 + 值判定候选敏感度。
 * @param field 档案字段名（可空；画像自由行没有字段）
 * @param value 候选值/行文本
 */
export function classifyClaimSensitivity(field?: string | null, value?: string | null): ClaimSensitivity {
  const f = String(field ?? "").trim();
  const v = String(value ?? "").trim();
  const text = `${f} ${v}`;
  let level: ClaimSensitivity = "normal";

  if (RESTRICTED_RE.test(text)) return "restricted";
  for (const rule of SENSITIVE_FIELDS) {
    if (rule.re.test(f)) level = maxLevel(level, rule.level);
  }
  // 健康类字段：注册表已把它归为 health（过敏原/经期/用药…），写侧一并按私密处理。
  if (f && taxonomyTagFor(f) === "health") level = maxLevel(level, "private");
  if (PRIVATE_RE.test(text)) level = maxLevel(level, "private");
  return level;
}

/**
 * 文本片段的敏感度（UI 折叠等场景沿用旧口径；与 claim 判定共享同一组正则）。
 * 传入多段文本时按最严一级返回。
 */
export function classifySensitiveText(...parts: Array<string | null | undefined>): ClaimSensitivity {
  const text = parts.filter(Boolean).join(" ");
  if (RESTRICTED_RE.test(text)) return "restricted";
  return PRIVATE_RE.test(text) ? "private" : "normal";
}