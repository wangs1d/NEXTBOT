import "dotenv/config";
import OpenAI from "openai";
import { rerankTexts } from "./dist-next/agentic-memory/reranker.js";

const openai = new OpenAI({ apiKey: process.env.DEEPSEEK_API_KEY, baseURL: process.env.DEEPSEEK_BASE_URL });
const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";
const client = {
  chat: {
    completions: {
      create: (args) => openai.chat.completions.create(args),
    },
  },
};
const queries = [
  ["那我叫什么，你还记得吗？", ["称呼：大哥", "年龄：20岁", "居住地：贵州兴义", "爱好：喜欢GTA6", "持仓：航天电子", "用户有一个哥哥"]],
  [".So。", ["称呼：大哥", "年龄：20岁", "居住地：贵州兴义", "爱好：喜欢GTA6", "持仓：航天电子", "用户有一个哥哥"]],
  ["记得我持仓最多的一个股票是哪一个吗？", ["称呼：大哥", "年龄：20岁", "居住地：贵州兴义", "爱好：关注A股行情", "持仓：航天电子，近期亏损腰斩", "用户持有A股股票"]],
  ["我穿的很厚。", ["称呼：大哥", "年龄：20岁", "居住地：贵州兴义", "爱好：喜欢GTA6", "持仓：航天电子", "用户感冒了"]],
];
for (const [q, texts] of queries) {
  const t0 = Date.now();
  let out;
  try {
    out = await rerankTexts(q, texts, { mode: "llm", client, model, timeoutMs: 4000 });
  } catch (e) {
    console.log("ERR", q, e?.message);
    continue;
  }
  console.log(`${Date.now() - t0}ms | ${q} | ${JSON.stringify(out)}`);
}
console.log("model=", model);
