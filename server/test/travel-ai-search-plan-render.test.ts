/**
 * ai-search 成稿自渲染回归（2026-12-14）。
 *
 * 背景：飞猪 ai-search 实际形态是「## 三天行程建议」+「### Day 1｜…」+「- 上午：…」，
 * 旧解析只认 /行程参考|每日安排/ 的标题，于是**整段按天日程被丢弃**（sections 空、
 * dayPlan 空），正文里根本没有日程——用户反馈「结构化信息渲染不行」即此。
 *
 * 本测试锁三件事：
 *  1) 按天日程一个字都不能丢（Day 标题 + 列表行）；
 *  2) 首个标题之前的总述段保留；
 *  3) 段落/条目标题用 Markdown 标题（交还客户端结构化渲染器），不再拍平成【】。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { parseAiTravelPlan, renderAiTravelPlanOwn, assessAiPlanDrift } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);

const SAMPLE = [
  "以下行程基于飞猪搜索结果整理，按「园林 + 美食」两条主线安排了三天，节奏比较轻松。",
  "",
  "## 三天行程建议",
  "",
  "### Day 1｜西湖园林精华",
  "- 上午：**郭庄**（西湖池馆中最富古趣的私家园林，2–3 小时）",
  "- 下午：**杭州花圃**（赏盆景奇石）",
  "",
  "### Day 2｜茶乡",
  "- 上午：**龙井村**（茶园农家菜）",
  "",
  "## 精选推荐",
  "",
  "**[郭庄](https://example.invalid/gz)**",
  "- **亮点**：清末绸商所建私家园林",
  "- **推荐理由**：最典型的杭州园林",
  "",
  "**[西溪湿地](https://example.invalid/xx)**",
  "- **亮点**：城市湿地，摇橹船",
  "",
  "## 总结",
  "园林线以郭庄为核心，三天可从容覆盖。",
].join("\n");

test("按天日程完整保留：Day 标题与列表行一条不丢", () => {
  const plan = parseAiTravelPlan(SAMPLE);
  const day = plan.dayPlan ?? [];
  assert.ok(day.length >= 6, `日程行应完整收下，实际 ${day.length} 行：${JSON.stringify(day)}`);
  assert.ok(day.some((l) => /Day 1/.test(l)), "Day 1 标题要在");
  assert.ok(
    day.some((l) => l.includes("上午：**郭庄**")),
    "列表行（- 上午：…）要原文保留，不能只剩标题",
  );

  const out = renderAiTravelPlanOwn(plan);
  assert.ok(out.includes("#### Day 1｜西湖园林精华"), "Day 标题降一级输出（### → ####）");
  assert.ok(out.includes("上午：**郭庄**"), "日程内容必须出现在正文里");
  assert.ok(
    !out.split("\n").some((l) => l.trim() === "## 三天行程建议"),
    "容器标题要降级，不能留 ## 与 ### 同级",
  );
  assert.ok(out.includes("### 三天行程建议"), "容器标题降一级保留");
});

test("总述段保留 + 段落/条目标题用 Markdown 标题（不再拍平成【】）", () => {
  const plan = parseAiTravelPlan(SAMPLE);
  assert.ok((plan.intro ?? "").startsWith("以下行程"), "首个标题之前的总述要保留");

  const out = renderAiTravelPlanOwn(plan);
  assert.ok(out.startsWith("以下行程"), "总述应作开场");
  assert.ok(out.includes("### 精选推荐"), "段标题用 ###");
  assert.ok(out.includes("#### [郭庄](https://example.invalid/gz)"), "条目名做小标题且是裸链接");
  assert.ok(!out.includes("【精选推荐】"), "不再拍平成【】纯文本");
  assert.ok(!out.includes("**[郭庄]"), "外层加粗不复存在");
  assert.ok(out.includes("- 推荐理由："), "要点行统一「- 标签：内容」");
});

test("景点配图：给了图就插在条目名下面、要点上面；没给就不插图", () => {
  const plan = parseAiTravelPlan(SAMPLE);
  const withImg = renderAiTravelPlanOwn(plan, {
    郭庄: "https://nextbot.top/travel/media/assets/gz-1.jpg",
  });
  const idxName = withImg.indexOf("#### [郭庄](");
  const idxImg = withImg.indexOf("![郭庄](https://nextbot.top/travel/media/assets/gz-1.jpg)");
  const idxNote = withImg.indexOf("- 亮点：清末绸商所建私家园林");
  assert.ok(idxName >= 0 && idxImg > idxName, "图要在条目名之后");
  assert.ok(idxNote > idxImg, "图要在要点之前");
  assert.ok(!withImg.includes("![西溪湿地]"), "没给图的条目不硬插");

  const noImg = renderAiTravelPlanOwn(plan);
  assert.ok(!noImg.includes("!["), "没有图就不出现图片语法");
});

/**
 * 内容守恒哨兵（2026-12-14 加固）。
 *
 * 这套解析是「按形态匹配」，飞猪一换写法就整段接不住；而接不住的代价是**静默消失**
 * （不报错、不告警），用户只看到「内容少了」——2026-12-14「三天日程全丢」就是这样。
 * 所以必须有哨兵：接不住的行先记账，丢超阈值就整篇回退原文。
 *
 * 这组测试锁两件事：
 *  1) 正常形态**不该**误触发（否则自渲染白做）；
 *  2) 形态漂移**必须**触发，且自渲染稿确实会丢掉那部分内容（证明哨兵抓的是真损失）。
 */
test("内容守恒：正常形态不误触发，允许自渲染", () => {
  const plan = parseAiTravelPlan(SAMPLE);
  const verdict = assessAiPlanDrift(plan, SAMPLE);
  assert.equal(verdict.droppedChars, 0, "正常形态不该有接不住的内容");
  assert.equal(verdict.drifted, false, "正常形态必须放行自渲染");
});

test("内容守恒：形态漂移必须被拦下（自渲染会丢掉那段话）", () => {
  // 飞猪若改成「分段里先来一段导读散文，条目在下面」——散文行没有归属条目，
  // 旧解析在 current=null 时直接丢弃，一个字都不留。
  const driftedMd = [
    "## 精选推荐",
    "这里是本季最值得去的几个地方，都是本地人常去的，人少景好，适合慢逛。",
    "[郭庄](https://example.invalid/gz)",
    "- **亮点**：清末绸商所建私家园林",
  ].join("\n");

  const plan = parseAiTravelPlan(driftedMd);
  assert.ok((plan.dropped ?? []).length >= 1, "接不住的实义行要记账");
  assert.ok(
    (plan.dropped ?? []).some((l) => l.includes("本地人常去")),
    `丢失的那句话要在哨兵里，实际：${JSON.stringify(plan.dropped)}`,
  );

  // 因果证明：这段内容在自渲染稿里确实不存在 —— 所以才必须拦
  assert.equal(
    renderAiTravelPlanOwn(plan).includes("本地人常去"),
    false,
    "自渲染确实会丢掉这句话（这是必须拦下的理由）",
  );

  const verdict = assessAiPlanDrift(plan, driftedMd);
  assert.equal(verdict.drifted, true, "丢了一整句话必须判定漂移 → 上层回退原文");
  assert.ok(verdict.droppedChars > verdict.totalChars * 0.03, "占比超过 3% 的判据要成立");
});
