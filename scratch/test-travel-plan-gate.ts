import { looksLikeTravelPlanRequest } from "../server/src/skills/travel-planning/intent-parser.js";
import { composeTravelPlanRequest } from "../server/src/agent/realtime-search-query.js";
const cases: Array<[string, boolean]> = [
  ["帮我规划去哈尔滨玩一个星期，从上海出发，想看冰雪、玩雪、泡温泉。", true],
  ["帮我规划哈尔滨7天旅游行程：1月1日到1月7日，从上海出发，两个大人，预算一万五，想看冰雪、玩雪、泡温泉。直接出完整方案，不要先问我。", true],
  ["帮我规划去哈尔滨玩七天的旅游行程，1月1日到1月7日，从上海出发，直接给方案。", true],
  ["帮我做个哈尔滨旅游攻略，1月1日到1月7日，从上海出发，2个人，想去看冰雪、玩雪、泡温泉。", true],
  ["十一去北京玩有什么攻略", true],
  ["去大理玩三天怎么安排", true],
  ["周末去杭州怎么玩", true],
  ["哈尔滨自由行", true],
  ["上次去哈尔滨的行程再改一下", false],
  ["把上次的行程发我一下", false],
  ["哈尔滨冰雪大世界门票多少钱", false],
  ["帮我查下哈尔滨到上海的机票", false],
  ["哈尔滨有哪些好吃的", false],
  ["推荐几个哈尔滨的景点", false],
  ["这个周末怎么安排", false],
  ["帮我记一下明天下午三点开会", false],
  ["我刚才说去哈尔滨的行程大概要花多少钱", false],
];
let bad = 0;
for (const [text, want] of cases) {
  const got = looksLikeTravelPlanRequest(text);
  const dest = composeTravelPlanRequest(text).destination;
  if (got !== want) bad++;
  console.log(`${got === want ? "PASS" : "FAIL"} want=${want} got=${got} dest=${dest} :: ${text.slice(0, 40)}`);
}
console.log("BAD=", bad);
