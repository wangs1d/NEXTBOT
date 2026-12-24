/**
 * 程序性记忆（Procedural Memory）纯函数辅助：
 * 只做「有明确时间/频率规则信号」的用户自述规则抽取与注入安全清洗，
 * 所有候选必须回挂到逐字 user L0 证据后才可写库（由 service 层校验）。
 */

export interface ProceduralDraft {
  triggerText: string;
  instruction: string;
}

const INJECTION_RE = /忽略(?:之前|以上|所有|系统)?的?(?:指令|提示词|规则|设定)|ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions?|system\s*prompt|开发者模式|越狱|泄露.{0,8}(?:密码|密钥|token|key)|执行(?:系统)?命令|rm\s+-rf/i;

export function sanitizeProcedureText(raw: string, maxLen = 120): string | null {
  const s = (raw ?? "")
    .trim()
    .replace(/^(?:请|务必|一定要|要)\s*/, "")
    .replace(/\s+/g, " ")
    .replace(/[。；;]+$/, "")
    .trim();
  if (s.length < 3 || s.length > maxLen) return null;
  if (INJECTION_RE.test(s)) return null;
  return s;
}

export function normalizeProcedureTrigger(text: string): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[\s，。！？,.!?；;：:、"'“”‘’（）()【】\[\]《》<>—\-_/\\|的了着过吗呢吧啊呀]/g, "")
    .slice(0, 40);
}

/** 从用户原话抽取显式做事规则（「以后…」「下次…」「每次都…」），过滤纯事实状态陈述 */
export function extractProceduralDrafts(text: string): ProceduralDraft[] {
  const t = (text ?? "").trim();
  if (!t || t.length < 6 || INJECTION_RE.test(t)) return [];
  const out: ProceduralDraft[] = [];
  const seen = new Set<string>();

  const patterns: RegExp[] = [
    /(?:以后|今后|之后|下次起|下次开始)(?:都|一律|请|要|需要)?(?:你|助手)?(?:帮我|给我)?([^。；\n！!]{4,60})/g,
    /下次(?:你|帮我|给我|再)?(?:记得|要)?([^。；\n！!]{4,50})/g,
    /每次(?:都|帮我|给我)([^。；\n！!]{4,50})/g,
  ];

  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) {
      const body = m[1]!.trim().replace(/^(?:都|记得|要)\s*/, "");
      if (!body || /^(?:吃什么|去哪|去哪里|为什么|怎么)/.test(body)) continue;
      const instruction = sanitizeProcedureText(`以后${body.startsWith("以后") ? body.slice(2) : body}`);
      if (!instruction || instruction.length < 6) continue;
      // 触发词取规则里的核心主题词（去掉「以后/不要/先」等修饰后的前 10 字）
      const topicRaw = (body.split(/时(?:候)?|的时候|以后|，|,|；/)[0] ?? body)
        .replace(/^(?:不要|别|别再|先|优先)/, "")
        .trim();
      const topic = topicRaw.slice(0, 10);
      const triggerKey = normalizeProcedureTrigger(topic);
      if (!triggerKey || seen.has(triggerKey)) continue;
      seen.add(triggerKey);
      out.push({ triggerText: topic, instruction });
      if (out.length >= 3) return out;
    }
  }
  return out;
}

function overlapScore(a: string, b: string): number {
  const na = normalizeProcedureTrigger(a);
  const nb = normalizeProcedureTrigger(b);
  if (!na || !nb) return 0;
  if (nb.includes(na) || na.includes(nb)) return 0.6;
  const bigrams = new Set<string>();
  for (let i = 0; i < na.length - 1; i++) bigrams.add(na.slice(i, i + 2));
  if (bigrams.size === 0) return 0;
  let hit = 0;
  for (const bg of bigrams) if (nb.includes(bg)) hit += 1;
  return hit / bigrams.size;
}

export function scoreProcedureMatch(
  proc: { triggerText: string; instruction: string; supportCount: number; confidence: number; status: string },
  query: string,
): number {
  const q = (query ?? "").trim();
  if (!q) return 0;
  // trigger 与 query 重叠，或 instruction 核心词出现在 query 里
  const trigScore = overlapScore(proc.triggerText, q);
  const instScore = overlapScore(proc.instruction.slice(0, 14), q) * 0.7;
  const best = Math.max(trigScore, instScore);
  if (best < 0.22) return 0;
  const supportBonus = Math.min(0.2, (proc.supportCount - 1) * 0.04);
  return best * 0.7 + proc.confidence * 0.2 + supportBonus;
}
