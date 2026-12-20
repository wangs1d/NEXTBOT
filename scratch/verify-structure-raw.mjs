/**
 * 单链路离线验证：给一份 ai-search 原文 Markdown，跑「消毒 → 解析 → 结构化 → 渲染」，
 * 打印成稿。用于排查结构化/渲染环节的问题（不重新出网，结果可复现）。
 *
 * 用法（服务器上）：
 *   systemd-run -p EnvironmentFile=/etc/nextbot/env --unit=structverify --wait --collect --pipe \
 *     /usr/local/bin/node /tmp/verify-structure-raw.mjs /tmp/raw.md <actorId>
 */
import fs from "node:fs";

const DIST = "/opt/nextbot/server/dist/skills/travel-planning";
const RAW_FILE = process.argv[2];
const ACTOR = process.argv[3] ?? "";

const { registerActorModelBindings } = await import("/opt/nextbot/server/dist/external-model/unified-llm.js");
const { ActorModelBindingStore } = await import("/opt/nextbot/server/dist/external-model/actor-model-bindings.js");
const bindingStore = new ActorModelBindingStore();
registerActorModelBindings(() => bindingStore);
const wire = ACTOR ? bindingStore.wireConfig(ACTOR) : null;
console.log(`[verify] actor=${ACTOR || "(none)"} 绑定命中=${wire ? "yes" : "no"} model=${wire?.model ?? "-"}`);

const { sanitizeAiTravelMarkdown } = await import(`${DIST}/travel-live-pricing.js`);
const {
  collectPlanImageNames,
  collectSourceSpots,
  renderStructuredTravelPlan,
  structureAiTravelPlan,
} = await import(`${DIST}/travel-ai-plan-structurer.js`);

const md = fs.readFileSync(RAW_FILE, "utf8");
const sanitized = sanitizeAiTravelMarkdown(md);
console.log(`[verify] 原文 ${md.length} 字 → 消毒后 ${sanitized.length} 字`);

const srcSpots = collectSourceSpots(sanitized);
console.log(`[verify] 原文 POI 链接 ${srcSpots.length} 个`);
for (const s of srcSpots) console.log(`   - ${s.name}  ${s.url ? s.url.slice(0, 80) : "(无链接)"}`);

const t0 = Date.now();
const plan = await structureAiTravelPlan(sanitized, ACTOR || "inst_structverify");
console.log(`[verify] 结构化耗时 ${Date.now() - t0}ms  plan=${plan ? "ok" : "null"}`);
if (!plan) process.exit(2);

console.log(`[verify] days=${plan.days.length} attractions=${plan.attractions.length} lodging=${plan.lodging.length} tips=${plan.tips.length}`);
for (const d of plan.days) {
  console.log(`  ${d.header}`);
  for (const s of d.slots) {
    for (const it of s.items) {
      const spots = (it.spots ?? []).map((x) => x.name).join("/");
      console.log(`    [${s.time}] ${it.text.slice(0, 70)}${spots ? `  <${spots}>` : ""}`);
    }
  }
}
if (plan.attractions.length) {
  for (const a of plan.attractions) console.log(`  * ${a.name} :: ${(a.blurb ?? "").slice(0, 50)}`);
}

const tiny = new Proxy({}, { get: (_t, k) => (typeof k === "string" ? `https://img.example/${encodeURIComponent(k)}` : undefined) });
const out = renderStructuredTravelPlan(plan, tiny, new Map());
const outPath = "/tmp/verify-structure-out.md";
fs.writeFileSync(outPath, out, "utf8");
console.log(`[verify] 成稿 ${out.length} 字 → ${outPath}`);
console.log(`[verify] 图片 ${(out.match(/!\[[^\]]*\]\([^)]*\)/g) ?? []).length} 张（此处用占位 URL）`);
console.log("-----");
console.log(out);
