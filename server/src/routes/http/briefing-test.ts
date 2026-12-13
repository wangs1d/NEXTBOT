import type { FastifyInstance } from "fastify";
import { ServerEventType } from "../../protocol.js";
import { hasEveningDigestContent } from "../../services/evening-digest-service.js";
import { getHistoryLanding } from "../../proactivity/history-landing.js";
import { readActorTranscript } from "../../services/wal-transcript.js";
import type { HttpRouteDeps } from "./types.js";

/**
 * 测试专用：手动触发一次明日速览（晚间 digest）WS 事件。
 *
 * 调用方式：POST /api/test/trigger-evening-digest，body { sessionId?: string,
 * previewDate?: string, markSent?: boolean }——previewDate（YYYY-MM-DD，被预告
 * 的那天）为跨零点补推用：昨晚的卡没送达、过了零点才补时传昨晚口径的「明天」，
 * 行程/天气/日期标签都会按那天对齐（DDL 块因实时扫描时点错位而省略）；不传 =
 * 实时生成。走的是调度器同款路径（同一个 EveningDigestService 实例 + 同一种
 * WS 事件），所以预览出来的卡片内容、文案口径与到点自动推送一致；不等
 * next tick、也不写 lastSentDay，当天到点仍会正常再推一次。
 * markSent=true（2026-11-05）反过来：补发即正式送达——占用推送额度
 * （调度器 lastSentDay 落盘），到点不再重复推，用于「昨晚漏推今晚补」场景；
 * 凌晨（<6 点）调用时额度落到昨天而非今天（2026-11-06 修复，否则吞掉当晚推送）。
 */
