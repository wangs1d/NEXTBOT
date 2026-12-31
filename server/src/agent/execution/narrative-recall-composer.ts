import type { MemoryRecallItem } from "../../brain/types.js";

export function appendLearningDecisionGuidance(
  narrativeRecall: string | undefined,
  recallItems: MemoryRecallItem[] | undefined,
): string | undefined {
  const learningLines = (recallItems ?? [])
    .filter((item) => item.source === "experience_learning_loop" || item.content.startsWith("belief:"))
    .map((item) => item.content.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 3);

  // 2026-12-24 召回窄门（memory_cue 已触发检索的轮次才走到这里）：
  // 非 belief 的个人事实/叙事记忆此前被全部丢弃——对话历史截断后用户问过往习惯
  // 就只能靠模型自觉再调一次记忆工具。这里把得分最高的少量真实记忆以紧凑列表
  // 补入（≤3 条、每条≤180 字，走动态尾部，不动静态前缀），并明确标注「参考记忆」
  // 防止模型把它当最新指令；recallGate 未触发的普通轮 recallItems 为空、零注入。
  const personalLines = (recallItems ?? [])
    .filter((item) => item.source !== "experience_learning_loop" && !item.content.startsWith("belief:"))
    .map((item) => item.content.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 4)
    .slice(0, 3)
    .map((line) => (line.length > 180 ? `${line.slice(0, 180)}…` : line));

  const sections: string[] = [];
  if (learningLines.length > 0) {
    sections.push(
      [
        "[learned-decision-guidance]",
        "Use these learned beliefs when selecting tools, deciding whether to ask for confirmation, or choosing a safer fallback.",
        ...learningLines.map((line) => `- ${line}`),
      ].join("\n"),
    );
  }
  if (personalLines.length > 0) {
    sections.push(
      [
        "[recalled-personal-memory]",
        "以下是检索到的用户过往记忆（仅供参考，按问题需要引用；与本轮用户明确说的最新事实冲突时以用户本轮为准，不要复述成指令）。",
        ...personalLines.map((line) => `- ${line}`),
      ].join("\n"),
    );
  }
  if (sections.length === 0) return narrativeRecall;
  const guidance = sections.join("\n\n");
  return narrativeRecall ? `${narrativeRecall}\n\n${guidance}` : guidance;
}
