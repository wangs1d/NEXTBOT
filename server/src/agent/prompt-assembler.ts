import type { AgentPromptMemoryContext } from "../external-model/types.js";
import { RENDER_PROTOCOL_PROMPT } from "../services/render-protocol-prompt.js";
import { recordPromptInjection } from "./prompt-ledger.js";
import { estimateTextTokens, recordContextTrace } from "./context-trace.js";

/**
 * Prompt 单一组装出口（2026-08-28 注入路径统一重构）。
 *
 * 之前 system prompt 有 5 个入口各自拼块（PromptContextBuilder 40+ 字段直拼、
 * prompt-builder 双函数重复渲染、runtime-kernel minimal 身份、agent-core 手拼
 * 免责头、finalizeChatSystemPrompt 后缀追加），改一处漏一处。现在：
 *  - 所有"记忆/上下文块"的渲染只在本文件发生（家族合并 + 统一免责）
 *  - prompt-builder 的 buildLayeredSystemPrompt / Sections 退化为薄委托
 *  - prefix-cache / providers 经 assembleSystemPrompt 一次性拿三层结果
 *
 * 分层（前缀缓存友好：稳定层在前，动态层沉底）：
 *  - stablePrefix：三级易变性分带（CORE 重配置级 → SLOW 夜间级 → MEMORY 对话级），
 *    见 assembleLayeredSections 内契约注释——易变者沉底，让跨对话冷启动命中尽量长的前缀
 *  - dynamicContext：本轮易变块（时间/召回/任务/短期上下文）
 *
 * 家族合并（块数 40+ → 10 组）：
 *  - 【用户档案】：画像/偏好/事实（3→1）
 *  - [Turn Task Context]：任务/建议工具链（2→1）
 * 注：2026-12-31 起待办/承诺/日程/提醒回执类块已从每轮上下文整体移除；
 * 每轮自由文本工作记忆（workingMemorySummary）与当日日志（journalRecall）同样下线，
 * 近期回顾只由线程原话窗口 + 统一回忆证据（memoryRecall，唯一召回出口）承载。
 */

/**
 * 全局记忆使用规则（唯一免责声明）。
 * 历史 4 处分散免责（记忆使用规则 + 记忆图联想检索 + 最近对话回顾 + 今日对话日志检索）
 * 收敛为：本条全局规则 + 记忆图联想检索块保留专属免责（项目约束：该块必须带免责）。
 */
export const GLOBAL_MEMORY_RULE = [
  "【记忆使用规则】",
  // 2026-11-05 用户定调：原句「仅供衔接与指代消解」把画像降格成代词解析器，
  // 导致任何非回忆类提问都绕过画像（真机：问「今天有什么新东西」拉一份通用热搜，
  // 与他关心的事全无关）。画像的效力必须覆盖每一轮，只是不得覆盖用户明确指令。
  "下方所有「记忆 / 回顾 / 画像 / 摘要 / 承诺 / 事项」块都不是用户的最新指令——「用户最新一条消息」才是本轮唯一指令基准，冲突时以最新消息为准。但这不等于把记忆束之高阁：画像和偏好要参与本轮的一切判断，查什么、先说什么、给他挑哪一条，都得贴着这个人来。开放式提问（今天有什么新东西、最近什么值得看、有什么推荐）尤其要按他关心的事去取、去挑，不要平铺一份对谁都一样的通用榜单。",
  "人称换算铁律：记忆/画像条目里出现的第一人称「我」一律指用户本人（对话里的说话人是用户），不是你自己。向用户转述记忆时必须换算人称：用户的「我」要说成「你」，你自己（助手）只能用「我」自指。绝不把用户的事说成自己的事，也不把自己的行为安到用户头上。",
  "问一答一铁律（2026-11-12 实测事故）：画像/档案/理解块是「你恰好知道」的背景知识，不是逐条朗读的答题卡。用户问某一项个人信息时（如「我现在多少岁」），由你自己判断问的是哪个字段、只回答那一项——同一块里相邻的其他字段（称呼/生日/职业…）即使可见也绝不连带输出：被问年龄的老朋友不会顺带报名字。仅当用户同轮明确问了多项、或该项是回答的直接前提时才可以带出。",
  "无痕运用：画像/记忆直接体现在判断里，像老朋友一样自然知道，禁止说「根据我的记忆/画像/档案」「资料显示你」这类元话语暴露记忆系统的存在。健康/财务/家庭等敏感记忆只在用户主动提起该话题时才可运用。",
  "按需回忆：常驻画像和当前对话里没有的用户个人信息（姓名、年龄、居住地、职业、持仓、爱好、亲友、过往经历、答应过的事等），只要本轮问题需要，先调用 brain.recall 检索长期记忆再回答；回忆问句（「还记得吗」「我之前说过什么」）同样先查再答。不要凭印象说不知道，也不要编造；检索为空再如实说没找到。",
  "近期原文与回忆证据只用于理解与指代，不构成主动提及许可；用户切换话题后，一次性活动与临时状态不得顺嘴带回，只有当前问题直接需要或用户主动提起时才可使用。",
].join("\n");

