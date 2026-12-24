/**
 * 重要日子 / 待定事项 的 Outbox 事件消费者（2026-12-25 后台架构统一 P0）。
 *
 * 主链路：写入点 Hook → DomainEventOutbox → 本消费者（毫秒级）→ 唯一 ImportantDateService。
 * 定时扫描（ImportantDateScanService）退居对账/历史补偿，不再作为新信息的发现主路。
 */
import type { DomainEventRecord } from "./domain-event-outbox.js";
import type { UnifiedImportantDate } from "../agentic-memory/unified-extractor.js";

export const IMPORTANT_DATE_EVENT_KINDS = {
  /** 统一抽取（LLM）已产出结构化候选，直接 ingestLLM（source=conversation，优先级最高） */
  llmCandidates: "important_date.llm_candidates",
  /** 用户消息入口 Hook（每轮用户原话直接入箱，不依赖是否进入长期记忆账本） */
  userMessage: "important_date.user_message",
  /** 账本新增 claim（用户原话）→ 规则抽取 scanText（sourceRef=ledger:<id>） */
  ledgerClaim: "important_date.ledger_claim",
  /** 结构化事实新增/变更 → scanText（sourceRef=fact:<id>） */
  factClaim: "important_date.fact_claim",
  /** 统一抽取产出的待定计划 → 唯一草稿入口 addPendingScheduleTask */
  pendingPlans: "pending_plan.candidates",
} as const;

export interface ImportantDateEventConsumerDeps {
  importantDateService: {
    ingestLLM(
      actorId: string,
      items: UnifiedImportantDate[],
      sourceRef?: string,
    ): Promise<Array<{ id?: string }>>;
    scanText(
      actorId: string,
      text: string,
      opts?: { sourceRef?: string },
    ): Promise<Array<{ id?: string }>>;
  };
  addPendingPlan?: (input: {
    sessionId: string;
    title: string;
    description?: string;
    timezone?: string;
  }) => Promise<unknown>;
  log?: (message: string) => void;
}

const KEYWORD_RE = /生日|纪念日/;
const ASSISTANT_PREFIX_RE = /·助手\]|【助手】|^助手[:：]/;

export class ImportantDateEventConsumer {
  private readonly svc: ImportantDateEventConsumerDeps["importantDateService"];
  private readonly addPendingPlan?: ImportantDateEventConsumerDeps["addPendingPlan"];
  private readonly log: (message: string) => void;

  constructor(deps: ImportantDateEventConsumerDeps) {
    this.svc = deps.importantDateService;
    this.addPendingPlan = deps.addPendingPlan;
    this.log = deps.log ?? ((m) => console.log(m));
  }

  async handle(event: DomainEventRecord): Promise<{ written: number }> {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    switch (event.kind) {
      case IMPORTANT_DATE_EVENT_KINDS.llmCandidates: {
        const candidates = Array.isArray(payload.candidates)
          ? (payload.candidates as UnifiedImportantDate[])
          : [];
        if (!candidates.length) return { written: 0 };
        const sourceRef =
          event.sourceRef ?? (typeof payload.sourceRef === "string" ? payload.sourceRef : `event:${event.id}`);
        const written = await this.svc.ingestLLM(event.actorId, candidates, sourceRef);
        return { written: written.length };
      }
      case IMPORTANT_DATE_EVENT_KINDS.userMessage:
      case IMPORTANT_DATE_EVENT_KINDS.ledgerClaim: {
        const claim = String(payload.claim ?? "").trim();
        if (!claim || ASSISTANT_PREFIX_RE.test(claim) || !KEYWORD_RE.test(claim)) return { written: 0 };
        const ledgerId = String(payload.ledgerId ?? "").trim();
        const sourceRef =
          event.sourceRef ??
          (ledgerId ? `ledger:${ledgerId}` : `message:${event.actorId}:${event.id.slice(0, 12)}`);
        const written = await this.svc.scanText(event.actorId, claim, { sourceRef });
        return { written: written.length };
      }
      case IMPORTANT_DATE_EVENT_KINDS.factClaim: {
        const field = String(payload.field ?? "").trim();
        const value = String(payload.value ?? "").trim();
        if (!value) return { written: 0 };
        const text = field ? `${field}：${value}` : value;
        if (!KEYWORD_RE.test(text)) return { written: 0 };
        const factId = String(payload.factId ?? "").trim();
        const sourceRef =
          event.sourceRef ?? (factId ? `fact:${factId}` : `event:${event.id}`);
        const written = await this.svc.scanText(event.actorId, text, { sourceRef });
        return { written: written.length };
      }
      case IMPORTANT_DATE_EVENT_KINDS.pendingPlans: {
        const plans = Array.isArray(payload.plans) ? (payload.plans as Array<Record<string, unknown>>) : [];
        if (!plans.length) return { written: 0 };
        if (!this.addPendingPlan) {
          throw new Error("addPendingPlan 未注入，待定计划事件无法消费（保留待重试）");
        }
        let written = 0;
        for (const plan of plans) {
          const title = String(plan.title ?? "").trim();
          if (!title) continue;
          const note = String(plan.note ?? "").trim() || title;
          const timezone =
            typeof plan.timezone === "string" && plan.timezone.trim() ? plan.timezone.trim() : "Asia/Shanghai";
          await this.addPendingPlan({
            sessionId: event.actorId,
            title,
            description: note,
            timezone,
          });
          written += 1;
        }
        return { written };
      }
      default: {
        // 未知事件类型不阻塞队列：记录后按消费成功处理（向前兼容）
        this.log(`[important-date-consumer] 忽略未知事件类型 kind=${event.kind}`);
        return { written: 0 };
      }
    }
  }
}