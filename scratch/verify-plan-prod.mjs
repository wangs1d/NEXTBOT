/**
 * 线上生产环境验证（不经过 WS 鉴权，直连 dist 模块）：
 * 用真实 ai-search + 真实模型 + 真实媒体库，跑一次厦门 4 天规划，
 * 打印成稿结构特征与图片域名。仅用于部署后一次性验证。
 */
import fs from "node:fs";

const DIST = "/opt/nextbot/server/dist/skills/travel-planning";
const CITY = "厦门";
const QUERY = process.argv[2] ?? "帮我规划去厦门4天3晚的行程，两个人，从兴义出发。";
const ACTOR = process.argv[3] ?? "";

// 复现服务启动时的装配：注册 BYOK 绑定存储（否则 unifiedLlmClient 拿不到账号绑定）
const { registerActorModelBindings } = await import("/opt/nextbot/server/dist/external-model/unified-llm.js");
const { ActorModelBindingStore } = await import("/opt/nextbot/server/dist/external-model/actor-model-bindings.js");
const bindingStore = new ActorModelBindingStore();
registerActorModelBindings(() => bindingStore);
const wire = ACTOR ? bindingStore.wireConfig(ACTOR) : null;
console.log(`[verify] actor=${ACTOR || "(none)"} 绑定命中=${wire ? "yes" : "no"} model=${wire?.model ?? "-"}`);

const { lookupAiTravelAdvice } = await import(`${DIST}/travel-live-pricing.js`);
const { travelMediaStore } = await import(`${DIST}/travel-media-store.js`);
const { fetchBingAttractionImages } = await import(`${DIST}/travel-bing-images.js`);

const PUBLIC_MEDIA_BASE = (
  process.env.NEXTBOT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || "https://api.nextbot.top"
).replace(/\/+$/, "");
const abs = (u) => {
  const s = (u ?? "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("//")) return `https:${s}`;
  if (s.startsWith("/")) return `${PUBLIC_MEDIA_BASE}${s}`;
  return s;
};

// 与 skills 里 resolveAttractionImages 同逻辑（阶段1 本地库 / 阶段2 必应补抓）
async function resolveImages(plan) {
  const names = [...new Set((plan.imageTargets ?? []).map((n) => n.trim()).filter(Boolean))].slice(0, 24);
  const out = {};
  if (!names.length) return out;
  for (const name of names) {
    const hit = abs(travelMediaStore.imageUrls("attraction", name, undefined, CITY, { requireLocal: true })[0] ?? "");
    if (hit) out[name] = hit;
  }
  const missing = names.filter((n) => !out[n]);
  if (!missing.length) return out;
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const name = missing[cursor++];
      if (!name) return;
      try {
        const urls = await fetchBingAttractionImages(name, CITY, 2);
        if (!urls.length) continue;
        const localized = await travelMediaStore.localizeAndAttach(
          "attraction", name, urls, undefined, 4_500, CITY, "web",
          { stopAfterFirst: true, allowRemoteFallback: false },
        );
        const local = localized.find((u) => u.startsWith("/travel/media/") || u.includes("/travel/media/"));
        const u = abs(local ?? "");
        if (u) out[name] = u;
      } catch { /* 单点失败不影响其它 */ }
    }
  };
  await Promise.all([worker(), worker()]);
  return out;
}

console.log(`[verify] PUBLIC_MEDIA_BASE=${PUBLIC_MEDIA_BASE}`);
console.log(`[verify] FLYAI_BIN=${process.env.FLYAI_BIN ?? "(unset)"} NODE_ENV=${process.env.NODE_ENV ?? "(unset)"}`);

const t0 = Date.now();
const plan = await lookupAiTravelAdvice(QUERY, undefined, {
  actorId: ACTOR || `inst_prodverify_${Date.now().toString(36)}`,
  resolveImages,
});
console.log(`[verify] 耗时 ${Date.now() - t0}ms  plan=${plan ? "ok" : "null"}`);

if (!plan) {
  console.log("[verify] FAIL: 没有任何成稿");
  process.exit(2);
}

const md = plan.markdown ?? "";
fs.writeFileSync("/tmp/verify-plan-out.md", md, "utf8");

console.log(`[verify] 字数=${md.length}`);
console.log(`[verify] 结构: Day标题=${/^####\s*Day/m.test(md)} 时段行=${/^- \*\*(上午|中午|下午|傍晚|晚上|清晨|夜间|全天)\*\*/m.test(md)} 住宿段=${md.includes("### 住宿推荐")}`);
console.log(`[verify] 交通残词=${(md.match(/航班号|起飞|飞行 \d|机票|票价|车次/g) ?? []).length}`);

const imgs = [...md.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ name: m[1], url: m[2] }));
console.log(`[verify] 图片 ${imgs.length} 张`);
const domains = [...new Set(imgs.map((i) => { try { return new URL(i.url).host; } catch { return "?"; } }))];
console.log(`[verify] 图片域名: ${domains.join(", ") || "(无)"}`);
for (const im of imgs.slice(0, 4)) console.log(`  - ${im.name} -> ${im.url.slice(0, 120)}`);
console.log("[verify] MARKDOWN_HEAD");
console.log(md.slice(0, 1200));
console.log("[verify] MARKDOWN_TAIL");