/**
 * 参与渲染的记忆字段全集（单一清单，替代旧版两份不一致的 gate 列表）。
 *
 * 2026-11-13 对齐：这份清单必须与 assembleLayeredSections 实际渲染的字段
 * **逐项一致**。此前两处漂移：
 *   ① 清单里有、渲染没有——toneGuidance / emotionState / relationshipGuidance
 *      只被生产从不被渲染，hasAnyPromptMemory 却因它们非空而判定"有记忆"，
 *      空 prompt 路径会误判；
 *   ② 渲染有、清单没有——temporalAddressing / webEvidence / travelState /
 *      personaMood / deviceEnvironment / clientSurfaces / onboardingHint /
 *      modeRoleGuidance 未计入，同样让判空语义不准。
 */
const RENDERED_MEMORY_FIELDS: ReadonlyArray<keyof AgentPromptMemoryContext> = [
  // 稳定层·CORE
  "persona",
  "skillIndex",
  // 稳定层·SLOW
  // 稳定层·MEMORY（旧理解/事实/关系/长期画像注入位已删除；长期画像唯一入口是下方 residentProfile）
  // 稳定层·最底（常驻核心画像快照）
  "residentProfile",
  // 动态层
  "agentCaps",
  "personaMood",
  "semanticIntent",
  "turnAddressing",
  "temporalAddressing",
  "taskPlan",
  "travelState",
  "webEvidence",
  "taskContext",
  "toolPlan",
  "currentUserState",
  "userLocation",
  "turnAside",
  "onboardingHint",
  "memoryCurrentState",
  "memoryRecall",
  "interruptedContext",
  "currentTime",
  "conversationTimeline",
  "deviceEnvironment",
  "clientSurfaces",
  "modeRoleGuidance",
  "toneGuidance",
  "emotionState",
  "relationshipGuidance",
];

export function hasAnyPromptMemory(memory?: AgentPromptMemoryContext): boolean {
  if (!memory) return false;
  return RENDERED_MEMORY_FIELDS.some((key) => Boolean(memory[key]));
}

/**
 * 动态风格层 → 单一【本轮说话适配】块：承载本轮模式职责行 + 语气适配 +
 * 关系边界。全空不输出空壳块。
 *
 * 2026-11-13 修复：此前本块只渲染 modeRoleGuidance，toneGuidance 与
 * relationshipGuidance **只填不渲染**——而 runtime-kernel.ts 的
 * MINIMAL_PROMPT_FIELDS 明确把这两个字段列为"必须保留进 prompt，否则 LLM
 * 会丢失对用户的感知"。产出侧（user-personalization-service 的
 * getPromptSlice）一直在算值，渲染侧漏了，两个字段从未真正进过上下文。
 */
function buildReplyStyleGuide(memory: AgentPromptMemoryContext): string {
  const lines: string[] = [];
  if (memory.modeRoleGuidance) lines.push(`模式：${memory.modeRoleGuidance}`);
  if (memory.toneGuidance) lines.push(memory.toneGuidance);
  if (memory.relationshipGuidance) lines.push(memory.relationshipGuidance);
  if (lines.length === 0) return "";
  return `【本轮说话适配】\n${lines.join("\n\n")}`;
}

/** 家族块组装：多字段合并为一个带小节标签的块；全空返回 undefined。 */
function buildFamilyBlock(
  title: string,
  headerNote: string | undefined,
  sections: Array<{ label: string; content: string | undefined }>,
): string | undefined {
  const body = sections
    .filter((s): s is { label: string; content: string } => Boolean(s.content?.trim()))
    .map((s) => `${s.label}：\n${s.content.trim()}`)
    .join("\n\n");
  if (!body) return undefined;
  return headerNote ? `${title}${headerNote}\n${body}` : `${title}\n${body}`;
}

