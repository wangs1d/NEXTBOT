/**
 * 画像槽位（profile slot）词典 —— 仅用于**写侧**同槽位单值归并与画像分组。
 *
 * ⚠️ 查询/召回侧不再使用任何槽位词表或 query 正则：召回只走动态 query 的
 * BM25 + 向量混合检索，再由 Agent 精排判断相关性（见 recall-kernel.ts）。
 * 本文件只回答两个写入期问题：
 *   1. 同一个单值槽位下，新值写入时应该 supersede 哪条旧值（canonicalSlotForPredicate）；
 *   2. 该谓词属于哪个画像类目（profileTagForPredicate）。
 *
 * 纪律：slot 是写侧索引/约束，不是真相；未知谓词以自身为槽位（原样返回）。
 */

import { taxonomyTagFor, SENSITIVE_PROFILE_TAGS, type ProfileTag } from "../agentic-memory/field-taxonomy.js";

export interface ProfileSlotDef {
  slot: string;
  /** 谓词名归入该槽位的规则（写侧/存储侧） */
  predicate: RegExp;
  /** 该槽位对应的画像类目（画像视图分组） */
  tag: ProfileTag;
}

/** 槽位表（顺序敏感：先命中先得；具体槽位排在宽泛槽位前）。谓词规则全部整词匹配：只有规范标签/别名才能归槽。 */
export const PROFILE_SLOTS: readonly ProfileSlotDef[] = [
  { slot: "称呼", predicate: /^(称呼|昵称|叫我|希望被称为|别名|称呼偏好)$/, tag: "comms" },
  { slot: "姓名", predicate: /^(姓名|名字|全名|本名|真名)$/, tag: "identity" },
  { slot: "生日", predicate: /^(生日|出生日期|生辰|出生年月)$/, tag: "identity" },
  { slot: "年龄", predicate: /^(年龄|岁数|几岁)$/, tag: "identity" },
  { slot: "星座", predicate: /^(星座|属相|生肖)$/, tag: "identity" },
  { slot: "学历", predicate: /^(学历|毕业院校|毕业学校|专业|学位|学校|最高学历)$/, tag: "identity" },
  { slot: "职业", predicate: /^(职业|职位|职务|岗位|工种)$/, tag: "identity" },
  { slot: "公司", predicate: /^(公司|单位|工作单位|雇主|任职公司)$/, tag: "identity" },
  { slot: "工作地", predicate: /^(工作地|办公地点|公司地点|上班地点|工作城市)$/, tag: "identity" },
  { slot: "居住地", predicate: /^(居住地|现居地|居住城市|住址|所在城市|住哪|住在哪里?|家在哪)$/, tag: "identity" },
  { slot: "家乡", predicate: /^(家乡|老家|籍贯|故乡|祖籍)$/, tag: "identity" },
  { slot: "持仓", predicate: /^(持仓|持仓最重|持仓情况|重仓|重仓股|重仓股票|仓位|持股|持股情况|持有股票|持有股票情况|股票|股票持仓|基金|证券|投资组合|持有的?股)$/, tag: "finance" },
  { slot: "收入", predicate: /^(收入|月收入|年收入|工资|薪资|年薪|月薪|年终奖|奖金|公积金)$/, tag: "finance" },
  { slot: "资产", predicate: /^(总资产|资产|存款|储蓄|存款余额)$/, tag: "finance" },
  { slot: "负债", predicate: /^(负债|贷款|房贷|车贷|欠款|欠债)$/, tag: "finance" },
  { slot: "消费", predicate: /^(预算|常购|订阅|订阅会员|会员|月卡|花销|消费|消费偏好|账单|信用卡|花呗|白条)$/, tag: "spending" },
  { slot: "健康", predicate: /^(健康|健康状况|经期|生理期|用药|吃药|体检|血压|血糖|过敏原|病史|复诊)$/, tag: "health" },
  { slot: "饮食偏好", predicate: /^(饮食|饮食偏好|饮品|饮品偏好|口味|饮食口味|饮食禁忌|爱吃|爱喝|咖啡|奶茶|茶|不吃|不能吃|忌口|过敏)$/, tag: "preference" },
  { slot: "爱好", predicate: /^(爱好|兴趣爱好|兴趣|喜欢|喜欢的运动|运动|运动习惯|锻炼|锻炼习惯|健身|健身习惯)$/, tag: "preference" },
  { slot: "宠物", predicate: /^(宠物|养的宠物|猫|狗)$/, tag: "relations" },
  { slot: "作息", predicate: /^(作息|作息时间|睡眠|入睡|起床|休息日|熬夜)$/, tag: "rhythm" },
  { slot: "计划", predicate: /^(计划|目标|打算|准备去|未来计划|计划目标)$/, tag: "goals" },
];

/** 关系类槽位：问「我女儿叫什么」只允许该关系槽位，不强拼姓名。 */
const RELATION_SLOTS: Array<{ slot: string; predicate: RegExp }> = [
  { slot: "配偶", predicate: /^(配偶|妻子|老婆|丈夫|老公|爱人|伴侣)$/ },
  { slot: "子女", predicate: /^(女儿|儿子|子女|孩子)$/ },
  { slot: "父母", predicate: /^(爸爸|妈妈|父亲|母亲|爸妈|父母)$/ },
];

function norm(s: string): string {
  return String(s ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

/** 谓词是否命中词典/关系槽位（写侧校验用：区分「规范字段」与旧抽取留下的自由谓词）。 */
export function recognizedProfileSlot(predicate: string): string | null {
  const raw = String(predicate ?? "").trim();
  if (!raw) return null;
  // 只有短谓词标签才参与槽位归并；整句自由文本（旧抽取/夜间摘要）不能因为句子里出现“股票/喜欢/住在”
  // 就被归到单值槽位，否则会顶掉真正的标准事实（如「用户持有A股股票有股票持」顶掉「持仓：航天电子」）。
  if (raw.length > 8 || /[，,。.;；!?！？\n\r]/.test(raw)) return null;
  const p = norm(raw);
  for (const d of PROFILE_SLOTS) if (d.predicate.test(p)) return d.slot;
  for (const r of RELATION_SLOTS) if (r.predicate.test(p)) return r.slot;
  return null;
}

/**
 * 谓词 → 规范化槽位（写侧归槽 / 读侧过滤共用）。
 * - 命中 `slot:` / `slot.xxx` 前缀（结构化写入时显式标注槽位）→ 直接取显式槽位
 * - 命中词典 → 标准槽位名
 * - 关系类 → 关系槽位
 * - 未知 → 谓词自身（小写去空白），仍可被「查询里原样出现该谓词」命中
 */
export function canonicalSlotForPredicate(predicate: string): string {
  const raw = String(predicate ?? "").trim();
  if (!raw) return "";
  const explicit = /^(?:slot[:：]|\[)(.+?)\]?$/.exec(raw);
  if (explicit && explicit[1]) return norm(explicit[1]);
  return recognizedProfileSlot(raw) ?? norm(raw);
}

/** 槽位 → 画像类目（标签唯一来源走 field-taxonomy；持仓/收入/资产/负债 → finance）。 */
export function profileTagForPredicate(predicate: string): ProfileTag {
  return taxonomyTagFor(predicate);
}

export function isSensitiveSlot(slot: string): boolean {
  const def = PROFILE_SLOTS.find((d) => d.slot === slot);
  const tag = def?.tag ?? taxonomyTagFor(slot);
  return SENSITIVE_PROFILE_TAGS.has(tag);
}
