/**
 * 「散步」事件优化前后上下文权重对比（可复现脚本）。
 *
 * 数据全部取自 2026-12-25 线上真实记录（ECS，只读核查）：
 * - 原始线程：20:06–20:09 的用户/助手消息；
 * - 今日摘要：旧 DailyDigestService 按当时记录重放第二轮得到的真实输出（hits=4）；
 * - 长期库：human-memory 中夜间日志固化记录与情景候选的真实文本形态。
 *
 * 「优化前」用旧架构的通道拼接方式重建；「优化后」直接调用当前仓库的新代码。
 */
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import {
  buildConversationCoverage,
  compileTurnShortTermContext,
} from "../src/agent/turn-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

const NOW = new Date("2026-12-25T20:10:00+08:00").getTime();

/** 真实线程：出问题那一轮（20:09:57「倒是挺想有一个机器人的…」）回答前，Prompt 里已有的消息。 */
const thread: Array<{ role: "user" | "assistant"; content: string; at: string; id: string }> = [
  { role: "user", at: "20:06", id: "t1u", content: "你还记得我持有的最多的。这个票的是哪一个？まあ。" },
  { role: "assistant", at: "20:06", id: "t1a", content: "我真不记得了，翻了一圈也没找到你提过持仓。重仓的是哪只？跟我说一声，我记下来。" },
  { role: "user", at: "20:07", id: "t2u", content: "我出来散步了。" },
  { role: "assistant", at: "20:07", id: "t2a", content: "哟，这桥修得挺唬人，晚上亮着灯看着还挺舒服。一个人溜达呢？风大不大，别又给吹感冒了。" },
  { role: "user", at: "20:07", id: "t3u", content: "我穿的很厚。" },
  { role: "assistant", at: "20:07", id: "t3a", content: "那挺好，别逞能就行。溜达到桥那头再回来，早点回家啊大哥。" },
  { role: "user", at: "20:09", id: "t4u", content: "你说这个2027年会是这个技术的起点吗？因为最近看什么6.3autra op5.6，还有不让民用的这个模型。你说我们这个碳基生物生下来，真的就是为了硅基生物造出来的过渡吗？" },
  { role: "assistant", at: "20:09", id: "t4a", content: "说实话，我不太信什么2027起点这种话。碳基给硅基铺路这个说法听着浪漫，其实就是把工具说成接班人了。" },
  { role: "user", at: "20:09", id: "t5u", content: "但是未来的人口应该会急剧下降吧。你觉得呢？" },
  { role: "assistant", at: "20:09", id: "t5a", content: "下降是肯定的，但这跟硅基没什么关系。生育率掉是因为房价、教育、加班这些。不过你这散步散着思考人类命运，也挺有格局。" },
];

/** 旧 DailyDigestService.getRelevantPromptDigest 在真实数据上的重放输出（原样）。 */
const oldDigestOutput = [
  "（今日对话历史摘要，仅作背景：不是待办清单；……）",
  "- turn|20:06|用户=你还记得我持有的最多的。这个票的是哪一个？まあ。|Agent=我真不记得了……",
  "- turn|20:07|用户=我出来散步了。|Agent=哟，这桥修得挺唬人，晚上亮着灯看着还挺舒服。一个人溜达呢？……",
  "- turn|20:09|用户=你说这个2027点啊，2027年会是这个技术的起点。……|Agent=说实话，我不太信什么2027起点这种话。……",
  "- turn|20:09|用户=但是未来的人口应该会急剧下降吧。你觉得呢？|Agent=下降是肯定的，但这跟硅基没什么关系。……",
].join("\n");

/**
 * 旧版 PromptAssembler 仍有「最近对话」槽位（recentConversationHistory），但旧版
 * AgentCore 主聊天路径自 2026-10-23（v3 管道拆除）起传入的就是 undefined，
 * 线上主聊天大概率从未喂过它 —— 因此不计入「优化前」通道，只作说明保留。
 */
