/**
 * Worker 的观察压缩、提示词与决策解析。
 *
 * 这里是「执行与推理解耦」的**成本控制核心**：
 *   - 观察只保留 url / title / 有界正文 / 有界可交互元素表，且全部按预算裁剪；
 *   - 提示词只带「目标 + 当前观察 + 最近 3 步」，不背主对话历史；
 *   - 决策是单行 JSON，解析失败可重试一次，不把解析垃圾带进下一轮。
 *
 * 与主 Agent 的 prompt 完全不同：主 Agent 关心「要不要让浏览器去做」，
 * Worker 关心「在这一页点哪个元素」。混在一起写就会两头都不准。
 */

import type { WorkerDecision, WorkerElement, WorkerObservation, WorkerStep } from "./types.js";

/** 观察正文预算（字符）：够理解页面语义，又不至于把一页商品列表全灌进去。 */
export const OBSERVATION_TEXT_BUDGET = 1_200;
/** 可交互元素上限：手机上 20 个足够覆盖首屏操作，再多模型也会乱选。 */
export const OBSERVATION_ELEMENT_BUDGET = 24;
/** 历史只回看最近 N 步：更早的步骤对"下一步点哪"没有增量信息。 */
export const HISTORY_TAIL = 3;

/**
 * 粗略 token 估算（CJK 按 1 字 ≈ 1 token，其余按 4 字符 ≈ 1 token）。
 * 只用于预算与前后对比，不用于计费。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

/**
 * 解析 `pageState.interactive` / `extract_text.interactive` 的行格式：
 *   `e5 button "登录"`、`e3 textbox "搜索" [required]`、`button "关闭"`（无 ref）。
 * 无法识别的行直接丢弃——宁可少一个候选，也不要给模型一个假 ref。
 */
export function parseInteractiveLines(raw: string | undefined, budget = OBSERVATION_ELEMENT_BUDGET): WorkerElement[] {
  if (!raw) return [];
  const out: WorkerElement[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(e\d+)?\s*([A-Za-z][\w-]*)\s*(?:"((?:[^"\\]|\\.)*)")?(.*)$/);
    if (!m) continue;
    const [, ref, role, name, rest] = m;
    // 没有名字又不是常见可输入/可点角色的行跳过（heading 之类对定位无意义）。
    if (!name && !/textbox|searchbox|combobox|button/.test(role)) continue;
    out.push({
      ref: ref ?? "",
      role,
      name: (name ?? "").replace(/\s+/g, " ").trim() || `(${role}${(rest ?? "").slice(0, 24)})`,
    });
    if (out.length >= budget) break;
  }
  return out;
}

/** 观察变化判定：URL / 正文 / 元素表任一不同即「有变化」。 */
export function observationChanged(prev: WorkerObservation | null, next: WorkerObservation): boolean {
  if (!prev) return true;
  if (prev.url !== next.url) return true;
  if (prev.text !== next.text) return true;
  if (prev.elements.length !== next.elements.length) return true;
  const a = prev.elements.map((e) => `${e.ref}|${e.role}|${e.name}`).join("\n");
  const b = next.elements.map((e) => `${e.ref}|${e.role}|${e.name}`).join("\n");
  return a !== b;
}

/** 校验 expect 是否出现在当前页（正文或元素名），用于「动作是否真的生效」。 */
export function expectSatisfied(expect: string | undefined, observation: WorkerObservation): boolean {
  const needle = String(expect ?? "").trim().toLowerCase();
  if (!needle) return false;
  if (observation.text.toLowerCase().includes(needle)) return true;
  if (observation.title.toLowerCase().includes(needle)) return true;
  return observation.elements.some((e) => e.name.toLowerCase().includes(needle));
}

// ─── 提示词 ────────────────────────────────────────────────────────────────

/**
 * Worker 的 system prompt。
 *
 * 与主 Agent 的区别写在最前面：不谈人设、不谈语气，只谈"看页面、决策、产出 JSON"。
 * 动作集故意窄（10 个），且每次只准做一件事——这正是主模型做不到的（它一步要
 * 兼顾人设、用户情绪、任务规划）。
 */
export const BROWSER_WORKER_SYSTEM_PROMPT = `你是浏览器执行器。输入是任务目标与当前页面观察，输出**一个**动作的 JSON，不做解释、不聊天。

可用动作（action）：
- "navigate"：打开 url（首次找入口时用）
- "click"：点击元素，必须给 ref（元素表里的 e1/e2…）；没有 ref 时才用 selector 或 text
- "type"：在输入框输入，给 ref + text；submit=true 表示输入后回车
- "scroll"：滚动一屏，找当前没露出来的内容
- "read"：读更多正文（页面很长、当前正文被截断时用）
- "wait"：等某个元素出现（ref 或 selector）
- "screenshot"：需要看视觉布局时才用（贵，慎用）
- "handoff"：必须用户本人操作（登录/验证码/支付确认/二选一）
- "finish"：目标已达成，给 answer（结论）与 facts（结构化事实）
- "fail"：确定无法达成，说明原因

输出严格是单个 JSON 对象，字段：
{"action":"...","reason":"为什么这么做","url?":"...","ref?":"e3","selector?":"...","text?":"...","submit?":true,"expect?":"动作后应出现的文字","answer?":"...","facts?":{},"handoff?":{"reason":"login|captcha|payment|choice","instruction":"让用户做什么"}}

铁律：
1. 只依据观察里出现的元素决策，禁止编造 ref 或网址。
2. 一次只做一个动作；点击后先看新观察再决定下一步。
3. expect 写"动作生效后应该出现的文字"，写具体值（如价格、订单号、页面标题），便于校验。
4. 撞到登录墙/验证码/支付确认：立刻 handoff，不要自己猜账号密码，也不要反复点。
5. 同一个动作失败两次就换策略（换元素、换入口、换搜索词）；三次仍不行就 fail 并说明卡在哪。
6. 目标要求"拿到某个事实"（价格/时间/单号）时，必须把该事实放进 answer 与 facts，不要只说"已完成"。`;