export function registerEveningDigestTestRoutes(
  app: FastifyInstance,
  deps: Pick<
    HttpRouteDeps,
    "wsConnectionRegistry" | "eveningDigestService" | "eveningDigestScheduler"
  >,
): void {
  const service = deps.eveningDigestService;
  if (!service) return;
  app.post("/api/test/trigger-evening-digest", async (request, reply) => {
    const wsRegistry = deps.wsConnectionRegistry;
    if (!wsRegistry) {
      return reply.code(503).send({ ok: false, error: "wsConnectionRegistry 未注入" });
    }
    const body = (request.body ?? {}) as {
      sessionId?: string;
      /**
       * 显式指定补发给哪个账号（2026-12-07）：身份钉死只覆盖 userId/actorId/
       * sessionId，`targetActorId` 不参与裁决——服务端自己补漏卡时必须能点名。
       */
      targetActorId?: string;
      previewDate?: string;
      markSent?: boolean;
      /** 补发指定那一条（复用原 messageId：客户端按 id 与历史回填天然去重） */
      messageId?: string;
      /** 原卡发生时刻（ms）：卡片按真实时间落位，且客户端不会当成新消息弹横幅 */
      ts?: number;
      /**
       * 原地补发（2026-12-07）：按 WAL 里已有的 messageId 取回**原卡**内容与
       * 时间戳直接重推，不重新生成——补回来的就是那一张，文案/日期/行程与
       * 当初完全一致，也不会和真实内容产生第二份。
       */
      replayMessageId?: string;
    };
    const online = wsRegistry.connectedSessionIds();
    // 手机端优先（2026-11-09 用户指令）：多端在线时 online[0] 会被本机桌面会话
    // 占住（实证：session-mvp-001 恒排在前，真机卡全被它吃掉）。先挑有 mobile
    // 在线的 session，一个都没有才回退首个在线；显式传 sessionId 仍最高优先。
    const mobileOnline = online.filter((id) => wsRegistry.hasDeviceClass(id, "mobile"));
    const sessionId =
      body.targetActorId?.trim() ||
      body.sessionId?.trim() ||
      mobileOnline[0] ||
      online[0] ||
      "";
    if (!sessionId) {
      return reply.code(400).send({ ok: false, error: "无在线 session，且未指定 sessionId" });
    }
    if (body.markSent) {
      if (!deps.eveningDigestScheduler) {
        return reply.code(503).send({ ok: false, error: "eveningDigestScheduler 未注入" });
      }
      // 跨零点语义（2026-11-06 修复）：凌晨（<6 点）补推的是「昨晚的卡」，
      // 额度必须落到昨天——落今天会把今晚的到点推送一并吞掉
      //（2026-11-05 凌晨 01:43 的补发标记吞掉了当晚 21:00 推送，实证）。
      const now = new Date();
      const dayKey = (d: Date): string =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const markDay =
        now.getHours() < 6
          ? dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
          : dayKey(now);
      deps.eveningDigestScheduler.markSentDay(sessionId, markDay);
    }

    // 原地补发（2026-12-07）：按已有 messageId 从 WAL 取回原卡，内容/时间戳
    // 与当初一致——用于「通知弹了、对话里没有」的漏卡补齐。
    const replayId = body.replayMessageId?.trim();
    if (replayId) {
      const turns = await readActorTranscript(sessionId);
      const hit = turns.find((t) => t.clientMessageId === replayId);
      const replayDigest =
        hit?.eveningDigest && typeof hit.eveningDigest === "object"
          ? (hit.eveningDigest as Record<string, unknown>)
          : null;
      if (!hit || !replayDigest) {
        return reply.code(404).send({
          ok: false,
          error: "WAL 里没有这条可补发的明日预览",
          messageId: replayId,
          sessionId,
        });
      }
      const narrationText =
        (hit.assistantText ?? "").trim() ||
        (replayDigest.narrationText as string | undefined)?.trim() ||
        "";
      if (!narrationText) {
        return reply.code(409).send({ ok: false, error: "原卡没有可展示的正文", messageId: replayId });
      }
      const replayTs = hit.ts ?? Date.now();
      const sent = wsRegistry.trySend(
        sessionId,
        JSON.stringify({
          type: ServerEventType.EveningDigest,
          payload: { sessionId, messageId: replayId, ts: replayTs, narrationText, digest: replayDigest },
        }),
      );
      return {
        ok: true,
        replayed: true,
        delivered: sent,
        messageId: replayId,
        ts: replayTs,
        sessionId,
        onlineSessions: online,
        narrationText,
      };
    }

    const digest = await service.generateDigest(sessionId, { previewDate: body.previewDate });
    // §3.4「没内容时」：明日预览只剩天气 + 一两句闲聊，天气拉不到又没有素材时
    // 整格 skipped——手动补推也不发空卡（空文案会被客户端整张丢弃）。
    if (!hasEveningDigestContent(digest)) {
      app.log.info(
        { sessionId, previewDate: body.previewDate },
        "[EveningDigest] 明日预览无内容（无天气且无闲聊素材）→ skipped",
      );
      return { ok: true, skipped: true, reason: "no_content", sessionId, digest };
    }
    const messageId = body.messageId?.trim() || `evening-digest-${digest.date}`;
    const ts = Number.isFinite(body.ts) ? Number(body.ts) : Date.now();
    const sent = wsRegistry.trySend(
      sessionId,
      JSON.stringify({
        type: ServerEventType.EveningDigest,
        payload: { sessionId, messageId, ts, narrationText: digest.narrationText, digest },
      }),
    );
    // 补发也留底（2026-12-07）：手动补推走的是同一条内容，历史接口必须能回填
    // 同一条 messageId，换设备/重连后不出现「补过的那张卡又不见了」。
    getHistoryLanding().land({
      actorId: sessionId,
      messageId,
      text: digest.narrationText,
      ts,
      source: "write_ahead",
      kind: "evening_digest",
    });

    return {
      ok: true,
      delivered: sent,
      markSent: body.markSent === true,
      messageId,
      ts,
      sessionId,
      onlineSessions: online,
      narrationText: digest.narrationText,
      digest,
    };
  });
}
