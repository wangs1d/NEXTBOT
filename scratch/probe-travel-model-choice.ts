/**
 * 真模型选工具探针（2026-12-15）：把线上同一套常驻工具面喂给模型，
 * 看用户问「我这里到重庆有多远啊？」时是否会选 travel（action=route）而不是 web_search 乱估。
 */
import { readFileSync } from "node:fs";
import OpenAI from "openai";

function loadEnv(file: string) {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const v = m[2]!.replace(/^["']|["']$/g, "").trim();
      if (v && !process.env[m[1]!]) process.env[m[1]!] = v;
    }
  } catch { /* ignore */ }
}
loadEnv("../server/.env");
loadEnv("../server/.env.local");

async function main() {
  const { setCapabilityModuleDeps, getBuiltinAgentChatTools } = await import(
    "../server/src/external-model/openai-compatible-tool-loop.js"
  );
  const { buildResidentTools } = await import(
    "../server/src/external-model/tool-exposure-sets.js"
  );
  const stub = {} as never;
  setCapabilityModuleDeps({
    financeDeepService: stub, subscriptionAuditService: stub, billManagementService: stub,
    codeSandboxService: stub, shoppingOrderService: stub, shoppingCompareService: stub,
    agentBrowserService: stub, sharedBrowserCoordinator: stub, bookingService: stub,
    pictureKits: stub, mcpClientService: stub,
  } as never);
  const builtin = getBuiltinAgentChatTools();
  const resident = buildResidentTools(builtin);
  const names = resident.map((t) => (t.type === "function" ? t.function?.name : ""));
  console.log("resident", resident.length, "=>", names.join(", "));

  const apiKey = (process.env.ZHIPU_API_KEY ?? "").trim();
  const baseURL = (process.env.ZHIPU_BASE_URL ?? "https://open.bigmodel.cn/api/paas/v4").trim();
  const model = (process.env.ZHIPU_MODEL ?? "glm-5.3-flash").trim();
  if (!apiKey) { console.log("ZHIPU_API_KEY 缺失，跳过真模型探测"); process.exit(0); }
  const client = new OpenAI({ apiKey, baseURL, timeout: 120_000 });

  const queries = [
    "我这里到重庆有多远啊？",
    "导航去重庆解放碑",
  ];
  for (const q of queries) {
    const resp = await client.chat.completions.create({
      model,
      messages: [
        {
          role: "system",
          content:
            "你是 NextBot 的手机助手。凡是地点距离/耗时/路线/导航必须调用工具获取真实数据，禁止凭印象报公里数。用户真实定位在贵州兴义（25.0882,104.9064）。",
        },
        { role: "user", content: q },
      ],
      tools: resident as never,
      tool_choice: "auto",
      max_tokens: 600,
    });
    const msg = resp.choices[0]?.message;
    const calls = msg?.tool_calls ?? [];
    console.log(`\nQ: ${q}`);
    console.log("content:", (msg?.content ?? "").slice(0, 160));
    if (!calls.length) console.log("tool_calls: (none)");
    for (const c of calls) {
      if (c.type === "function") console.log("tool_call:", c.function.name, c.function.arguments.slice(0, 260));
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
