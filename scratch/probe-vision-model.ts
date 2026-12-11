import { readFileSync } from "node:fs";
import OpenAI from "openai";
import { resolvePrimaryLlmClientConfig } from "../server/src/external-model/resolve-provider.js";

function loadEnvFile(file: string): void {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const value = m[2]!.replace(/^["']|["']$/g, "").trim();
      if (value && !process.env[m[1]!]) process.env[m[1]!] = value;
    }
  } catch {
    // ignore
  }
}
loadEnvFile("server/.env.local");
loadEnvFile("server/.env");

const cfg = resolvePrimaryLlmClientConfig();
console.log("primary model:", cfg?.model, "baseURL:", cfg?.baseURL);
if (!cfg?.apiKey) {
  console.log("no primary key");
  process.exit(0);
}
const url =
  "https://aos-comment.amap.com/B0FFI8QI1T/comment/921EE743_64F2_4630_BDD3_A08593E34AD6_L0_001_2000_150_1768905927191_42294838.jpg";
const res = await fetch(url);
const buf = Buffer.from(await res.arrayBuffer());
const base64 = buf.toString("base64");
const mime = res.headers.get("content-type") ?? "image/jpeg";

for (const model of ["glm-4.6v", "glm-4v-plus", "glm-4v", "glm-5.3-flash"]) {
  try {
    const client = new OpenAI({
      apiKey: cfg.apiKey,
      baseURL: cfg.baseURL,
      timeout: 20_000,
      maxRetries: 0,
    });
    const resp = await client.chat.completions.create({
      model,
      messages: [
        { role: "system", content: "你是图片分类器，只输出 food 或 environment。" },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "这张图是菜品/食物，还是餐厅店内环境/门脸？只输出 food 或 environment。",
            },
            { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } },
          ],
        },
      ],
      temperature: 0,
    } as never);
    console.log(model, "->", resp.choices?.[0]?.message?.content);
  } catch (err) {
    console.log(model, "ERR", err instanceof Error ? err.message.slice(0, 200) : String(err));
  }
}
