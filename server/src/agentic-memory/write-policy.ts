/** Storage-independent admission policy. No store may bypass rejection/suppression. */
import { isEphemeralActorId, isTestActorId } from "../agent/actor-id.js";
import { gateLtmWrite } from "./ltm-write-gate.js";
import { peekMemorySuppressionStore } from "./memory-suppression.js";
import type { UnifiedExtraction } from "./unified-extractor.js";

export interface MemoryWriteDecision {
  text: string;
  extraction?: UnifiedExtraction;
  rejected: boolean;
  /**
   * 拒绝原因（诊断用，2026-12-01）：此前只返回 rejected 布尔，无法区分
   * 「没身份」「测试身份」「已遗忘」「没过门」——排查「这条为什么没记上」
   * 只能翻三层日志。
   */
  reason?: "ephemeral_actor" | "test_actor" | "identity_forgotten" | "gate_rejected";
}

/** 身份级整条拒绝：文本与全部旁路产物（事实/理解/指代/画像操作/遗忘）一起作废。 */
function rejectAll(
  extraction: UnifiedExtraction | undefined,
  reason: MemoryWriteDecision["reason"],
): MemoryWriteDecision {
  return {
    text: "",
    rejected: true,
    reason,
    ...(extraction
      ? {
          extraction: {
            ...extraction,
            admissionApplied: true,
            decision: "reject",
            memories: [],
            facts: [],
            understandings: [],
            referents: [],
            profileOps: [],
            followUps: [],
            corrections: [],
            forget: [],
          } as UnifiedExtraction,
        }
      : {}),
  };
}

export function prepareMemoryWrite(
  actorId: string,
  source: string,
  text: string,
  extraction?: UnifiedExtraction,
): MemoryWriteDecision {
  // 身份级硬拦（2026-12-01 收口）：无稳定身份 / 测试身份不得写入任何长期库。
  //
  // 修复的既有漏洞：ephemeral 此前只在 admit() 里拦 memories，extraction 的
  // facts / understandings / referents / profileOps 走的是 filtered 分支，**完全
  // 没经过身份检查**——匿名或测试身份的记忆正文被拒了，结构化事实和理解档案
  // 照样落库，画像就是这么被测试数据污染的。
  //
  // 测试身份从「夜间枚举时按名字猜」升级为全局契约（见 actor-id.ts）：
  // 显式前缀 test:/probe:/fixture:/e2e:/bench: 一律拒绝，写入侧即生效。
  if (isEphemeralActorId(actorId)) return rejectAll(extraction, "ephemeral_actor");
  if (isTestActorId(actorId)) return rejectAll(extraction, "test_actor");

  const suppression = peekMemorySuppressionStore();
  if (suppression?.isIdentityForgotten(actorId, "source", source)) {
    return rejectAll(extraction, "identity_forgotten");
  }
  const forgotten = (value: string) => suppression?.isForgotten(actorId, value) === true;
  const admit = (value: string): string | null => {
    if (forgotten(value)) return null;
    const verdict = gateLtmWrite(value, source);
    return verdict.admit ? verdict.cleaned : null;
  };
  if (!extraction) {
    const approved = admit(text);
    return approved
      ? { text: approved, rejected: false }
      : { text: "", rejected: true, reason: "gate_rejected" };
  }
  const blockedFacts = extraction.facts.filter((item) => suppression?.isFieldForgotten(actorId, item.field));
  const memories = extraction.decision === "reject" ? []
    : (extraction.memories.length ? extraction.memories : extraction.admissionApplied || extraction.groundingApplied ? [] : [text])
      .filter((value) => !blockedFacts.some((fact) => value.includes(fact.value)))
      .filter((value) => !(extraction.forget?.length && /忘掉|忘记|别记|不要记|删除|清除/.test(value) && extraction.forget.some((field) => value.includes(field))))
      .map(admit).filter((item): item is string => !!item);
  const filtered: UnifiedExtraction = {
    ...extraction,
    admissionApplied: true,
    memories,
    facts: extraction.facts.filter((item) => !suppression?.isFieldForgotten(actorId, item.field) && !forgotten(`${item.field} ${item.value}`)),
    understandings: extraction.understandings.filter((item) => !forgotten(`${item.topic} ${item.note}`)),
    referents: extraction.referents?.filter((item) => !forgotten(`${item.role} ${item.name}`)) ?? [],
    followUps: extraction.followUps?.filter((item) => !forgotten(item.event)),
    profileOps: extraction.profileOps?.filter((item) => item.op === "DELETE" || !forgotten(`${item.line} ${item.match ?? ""}`)),
  };
  // A rejected narrative can still contain a valid deletion/correction command.
  return {
    text: memories.join("\n"),
    extraction: filtered,
    rejected: memories.length === 0,
    ...(memories.length === 0 ? { reason: "gate_rejected" as const } : {}),
  };
}
