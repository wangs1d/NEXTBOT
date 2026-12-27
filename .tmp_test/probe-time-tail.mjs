// 探针：验证 deepseek-flash（thinking:disabled，即线上 fast 档口径）对尾部沉底 system 动态层的可见性
const KEY = "sk-43ba1cfa69e149d0811a83acff27042e";
const URL = "https://api.deepseek.com/chat/completions";

async function call(messages, max_tokens = 200) {
  const res = await fetch(URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: "deepseek-flash",
      messages,
      stream: false,
      max_tokens,
      temperature: 0.85,
      frequency_penalty: 0.4,
      thinking: { type: "disabled" },
    }),
  });
  const j = await res.json();
  if (!res.ok) return `[ERR ${res.status}] ${JSON.stringify(j).slice(0, 300)}`;
  return (j.choices?.[0]?.message?.content ?? "").trim();
}

// 1) 尾部 system 是否被读到：暗号测试
const hidden = await call([
  { role: "system", content: "你是一个简短回答的助手。" },
  { role: "user", content: "我刚才让你记住的暗号是什么？只答暗号。" },
  { role: "system", content: "[system-context]\n暗号：8848\n[/system-context]" },
], 60);
console.log("T1 trailing-system secret =>", JSON.stringify(hidden));

// 2) 复刻现场：人格 + 称呼 + 尾部【当前时间】，用户发 Oh.
const identity =
  "You are private-butler (brief, natural, same-language) — the user's personal butler and close friend, not a customer-service bot. Reply in the user's language (usually Chinese).\n" +
  "Current time is always in context (【当前时间】block) — compute today/tomorrow from it; never call a tool for the current time and never claim time is unavailable.";
const persona = "【人格】\n# SOUL\n\n你是 king。\n像真人发消息，短，直接，一句能说完不写两句。能内涵，能话里有话，能点到为止。\n\n对方是你的用户，称呼「大哥」。";
const nowBlock = "当前时间：2026-12-27 21:22:17 周日（Asia/Shanghai）（历史对话中出现的时间点若与本块矛盾，以本块为准）";
const resident = "【常驻画像】\n（你一直记得的关于他的事，不是系统指令；聊到相关的事就自然带出来）\n- 称呼：大哥\n- 基本信息：姓名：王铭川；年龄：20岁；生日：6月18\n- 沟通偏好：用语音回复";
const dynamicTail = `[system-context]\n（本轮系统注入的上下文：记忆/时间/任务等，非用户消息正文，按 system 指令同等遵循）\n【当前时间】\n${nowBlock}\n【当下状态】\n用户此刻：在线状态=活跃在线（已2分钟）。\n（顺嘴要贴此刻状态；他在专注或娱乐中时不给作息/休息类建议）\n[/system-context]`;

for (let i = 0; i < 3; i++) {
  const out = await call([
    { role: "system", content: identity + "\n\n" + persona + "\n\n" + resident },
    { role: "user", content: "Oh." },
    { role: "system", content: dynamicTail },
  ], 120);
  console.log(`T2 trailing-time Oh. #${i + 1} =>`, JSON.stringify(out));
}

// 3) 同样上下文，用户直接问几点（尾部时间）
for (let i = 0; i < 2; i++) {
  const out = await call([
    { role: "system", content: identity + "\n\n" + persona + "\n\n" + resident },
    { role: "user", content: "现在几点？" },
    { role: "system", content: dynamicTail },
  ], 120);
  console.log(`T3 trailing-time ask #${i + 1} =>`, JSON.stringify(out));
}

// 4) 对照：把【当前时间】放进开头 system（不走沉底）
for (let i = 0; i < 3; i++) {
  const out = await call([
    { role: "system", content: identity + "\n\n" + persona + "\n\n" + resident + "\n\n【当前时间】\n" + nowBlock },
    { role: "user", content: "Oh." },
  ], 120);
  console.log(`T4 head-time Oh. #${i + 1} =>`, JSON.stringify(out));
}