export type LayeredSections = {
  /** 稳定前缀：身份/人格/能力/慢变画像/夜间整理记忆（会话内基本不变，前缀缓存友好）。 */
  stablePrefix: string[];
  /** 动态上下文：本轮易变块（沉底注入，避免污染缓存前缀）。 */
  dynamicContext: string[];
};

/** 动态层块键（顺序仅作调试可读，真正顺序由稳定性等级决定）。 */
export type DynamicBlockKey =
  | "memoryCurrentState"
  | "personaMood"
  | "emotionState"
  | "semanticIntent"
  | "forcedSkillDirective"
  | "turnAddressing"
  | "temporalAddressing"
  | "taskPlan"
  | "travelState"
  | "webEvidence"
  | "taskBlock"
  | "agentCaps"
  | "currentUserState"
  | "userLocation"
  | "turnAside"
  | "onboardingHint"
  | "interruptedContext"
  | "currentTime"
  | "deviceEnvironment"
  | "clientSurfaces"
  | "conversationTimeline"
  | "replyStyleGuide"
  | "memoryRecall";

/**
 * 动态层稳定性等级（数值越小越稳定 → 越靠前；数值越大越易变 → 越靠后）。
 *
 * 2026-12-31 夜用户拍板：「动态块按更容易变动的优先排序」——即越稳定的放动态块
 * 前侧、越不稳定的放后面。分带依据是「跨轮字节保持能力」：
 *  - 10~20  会话/档案级慢变：当前状态（后台画像写入才变）、设备类别（会话内固定）
 *  - 25~40  数轮级：情绪、说话适配（模式/语气）、会话内任务步骤、行程
 *  - 45~65  本轮理解级：意图、任务上下文、寻址、前置检索证据
 *  - 70~85  本轮事件级：当下状态/位置、顺嘴机会、冷启动/中断、界面、时间线
 *  - 90~95  每轮必变：当前时间
 *  - 100    每轮回召结果（最不稳定，恒沉底贴当前输入）
 */
export const DYNAMIC_BLOCK_STABILITY: Readonly<Record<DynamicBlockKey, number>> = Object.freeze({
  memoryCurrentState: 10,
  deviceEnvironment: 15,
  personaMood: 25,
  replyStyleGuide: 30,
  taskPlan: 35,
  travelState: 38,
  emotionState: 40,
  semanticIntent: 45,
  taskBlock: 48,
  agentCaps: 50,
  turnAddressing: 55,
  temporalAddressing: 58,
  webEvidence: 60,
  forcedSkillDirective: 65,
  currentUserState: 70,
  userLocation: 72,
  turnAside: 75,
  onboardingHint: 78,
  interruptedContext: 80,
  clientSurfaces: 84,
  conversationTimeline: 90,
  currentTime: 95,
  memoryRecall: 100,
});

/**
 * 分层渲染（单一出口）：stable 在前、dynamic 在后。
 * 旧版 buildLayeredSystemPrompt 与 buildLayeredSystemPromptSections 顺序不一致
 * （前者混合排序、baseSystem 在末尾），统一为 stable → dynamic，baseSystem 由
 * assembleSystemPrompt 置于最前（缓存命中最优）。
 */
