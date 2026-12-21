/**
 * 抽取器版本（extractorRevision）登记表（第五阶段：评估与调参）。
 *
 * 为什么需要单独的文件：
 *  - 记忆候选、claim 元数据和评估报告都带 `extractorRevision`，但版本号此前只是
 *    散落在 env 里的一个字符串（`MEMORY_EXTRACTOR_REVISION || "unified-v1"`），
 *    改过 prompt 之后无法回答「这条画像是哪一版抽出来的、那版召回率多少」；
 *  - 评估脚本需要按版本回放、和上一版报告对比，版本号必须是**有登记、可解释**
 *    的常量，而不是调用点各自拼的默认值。
 *
 * 纪律：
 *  1. 每次改 SYSTEM_PROMPT / 字段规则 / 确定性闸门（normalize、grounding、policy）
 *     都要新增一条登记，并跑一次 `npm run eval:memory-write` 留档；
 *  2. 历史版本只追加、不改写——旧候选上的 revision 必须还能对上当时的说明；
 *  3. `MEMORY_EXTRACTOR_REVISION` 仅用于临时实验覆盖，不写进登记表。
 */

export interface ExtractorRevisionEntry {
  /** 版本键（写入候选与报告的 `extractorRevision`） */
  revision: string;
  /** 生效日期（YYYY-MM-DD） */
  at: string;
  /** 这一版改了什么；评估回归时先看这里 */
  note: string;
}

export const EXTRACTOR_REVISIONS: readonly ExtractorRevisionEntry[] = [
  {
    revision: "unified-v1",
    at: "2026-10-21",
    note: "统一抽取首版：decision/memories/facts/understandings/corrections/referents + 可选 profileOps、followUps。",
  },
  {
    revision: "unified-2026-12-19",
    at: "2026-12-19",
    note: "第五阶段评估基线：提示词未改；候选增加敏感度裁决（health/财务等私密内容不再自动提交）、修正 pinned 拦截口径；新增固定回归集与写入延迟指标。",
  },
  {
    revision: "unified-2026-12-19.2",
    at: "2026-12-19",
    note: "live 评估调参（首轮）：profileOps 的 line 改为硬契约「字段：值」、禁止整句/括号注释，并要求每条 op 带 evidenceQuote；"
      + "证据闸门放宽到只校验核心值（剥括号注释、只取首个分句），跟进闸门不再要求原话含「我」并对带时间修饰的事件名做二次检索。",
  },
  {
    revision: "unified-2026-12-20",
    at: "2026-12-20",
    note: "live 评估调参（第二轮）：提示词给出各 section 字段词表与改写示例（偏好→喜好/忌口、沟通→沟通偏好/禁忌话题、生日等）、"
      + "「别忘了/记住」视为明确要求记住、自嘲玩笑在 reject/decay 轮也要产出 understanding、过去+现状双值必须两条都输出（含老家/籍贯→居住地 past）、"
      + "多值属性不用 / 分隔、敏感内容归 note 用 备注：（不拆字段）、画像值截取用户原话片段不改写概括词、fact value 只写核心名词；"
      + "落库侧对 interest/communication/note 缺「字段：」前缀的整句按 section 补默认字段（喜好/忌口/沟通偏好/备注）并用同一关系词判据校验，不再整条静默丢弃。",
  },
] as const;

/** 当前默认版本（登记表最新一条，避免两处维护）。 */
export const CURRENT_EXTRACTOR_REVISION =
  EXTRACTOR_REVISIONS[EXTRACTOR_REVISIONS.length - 1]!.revision;

/** 解析本次写入使用的版本：允许 env 临时覆盖（实验/回放），否则用登记表当前值。 */
export function resolveExtractorRevision(): string {
  const override = process.env.MEMORY_EXTRACTOR_REVISION?.trim();
  return override || CURRENT_EXTRACTOR_REVISION;
}

/** 版本键是否在登记表内（报告校验用；env 覆盖的临时版本返回 false）。 */
export function isRegisteredExtractorRevision(revision: string): boolean {
  return EXTRACTOR_REVISIONS.some((entry) => entry.revision === revision);
}

/** 版本的说明文本（报告与排障展示用）。 */
export function describeExtractorRevision(revision: string): string {
  const entry = EXTRACTOR_REVISIONS.find((item) => item.revision === revision);
  return entry ? `${entry.revision}（${entry.at}）：${entry.note}` : `${revision}（未登记）`;
}