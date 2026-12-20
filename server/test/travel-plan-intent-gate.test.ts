/**
 * 旅游规划确定性入口判据（2026-12-18）：
 * 主聊天里「是不是在要一份行程/攻略」决定服务端是否强制 travel.plan-itinerary。
 * 真机实测 5 次提问仅 1 次自选命中，故用确定性判据兜底；这里锁住正/负样本，
 * 避免误把「改行程 / 查票 / 单点推荐」升级成整份规划。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { looksLikeTravelPlanRequest } from "../src/skills/travel-planning/intent-parser.js";

test("行程规划诉求命中（含实测失败过的 4 种问法）", () => {
  const positives = [
    "帮我规划去哈尔滨玩一个星期，从上海出发，想看冰雪、玩雪、泡温泉。",
    "帮我规划去哈尔滨玩七天的旅游行程，1月1日到1月7日，从上海出发，直接给方案。",
    "帮我做个哈尔滨旅游攻略，1月1日到1月7日，从上海出发，2个人，想去看冰雪、玩雪、泡温泉。",
    "帮我规划哈尔滨7天旅游行程：1月1日到1月7日，从上海出发，两个大人，预算一万五。直接出完整方案，不要先问我。",
    "十一去北京玩有什么攻略",
    "去大理玩三天怎么安排",
    "周末去杭州怎么玩",
    "哈尔滨自由行",
  ];
  for (const text of positives) {
    assert.equal(looksLikeTravelPlanRequest(text), true, `应命中: ${text}`);
  }
});

test("非规划诉求不误伤（改行程/查票/历史行程/单点推荐/闲聊）", () => {
  const negatives = [
    "上次去哈尔滨的行程再改一下",
    "把上次的行程发我一下",
    "哈尔滨冰雪大世界门票多少钱",
    "帮我查下哈尔滨到上海的机票",
    "哈尔滨有哪些好吃的",
    "推荐几个哈尔滨的景点",
    "这个周末怎么安排",
    "帮我记一下明天下午三点开会",
    "我刚才说去哈尔滨的行程大概要花多少钱",
  ];
  for (const text of negatives) {
    assert.equal(looksLikeTravelPlanRequest(text), false, `不应命中: ${text}`);
  }
});
