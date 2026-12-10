// 邮件信号构造（2026-12-10 统一收编）：MailWatch onNewMessage → 内核 feeder 的
// 唯一形状转换口。原 MailSensor（分钟级轮询回放，已删除）的指纹/事件键/实体提示
// 逻辑原样迁入，保证 SourceStore 跨源合并行为不变。
//
// 为什么是 feeder 而不是轮询传感器：MailWatch 的 IDLE 实时与 IMAP 轮询补拉共用
// handleIncoming，每封邮件恰好回调一次 onNewMessage——环形缓冲里的内容只是本回调
// 已见过的事件的延迟回放。feeder emit 同步分发，实时性严格更优；「轮询兜底」由
// MailWatch 自身的 IMAP 轮询承担（事件驱动 + 轮询兜底的统一形态）。
import { mailEventKey } from "./event-key.js";
import type { Signal } from "./types.js";

/** MailWatch 回调里邮件对象的最小结构面（与 IncomingMail 结构兼容） */
export type MailSignalMail = {
  actorId: string;
  from: string;
  subject: string;
  date?: string;
  textSnippet?: string;
  uid?: number;
  messageId?: string;
};

export type MailSignalOptions = {
  /**
   * true = 仍进 SourceStore 检索，但免进情报判断（信号桥跳过）。
   * 票务/日程类邮件已由日程桥接管，提醒按事件时间自动排，防同一件事两头说。
   */
  intelSkip?: boolean;
};

export function buildMailSignal(mail: MailSignalMail, importance: string, opts: MailSignalOptions = {}): Signal {
  const parsed = mail.date ? Date.parse(mail.date) : NaN;
  const receivedAt = Number.isFinite(parsed) ? parsed : Date.now();
  // 有 uid 用 uid（稳定）；否则退 from+subject+date 指纹。UID 是"一个邮箱里"的编号，
  // 两个账号各自的第 1234 封不是同一封信——指纹必须带上归属，否则互相把对方的信号去重掉
  const fingerprint = `mail:${mail.actorId}:${
    typeof mail.uid === "number" && mail.uid >= 0 ? mail.uid : `${mail.from}|${mail.subject}|${mail.date ?? ""}`
  }`;
  // 事件键（2026-11-25）：同航班/车次的确认信与日历行程在 SourceStore 合并成
  // 一条事件；没有可核验锚点时退回「同主题线程」，同一封来回邮件不算多件事。
  return {
    stream: "mail" as const,
    actorId: mail.actorId,
    at: receivedAt,
    fingerprint,
    eventKey: mailEventKey(mail.actorId, mail.subject, mail.textSnippet, receivedAt),
    // noise（系统通知）/otp（验证码）/promotional（营销）在 MailWatch 入口已短路，
    // 到不了这里；防御性兜底归 low
    salience:
      importance === "critical" || importance === "high"
        ? ("high" as const)
        : importance === "promotional" || importance === "noise" || importance === "otp"
          ? ("low" as const)
          : ("medium" as const),
    delta: `新邮件：${mail.subject || "(无主题)"}`,
    payload: {
      uid: mail.uid ?? -1,
      from: mail.from,
      subject: mail.subject,
      importance,
      // 信号桥取 payload.title 作情报条目标题（不带「新邮件：」前缀，口径同旧 ingestMail）
      title: mail.subject || "(无主题)",
      ...(opts.intelSkip === true ? { intelSkip: true } : {}),
      // 正文摘要（截 500 字）参与 SourceStore 实体索引（2026-10-14）：
      // 正文实体（地点/人名/订单号词）从此可被跨源检索命中
      text: mail.textSnippet?.slice(0, 500),
      // 跨源实体候选：发件人（"张总"）+ 主题（"三亚"）
      entities: entityHints(mail.from, mail.subject),
    },
  };
}

/** 从发件人与主题抽初始实体候选（内核 SourceStore 会再 tokenize，这里是高置信提示） */
function entityHints(from: string, subject: string): string[] {
  const hints: string[] = [];
  const addr = from.match(/<([^>]+)>/)?.[1] ?? from;
  const name = from.replace(/<[^>]*>/, "").trim().replace(/^"|"$/g, "");
  if (name) hints.push(name);
  const domain = addr.split("@")[1]?.split(".")[0];
  if (domain && domain.length >= 3) hints.push(domain);
  // 主题里的实体交给 SourceStore tokenize（这里只放整串主题提高召回）
  if (subject && subject.length <= 40) hints.push(subject);
  return hints.filter(Boolean);
}