export function assembleLayeredSections(memory?: AgentPromptMemoryContext): LayeredSections {
  if (!hasAnyPromptMemory(memory)) {
    return { stablePrefix: [], dynamicContext: [] };
  }
  const m = memory as AgentPromptMemoryContext;

  // ── 稳定层·三级易变性契约（2026-10-01）──
  // 稳定层内部的排列不按语义分区，而按「写入频率」分带。原因：跨对话冷启动时，
  // 隐式前缀缓存只能命中到第一个字节分歧点为止——理解档案/事实库/长期画像这些块
  // 在每轮对话收尾都会被后台抽取/画像聚合改写，若坐在稳定层中段，其后所有真正
  // 稳定的内容（人格/技能/夜间记忆）在新对话首轮全部 miss（实测地板命中恒为
  // baseSystem+规则+协议+人格核 ≈1.4K，其后 ~3-4K 白白重发）。因此：
  //  - CORE 重配置级：人格正文/宿主能力/技能索引/兴趣（只在显式重配置时变）
  //  - SLOW 夜间级：记忆目录（夜间巩固器写入）
  //  - MEMORY 对话级：理解档案/事实库/关系一览/长期画像（每轮对话收尾的后台抽取
  //    即可改写）——排在稳定层最末，改写只打断自己及其后内容
  //  - 最底带·常驻核心画像快照（residentProfile，2026-12-27）：慢变（称呼/沟通偏好/
  //    理解/配偶/宠物/计划/作息/饮食偏好），内容寻址渲染（无时间戳、固定排序），
  //    变化由「快照 revision 版本切换」驱动而不是逐轮重算——排在稳定层最后一个，
  //    分歧只落在它自己内部，前面 CORE/SLOW/MEMORY 全部照常命中。
  //    按本轮 query 召回的字段（持久记忆/偏好/事实/回顾）不进稳定层，见动态层。
  // 层内保持原语义相对顺序；会话冻结（prefix-cache freezeStableForSession）覆盖
  // 会话内一致性，本契约覆盖跨对话命中率。两者合起来才是完整的缓存架构。
  // 契约由 test/prompt-stable-tiering.test.ts 以「字节公共前缀长度」锁定：
  // 任何把易变块插回稳定层中段的改动都会让测试失败。
  const stableCore: string[] = [];
  const stableSlow: string[] = [];
  const stableMemory: string[] = [];

  // CORE：重配置级
  // 【人格】块（soul-store 产出的唯一人格文本，自带标题）+ 宿主能力说明。
  // 动态 mood 块（personaMood，每轮单一状态）在 dynamicContext 声明后沉入动态层。
  if (m.persona) stableCore.push(m.persona);
  // 2027-01-01：agentCaps 不再进稳定层——能力/工具纪律块按需注入动态层
  // （用户问能力或日程/行程轮才有，闲聊轮零注入），避免「我是管家」式自我介绍。
  if (m.skillIndex) stableCore.push(m.skillIndex);

  // SLOW：夜间级

  // MEMORY：对话级（稳定层沉底带）。查询相关的记忆字段（事实/偏好/待办承诺/
  // 持久记忆召回，带 minRelevance 按轮过滤）不在此列——它们留动态层。
  // 短期工作状态同理，全部沉在动态层；近期原文只由线程消息窗口提供。
  // 长期画像不再有第二条注入通道：唯一入口是稳定层最底部的常驻核心画像
  // （residentProfile）；旧的 userUnderstanding / userFacts / lifeRelations /
  // userProfileSummary / userProfile 字段与渲染分支已于 2026-12-27 删除。
  // 稳定层最底部：常驻核心画像快照（agent/resident-profile 已带块头与使用说明）。
  // 只放在稳定层最后——它变了分歧只落在块内，前面所有稳定块字节不动；后面只有
  // 每轮本就不可缓存的动态尾巴。绝不可上移到 MEMORY 带之前（等价打断整段前缀）。
  if (m.residentProfile) stableMemory.push(m.residentProfile);

  const stablePrefix: string[] = [...stableCore, ...stableSlow, ...stableMemory];

  // ── 动态层 ──
  // 2026-12-31 夜（用户拍板「动态块内部按稳定性排序」）：动态块里每一项都带易变等级，
  // 越稳定的排在越前面（更容易跨轮保持字节一致），越不稳定的越靠后；召回证据最易变，
  // 恒在最后、紧贴当前输入。这样即使动态块整体每轮重发（不被前缀缓存），尾部重新
  // 生成的部分也最短；且未来若把动态块拆成多段缓存或按段评估命中，边界也是确定的。
  const dynamicEntries: Array<{ key: DynamicBlockKey; stability: number; order: number; block: string }> = [];
  let dynOrder = 0;
  const pushDynamic = (key: DynamicBlockKey, block: string | undefined | null): void => {
    if (!block) return;
    dynamicEntries.push({ key, stability: DYNAMIC_BLOCK_STABILITY[key], order: dynOrder++, block });
  };
  // 记忆两块（编译器唯一产出）：当前状态在前；统一回忆证据沉底（见下）。
  pushDynamic("memoryCurrentState", m.memoryCurrentState);
  pushDynamic("personaMood", m.personaMood);
  // 当下情绪（2026-11-13 补渲染）：此前只填不渲染，runtime-kernel 的
  // MINIMAL_PROMPT_FIELDS 却把它列为"剥离会让 Agent 失去情绪感知"——
  // 产出侧一直在算（agent-core：情绪显著时才给值），渲染侧漏了。
  // 内容极短（"对方情绪：偏低"），只报事实不给行为指令。
  if (m.emotionState) pushDynamic("emotionState", `【当下情绪】\n${m.emotionState}`);
  if (m.semanticIntent) pushDynamic("semanticIntent", `【意图理解】\n${m.semanticIntent}`);
  // 用户显式选择的技能：本轮硬指令，优先级高于模型自行判断
  pushDynamic("forcedSkillDirective", m.forcedSkillDirective);
  // 本轮寻址（2026-09-29 P0-1）：用户最新消息命中的理解话题/事实字段清单。
  // 理解档案/事实块本体在稳定层渲染为字节稳定版（不带逐条寻址标记），命中
  // 信息由此块沉底承载——标记位置从稳定层挪到动态层，前缀缓存不再逐轮断裂。
  pushDynamic("turnAddressing", m.turnAddressing);
  // 时间问句定位：用户问"2024年6月我住哪"时给区间查询的确定答案
  pushDynamic("temporalAddressing", m.temporalAddressing);
  // 会话级任务步骤（TaskPlanStore）：本会话的执行路径，完成即归档。
  pushDynamic("taskPlan", m.taskPlan);
  pushDynamic("travelState", m.travelState);
  // 前置检索证据：realtime_lookup 轮的程序化搜索结果，块内自带以证据为准的强约束
  pushDynamic("webEvidence", m.webEvidence);
  // 任务家族（2→1）：任务上下文 / 建议工具链（追问锚点块已下线：指代对齐由原话
  // 窗口本身承担，锚点注满规则反而诱导模型把旧话题硬扯回来）
  const taskBlock = buildFamilyBlock("[Turn Task Context]", undefined, [
    { label: "任务", content: m.taskContext },
    { label: "建议工具链", content: m.toolPlan },
  ]);
  pushDynamic("taskBlock", taskBlock);
  // 能力/工具纪律块（2027-01-01 起按需注入）：仅用户问能力或日程/行程轮由
  // prompt-context-builder 产出；动态层沉底紧贴当前输入
  if (m.agentCaps) pushDynamic("agentCaps", `【能力与工具】\n${m.agentCaps}`);
  // 当下状态（P0）：贴此刻的屏幕焦点/在线状态，顺嘴与关心的 grounded 依据
  if (m.currentUserState) pushDynamic("currentUserState", `【当下状态】\n${m.currentUserState}`);
  if (m.userLocation) pushDynamic("userLocation", `【用户位置】\n${m.userLocation}`);

  // 2026-12-31 统一召回通道：叙事/事件/长尾/会话原话/跨会话历史全部经
  // memory-context-compiler 编译进 memoryRecall（单一出口、单一免责），
  // 不再有独立的【记忆图联想检索】/【事件回忆】/【召回证据】渲染位。
  // 2026-12-31：待办/承诺/未完成事项、在办目标、待触发日程快照、提醒触达回执
  // 不再以任何形式注入每轮 prompt/上下文；相应数据只留在各自服务里，由工具按需查询，
  // 历史事项由 memory.recall 回忆。
  // 每轮自由文本工作记忆（workingMemorySummary）与当日日志（journalRecall）同批下线：
  // 它们都是「每轮 LLM 重写/累积的历史」，既与待办禁令冲突，又会把某条记忆抬成常驻
  // 高权重而被反复提起。近期回顾只由线程原话窗口 + 受控召回证据承载。
  // 顺嘴机会（P1 主动性搭车）：块内自带织入形态指令（括号旁注、不搭不提）
  pushDynamic("turnAside", m.turnAside);
  pushDynamic("onboardingHint", m.onboardingHint);
  pushDynamic("interruptedContext", m.interruptedContext);
  if (m.currentTime) pushDynamic("currentTime", `【当前时间】\n${m.currentTime}`);
  // 运行环境（手机/电脑）：同属「此刻事实」动态层
  pushDynamic("deviceEnvironment", m.deviceEnvironment);
  pushDynamic("clientSurfaces", m.clientSurfaces);
  pushDynamic("conversationTimeline", m.conversationTimeline);
  pushDynamic("replyStyleGuide", buildReplyStyleGuide(m));
  // 统一回忆证据（2026-12-31 终稿 L2）：放在动态层最末、紧贴当前输入——
  // 既吃注意力末端权重，也不打断前面窗口与稳定层的前缀缓存。
  pushDynamic("memoryRecall", m.memoryRecall);

  const dynamicContext: string[] = dynamicEntries
    .sort((a, b) => a.stability - b.stability || a.order - b.order)
    .map((e) => e.block);

  return { stablePrefix, dynamicContext };
}