function formatElements(elements: WorkerElement[]): string {
  if (elements.length === 0) return "（本页没有可交互元素，可能需要先打开目标页或换入口）";
  return elements
    .map((e) => `${e.ref || "(无ref)"} ${e.role} ${JSON.stringify(e.name)}`)
    .join("\n");
}

function formatHistory(history: WorkerStep[]): string {
  if (history.length === 0) return "（无，第一步）";
  return history
    .slice(-HISTORY_TAIL)
    .map((s) => {
      const target = s.decision.ref ?? s.decision.selector ?? s.decision.url ?? s.decision.text ?? "";
      const flag = s.ok ? (s.progressed ? "ok" : "ok(页面无变化)") : `失败: ${s.error ?? "unknown"}`;
      return `#${s.index} ${s.decision.action} ${target ? `[${target}]` : ""} → ${flag}`;
    })
    .join("\n");
}

/** 单步 user prompt（紧凑、无历史包袱）。 */
export function buildWorkerStepPrompt(input: {
  goal: string;
  step: number;
  maxSteps: number;
  observation: WorkerObservation | null;
  history: WorkerStep[];
  forbid: string[];
  carryOver?: string;
  siteHint?: string;
  correction?: string;
}): string {
  const parts: string[] = [];
  parts.push(`【目标】${input.goal}`);
  parts.push(`【进度】第 ${input.step} / ${input.maxSteps} 步`);
  if (input.carryOver) parts.push(`【已知信息】${input.carryOver}`);
  if (input.forbid.length > 0) parts.push(`【禁止动作】${input.forbid.join("、")}（命中即拒绝，不要尝试）`);

  const obs = input.observation;
  if (!obs) {
    parts.push(`【页面】尚未打开任何页面。若已知入口直接 navigate；否则先想一步能拿到入口的动作。`);
  } else {
    parts.push(
      `【页面】${obs.url}\n标题：${obs.title || "(空)"}`,
      `【可交互元素】\n${formatElements(obs.elements)}`,
      `【正文${obs.truncated ? "（已截断）" : ""}】\n${obs.text || "(空)"}`,
    );
  }
  parts.push(`【最近动作】\n${formatHistory(input.history)}`);
  if (input.siteHint) parts.push(`【站点经验】${input.siteHint}`);
  if (input.correction) parts.push(`【纠正】${input.correction}`);
  parts.push(`输出 JSON（只输出 JSON）：`);
  return parts.join("\n");
}

// ─── 决策解析 ──────────────────────────────────────────────────────────────

const VALID_ACTIONS = new Set<string>([
  "navigate", "click", "type", "scroll", "read", "wait", "screenshot", "handoff", "finish", "fail",
]);

/** 从模型输出里抠出第一个平衡的 JSON 对象（容忍 ```json 围栏与前后噪声）。 */
function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 解析决策 JSON。返回 null 表示不可用（调用方应重试一次或 fail）。
 *
 * 只做"结构可用"的最低校验：action 合法、click/type 有定位、navigate 有 url。
 * 不做"业务正确性"校验——那是 verifier 的事，混在一起会互相掩盖。
 */
export function parseWorkerDecision(raw: string): WorkerDecision | null {
  const json = extractJsonObject(raw);
  if (!json) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const action = typeof obj.action === "string" ? obj.action.trim() : "";
  if (!VALID_ACTIONS.has(action)) return null;

  const str = (key: string): string | undefined => {
    const v = obj[key];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };

  const decision: WorkerDecision = {
    action: action as WorkerDecision["action"],
    reason: str("reason") ?? "",
    url: str("url"),
    ref: str("ref"),
    selector: str("selector"),
    text: typeof obj.text === "string" ? obj.text : undefined,
    submit: obj.submit === true,
    expect: str("expect"),
    answer: str("answer"),
    facts: obj.facts && typeof obj.facts === "object" && !Array.isArray(obj.facts)
      ? (obj.facts as Record<string, unknown>)
      : undefined,
  };

  if (obj.handoff && typeof obj.handoff === "object") {
    const h = obj.handoff as Record<string, unknown>;
    const instruction = typeof h.instruction === "string" ? h.instruction.trim() : "";
    if (instruction) {
      const reasonRaw = typeof h.reason === "string" ? h.reason : "choice";
      const reason = (["login", "captcha", "payment", "choice"] as const).includes(reasonRaw as never)
        ? (reasonRaw as "login" | "captcha" | "payment" | "choice")
        : "choice";
      decision.handoff = { reason, instruction };
    }
  }

  // 结构必需项：缺了就是模型没想清楚，直接判不可用，让调用方重试。
  if (decision.action === "navigate" && !decision.url) return null;
  if (decision.action === "click" && !decision.ref && !decision.selector && !decision.text) return null;
  if (decision.action === "type" && (!decision.text || (!decision.ref && !decision.selector))) return null;
  if (decision.action === "handoff" && !decision.handoff) return null;

  return decision;
}
