/**
 * 审批确认卡（approval_card）回归测试（2027-01-01，Muse/豆包式对话流拍板）。
 *
 * 锁三件事：
 *   1. buildApprovalCard：pending 带批准/拒绝双按钮（payload.cardAction =
 *      approval.resolve + decision + 卡面字段），resolved 态去按钮带 footer。
 *   2. card.action approval.resolve：进动作族闸门（此前不在白名单会被挡）、
 *      委托 approvalResolve、成功原地换卡、失败如实报错。
 *   3. pushApprovalCardToThread：先落库（land 带 pushedCards/thread）再 WS 直投，
 *      离线走系统推送兜底。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { buildApprovalCard, pushApprovalCardToThread } = await import(
  "../src/services/approval-chat-card.js"
);
const { handleCardActionEvent } = await import(
  "../src/ws/handlers/card-action.js"
);

const BASE_INPUT = {
  source: "egress" as const,
  id: "ap-1",
  title: "需要确认：购买云服务器",
  summary: "动作 shopping.buy（涉及资金）需要你确认后执行，仅本次有效。",
  spend: true,
  risk: "涉及资金",
  expiresAt: Date.now() + 600_000,
};

test("buildApprovalCard：pending 带批准/拒绝双按钮，payload 可原地换卡", () => {
  const card = buildApprovalCard(BASE_INPUT);
  assert.equal(card.cardType, "approval_card");
  assert.equal(card.cardId, "approval-egress-ap-1");
  const actions = card.actions as Array<Record<string, unknown>>;
  assert.equal(actions.length, 2);
  const approve = actions.find((a) => a.id === "approval_approve")!;
  const decline = actions.find((a) => a.id === "approval_decline")!;
  assert.equal((approve.payload as Record<string, unknown>).cardAction, "approval.resolve");
  assert.equal((approve.payload as Record<string, unknown>).decision, "approve");
  assert.equal((decline.payload as Record<string, unknown>).decision, "decline");
  // 换卡原料随 payload 带全（服务端不查库也能重建卡）
  assert.equal((approve.payload as Record<string, unknown>).title, BASE_INPUT.title);
  assert.equal((approve.payload as Record<string, unknown>).id, "ap-1");
});

test("buildApprovalCard：resolved 态去按钮、footer 说明结果", () => {
  const card = buildApprovalCard(BASE_INPUT, {
    state: "approved",
    footer: "已批准并执行：订单已创建",
  });
  assert.equal(card.actions, undefined); // resolved 态不带 actions 键
  assert.equal(card.footer, "已批准并执行：订单已创建");
  const declined = buildApprovalCard(BASE_INPUT, { state: "declined" });
  assert.equal(declined.footer, "已拒绝");
});

type SentFrame = Record<string, unknown>;

function fakeCtx(): { ctx: import("../src/ws/handlers/card-action.js").CardActionContext; sent: SentFrame[] } {
  const sent: SentFrame[] = [];
  return {
    sent,
    ctx: {
      socket: { send: (data: string) => void sent.push(JSON.parse(data)) },
      boundActorId: "alice@example.com",
      sendUnifiedError: () => {},
    } as unknown as import("../src/ws/handlers/card-action.js").CardActionContext,
  };
}

test("card.action approval.resolve：成功→委托 resolve 并原地换卡为已批准", async () => {
  const calls: Array<{ source: string; id: string; decision: string }> = [];
  const { ctx, sent } = fakeCtx();
  const handled = await handleCardActionEvent(
    ctx,
    {
      messageId: "m-1",
      cardId: "approval-egress-ap-1",
      actionId: "approval.resolve",
      payload: {
        cardAction: "approval.resolve",
        source: "egress",
        id: "ap-1",
        decision: "approve",
        title: BASE_INPUT.title,
        summary: BASE_INPUT.summary,
        spend: true,
      },
    },
    {
      approvalResolve: async (actorId, source, id, decision) => {
        assert.equal(actorId, "alice@example.com");
        calls.push({ source, id, decision });
        return { ok: true, detail: "已批准并执行：订单已创建" };
      },
    },
  );
  assert.equal(handled, true);
  assert.deepEqual(calls, [{ source: "egress", id: "ap-1", decision: "approve" }]);
  assert.equal(sent.length, 1);
  const frame = sent[0]!.payload as Record<string, unknown>;
  assert.equal(frame.ok, true);
  const card = frame.card as Record<string, unknown>;
  assert.equal(card.actions, undefined);
  assert.equal(card.footer, "已批准并执行：订单已创建");
});

test("card.action approval.resolve：失败→如实报错（不假装已批准）", async () => {
  const { ctx, sent } = fakeCtx();
  await handleCardActionEvent(
    ctx,
    {
      messageId: "m-2",
      cardId: "approval-egress-ap-1",
      actionId: "approval.resolve",
      payload: { cardAction: "approval.resolve", source: "egress", id: "ap-1", decision: "approve" },
    },
    {
      approvalResolve: async () => ({ ok: false, detail: "确认请求不存在或已过期" }),
    },
  );
  assert.equal(sent.length, 1);
  const failFrame = sent[0]!.payload as Record<string, unknown>;
  assert.equal(failFrame.ok, false);
  assert.match(String(failFrame.error), /过期|不存在/);
});

test("pushApprovalCardToThread：先落库再 WS 直投，离线走系统推送", () => {
  const landed: Array<Record<string, unknown>> = [];
  const sentFrames: string[] = [];
  const pushed: Array<Record<string, unknown>> = [];
  const out = pushApprovalCardToThread(
    "alice@example.com",
    BASE_INPUT,
    {
      send: (_actorId, frame) => {
        sentFrames.push(frame);
        return false; // 离线
      },
      land: (input) => {
        landed.push(input as unknown as Record<string, unknown>);
        return "ok";
      },
      push: (input) => void pushed.push(input as unknown as Record<string, unknown>),
      reserveOrder: () => 42,
    },
  );
  assert.equal(out.delivered, false);
  assert.equal(out.messageId, "assistant-approval-egress-ap-1");
  // 落库带卡 + 排序键 + 进线程
  assert.equal(landed.length, 1);
  assert.equal(landed[0]!.thread, true);
  const walExtra = landed[0]!.walExtra as Record<string, unknown>;
  const cards = walExtra.pushedCards as Array<Record<string, unknown>>;
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.cardType, "approval_card");
  assert.equal(walExtra.order, 42);
  // WS done 帧也带同一张卡
  assert.equal(sentFrames.length, 1);
  assert.match(sentFrames[0]!, /approval_card/);
  // 离线兜底推送（onlineDelivered=false）
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]!.onlineDelivered, false);
});
