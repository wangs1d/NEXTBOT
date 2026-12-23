// ContextPacket → 提示词素材（唯一渲染口）。
//
// 主干直接复用 sharedContextPromptLines(packet.shared)——不转换、不重排，
// 保证「迁到统一上下文」前后喂给模型的措辞完全一致；扩展分区有数据时按层追加。

import { sharedContextPromptLines, type SharedContextSnapshot } from "../context-snapshot.js";
import { CONTEXT_LAYERS, type ContextLayer, type ContextPacket } from "./types.js";

/** 扩展分区有数据时的中文小标题（provider 给 value.text 即可渲染，零额外适配） */
const EXTRA_LAYER_TITLES: Partial<Record<ContextLayer, string>> = {
  rhythm: "他的状态节律",
  where: "他的行踪 / 出行",
  memory: "关于他的记忆",
  obligations: "他在意的事",
  agentSelf: "你自己此刻的状态",
  budget: "主动说话的余量",
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sharedHasContent(s: SharedContextSnapshot): boolean {
  return !!(
    s.presence ||
    s.screenFocus ||
    s.place ||
    s.activity ||
    s.mood ||
    s.idleMinutes !== null ||
    s.recentTurns.length ||
    s.openLoops.length ||
    s.interests.length ||
    s.findings.length
  );
}

/** 渲染成提示词块（人话，带【】标题）。空内容不渲染（零注入）。 */
export function renderContextPromptLines(packet: ContextPacket): string[] {
  const lines: string[] = [];
  const now = asRecord(packet.extra.now?.value);
  if (typeof now.text === "string" && now.text.trim()) {
    lines.push(`【现在】${now.text.trim()}`);
  }
  if (sharedHasContent(packet.shared)) {
    lines.push(...sharedContextPromptLines(packet.shared));
  }
  // 扩展分区（节律 / 空闲可打扰度 / 出行 / 自身状态…）：有数据且带 text 才渲染
  for (const layer of CONTEXT_LAYERS) {
    if (layer === "now") continue;
    const section = packet.extra[layer];
    if (!section) continue;
    const text = typeof section.value.text === "string" ? section.value.text.trim() : "";
    if (text) lines.push(`【${EXTRA_LAYER_TITLES[layer] ?? layer}】${text}`);
  }
  return lines;
}