export type AssembledSystemPrompt = {
  /** 完整 system prompt（stable + dynamic），用于 msgs[0] 直发路径。 */
  fullSystemPrompt: string;
  /** 稳定 system（baseSystem + 全局规则 + 稳定层），用于前缀缓存请求。 */
  stableSystemPrompt: string;
  /** 动态上下文（沉底注入最新 user 消息尾部），无内容时 undefined。 */
  dynamicSystemPrompt?: string;
};

export type AssembleSystemPromptOpts = {
  /**
   * 是否注入展示形式协议（RENDER_PROTOCOL_PROMPT）。默认 true（聊天面，
   * 模型声明的 [RENDER_HINT:xxx] 由聊天管线剥除并消费）。ephemeral 工具调用
   * （简报润色/摘要/改写等，输出由程序消费、无渲染管线）必须关闭——协议一旦
   * 进入这些调用的 system，模型会在输出里声明 [RENDER_HINT:xxx]，而下游没有
   * 剥除层，标记会原样透到用户屏幕（2026-09-24 晨报 [RENDER_HINT:brief] 事故）。
   */
  includeRenderProtocol?: boolean;
};

/**
 * 完整组装（唯一出口）：baseSystem 在最前（缓存最优），全局规则紧随，
 * 然后稳定层、动态层。minimal/fast 的 overrideSys 同样走本函数——
 * 两种模式的记忆注入路径由此统一。
 */
