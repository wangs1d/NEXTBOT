import { getTurnWalService } from "./turn-wal-service.js";

/**
 * 主动内容留底（2026-12-07 定调）：凡是只靠一条 WS 帧 / 厂商 data-only 透传
 * 到达客户端的内容（天气简报、比价结果、语音条…），都必须同时写一份 turn WAL。
 *
 * 动机（实测）：这些类型没有 WAL 留底，客户端只能靠透传写穿落泡；一旦透传没
 * 送达（厂商通道大小/频次限制、进程被强杀、点通知时原生队列还是空的），
 * `/api/chat-data/history?full=1` 里什么都没有可回填——用户点开通知看到的是
 * 空对话，且没有任何自愈路径。
 *
 * 口径：
 *  - 站内信（InboxMessage）有自己的 Tab 承载本体，不入对话线程，不在此列；
 *  - 只落「有正文可展示」的内容（text 空直接跳过，避免落脏行）；
 *  - 失败静默：留底是兜底，不能反过来阻断实时推送。
 */
export function appendProactiveTranscriptTurn(input: {
  actorId: string;
  messageId: string;
  text: string;
  /** 内容发生时刻（ms）；缺省当前时刻。与 WS 帧的 ts 保持同一口径 */
  ts?: number;
}): void {
  const actorId = input.actorId?.trim();
  const messageId = input.messageId?.trim();
  const text = input.text?.trim();
  if (!actorId || !messageId || !text) return;
  void getTurnWalService()
    .append({
      ts: new Date(input.ts ?? Date.now()).toISOString(),
      actorId,
      userText: "",
      assistantText: text,
      messageId,
      context: "main",
    })
    .catch(() => {
      /* 留底失败不影响主链路：下一次推送仍会尝试 */
    });
}
