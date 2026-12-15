/**
 * ai-search 成稿消毒 + 追问尾注回归（2026-12-14 用户反馈）。
 *
 * 用户在手机端看到的症状：
 *   1. 满屏 router.feizhu.com 长链原文 —— 根因：ai-search 返回 **[名字](链接)**，
 *      手机端行内 markdown 解析器的加粗分支不递归解析内层链接，URL 整串当文字顶出。
 *      修复：服务端消毒时去掉外层加粗，客户端把链接渲染成可点击的名字。
 *   2. 机器串泄漏 —— 飞猪偶发把 <spot_entity>name:X;type=hotel;id:N</spot_entity>
 *      混进正文（用户看到的「JSON」）。修复：取回 name 作纯文本。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { lookupAiTravelAdvice } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);

const RAW_MD = [
  "### 核心景点",
  "**[万峰林](https://router.feizhu.com/multi/webview?url=https%3A%2F%2Frouter.feizhu.com%2Fws%2F2ucz7O)**",
  "- **推荐理由**：喀斯特峰林",
  "**[马岭河峡谷](https://router.feizhu.com/multi/webview?url=https%3A%2F%2Frouter.feizhu.com%2Fws%2F2oLfSR)**",
  "- **亮点**：群瀑悬练",
  "### 住宿建议",
  "**<spot_entity>name:兴义赵庄度假酒店;type=hotel;id:10092149</spot_entity>**",
  "- **推荐理由**：离峡谷近",
  "**<spot_entity>name:兴义富康国际酒店;type=hotel;id:12385682</spot_entity>**",
].join("\n");

function fakeRunner(stdout: string) {
  return async () => ({ ok: true, stdout, stderr: "" });
}

test("消毒：外层加粗剥掉、spot_entity 取回纯名、链接不编造", async () => {
  const plan = await lookupAiTravelAdvice(
    "去兴义玩3天看看万峰林（消毒回归测试）",
    fakeRunner(JSON.stringify({ data: RAW_MD, status: 0 })),
  );
  assert.ok(plan, "ai-search 应成功");
  // 2026-12-14 用户定稿：只用内容、用自有格式重排——条目名裸链接、要点行统一「- 标签：内容」
  assert.ok(
    !plan!.markdown.includes("**[万峰林]"),
    `外层加粗要剥掉：${plan!.markdown.slice(0, 200)}`,
  );
  assert.ok(plan!.markdown.includes("[万峰林](https://router.feizhu.com/"), "链接本体保留");
  assert.ok(plan!.markdown.includes("### 核心景点"), "自有分段标题保留");
  assert.ok(plan!.markdown.includes("- 推荐理由：喀斯特峰林"), "要点行统一格式");
  assert.ok(!plan!.markdown.includes("**亮点**"), "要点标签的加粗不复存在");
  assert.ok(!plan!.markdown.includes("<spot_entity>"), "机器标记不能漏进正文");
  // 2026-12-14：条目名做成小标题（#### 名字），比段标题低一级，客户端按标题渲染
  assert.ok(plan!.markdown.includes("#### 兴义赵庄度假酒店"), "无链接条目回退纯名小标题");
  // 解析候选照常工作（链接条目进 attractions；无 URL 的不编造）
  assert.equal(plan!.attractions.length, 2);
  assert.equal(plan!.attractions[0]!.name, "万峰林");
  assert.equal(plan!.attractions[0]!.url, "https://router.feizhu.com/multi/webview?url=https%3A%2F%2Frouter.feizhu.com%2Fws%2F2ucz7O");
  // spot_entity 条目没有 URL：只保留名字，不伪造链接进候选
  assert.ok(
    plan!.hotels.every((h) => !h.url),
    `无链接酒店不编造 URL：${JSON.stringify(plan!.hotels)}`,
  );
});

test("自渲染：纯散文型回答（无结构）保留消毒后原文，不当结构解析", async () => {
  const prose = "兴义适合玩 3 天：万峰林和马岭河峡谷是必去的核心，住宿建议住在万峰林附近，出行前请以飞猪页面为准。";
  const plan = await lookupAiTravelAdvice(
    "去兴义玩3天（散文兜底回归测试）",
    fakeRunner(JSON.stringify({ data: prose, status: 0 })),
  );
  assert.ok(plan, "散文回答也应成功");
  assert.ok(plan!.markdown.includes("万峰林"), "内容保留");
  assert.ok(!plan!.markdown.includes("## "), "无结构就不该凭空造分段");
});
