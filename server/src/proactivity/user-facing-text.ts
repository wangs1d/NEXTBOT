// 用户可见正文的唯一解析口径（2026-12-11，对齐 Muse「事实 ≠ 表达」）。
//
// 病根：`ProactiveProposal.summary` 在整条链路里是**内部材料**（给话术层/评分层看的
// 事实摘要），但多个投递出口用 `directText ?? summary` 取正文。于是规则一旦把
// 「相关记忆：…」这类系统态素材塞进 summary，它就会原样弹到用户手机上，还会被
// 写进聊天历史。类型上没区分，只能靠每个出口自觉——这就是重复踩坑的原因。
//
// 本模块把口径收成一条：
//   用户可见正文 = directText（已审阅/已成稿）→ title（生产者写给用户的短句）
//   summary 永远不参与正文，只作为内部材料进入模型/诊断。
//
// 所有推送、通知、历史留痕必须经 {@link resolveUserFacingText}，
// 并用 {@link isMaterialAsBody} 在出口做最后一道拒绝。

import type { ProactiveProposal } from "./pipeline-types.js";

type TextCarrier = Pick<ProactiveProposal, "directText" | "summary" | "title">;

/** 用户可见正文：只认已生成的正文或生产者写的标题，绝不回退到内部材料。 */
export function resolveUserFacingText(p: TextCarrier): string {
  return String(p.directText ?? "").trim() || String(p.title ?? "").trim();
}

/**
 * 这条正文是不是把内部材料当成了正文。
 *
 * 判定很窄：只有「没有 directText」且「正文与 summary 完全相同」才算——
 * 生产者显式把 summary 复制进 directText 是它的自由，但**隐式回退**是 bug。
 * 出口命中时拒绝投递（宁可不发，也不把系统态素材弹给用户）。
 */
export function isMaterialAsBody(p: TextCarrier, text: unknown): boolean {
  const body = String(text ?? "").trim();
  const material = String(p.summary ?? "").trim();
  const direct = String(p.directText ?? "").trim();
  return body.length > 0 && material.length > 0 && !direct && body === material;
}
