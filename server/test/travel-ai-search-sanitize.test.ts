/**
 * ai-search 成稿消毒 + 候选解析回归（2026-12-14 用户反馈，2026-12-19 单链路改造）。
 *
 * 用户当时在手机端看到的症状：
 *   1. 满屏 router.feizhu.com 长链原文 —— 根因：ai-search 返回 **[名字](链接)**，
 *      手机端行内 markdown 解析器的加粗分支不递归解析内层链接，URL 整串当文字顶出。
 *      修复：服务端消毒时去掉外层加粗，客户端把链接渲染成可点击的名字。
 *   2. 机器串泄漏 —— 飞猪偶发把 <spot_entity>name:X;type=hotel;id:N</spot_entity>
 *      混进正文（用户看到的「JSON」）。修复：取回 name 作纯文本。
 *
 * 2026-12-19 起正文只有「结构化 → 自有渲染」一条路径，这里只回归消毒与候选解析
 * 两个纯函数（不再存在「原文直出」分支）。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { sanitizeAiTravelMarkdown, parseAiTravelPlan } = await import(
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

test("消毒：外层加粗剥掉、spot_entity 取回纯名、不编造链接", () => {
  const sanitized = sanitizeAiTravelMarkdown(RAW_MD);
  assert.ok(!sanitized.includes("**[万峰林]"), `外层加粗要剥掉：${sanitized.slice(0, 200)}`);
  assert.ok(sanitized.includes("[万峰林](https://router.feizhu.com/"), "链接本体保留");
  assert.ok(!sanitized.includes("<spot_entity>"), "机器标记不能漏进正文");
  assert.ok(sanitized.includes("兴义赵庄度假酒店"), "spot_entity 取回酒店纯名");

  // 候选照常解析：链接条目进 attractions；无 URL 的不编造
  const plan = parseAiTravelPlan(sanitized);
  assert.equal(plan.attractions.length, 2);
  assert.equal(plan.attractions[0]!.name, "万峰林");
  assert.equal(
    plan.attractions[0]!.url,
    "https://router.feizhu.com/multi/webview?url=https%3A%2F%2Frouter.feizhu.com%2Fws%2F2ucz7O",
  );
  assert.ok(plan.hotels.every((h) => !h.url), `无链接酒店不编造 URL：${JSON.stringify(plan.hotels)}`);
});