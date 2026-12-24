/**
 * 档案字段判据注册表（Profile Field Registry）——**唯一入口**
 *
 * 背景（2026-12-01 收敛）：同一条「这个字段在说什么」的判定，此前散在 4 个
 * 文件、5 套判据里，改一处必漏一处：
 *
 *   1. structured-fact-store: PROFILE_FIELD_ALIASES / canonicalFactField —— 字段别名归一
 *   2. structured-fact-store: PROFILE_FIELD_QUESTION_HINTS / matchProfileQuestionFields —— 问法
 *   3. profile-fact-authority: FIELD_CUES / profileFieldOfLabel —— 画像行是不是该字段的副本
 *   4. claim-grounding: relationHints —— 这句话能否作为该字段的写入证据
 *   5. profile-fact-authority: PROFILE_FIELDS 遍历顺序 —— 投影渲染顺序
 *
 * 这四类判据回答的是**不同问题**，不能合并成一个表；但它们必须描述**同一个
 * 字段集合**。此前分开维护的直接后果：新增一个档案字段要改 2~4 处，漏改则
 * 该字段「能写入但投影不出来」或「能问出来但写入被关系动词挡住」。
 *
 * 现在：字段集合仍由 structured-fact-store 的别名表定义（它是存储层权威），
 * 其余判据全部在本文件登记，并从这里统一导出。调用方不再各自 import
 * structured-fact-store 的散装函数。
 */

export {
  PROFILE_FIELDS,
  PROFILE_FIELD_ALIASES,
  PROFILE_FIELD_QUESTION_HINTS,
  canonicalFactField,
  normalizeFactField,
  matchProfileQuestionFields,
} from "./structured-fact-store.js";

/**
 * 「这一行明确在陈述该字段」的线索词——用于判定画像/记忆里的某行是不是
 * 档案字段的副本（profile-fact-authority 的 stripProfileDuplicateLines）。
 *
 * 刻意不收「工作」「家」「城市」这类泛词：`工作节奏偏忙…` 是自由习惯描述，
 * 不是「职业」字段的副本，误删会丢真信息。
 */
export const PROFILE_FIELD_CUES: Readonly<Record<string, readonly string[]>> = {
  姓名: ["姓名", "名字", "全名", "真名", "本名", "名叫"],
  称呼: ["称呼", "叫我", "昵称", "外号", "花名"],
  年龄: ["年龄", "岁数", "年纪", "几岁", "多大"],
  职业: ["职业", "职位", "岗位", "职务", "行业"],
  居住地: ["居住地", "住在", "定居", "所在地", "坐标"],
  技术栈: ["技术栈", "编程语言", "技术方向"],
  生日: ["生日", "出生日期"],
  公司: ["公司", "雇主", "任职单位"],
  学历: ["学历", "毕业院校"],
};

/**
 * 「这句话能作为该字段写入证据」的关系动词/句式——claim-grounding 的
 * factSupported 用它挡住「把第三方/否定/无关句当自身档案」。
 *
 * 与 PROFILE_FIELD_CUES 的区别：CUES 看「这一行是不是在说这个字段」，
 * 这里看「这句话的主语和关系是否真的指向用户本人对该字段的自述」。
 */
export const PROFILE_FIELD_WRITE_PATTERNS: Readonly<Record<string, RegExp>> = {
  姓名: /我叫|我名叫|我的名字|我的姓名|本人叫/,
  称呼: /叫我|喊我|称呼我|我(?:的)?(?:昵称|称呼|小名)/,
  居住地: /住|家在|定居|搬到|搬来|搬去/,
  职业: /职业|工作|上班|我是做|我是一名/,
  生日: /生日|出生/,
  年龄: /岁|年龄|多大/,
  爱好: /爱好|喜欢|迷上|热爱/,
  // 以下为偏好/沟通类条目的自由字段（2026-12-20）：模型偶尔仍把这类条目写成
  // 无前缀整句（「特别喜欢喜欢吃辣」「回答简短」），落库侧按 section 补默认字段后
  // 用同一套关系词判据校验，避免整条被静默丢弃。
  喜好: /喜欢|爱吃|爱喝|爱看|爱听|爱玩|热爱|迷上|讨厌|偏爱|最爱/,
  忌口: /不吃|不喝|吃不了|喝不了|忌口|过敏|不能吃|不能喝/,
  习惯: /习惯|通常|一般|每天|总是|经常|平时/,
  沟通偏好: /回答|回复|沟通|说话|讲话|简短|详细|直接|结论|称呼|叫我|先给/,
  禁忌话题: /别|不要|不用|少提|别提|别说|话题/,
  备注: /./,
  出门准备: /出门|收拾/,
  宠物: /宠物|养(?:了|着)?一?[只条个]?|猫|狗|柯基|布偶|金毛|泰迪|仓鼠|兔子|猫|狗/,
  宠物昵称: /叫|名字|宠物|猫|狗|柯基|布偶/,
  公司地点: /工作地点|办公地点|公司|上班|搬到|调去|调到|换到|base/i,
  办公地点: /工作地点|办公地点|公司|上班|搬到|调去|调到|换到/,
  公司: /公司|单位|入职|工作于|就职/,
  学校: /学校|大学|毕业|就读/,
  毕业院校: /学校|大学|毕业|就读/,
  专业: /专业|学的是|主修/,
  喜欢: /喜欢|爱吃|爱喝|钟爱|偏爱/,
  不喜欢: /不喜欢|不爱吃|不爱喝|讨厌|反感/,
};

/** 未预登记的开放谓词（如「钢琴水平」「公司地点」）不强制要求原话逐字出现字段名标签；
 *  安全性由 factSupported 其余硬门保证：值逐字锚定在证据句、自述、非否定/问句/计划、非第三方、时态合规。 */
export function profileFieldWritePattern(field: string): RegExp {
  return PROFILE_FIELD_WRITE_PATTERNS[field.trim()] ?? /.+/;
}
