/**
 * 工具错误可修复性测试（2026-12-19）。
 *
 * 背景：模型能力有限时，「只说错了、不说怎么改」的报错会直接变成一次白烧的
 * LLM 往返——它要么换个工具再试、要么先道歉收尾（用户可感知为「办不了」）。
 * 这里锁住三条契约，保证回给模型的错误本身就是修复指令：
 *   1. 缺必填 → 带上该字段在 schema 里的说明（模型不用回看工具定义）；
 *   2. 枚举错 → 直接列出允许值；
 *   3. action 选错 → 列出每个 action 的用途，且**不把全部 action 都标成候选**
 *      （全标等于没标，模型会以为随便选一个都对）。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";

import assert from "node:assert/strict";
import test from "node:test";

import { resolveCompositeCall } from "../src/external-model/composite-chat-tools.js";

test("缺必填参数：错误里必须带上该字段的 schema 说明，而不是裸 required", () => {
  const resolved = resolveCompositeCall("web_fetch", { action: "read" });
  assert.ok(resolved && !resolved.ok, "缺 url 应判为失败");
  assert.equal(resolved.errorCode, "VALIDATION_ERROR");
  assert.match(resolved.error, /缺必填参数 url/, "要点名缺哪个字段");
  assert.match(resolved.error, /目标网址/, "要带上 schema 里该字段的说明");
  assert.match(resolved.error, /不要改成别的工具/, "要明确告诉模型就地重发，避免换工具返工");
  assert.ok(!resolved.error.includes("Invalid web_fetch"), "不得再回英文裸错误");
});

test("枚举值错误：直接列出允许值，省掉一次往返猜测", () => {
  const resolved = resolveCompositeCall("web_search", { action: "weather", focus: "week" });
  assert.ok(resolved && !resolved.ok, "focus=week 不在 enum 内");
  assert.equal(resolved.errorCode, "VALIDATION_ERROR");
  assert.match(resolved.error, /focus 只能填 today \/ tomorrow/, "要列出全部允许值");
});

test("类型错误：说明期望类型并附字段含义", () => {
  const resolved = resolveCompositeCall("web_fetch", { action: "read", url: 123 });
  assert.ok(resolved && !resolved.ok);
  assert.match(resolved.error, /url 类型应为 string/);
  assert.match(resolved.error, /目标网址/);
});

test("action 选错：列出每个 action 的用途，且不把所有 action 都标成候选", () => {
  const resolved = resolveCompositeCall("web_fetch", { action: "nonsense" });
  assert.ok(resolved && !resolved.ok);
  assert.equal(resolved.errorCode, "INVALID_ACTION");
  assert.match(resolved.error, /未知 action: nonsense/);
  assert.match(resolved.error, /read：抓网页正文/, "每个 action 都要带用途");
  assert.match(resolved.error, /inspect：打开网页并回答/, "每个 action 都要带用途");
  assert.ok(
    !resolved.error.includes("按你的问题看是这一项"),
    "invalid 分支返回的是全部 action，全标候选会误导模型",
  );
});

test("缺少 action 且有并列只读分支：原因中文化，且只标注真正并列的那几个", () => {
  // web 与 images 都是只读且都吃 limit：只传 limit 时两者并列，必须由模型显式选。
  const resolved = resolveCompositeCall("web_search", { limit: 3 });
  assert.ok(resolved && !resolved.ok, "并列只读分支不应被静默兜底");
  assert.equal(resolved.errorCode, "AMBIGUOUS_ACTION");
  assert.match(resolved.error, /必须显式指定 action/);
  assert.match(resolved.error, /（候选）/, "并列分支要标出来");
  assert.ok(
    !resolved.error.includes("按你的问题看是这一项"),
    "并列时不该假装只有一个答案",
  );
  assert.ok(
    !/Missing action|explicit action required/.test(resolved.error),
    "不得把内部英文原因原样回给模型",
  );
});

test("action 类型非法：原因中文化", () => {
  const resolved = resolveCompositeCall("alarm", { action: 123 as never });
  assert.ok(resolved && !resolved.ok);
  assert.equal(resolved.errorCode, "INVALID_ACTION");
  assert.match(resolved.error, /action 必须是非空字符串/);
});

test("合法调用不受影响：weather 带 place 正常解析到执行器", () => {
  const resolved = resolveCompositeCall("web_search", { action: "weather", place: "北海", days: 7 });
  assert.ok(resolved && resolved.ok);
  assert.equal(resolved.capability.effectiveTool, "weather.get_local");
});

test("空参数走只读默认分支后若缺必填，错误仍可修复", () => {
  const resolved = resolveCompositeCall("web_fetch", {});
  assert.ok(resolved && !resolved.ok);
  assert.equal(resolved.errorCode, "VALIDATION_ERROR");
  assert.match(resolved.error, /缺必填参数 url/);
});