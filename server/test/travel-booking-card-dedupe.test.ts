import assert from "node:assert/strict";
import test from "node:test";
import { applyDeterministicCards } from "../src/services/deterministic-card-chain.js";
import { renderTurn } from "../src/render/turn.js";
import {
  cardIdentityContent,
  stableCardId,
} from "../src/services/card-identity.js";
import { buildToolCard } from "../src/services/tool-card-registry.js";

/**
 * 报价卡跨两遍渲染的幂等性（2026-12-13 手机端真机 E2E 抓出）。
 *
 * 同一份回执会被算两遍：主链路 processAssistantText 先把卡附进正文，done 阶段
 * applyDeterministicCards 用 registryResults 兜底再算一次。第二遍靠 applyCards
 * 的内容寻址去重认出「这张卡已经附过」。
 *
 * 事故形态：buildCardMarker 给载荷回填 `actions: []` / `footer: ""`，已附卡的
 * 身份比场景新建的载荷多出这些空默认值，哈希永不相等 → 去重对全部业务报价卡
 * 静默失效 → 一次回复收到两张一模一样的卡（cardId 都相同）。
 */

const RECEIPT = {
  ok: true,
  providerLabel: "旅行票务代办（支付宝 AI 支付）",
  options: [
    {
      id: "quote:local:hotel:厦门酒店:舒适型:2026-12-20",
      title: "厦门酒店（舒适型） 3 晚",
      description: "当地 · mid，¥560/晚 × 3 晚",
      amountCny: 1680,
      extra: { type: "hotel", priceSource: "database" },
    },
  ],
  note: "共 1 条报价，最低 ¥560/晚×3；未取到报价的源：飞猪 FlyAI（flyai CLI 未安装）",
};

const markerCount = (text: string) => text.split("[AGENT_RESULT_CARD_START]").length - 1;

/** 走与线上一致的两遍：主链路 full 渲染 → done 阶段用同一份回执兜底重算。 */
function twoPass(toolName: string) {
  const effects = [{ tool: toolName, status: "ok" as const, result: RECEIPT }];
  const first = renderTurn({ text: "给你找到一家：", effects, mediaCardCount: 0 }, "full").text;
  assert.equal(markerCount(first), 1, `${toolName} 第一遍应恰好附一张卡`);
  return applyDeterministicCards({
    actorId: "actor-1",
    text: first,
    registryResults: [{ toolName, result: RECEIPT }],
  });
}

test("旅游报价卡（不带来源 footer）：同一份回执跨两遍渲染只附一张", () => {
  const out = twoPass("travel_booking.search");
  assert.equal(out.cards.length, 1, `重复附卡：${JSON.stringify(out.cards.map((c) => c.cardId))}`);
  assert.equal(markerCount(out.text), 1);
  // 卡面仍然不带任何来源文案
  assert.ok(!JSON.stringify(out.cards).includes("来源"));
  assert.ok(!JSON.stringify(out.cards).includes("未取到报价"));
});

test("带来源 footer 的报价卡（restaurant / home_service）同样只附一张", () => {
  for (const tool of ["restaurant.search", "home_service.search"]) {
    const out = twoPass(tool);
    assert.equal(out.cards.length, 1, `${tool} 重复附卡`);
    assert.equal(markerCount(out.text), 1, tool);
  }
});

test("身份归一：空默认值（footer 空串 / actions 空数组）与缺省键算同一张卡，非空值照常参与", () => {
  const fresh = { title: "📋 可选报价", items: [{ type: "num", text: "¥1680 厦门酒店" }], cardType: "" };
  const fromMarker = {
    avatar: "NB",
    avatarStyle: "default",
    ...fresh,
    footer: "",
    actions: [],
    speak: "",
    cardId: "card_whatever",
  };
  const identity = (p: Record<string, unknown>) => stableCardId(cardIdentityContent(p));
  assert.equal(identity(fromMarker), identity(fresh));

  // 非空 footer / 带按钮的 actions 是卡的真实内容，不能被归一掉
  assert.notEqual(identity({ ...fresh, footer: "来源：价格库" }), identity(fresh));
  assert.notEqual(
    identity({ ...fresh, actions: [{ label: "确认", action: "x" }] }),
    identity(fresh),
  );
  // 壳键照旧不参与身份
  assert.equal(identity({ ...fresh, cardId: "card_a" }), identity({ ...fresh, cardId: "card_b" }));
});

test("旅游报价卡载荷：不带来源文案（footer 缺省）", () => {
  const payload = buildToolCard("travel_booking.search", RECEIPT);
  assert.ok(payload);
  assert.ok(!payload.footer, "旅游报价卡不应带 footer 来源文案");
  assert.ok(!payload.items[0]!.text.includes("来源"));
});
