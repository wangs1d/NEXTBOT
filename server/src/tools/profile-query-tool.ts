// 画像按类查询工具（profile.query）——画像 v2 P2：agent 的主动取用口。
// "用户作息是什么/他咖啡喝什么"这类需要画像某个面的时刻，LLM 按类查询，
// 只取该类的确定性字段行，不全量翻记忆。只读，零副作用。
import { resolveActorId } from "../agent/actor-id.js";
import { resolveBaseActorId } from "../agent/master-chat-session.js";
import type { ToolRegistry, ToolContext } from "./tool-registry.js";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import {
  getProfileRouter,
} from "../brain/profile-router.js";
import {
  PROFILE_TAGS,
  TAG_LABELS,
  type ProfileTag,
} from "../agentic-memory/field-taxonomy.js";

const QUERYABLE_TAGS = ["all", ...PROFILE_TAGS.filter((t) => t !== "note")] as readonly string[];

/** 工具回执统一口径（2026-12-31 修正指令矛盾）：原「不要暴露记忆系统存在」
 * 会在用户问"你对我的了解"时压制 Agent 如实陈述——与用户画像的产品本质直接
 * 冲突。改为如实、具体地回答；没有的面如实说，禁止编造。 */
function profileToolSummary(tag: string, rows: Array<{ field: string; value: string }>): string {
  if (rows.length === 0) {
    return `画像里暂时没有「${tag === "all" ? "任何" : TAG_LABELS[tag as ProfileTag] ?? tag}」类的记录。如实告知用户你还不了解这一面，不要编造。`;
  }
  return (
    `用户画像「${tag === "all" ? "全部" : TAG_LABELS[tag as ProfileTag] ?? tag}」${rows.length} 条：` +
    rows.map((r) => `${r.field}=${r.value}`).join("；") +
    "。用户问「你对我的了解/你觉得我是什么样的人」时，如实、具体地把这些认知说出来（可以分面概述）；" +
    "平时聊到相关话题自然带出即可；画像里没有的面如实说不了解，禁止编造。"
  );
}

export function registerProfileQueryTool(registry: ToolRegistry): void {
  registry.register("profile.query", async (input, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const actorId = resolveBaseActorId(sessionId);
    const tag = String(input.tag ?? "").trim();
    if (!QUERYABLE_TAGS.includes(tag)) {
      return { ok: false, error: `tag 必须是：${QUERYABLE_TAGS.join("/")}` };
    }
    const keyword = String(input.keyword ?? "").trim();

    // 单一事实源：主库可用时，画像 = 主库 L1 用户事实的投影视图（与 prompt 注入 / brain.recall 同一来源）。
    try {
      const { getMemoryComponents } = await import("../agentic-memory/index.js");
      const { queryProfileViewDynamic } = await import("../memory-primary/profile-view.js");
      const primary = getMemoryComponents().primary;
      if (primary) {
        if (tag === "all") {
          // 全量概览（2026-12-31）：用户问"你对我的了解"时一次取全部画像面，不走检索。
          const { queryProfileView } = await import("../memory-primary/profile-view.js");
          const { facts } = queryProfileView(primary, actorId);
          const rows = facts.map((f) => ({
            field: f.predicate,
            value: f.value,
            tag: f.tag,
            slot: f.slot,
            updatedAt: f.updatedAt,
            evidenceQuote: f.evidenceQuote,
          }));
          return { ok: true, summary: profileToolSummary("all", rows), facts: rows };
        }
        const { facts } = await queryProfileViewDynamic(primary, actorId, { tag, keyword });
        if (facts.length === 0) {
          return {
            ok: true,
            summary: profileToolSummary(tag, []),
            facts: [],
          };
        }
        const rows = facts.map((f) => ({
          field: f.predicate,
          value: f.value,
          tag: f.tag,
          slot: f.slot,
          updatedAt: f.updatedAt,
          evidenceQuote: f.evidenceQuote,
        }));
        return {
          ok: true,
          summary: profileToolSummary(tag, rows),
          facts: rows,
        };
      }
    } catch {
      // 主库未装配 → 回落旧画像路由（迁移期兜底）
    }

    const router = getProfileRouter();
    if (!router) return { ok: false, error: "画像路由未装配（当前环境无画像存储）" };
    const rows = router.query(actorId, tag === "all" ? (QUERYABLE_TAGS.filter((t) => t !== "all") as ProfileTag[]) : (tag as ProfileTag), { limit: tag === "all" ? 100 : 20 });
    const matched =
      keyword.length > 0 ? rows.filter((r) => r.field.includes(keyword) || r.value.includes(keyword)) : rows;
    if (matched.length === 0) {
      return {
        ok: true,
        summary: profileToolSummary(tag, []),
        facts: [],
      };
    }
    return {
      ok: true,
      summary: profileToolSummary(tag, matched),
      facts: matched,
    };
  });
}

export const PROFILE_QUERY_CHAT_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "profile.query",
      description: [
        "查询用户画像（只读）：需要了解用户某一面的确定信息时按类调用，如作息（rhythm）、"
          + "偏好（preference）、禁忌（aversion）、关系（relations）、身份（identity）、消费（spending）、财务资产（finance）。",
        "用户问「你对我的了解」「你觉得我是什么样的人」「你知道我哪些事」这类概览问题时，"
          + "必须用 tag=all 一次取全部画像，然后如实、具体地回答（分面概述），不要只凭最近几轮对话敷衍。",
        "画像里没有的面如实说不了解，禁止编造。",
      ].join(" "),
      parameters: {
        type: "object",
        properties: {
          tag: {
            type: "string",
            enum: QUERYABLE_TAGS as unknown as string[],
            description: "要查的画像类目",
          },
          keyword: {
            type: "string",
            description: "可选：字段/值包含的关键词（如查 rhythm 类时 keyword=出门）",
          },
        },
        required: ["tag"],
        additionalProperties: false,
      },
    },
  },
];