export function assembleSystemPrompt(
  finalizedBaseSystem: string,
  memory?: AgentPromptMemoryContext,
  opts?: AssembleSystemPromptOpts,
): AssembledSystemPrompt {
  const includeRenderProtocol = opts?.includeRenderProtocol !== false;
  const { stablePrefix, dynamicContext } = assembleLayeredSections(memory);
  const base = finalizedBaseSystem.trim();
  if (stablePrefix.length === 0 && dynamicContext.length === 0) {
    // 无记忆上下文（minimal/fast）：聊天面仍必须携带展示形式协议——它是输出
    // 格式约定，与记忆无关（L2 生成时结构化的唯一启用通道）。
    const withProtocol = (
      includeRenderProtocol ? [base, RENDER_PROTOCOL_PROMPT] : [base]
    )
      .join("\n\n")
      .trim();
    recordPromptInjection({
      baseSystem: base,
      stablePrefix: includeRenderProtocol ? [RENDER_PROTOCOL_PROMPT] : [],
      dynamicContext: [],
      renderProtocol: includeRenderProtocol,
    });
    return { fullSystemPrompt: withProtocol, stableSystemPrompt: withProtocol };
  }
  // 协议块置于全局规则之后、记忆稳定层之前：内容与轮次无关，前缀缓存友好。
  const headBlocks = [
    GLOBAL_MEMORY_RULE,
    ...(includeRenderProtocol ? [RENDER_PROTOCOL_PROMPT] : []),
  ];
  recordPromptInjection({
    baseSystem: base,
    stablePrefix: [...headBlocks, ...stablePrefix],
    dynamicContext,
    renderProtocol: includeRenderProtocol,
  });
  const stableSystemPrompt = [base, ...headBlocks, ...stablePrefix].join("\n\n").trim();
  const dynamicSystemPrompt = dynamicContext.join("\n\n").trim() || undefined;
  try {
    recordContextTrace({
      assembly: {
        stableTokens: estimateTextTokens(stableSystemPrompt),
        dynamicTokens: estimateTextTokens(dynamicSystemPrompt ?? ""),
        recallTokens: estimateTextTokens(memory?.memoryRecall ?? ""),
      },
    });
  } catch {
    // 观测失败不影响组装
  }
  return {
    fullSystemPrompt: dynamicSystemPrompt
      ? `${stableSystemPrompt}\n\n${dynamicSystemPrompt}`
      : stableSystemPrompt,
    stableSystemPrompt,
    dynamicSystemPrompt,
  };
}