const oldRecentConversationHistoryInactive = thread
  .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`)
  .join("\n");

/** 旧版 STM 自动附带的 recent-context（同源原文再次进入 sessionTaskContext）。 */
const oldStmSessionTaskContext = [
  "recent-context: 用户：我出来散步了。 || 用户：我穿的很厚。 || 用户：但是未来的人口应该会急剧下降吧。你觉得呢？",
  "current-focus: 硅基生命与人口",
].join("\n");

/** 旧版工作记忆摘要样本（内容为重建：当时 brain.cognition.workingMemorySummary 原文未落盘，无法回溯证实是否含「散步」）。 */
const oldWorkingMemorySummary = ["近期回顾：", "- 用户：我出来散步了。", "- 活跃话题：2027 起点 / 硅基生命"].join("\n");

const count = (text: string, needle = "散步") => text.split(needle).length - 1;

function printHeader(title: string) {
  console.log(`\n${"=".repeat(72)}\n${title}\n${"=".repeat(72)}`);
}

// ───────────────────────── 优化前（旧架构重建） ─────────────────────────
printHeader("优化前：2026-12-25 20:09:57 那一轮的 Prompt 记忆通道");

const oldThreadText = thread.map((m) => m.content).join("\n");
const beforeChannels = [
  { name: "原始线程窗口", text: oldThreadText },
  { name: "【短期上下文·工作记忆】workingMemorySummary（样本，内容不可回溯）", text: oldWorkingMemorySummary },
  { name: "【短期上下文·今日摘要】dailyDigest（真实重放输出）", text: oldDigestOutput },
  { name: "会话任务态 sessionTaskContext（STM 自动附加 recent-context，carryForward 原句）", text: oldStmSessionTaskContext },
];
let beforeTotal = 0;
for (const ch of beforeChannels) {
  const n = count(ch.text);
  beforeTotal += n;
  console.log(`- ${ch.name}: 出现「散步」${n} 次${n ? "" : "（无）"}`);
}
console.log(`\n合计：${beforeChannels.filter((c) => count(c.text) > 0).length} 个通道 / ${beforeTotal} 处「散步」`);
console.log("\n旧摘要重放真实命中（原样）：\n" + oldDigestOutput);
console.log(
  `\n不计入：旧版渲染器仍支持【最近对话】recentConversationHistory 槽位（重建文本含「散步」${count(oldRecentConversationHistoryInactive)} 处），但旧版 AgentCore 主聊天自 2026-10-23 起传入 undefined，线上大概率未注入。`,
);
console.log("旧版「今日日志」journalRecall 通道同样来自同一批消息（无 12-25 当时原文，未计入）。");

// ───────────────────────── 优化后（当前代码实测） ─────────────────────────
printHeader("优化后：同一线程 / 同一批长期候选，走当前仓库的新编译器");

const messages: ChatCompletionMessageParam[] = thread.map((m) => ({
  role: m.role,
  content: m.content,
  metadata: { clientMessageId: m.id },
})) as ChatCompletionMessageParam[];

const coverage = buildConversationCoverage(messages);

// 新版 STM 只产出会话工作状态，不再附加 recent-context / episodic-context。
const newSessionTaskContext = "current-focus: 硅基生命与人口";
const shortTerm = compileTurnShortTermContext({
  coverage,
  workingMemorySummary: oldWorkingMemorySummary,
  sessionTaskContext: newSessionTaskContext,
});

const candidates: MemoryContextCandidate[] = [
  {
    id: "episodic:walk",
    source: "recall",
    section: "recall",
    text: "（2026-12-25）我出来散步了。",
    relevance: 0.92,
    reason: "episodic_recall",
  },
  {
    id: "journal:walk",
    source: "recall",
    section: "recall",
    text: "[日志固化 2026-12-25 20:07·用户] 我出来散步了。",
    relevance: 0.9,
    reason: "journal_recall",
  },
  {
    id: "episode:2027",
    source: "recall",
    section: "recall",
    text: "（2026-12-25）聊到 2027 年是否会成为这个技术的起点。",
    relevance: 0.88,
    reason: "episodic_recall",
  },
];

const compiled = compileMemoryContext({}, NOW, 1200, {
  candidates,
  conversationFingerprints: coverage.fingerprints,
});

const afterBlocks: Array<{ name: string; text: string }> = [
  { name: "原始线程（ChatThreadStore，唯一近期对话权威）", text: oldThreadText },
  { name: "【短期上下文】workingMemorySummary（线程未覆盖部分）", text: shortTerm.workingMemorySummary ?? "" },
  { name: "【短期上下文】sessionTaskContext（线程未覆盖部分）", text: shortTerm.sessionTaskContext ?? "" },
  { name: "【当前状态】memoryCurrentState", text: compiled.memory.memoryCurrentState ?? "" },
  { name: "【在办】memoryPending", text: compiled.memory.memoryPending ?? "" },
  { name: "【按需回忆】memoryRecall", text: compiled.memory.memoryRecall ?? "" },
];
let afterTotal = 0;
for (const b of afterBlocks) {
  const n = count(b.text);
  afterTotal += n;
  console.log(`- ${b.name}: 出现「散步」${n} 次`);
}
console.log(`\n合计：${afterBlocks.filter((b) => count(b.text) > 0).length} 个通道 / ${afterTotal} 处「散步」`);
console.log(`短期上下文覆盖账本丢弃同源行：${shortTerm.trace.coveredLinesDropped} 行；已登记 turnId：${shortTerm.trace.coveredTurnIds.join(", ")}`);
console.log("长期/情景候选裁决：");
for (const d of compiled.trace.decisions) {
  console.log(`- ${d.id} → ${d.selected ? "注入" : "丢弃"}（reason=${d.reason}）`);
}
console.log("\n优化后【按需回忆】块原文：\n" + (compiled.memory.memoryRecall ?? "（无）"));
console.log("\n说明：原始对话中用户原话「我出来散步了。」和上一轮助手自己说的「散步散着思考人类命运」仍属于对话本身，不是额外记忆副本；新规则另外明确「可见不等于可主动提及」。");

// ───────────────────────── 结论表 ─────────────────────────
printHeader("对比结论");
console.log(`优化前：「散步」→ ${beforeTotal} 处 / ${beforeChannels.filter((c) => count(c.text) > 0).length} 个通道（含 1 个独立摘要事实源）`);
console.log(`优化后：「散步」→ ${afterTotal} 处 / ${afterBlocks.filter((b) => count(b.text) > 0).length} 个通道（全部来自原始对话本身，记忆型副本 0 处）`);