/**
 * 工具曝光层一致性守卫（2026-11-20 P0；2026-12-14 车道架构拆除后统一快照）。
 *
 * 锁三件事，防「ride_hailing 只写进两处清单」这类事故复发：
 *   1. 统一常驻名单必须与冻结快照一致（改名单必须同时改本快照，逼迫评审）；
 *   2. 声明源无重名；
 *   3. 曝光拆分恒等式：visible ∪ deferred = registry，且两者不相交
 *      （「既没进口袋也不在手上」在结构上不可能出现）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { RESIDENT_TOOL_NAMES } from "../src/external-model/tool-exposure-sets.js";
import { RESIDENT_TOOLS } from "../src/tools/exposure/residency.js";
import { prepareToolsWithToolSearch } from "../src/tools/tool-search/index.js";
import { resetToolSearchConfigForTests } from "../src/tools/tool-search/env.js";

/**
 * 冻结快照（2026-12-23 全量收编 · 24 常驻槽定型）：改常驻名单必须同步这里，评审可见 diff。
 *
 * 全量收编后：延迟目录里 94 个静态工具 + 9 brain.* + 4 body.* 全部迁入 14 个专家子 Agent
 * 私有工具面（agents/registry.ts），主 Agent 只留本表 24 槽：
 *   - 直接/基础设施 9：agent、background_task、brain.recall、browser_task、calendar、
 *     clock.get_user_location、voice.send_message、web_fetch、web_search；
 *   - 专家复合槽 15：travel、travel.navigate、ride_hailing、shopping、flyai、bluetooth、
 *     home、alarm、finance、payment、code、picture、memory、plan、local_service。
 * 循环元工具（obs_recall / tool_discover / tool_invoke）不占 24 槽：
 *   obs_recall 由装配层固定 pin；tool_discover/tool_invoke 仅在延迟目录非空时注入。
 */
const GOLDEN_RESIDENT = [
  "agent", "alarm", "background_task", "bluetooth", "brain.recall", "browser_task",
  "calendar", "clock.get_user_location", "code", "finance", "flyai", "home",
  "local_service", "memory", "payment", "picture", "plan",
  "ride_hailing", "shopping",
  "travel", "travel.navigate", "voice.send_message", "web_fetch", "web_search",
];

const sorted = (xs: readonly string[]) => [...xs].sort();

test("统一常驻名单与冻结快照一致", () => {
  assert.deepEqual(sorted(RESIDENT_TOOL_NAMES), sorted(GOLDEN_RESIDENT));
});

test("声明源无重名", () => {
  const names = RESIDENT_TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, `重复声明: ${names.filter((n, i) => names.indexOf(n) !== i)}`);
});

test("曝光拆分恒等式：visible ∪ deferred = registry，且不相交", () => {
  // 大 schema 语料自动触发延迟目录激活（inactive 模式不建目录，恒等式不适用）
  resetToolSearchConfigForTests();
  const mk = (name: string) => ({
    type: "function" as const,
    function: { name, description: `${name} 测试工具` + "说明字段用于撑满 schema token 预算，触发延迟目录激活。".repeat(12), parameters: { type: "object" as const, properties: {} } },
  });
  const registry = Array.from({ length: 200 }, (_, i) => mk(`t.tool_${i}`));
  const visibleCandidate = registry.slice(0, 20);
  const prepared = prepareToolsWithToolSearch(visibleCandidate, registry);
  const visibleNames = new Set(
    prepared.visibleTools.map((t) => (t.type === "function" ? t.function?.name ?? "" : "")).filter(Boolean),
  );
  const deferredNames = new Set(prepared.deferredCatalog.entries.map((e) => e.registryName));
  const allRegistryNames = registry.map((t) => t.function.name);

  // 不相交
  for (const n of visibleNames) {
    assert.ok(!deferredNames.has(n), `${n} 同时出现在可见面与延迟目录`);
  }
  // 全集覆盖（桥工具不属于 registry，忽略）
  const bridgeNames = new Set(["tool_discover"]);
  const missing = allRegistryNames.filter((n) => !visibleNames.has(n) && !deferredNames.has(n));
  assert.deepEqual(missing, [], `以下工具既不可见也不在目录（本次事故形态）: ${missing.join(", ")}`);
  assert.ok(![...bridgeNames].some((b) => deferredNames.has(b)), "桥工具不应进入延迟目录");
});

// ── Skill 包守卫（2026-11-20）──
import { SKILL_BUNDLES, findSkillBundle, isSkillBundleId } from "../src/tools/exposure/skill-bundles.js";
import { buildCapabilityModules } from "../src/tools/capability-modules/index.js";

test("skill 引用的域必须真实存在（防 typo/下线域）", () => {
  const stub: unknown = new Proxy(function () { return stub; }, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : stub),
    apply: () => stub,
    construct: () => stub as object,
  });
  const realDomains = new Set(
    buildCapabilityModules(stub as never).map((m) => m.domain),
  );
  const bad: string[] = [];
  for (const skill of SKILL_BUNDLES) {
    assert.ok(skill.oneLiner.length > 0, `skill ${skill.id} 缺一句描述`);
    for (const d of skill.domains) {
      if (!realDomains.has(d)) bad.push(`${skill.id}→${d}`);
    }
  }
  assert.deepEqual(bad, [], `skill 引用了不存在的域: ${bad.join(", ")}`);
});

test("skill id 与域名的解析不冲突", () => {
  assert.equal(isSkillBundleId("ride"), true);
  assert.equal(isSkillBundleId("ride_hailing"), false);
  assert.deepEqual(findSkillBundle("ride")?.domains, ["ride_hailing"]);
});
