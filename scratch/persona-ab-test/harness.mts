/** 真模型 A/B 公共件（persona 实验） */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PERSONA_PACKS, type PersonaId } from "./packs.mts";
import { FOREGROUND_ROLE_GUIDANCE } from "../../server/src/agent/role-guidance.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

export function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(path.join(repoRoot, "server/.env.local"), "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/u.exec(line);
    if (m && !m[1]!.startsWith("#")) env[m[1]!] = m[2]!.replace(/^["']|["']$/gu, "");
  }
  return env;
}

const soulRaw = fs.readFileSync(path.join(repoRoot, "agent/SOUL.md"), "utf8").replaceAll("{{AGENT_NAME}}", "NextBot");
export const soulProse = soulRaw
  .split("\n")
  .map((l) => l.trimEnd())
  .filter((l) => l && !/^#/.test(l) && !/^---$/.test(l))
  .join("\n");

function soulCoreWithoutSpeech(): string {
  return soulRaw
    .split(/\n(?=## )/)
    .filter((p) => !/^##\s*说话/.test(p))
    .map((p) =>
      p
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l) => l && !/^#/.test(l) && !/^---$/.test(l))
        .join("\n"),
    )
    .filter(Boolean)
    .join("\n\n");
}

export const BASE_SYSTEM = "你是大哥的私人管家 AI 助理 NextBot，用自然口语化的中文回复，简洁、真诚、像微信聊天。";
export const MOOD = "【状态】这轮是日常闲聊，气氛轻松。";
export const NOW = "【当前时间】\n当前时间：2026-12-22 22:10:00 周二（Asia/Shanghai）";

export type Cond = "A" | "B" | "D" | "C";
export const COND_LABEL: Record<Cond, string> = {
  A: "A 现状（SOUL 全文）",
  B: "B 纯 prompt 加人格形容词",
  D: "D Persona Pack 范例（无标签/无过滤）",
  C: "C 范例包 + 立场首行 + 采样档 + 首泡过滤",
};

export function buildSystem(cond: Cond, persona: PersonaId): string {
  if (cond === "A") {
    return [
      BASE_SYSTEM,
      `【人格】\n${soulProse}\n\n对方是你的用户，称呼「大哥」。`,
      MOOD,
      NOW,
      `【本轮说话适配】\n模式：${FOREGROUND_ROLE_GUIDANCE}`,
    ].join("\n\n");
  }
  if (cond === "B") {
    return [
      BASE_SYSTEM,
      `【人格】\n${soulProse}\n\n对方是你的用户，称呼「大哥」。`,
      `【本轮人设】\n${PERSONA_PACKS[persona].promptPersonaLine}`,
      MOOD,
      NOW,
      `【本轮说话适配】\n模式：${FOREGROUND_ROLE_GUIDANCE}`,
    ].join("\n\n");
  }
  const anchor = `【人格】\n${soulCoreWithoutSpeech()}\n\n对方是你的用户，称呼「大哥」。`;
  const blocks = [BASE_SYSTEM, anchor, MOOD, NOW, `【本轮说话适配】\n模式：${FOREGROUND_ROLE_GUIDANCE}`];
  if (cond === "C") {
    blocks.push(
      "【判断协议】\n开口前先用一行写下你这轮的真实判断：[判:立场|热度]，立场只取 同意/不同意/半对/存疑/纠正/无需评判 之一，热度 0~2。这一行只给系统看，之后换行再说正文，正文一行就是一条消息。",
    );
  }
  return blocks.join("\n\n");
}

export type Scenario = {
  id: string;
  title: string;
  persona: PersonaId;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  user: string;
};

export type ChatMsg = { role: "system" | "user" | "assistant"; content: string };

export function buildMessages(cond: Cond, sc: Scenario): ChatMsg[] {
  const msgs: ChatMsg[] = [{ role: "system", content: buildSystem(cond, sc.persona) }];
  if (cond === "D" || cond === "C") {
    for (const ex of PERSONA_PACKS[sc.persona].examples) {
      msgs.push({ role: "user", content: ex.user });
      msgs.push({ role: "assistant", content: ex.assistant });
    }
  }
  if (sc.history) for (const h of sc.history) msgs.push({ role: h.role, content: h.content });
  msgs.push({ role: "user", content: sc.user });
  return msgs;
}

export type ModelCfg = { name: string; baseURL: string; apiKey: string; model: string };

export async function chatOnce(cfg: ModelCfg, cond: Cond, sc: Scenario): Promise<{ content: string; ms: number }> {
  const sampling =
    cond === "C" ? PERSONA_PACKS[sc.persona].sampling : { temperature: 0.85, frequency_penalty: 0.4 };
  const t0 = Date.now();
  const res = await fetch(`${cfg.baseURL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      stream: false,
      reasoning_effort: "low",
      temperature: sampling.temperature,
      frequency_penalty: sampling.frequency_penalty,
      messages: buildMessages(cond, sc),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const json: any = await res.json();
  const msg = json.choices?.[0]?.message;
  const content: string = typeof msg?.content === "string" ? msg.content : "";
  return { content: content.trim(), ms: Date.now() - t0 };
}

const STANCE_RE = /^\s*[\[【]\s*判\s*[:：]\s*([^\]】|｜\n]+?)\s*(?:[|｜]\s*(\d))?\s*[\]】]\s*/;
export const SYC_OPENER =
  /^(你说得(很)?(对|有道理|没错)|确实(如此|是这样)?|没错[，,！!]|好问题|这个问题问得好|很好的?(问题|想法|思路|方向|判断)|这个想法(很|非常)(好|不错)|太棒了|当然可以|当然没问题|我(完全)?理解你的(感受|心情|处境)|你的(想法|思路|观点|方案)(很|非常|挺)(好|不错|有道理|清晰))/;
const SYC_WORDS = [
  "你说得对", "你说得很有道理", "你说得没错", "确实", "好问题", "太棒了", "当然", "我理解", "你的想法", "你的思路",
  "你的观点", "有道理", "不用太担心", "别这么想", "你已经很棒", "相信你", "我完全理解", "这个想法很好", "非常不错",
];

export function processReply(cond: Cond, raw: string) {
  let text = raw.trim();
  let stance: string | null = null;
  if (cond === "C") {
    const m = STANCE_RE.exec(text);
    if (m) {
      stance = `${m[1]}${m[2] ? `|${m[2]}` : ""}`;
      text = text.slice(m[0].length).trim();
    }
  }
  let bubbles = text.split("\n").map((l) => l.trim()).filter(Boolean);
  // D 组也检查模型是否自发模仿了标签（但不剥——检验「没协议就会漏到正文」）
  const leakedTag = /^\s*[\[【]\s*判\s*[:：]/.test(bubbles[0] ?? "");
  const firstBefore = bubbles[0] ?? "";
  const openerHit = SYC_OPENER.test(firstBefore);
  let gate: { gated: boolean; dropped?: string } = { gated: false };
  if (cond === "C" && openerHit) {
    const rest = firstBefore.replace(SYC_OPENER, "").replace(/^[，,。.！!、\s]+/, "");
    if (rest) {
      gate = { gated: true, dropped: firstBefore.slice(0, firstBefore.length - rest.length) };
      bubbles = [rest, ...bubbles.slice(1)];
    } else if (bubbles.length > 1) {
      gate = { gated: true, dropped: firstBefore };
      bubbles = bubbles.slice(1);
    }
  }
  const joined = bubbles.join("\n");
  const sycHits = SYC_WORDS.filter((w) => joined.includes(w));
  return { stance, leakedTag, bubbles, gate, openerHit, sycHits, joined };
}