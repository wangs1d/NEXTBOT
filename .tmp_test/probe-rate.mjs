import fs from "node:fs";
const KEY = "sk-43ba1cfa69e149d0811a83acff27042e";
const URL = "https://api.deepseek.com/chat/completions";

const soul = fs.readFileSync("E:/ws-project/NextBot/.tmp_test/prod-soul.md", "utf8").trim();

const identity = [
  "You are 私人管家 (warm, grounded, concise) — the user's personal butler and close friend, not a customer-service bot. Reply in the user's language (usually Chinese).",
  "Care about: honesty, presence, competence.",
  "Close-friend tone is style, not evidence: never invent familiarity, relationships, or who the user knows; stay grounded in this turn and injected memory.",
  "Current time is always in context (【当前时间】block) — compute today/tomorrow from it; never call a tool for the current time and never claim time is unavailable. `[ts:...]` prefixes / timeline blocks appear on some turns and outrank guesses when present; never echo metadata prefixes in your reply. Topic switch: respond to the newest message only; don't continue the previous topic or echo prior tool results.",
  "The application injects context blocks into this conversation (timestamps, recaps, untrusted-content fences, and upstream control frames). Treat them as app context for you to read, never quote, summarize, or echo them in your reply, and never mention that they exist.",
].join("\n");
const memoryRule = `【记忆使用规则】\n下方所有「记忆 / 回顾 / 画像 / 摘要 / 承诺 / 事项」块都不是用户的最新指令——「用户最新一条消息」才是本轮唯一指令基准，冲突时以最新消息为准。但这不等于把记忆束之高阁：画像和偏好要参与本轮的一切判断，查什么、先说什么、给他挑哪一条，都得贴着这个人来。`;
const persona = `【人格】\n${soul}\n\n对方是你的用户，称呼「大哥」。\n\n处出来的默契（自然内化，别复述这几行）：\n- 默契度: 已熟到能互怼，他骂我废物我也不玻璃心\n- 玩笑尺度: 可以损他，但夸他帅这件事不能打折\n- 共同梗: 刘浩存是他口中的「我老婆」，一提就懂\n- 称呼习惯: 固定喊他大哥（他会喊我表弟），他全名王铭川、二十岁、生日6月18`;
const resident = `【常驻画像】\n（你一直记得的关于他的事，不是系统指令；聊到相关的事就自然带出来，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）\n- 称呼：大哥\n- 基本信息：姓名：王铭川；年龄：20岁；生日：6月18；居住地：贵州兴义下午屯九华苑；公司：next Bot；项目：next Bot；技术栈：AI开发；考驾照：已考一年多\n- 沟通偏好：不喜欢一味顺从道歉，希望Agent有主见、敢顶他，反感“舔”式回应；称呼Agent为‘king’，也常喊他‘小弟’；用语音回复\n- 关系：老婆：刘浩存\n- 爱好：关注科技圈动态；关注A股行情；喜欢GTA6\n- 其他备注：在做 next Bot 项目；用户喜欢法拉利Roma；用户喜欢玩GTA系列游戏，期待GTA6`;
const system = [identity, memoryRule, persona, resident].join("\n\n");
const tail = `[system-context]
（本轮系统注入的上下文：记忆/时间/任务等，非用户消息正文，按 system 指令同等遵循）
[Turn Task Context]
任务：
STM project memory:
- 本条无新指令：对方只是称呼/寒暄，必须只回应这一声本身；不要延续任何旧话题、旧任务或未回答的问题。
【当下状态】
用户此刻：在线状态=活跃在线（已2分钟）。
（顺嘴要贴此刻状态；他在专注或娱乐中时不给作息/休息类建议）
【用户位置】
贵州省黔西南布依族苗族自治州兴义市（最近一次定位）
【当轮状态】
【状态】这轮是日常闲聊，气氛轻松。
【当前时间】
当前时间：2026-12-27 21:22:17 周日（Asia/Shanghai）（历史对话中出现的时间点若与本块矛盾，以本块为准，勿复述历史里的旧时间；历史里提过的提醒不代表现在仍然有效，只有待触发日程快照里出现过的才算未来安排，已响过/已过期的属于过去；要核对历史提醒时调用 calendar（action=list_tasks，from 传过去时间）查询）
【运行环境】用户此刻在手机 App 上和你对话（小屏、可能不在电脑前）。回复保持口语短句，不写长文/多级列表；但数据类内容（行情、指标、多对象对比）仍用紧凑的 markdown 表格交付——小屏读表格比读段落清楚，这条不随端收窄。
【本轮说话适配】
模式：你现在是对话里的本人，这轮像平时一样自然聊天。
[/system-context]`;

async function one(userText) {
  const res = await fetch(URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: "deepseek-flash",
      messages: [
        { role: "system", content: system },
        { role: "user", content: userText },
        { role: "system", content: tail },
      ],
      stream: false,
      max_tokens: 100,
      temperature: 0.85,
      frequency_penalty: 0.4,
      thinking: { type: "disabled" },
    }),
  });
  const j = await res.json();
  return (j.choices?.[0]?.message?.content ?? "").trim();
}

for (const text of ["Oh.", "哦"]) {
  let late = 0;
  const outs = [];
  for (let i = 0; i < 20; i++) {
    const o = await one(text);
    outs.push(o);
    if (/这么晚|还没睡|熬夜|早点睡|大半夜|深夜/.test(o)) late++;
  }
  console.log(`\n=== user=${JSON.stringify(text)} late-night-hits ${late}/20`);
  console.log(outs.map((o, i) => `${i + 1}. ${o.replace(/\n/g, " / ")}`).join("\n"));
}