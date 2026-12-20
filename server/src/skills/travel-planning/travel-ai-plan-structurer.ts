/**
 * ai-search 成稿的「动态结构化」层（2026-12-19 定稿）。
 *
 * 旧链路是「按飞猪 Markdown 版式反推结构」：标题关键词 + 行首正则 + 固定模板。
 * 每换一种版式就要加一条特判，结构对不对取决于正则命不命中——厦门那次整段
 * 日程/住宿被吞就是代价。这里改成：
 *
 *   原文 Markdown → 一次模型调用（结构化 + 一句文案）→ 稳定 schema → 自有渲染
 *
 * 模型只做「归类 + 改写」，所有 URL 必须从原文复制；服务端再用原文做守恒校验：
 * 原文里每个 POI 链接都必须出现在结构里、输出里不许出现原文没有的 URL、按天
 * 数量不能少。校验不过就返回 null（2026-12-19 用户定稿：这条链路是唯一路径，
 * 不存在回退旧版式/原文直出的第二套渲染）。
 */

import { unifiedLlmClient } from "../../external-model/unified-llm.js";
import { bypassChatRequestExtras } from "../../external-model/resolve-provider.js";
import { auditChatCompletion } from "../../services/llm-token-audit.js";

/**
 * 思考开关：与润色链路同口径，按**实际解析出的绑定端点/模型**判断。
 * 思考型模型开着思考跑 JSON 会先把 max_tokens 烧在 reasoning_content 上，
 * 正文被截断 → JSON 非法。这里独立一份，避免和 travel-live-pricing 互相 import。
 */
function chatRequestExtras(baseURL: string, model: string): Record<string, unknown> {
  const m = (model ?? "").toLowerCase();
  const u = (baseURL ?? "").toLowerCase();
  if (u.includes("deepseek") || m.includes("deepseek-flash")) {
    return { thinking: { type: "disabled" } };
  }
  if (u.includes("bigmodel") || u.includes("zhipu") || m.includes("glm-5.3")) {
    return { reasoning_effort: "low" };
  }
  if (u.includes("moonshot") || m.includes("kimi")) {
    return { thinking: { type: "disabled" } };
  }
  return {};
}

export interface StructuredSpot {
  name: string;
  url?: string;
}

export interface StructuredItem {
  text: string;
  spots?: StructuredSpot[];
}

export interface StructuredSlot {
  /** 清晨/上午/中午/下午/傍晚/晚上/夜间/全天；判不出来时为空 */
  time?: string;
  items: StructuredItem[];
}

export interface StructuredDay {
  label: string;
  slots: StructuredSlot[];
}

export interface StructuredAttraction {
  name: string;
  url?: string;
  summary?: string;
}

export interface StructuredLodging {
  name: string;
  note?: string;
}

export interface StructuredTravelPlan {
  title?: string;
  days: StructuredDay[];
  attractions: StructuredAttraction[];
  lodging: StructuredLodging[];
  tips: string[];
}

/** 住宿/交通类链接不是「景点」，不进配图与 POI 守恒集合。 */
const LODGING_NAME_RE =
  /酒店|饭店|宾馆|民宿|客栈|公寓|青旅|度假村|度假酒店|别墅|公馆|Club\s*Med|希尔顿|万豪|香格里拉|洲际|皇冠假日|凯悦|喜来登|威斯汀|亚朵|全季|如家|汉庭|锦江之星|维也纳|丽枫|铂尔曼|温德姆|雅高/i;
const TRANSPORT_NAME_RE =
  /航班|机票|车次|火车|高铁|动车|机场|车站|码头|港口|地铁|游船|轮渡|巴士|索道|观光车|接驳|出租车|打车/;
/** 航班号/车次形态（GY7352、MU8154、9C8859、G1234）。 */
const TRANSPORT_CODE_RE = /^(?=.*[A-Z])[A-Z0-9]{2}\d{3,4}$/i;
/** 城际路线名（「上海飞三亚」「北京到杭州」）：交通链接不是景点。 */
const ROUTE_NAME_RE = /^[^，。；、]{2,10}(?:飞往|飞|至|到|去)[^，。；、]{2,10}$/u;
/** 票务商品名（「鼓浪屿船票」「故宫门票预约」）：不是景点，不进配图与守恒集合。 */
const TICKET_NAME_RE = /(?:船票|门票|车票|机票|通票|套票|票务|购票|订票|预订)/;
const DAY_HEADER_RE =
  /^(?:Day|D)\s*\d+|^第[一二三四五六七八九十百\d]+[天日]|^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|全天)/i;

function isSpotName(name: string): boolean {
  const t = name.trim();
  if (!t || t.length > 40) return false;
  if (t.includes(" + ") || t.includes("、") || /[：:]/.test(t)) return false;
  // 「MF4653（兴义→广州）」这类航班/车次复合名：一个字母数字码打头就不是景点
  if (/^(?=[A-Z0-9]*[A-Z])[A-Z0-9]{2}\d{2,5}/i.test(t)) return false;
  if (/[→⟶⇢]/.test(t)) return false;
  if (/^(去程|返程|交通|航班|推荐|建议|提示|注意|理性消费|说明|备注|贴士|小贴士|参考|划重点)/.test(t)) return false;
  if (/(推荐|提醒|提示|建议|攻略|清单)$/.test(t)) return false;
  // 城际路线名（「上海飞三亚」）是交通段标题，不是景点
  if (ROUTE_NAME_RE.test(t)) return false;
  // 提示性短语不是景点：「需提前确认」「营业时间待定」「请提前预约」这类
  // 从原文加粗文本里抓出来的短句，配图会变成「需提前确认 → 一张风景照」。
  if (/^(需|请|建议|记得|注意|如|可|营业|开放)/.test(t) && t.length <= 12) return false;
  if (/(确认|待定|须知|预约|开放时间|营业时间)$/.test(t) && t.length <= 12) return false;
  if (LODGING_NAME_RE.test(t) || TRANSPORT_NAME_RE.test(t) || TRANSPORT_CODE_RE.test(t)) {
    return false;
  }
  if (TICKET_NAME_RE.test(t)) return false;
  return true;
}

/**
 * 该景点在正文里是「去了/要去」，还是只被当成路标（距离参照、地铁站名）。
 * 「夜游沙坡尾…距厦门大学地铁站 0.1 公里」里的厦大不该配图，否则用户会
 * 以为 Day1 去了厦大（真实行程在 Day3）。
 */
function visitedInText(text: string, name: string): boolean {
  const t = text ?? "";
  const idx = t.indexOf(name);
  if (idx < 0) return true; // 正文没提：spot 本身就是要展示的景点，照常配图
  const before = t.slice(Math.max(0, idx - 10), idx);
  const after = t.slice(idx + name.length, idx + name.length + 8);
  if (/距\s*$/u.test(before)) return false;
  if (/^(?:地铁站|站|公交站|车站|码头|机场|附近|旁)/u.test(after)) return false;
  return true;
}

function linkRe(): RegExp {
  return /\[([^\]\r\n]+)\]\((https?:[^)\r\n]+)\)/g;
}
/** 原文中全部 POI 链接（去重、按名字；住宿/交通类排除）。 */
export function collectSourceSpots(markdown: string): StructuredSpot[] {
  const out: StructuredSpot[] = [];
  const seen = new Set<string>();
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const re = linkRe();
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) {
      const name = (m[1] ?? "").trim();
      const url = (m[2] ?? "").trim();
      if (!url || !isSpotName(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, url });
    }
  }
  return out;
}

/** 原文中全部链接地址（含住宿/交通：判「编造链接」以它为准）。 */
function collectAllUrls(markdown: string): Set<string> {
  const out = new Set<string>();
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const re = linkRe();
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) {
      const url = (m[2] ?? "").trim();
      if (url) out.add(url);
    }
  }
  return out;
}

/** 结构化稿里所有景点名（含只有名字没链接的），供配图补抓用。 */
export function collectStructuredSpotNames(plan: StructuredTravelPlan): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (name: string): void => {
    const t = (name ?? "").trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key) || !isSpotName(t)) return;
    seen.add(key);
    out.push(t);
  };
  for (const d of plan.days) {
    for (const s of d.slots) {
      for (const it of s.items) for (const sp of it.spots ?? []) push(sp.name);
    }
  }
  for (const a of plan.attractions) push(a.name);
  return out;
}

/** 配图目标（名字列表）：POI 链接名 + 行程里加粗的景点名（无链接 POI 也要有图）。 */
export function collectPlanImageNames(markdown: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (name: string): void => {
    const t = name.trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key) || !isSpotName(t)) return;
    seen.add(key);
    out.push(t);
  };
  for (const s of collectSourceSpots(markdown)) push(s.name);
  // 无链接的 POI：只取「行首加粗」（列表项/时段后的 POI 名常见形态），行内
  // 强调词（如「需**实名预约**」）不是景点，不能拿去搜图。
  const BOLD_SKIP_RE =
    /^(亮点|推荐理由|权衡|提示|注意|建议|交通|门票|开放时间|地址|电话|预算|人均|耗时|住宿|行程|美食|费用|花费|Day|第[一二三四五六七八九十百\d]+[天日段]|上午|中午|下午|傍晚|晚上|清晨|全天|夜间)/i;
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const body = t.replace(/^[-*]\s+/u, "").replace(TIME_LEAD_RE, "");
    const m = /^\*\*([^*\r\n]{2,24})\*\*/.exec(body);
    if (!m) continue;
    const name = (m[1] ?? "").trim();
    if (BOLD_SKIP_RE.test(name)) continue;
    push(name);
  }
  return out.slice(0, 24);
}

/** 原文里「Day N」标题/表格行的天数（用于校验结构没把天吞掉）。 */
function sourceDayCount(markdown: string): number {
  let count = 0;
  for (const line of (markdown ?? "").split(/\r?\n/)) {
    const h = /^#{1,6}\s*(.+)$/.exec(line.trim());
    if (h && DAY_HEADER_RE.test(h[1]!.trim())) {
      count += 1;
      continue;
    }
    // 表格首列 D1 / 第1天 也按一天算（同一行只算一次）
    if (/^\|/.test(line) && /\|\s*(?:D|Day)\s*\d+|第[一二三四五六七八九十百\d]+[天日]/.test(line)) {
      count += 1;
    }
  }
  return count;
}

function cleanJsonText(content: string): string {
  return content.replace(/```(?:json)?/gi, "").trim();
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalizeSpot(raw: unknown): StructuredSpot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = asString(r.name);
  if (!name) return null;
  const url = asString(r.url);
  return url ? { name, url } : { name };
}

/**
 * URL 自愈：模型复制 router.feizhu 长链时偶发漏字符/转义差异。景点名对得上
 * 原文的 spot，则 URL 一律以原文为准；输出里出现原文没有的 URL 才判编造。
 * （名字维度仍走守恒校验：整条景点被模型丢掉照样拒绝。）
 */
function repairUrlsAgainstSource(plan: StructuredTravelPlan, markdown: string): void {
  const byName = new Map<string, string>();
  for (const s of collectSourceSpots(markdown)) {
    if (s.url && !byName.has(s.name.toLowerCase())) byName.set(s.name.toLowerCase(), s.url);
  }
  const fix = (spot: StructuredSpot | StructuredAttraction): void => {
    const key = spot.name.trim().toLowerCase();
    const canonical = byName.get(key);
    if (!canonical) return;
    const current = "url" in spot ? spot.url : undefined;
    // 名字能对上原文就以原文 URL 为准：长链复制走样/挂错到别的链接都能纠正。
    // 名字对不上原文的 spot 不猜（留给守恒校验判编造）。
    if (current !== canonical) (spot as { url?: string }).url = canonical;
  };
  for (const d of plan.days) {
    for (const slot of d.slots) {
      for (const it of slot.items) for (const s of it.spots ?? []) fix(s);
    }
  }
  for (const a of plan.attractions) fix(a);
}

/**
 * 漏链接自愈：模型只写了景点名（或正文里提到名字）却没把原文 URL 带出来时，
 * 按名字把原文链接补回对应 spot——用户要的是「点得进去 + 有图」，不能因为
 * 模型少写一个字段时仍能按名字把链接补回（不是换版式，仍走同一条结构化链路）。
 * 名字在结构里完全没出现时才留缺失，交给守恒校验拒绝。
 */
function repairMissingSpotUrls(plan: StructuredTravelPlan, markdown: string): void {
  const source = collectSourceSpots(markdown);
  const present = new Set<string>();
  const addPresent = (url?: string): void => {
    if (url) present.add(url);
  };
  for (const d of plan.days) {
    for (const s of d.slots) {
      for (const it of s.items) {
        for (const sp of it.spots ?? []) addPresent(sp.url);
      }
    }
  }
  for (const a of plan.attractions) addPresent(a.url);

  for (const sp of source) {
    if (!sp.url || present.has(sp.url)) continue;
    let attached = false;
    // 1) 同名 spot 只缺 url
    for (const d of plan.days) {
      for (const s of d.slots) {
        for (const it of s.items) {
          for (const x of it.spots ?? []) {
            if (x.name.trim().toLowerCase() === sp.name.toLowerCase()) {
              x.url = sp.url;
              attached = true;
              break;
            }
          }
          if (attached) break;
        }
        if (attached) break;
      }
      if (attached) break;
    }
    // 2) 正文提到名字但没进 spots：补成该条目的 spot（保留链接与配图）
    if (!attached) {
      for (const d of plan.days) {
        for (const s of d.slots) {
          for (const it of s.items) {
            if (!it.text.includes(sp.name)) continue;
            it.spots = [...(it.spots ?? []), sp];
            attached = true;
            break;
          }
          if (attached) break;
        }
        if (attached) break;
      }
    }
    // 3) 独立景点卡只缺 url
    if (!attached) {
      const a = plan.attractions.find(
        (x) => x.name.trim().toLowerCase() === sp.name.toLowerCase(),
      );
      if (a) {
        a.url = sp.url;
        attached = true;
      }
    }
    if (attached) present.add(sp.url);
  }
}

const LEAD_TIME_RE =
  /^(凌晨|清晨|早上|上午|中午|午餐或晚餐|午餐\/晚餐|午餐|下午|傍晚|晚上|晚餐|夜间|全天)\s*[：:，,、\-—]?\s*/u;

/**
 * 交通票务痕迹：航班号/车次号、起飞/降落、飞行时长、票价、购票建议。
 * 用户要的是「规划」，交通工具与票价首轮一律不展示（数据在候选里，等用户
 * 说要预订时再查），所以这类片段要么中性化成「抵达X/返程」，要么整句删掉。
 */
const TRANSPORT_SEG_RE =
  /(?:\b[A-Z]{1,2}\d{3,5}\b|\b[A-Z]\d{2,5}\b|起飞|降落|航班|机票|车票|车次|高铁票|飞机票|动车|高铁|飞行\s*\d|购票|订票|票价|往返票|机场|航站楼|高铁站|火车站|车站)/iu;
/** 地名只吃到标点/括号/数字为止，避免把「鼓浪屿（东渡邮轮码头 08:00 船票…」整段当地名。 */
const PLACE_CAPTURE = "([^，。；（()）\\d]{2,16})";

/**
 * 地名清理：去掉括号补充与首尾标点。**不剥机场专名**——「哈尔滨太平机场」
 * 剥成「哈尔滨」需要城市词典，猜错会截出「抵达哈尔」这种半截词；保留全名
 * 只是多几个字，仍是事实陈述，不会露出航班号/票价。
 */
function cityOfPlace(raw: string): string {
  return raw
    .replace(/[（(][^）)]*[）)]/gu, "")
    .replace(/[（(].*$/u, "")
    .replace(/^[、，,。；;：:\s]+|[、，,。；;：:\s]+$/gu, "")
    .trim();
}

/** 纯「时间 + 抵达某地」也算交通句（这段里没有机场字样，但是同一条腿）。 */
const ARRIVE_CLAUSE_RE =
  /\d{1,2}:\d{2}[^，。；]{0,6}?(?:抵达|到达)|(?:抵达|到达)[^，。；]{0,10}?(?:机场|航站楼|车站|码头)/u;
function isTransportClause(clause: string): boolean {
  return TRANSPORT_SEG_RE.test(clause) || ARRIVE_CLAUSE_RE.test(clause);
}

function timeBefore(seg: string, word: string): string {
  return new RegExp(`(\\d{1,2}:\\d{2})[^0-9]{0,12}?(?:${word})`, "u").exec(seg)?.[1] ?? "";
}

/**
 * 把交通票务描述中性化成行程语言（只动交通小句，同句里的「入住/游园」照留）：
 *   「上海浦东乘 MU5613 08:45 起飞，11:50 抵达哈尔滨太平机场，飞行 185 分钟」
 *   → 「11:50 抵达哈尔滨。」
 *   「乘高铁前往亚布力，入住 Club Med」→「前往亚布力。入住 Club Med」
 *   「乘 MU5614 17:20 从哈尔滨太平机场起飞，20:30 抵达上海浦东」→「17:20 返程。」
 * 提不出目的地的纯票务句（「去程：A → B」）整句丢弃，不留半截「乘…」。
 */
export function neutralizeTransportText(text: string): string {
  const out: string[] = [];
  for (const sentRaw of text.split(/(?<=[。；!?！？])/u)) {
    const sent = sentRaw.trim();
    if (!sent) continue;
    if (!TRANSPORT_SEG_RE.test(sent)) {
      out.push(sent);
      continue;
    }
    // 按逗号切小句：只换交通小句，保留「入住/游园/自由活动」这些真正的内容
    const clauses = sent.split(/(?<=[，,])/u).map((c) => c.trim()).filter(Boolean);
    const isTransport = clauses.map(isTransportClause);
    const kept: string[] = [];
    const transport: string[] = [];
    clauses.forEach((c, i) => (isTransport[i] ? transport : kept).push(c));
    if (!transport.length) {
      out.push(sent);
      continue;
    }
    const neutral = neutralizeTransportClause(transport.join(""));
    let merged = `${neutral}${kept.join("")}`
      .replace(/(?:返程。\s*){2,}/gu, "返程。")
      .trim();
    // 「返程。取行李，返程。」这种同一句里说两遍返程的，去掉尾巴那句
    if (merged.startsWith("返程。") && /[，、]\s*返程。?$/u.test(merged)) {
      merged = `${merged.replace(/[，、]\s*返程。?$/u, "")}。`.replace(/。。/gu, "。");
    }
    if (merged) out.push(merged);
  }
  const joined = out.join("").trim();
  // 句号切分后「返程。」和「…，返程。」会落在两句里：只要前面已经写过返程，
  // 结尾那句重复的返程就删掉（别让成稿看起来啰嗦）。
  if (joined.indexOf("返程") >= 0 && /[，、；]\s*返程。?$/u.test(joined)) {
    return `${joined.replace(/[，、；]\s*返程。?$/u, "")}。`.replace(/。。/gu, "。");
  }
  return joined;
}

/**
 * 剥掉残留在正文里的交通工具名词：
 *   「早班机抵达哈尔滨」→「抵达哈尔滨」
 *   「或晚班机返程」→「返程」
 *   「乘高铁前往亚布力」→「前往亚布力」
 * 只处理「交通方式 + 抵达/返程/前往」这种组合，不动「落地后前往市区」这类行程语言。
 */
export function stripTransportNoun(text: string): string {
  return text
    .replace(
      /(?:或)?\s*(?:早|晚|当天|当日|次日|上午|下午|晚上)?\s*(?:班机|航班|飞机)\s*(?=抵达|到达)/gu,
      "",
    )
    .replace(
      /(?:或)?\s*(?:早|晚|当天|当日|次日|上午|下午|晚上)?\s*(?:班机|航班|飞机)\s*(?=返程|回程)/gu,
      "",
    )
    .replace(
      /乘(?:坐)?\s*(?:早|晚|当天)?\s*(?:班机|航班|飞机|高铁|动车|火车|大巴|包车)\s*/gu,
      "",
    )
    .replace(/^[，,、]\s*/u, "")
    .trim();
}

function neutralizeTransportClause(seg: string): string {
  // 有「抵达/到达 X」就写「抵达 X」——不管是出发日落地还是返程落地，都是事实。
  // 曾按「是否从机场出发」猜返程，结果出发日的第一段被写成「07:30 返程」。
  const arrive = new RegExp(`(?:抵达|到达)\\s*${PLACE_CAPTURE}`, "u").exec(seg);
  if (arrive) {
    const place = cityOfPlace(arrive[1] ?? "");
    const t = timeBefore(seg, "抵达|到达");
    if (place) return `${t ? `${t} ` : ""}抵达${place}。`;
    return t ? `${t} 抵达。` : "";
  }
  const go = new RegExp(`(?:前往|赶赴|赴)\\s*${PLACE_CAPTURE}`, "u").exec(seg);
  if (go) {
    const place = cityOfPlace(go[1] ?? "");
    // 去的是机场/车站 = 赶返程，不是「前往某景点」
    if (place && !/(?:机场|航站楼|车站|高铁站|火车站)$/u.test(place) && !/^酒店/.test(place)) {
      return `前往${place}。`;
    }
    const t = timeBefore(seg, "起飞|出发|启程|离店|返程");
    return t ? `${t} 返程。` : "返程。";
  }
  const back = new RegExp(`返回\\s*${PLACE_CAPTURE}`, "u").exec(seg);
  if (back) {
    const place = cityOfPlace(back[1] ?? "");
    if (place) return `返回${place}。`;
  }
  // 明确的返程语义：回出发地 / 赶去机场车站（「返回酒店」不算，交给下面原样保留）
  if (/返程|回程|离开|送机|送站|前往机场|去机场/.test(seg)) {
    const t = timeBefore(seg, "起飞|出发|启程|离店");
    return t ? `${t} 返程。` : "返程。";
  }
  // 只有「起飞/启程」：出发日的第一段腿（兴义机场 07:30 起飞去广州）。
  // 有时间点写「出发」，没有就整句丢弃——绝不能当返程，否则 Day1 上午会变成
  // 「07:30 返程。从兴义前往广州」（线上实测踩过）。
  if (/起飞|启程/.test(seg)) {
    const t = timeBefore(seg, "起飞|启程|出发");
    return t ? `${t} 出发。` : "";
  }
  // 没说去哪、也没有交通工具细节（纯「换乘/打车」补充说明）→ 原样留着
  if (!/[\dA-Z]{2,}/i.test(seg)) return seg;
  return "";
}
/** 正文时段词 → 时段标签（午餐归中午、晚餐归晚上；其余原样）。 */
function slotTimeOf(word: string): string {
  const w = word.trim();
  if (w === "早餐" || w === "早上") return "上午";
  if (w === "午餐" || w === "午餐或晚餐" || w === "午餐/晚餐") return "中午";
  if (w === "晚餐") return "晚上";
  return w;
}

/**
 * 时段归一：模型经常把「上午：…」整段塞进 text 而 time 留空（或整段都塞在
 * 一个 slot 里）。这里按正文自带的时段词重排 slots，保证成稿真的按
 * 上午/中午/下午/晚上分段，而不是一坨「- 上午：…」。
 */
/** 一条 text 内部又带时段词（「…玩雪，晚上到温泉」）时按时段拆成多段。 */
const INNER_TIME_SPLIT_RE =
  /(?<=[，；。])(?=(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|全天)\s*[：:，、]?)/u;

function splitByInnerTime(text: string): string[] {
  const parts = text.split(INNER_TIME_SPLIT_RE).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts : [text];
}

/** 拆分后把 spots 分给提到它的那一段；都没提到就留在第一段（不丢链接与配图）。 */
function distributeSpots(
  pieces: string[],
  spots: StructuredSpot[],
): (StructuredSpot[] | undefined)[] {
  if (!spots.length) return pieces.map(() => undefined);
  const res: StructuredSpot[][] = pieces.map(() => []);
  const leftover: StructuredSpot[] = [];
  for (const s of spots) {
    const idx = pieces.findIndex((p) => p.includes(s.name));
    if (idx >= 0) res[idx]!.push(s);
    else leftover.push(s);
  }
  if (leftover.length) res[0]!.push(...leftover);
  return res.map((r) => (r.length ? r : undefined));
}

/** 模型截断时容易留下半截括号（「…适合赶下午航班）或换集美」），修成通顺句。 */
function tidyParens(text: string): string {
  let t = text.trim();
  const open = t.lastIndexOf("（");
  if (open >= 0 && !t.slice(open).includes("）")) t = t.slice(0, open).trim();
  const close = t.indexOf("）");
  if (close >= 0 && !t.slice(0, close).includes("（")) t = t.replace(/[）)]/gu, "").trim();
  return t.replace(/[，、；：,;:]+$/u, "").trim();
}

export function redistributeSlotsByTime(plan: StructuredTravelPlan): void {
  let dayIdx = -1;
  for (const day of plan.days) {
    dayIdx += 1;
    const isLastDay = dayIdx === plan.days.length - 1;
    type Flat = { time?: string; items: StructuredItem[] };
    const flat: Flat[] = [];
    for (const slot of day.slots) {
      const explicit = slot.time ? slotTimeOf(slot.time) : undefined;
      for (const item of slot.items) {
        // 先按时段词把一条 text 拆开（模型常把上午和晚上写在同一句里），
        // 再逐段判时段；交通票务中性化放在这里，校验的是最终渲染的正文。
        const pieces = splitByInnerTime(item.text);
        const spotsByPiece = distributeSpots(pieces, item.spots ?? []);
        let itemPrevTime: string | undefined;
        pieces.forEach((piece, idx) => {
          const m = LEAD_TIME_RE.exec(piece);
          const lead = m?.[1] ? slotTimeOf(m[1]) : undefined;
          let text = neutralizeTransportText(
            m ? piece.slice(m[0].length).trim() : piece.trim(),
          );
          // 拆出来的后续片段（「…入住松北区」）跟上一个片段同段位，不回到 slot
          // 的默认时段，否则会在一天里出现「上午/中午/上午」这种倒序。
          const time = lead ?? itemPrevTime ?? explicit;
          if (time) itemPrevTime = time;
          // 「上午：白天前往…」的冗余前缀剥掉；真·全天行程保留「白天」
          if (time && time !== "全天") {
            text = text.replace(/^(?:白天|全日|全天)[：:\s，,、]?/u, "").trim();
          }
          text = stripTransportNoun(text);
          // 原文「下午/返程」剥掉时段词后会在行首留下「/」这类分隔符
          text = text.replace(/^[/、，,：:—\-·]+/u, "").trim();
          text = tidyParens(text);
          if (!text) return;
          // 「返程」= 回出发地，只可能发生在最后一天。中间日出现基本是
          // 「乘轮渡返回岛内」被中性化成的误读（成稿会变成「Day2 下午：返程」
          // 但后面还有两天行程），去掉误标、保留同句里真正的内容。
          if (!isLastDay && /^返程/u.test(text)) {
            text = text.replace(/^返程(?:[。.])?\s*[，,、]?\s*/u, "").trim();
            if (!text) return;
          }
          const pieceSpots = spotsByPiece[idx];
          const nextItem: StructuredItem = pieceSpots ? { text, spots: pieceSpots } : { text };
          const last = flat[flat.length - 1];
          if (last && (last.time === time || (time === undefined && last.time !== undefined))) {
            last.items.push(nextItem);
          } else {
            flat.push({ ...(time ? { time } : {}), items: [nextItem] });
          }
        });
      }
    }
    day.slots = mergeAdjacentSlots(
      flat.map((f) => ({
        ...(f.time ? { time: f.time } : {}),
        items: f.items,
      })),
    );
    fixAllDaySlot(day);
    mergeInfoFragments(day);
    sortDaySlots(day);
  }
}

/**
 * 模型有时把景点信息拆成没有动作的碎片（「- 上午：开放，可眺望金门。」），
 * 线上实测会排成「下午 → 上午」这种倒序。这类碎片（短、无链接、无 spot、
 * 以营业/时间词开头）并入上一条，不再单独占一行。
 */
function mergeInfoFragments(day: StructuredDay): void {
  for (const slot of day.slots) {
    const out: StructuredItem[] = [];
    for (const item of slot.items) {
      const t = item.text.trim();
      const isFragment =
        !(item.spots ?? []).length &&
        !/\[[^\]]+\]\(/u.test(t) &&
        t.length <= 14 &&
        /^(开放|营业|时间|建议|距|票价|免费|全天|可眺望|可看|可远眺)/u.test(t);
      const last = out[out.length - 1];
      if (isFragment && last) {
        last.text = `${last.text.replace(/[。；;]$/u, "")}，${t}`;
        continue;
      }
      out.push(item);
    }
    slot.items = out;
  }
}

const SLOT_ORDER: Record<string, number> = {
  清晨: 0,
  上午: 1,
  中午: 2,
  下午: 3,
  傍晚: 4,
  晚上: 5,
  夜间: 6,
  全天: 7,
};
/** 按时段排序（模型偶尔把「上午」排到「下午」后面，成稿读起来像倒带）。 */
function sortDaySlots(day: StructuredDay): void {
  day.slots.sort(
    (a, b) =>
      (SLOT_ORDER[slotTimeOf(a.time ?? "") ?? ""] ?? 3.5) -
      (SLOT_ORDER[slotTimeOf(b.time ?? "") ?? ""] ?? 3.5),
  );
}

/** 相邻同段位合并（模型常把「上午」拆成两包）。 */
function mergeAdjacentSlots(slots: StructuredSlot[]): StructuredSlot[] {
  const out: StructuredSlot[] = [];
  for (const s of slots) {
    const last = out[out.length - 1];
    if (last && (last.time ?? "") === (s.time ?? "")) {
      last.items.push(...s.items);
      continue;
    }
    out.push({ ...(s.time ? { time: s.time } : {}), items: [...s.items] });
  }
  return out;
}

/**
 * 「全天」与其它时段同现是自相矛盾的读法（「全天：白天逛雪博会」「晚上：去
 * 冰雪大世界」）。一天里只要还有别的时段，就把「全天」降级成「上午」并剥掉
 * 正文里的「白天/全天」前缀；只有独立一时段的整天行程才保留「全天」。
 */
function fixAllDaySlot(day: StructuredDay): void {
  if (day.slots.length < 2) return;
  let hit = false;
  for (const s of day.slots) {
    if (s.time !== "全天") continue;
    s.time = "上午";
    hit = true;
    for (const it of s.items) {
      it.text = it.text.replace(/^(?:白天|全日|全天)[：:\s，,、]?/u, "").trim();
    }
  }
  if (hit) day.slots = mergeAdjacentSlots(day.slots);
}

/**
 * 住宿条目得像一家店：模型在原文没有具体酒店时，会编出「市区酒店：建议选市区、
 * 含接机」这种泛称条目，列出来反而像没做功课。品牌名/后缀齐全的短名（锦江之星）
 * 仍保留。
 */
const LODGING_BRAND_RE =
  /Club\s*Med|希尔顿|万豪|香格里拉|洲际|皇冠假日|凯悦|喜来登|威斯汀|亚朵|全季|如家|汉庭|锦江|维也纳|丽枫|铂尔曼|温德姆|雅高|英迪格|美居|瑞颐|假日|凯宾斯基|朗廷|半岛|四季|文华|丽思|索菲特|诺富特|智选/i;
function isPlausibleLodgingName(name: string): boolean {
  const t = name.trim();
  if (!t || t.length > 40) return false;
  if (!LODGING_NAME_RE.test(t)) return false;
  if (/(建议|需在|可选|推荐|一带|附近|即可|为主)$/.test(t)) return false;
  if (/^(市区|城区|附近|周边|当地|当晚|就近)/.test(t)) return false;
  // 「亚布力住宿」「酒店」这类泛称：短名且没品牌词，不算具体酒店
  if (t.length < 6 && /(酒店|住宿|民宿|客栈)$/.test(t) && !LODGING_BRAND_RE.test(t)) return false;
  return true;
}

function normalizePlan(raw: unknown): StructuredTravelPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const root = raw as Record<string, unknown>;
  const data =
    root.plan && typeof root.plan === "object"
      ? (root.plan as Record<string, unknown>)
      : root;
  const daysRaw = Array.isArray(data.days) ? data.days : [];
  const days: StructuredDay[] = [];
  for (const d of daysRaw) {
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    const label = asString(r.label);
    if (!label) continue;
    const slots: StructuredSlot[] = [];
    const slotsRaw = Array.isArray(r.slots) ? r.slots : [];
    for (const s of slotsRaw) {
      if (!s || typeof s !== "object") continue;
      const sr = s as Record<string, unknown>;
      const itemsRaw = Array.isArray(sr.items) ? sr.items : [];
      const items: StructuredItem[] = [];
      for (const it of itemsRaw) {
        if (!it || typeof it !== "object") continue;
        const ir = it as Record<string, unknown>;
        const text = asString(ir.text).replace(/^[-*•\s]+/u, "").trim();
        if (!text) continue;
        const spots = (Array.isArray(ir.spots) ? ir.spots : [])
          .map(normalizeSpot)
          .filter((x): x is StructuredSpot => !!x);
        items.push({ text, ...(spots.length ? { spots } : {}) });
      }
      if (!items.length) continue;
      const time = asString(sr.time);
      slots.push({ ...(time ? { time } : {}), items });
    }
    // 容错：模型直接给 day.items（没分包 slots）时按 time 字段自建一包
    if (!slots.length && Array.isArray(r.items)) {
      const items: StructuredItem[] = [];
      for (const it of r.items) {
        if (!it || typeof it !== "object") continue;
        const ir = it as Record<string, unknown>;
        const text = asString(ir.text);
        if (!text) continue;
        const spots = (Array.isArray(ir.spots) ? ir.spots : [])
          .map(normalizeSpot)
          .filter((x): x is StructuredSpot => !!x);
        items.push({ text, ...(spots.length ? { spots } : {}) });
      }
      if (items.length) slots.push({ time: asString(r.time), items });
    }
    if (!slots.length) continue;
    days.push({ label, slots });
  }
  const attractions = (Array.isArray(data.attractions) ? data.attractions : [])
    .map((a) => {
      if (!a || typeof a !== "object") return null;
      const r = a as Record<string, unknown>;
      const name = asString(r.name);
      if (!name) return null;
      const url = asString(r.url);
      const summary = asString(r.summary);
      return {
        name,
        ...(url ? { url } : {}),
        ...(summary ? { summary } : {}),
      } satisfies StructuredAttraction;
    })
    .filter((x): x is StructuredAttraction => !!x);
  const lodging = (Array.isArray(data.lodging) ? data.lodging : [])
    .map((h) => {
      if (!h || typeof h !== "object") return null;
      const r = h as Record<string, unknown>;
      const name = asString(r.name);
      if (!name || !isPlausibleLodgingName(name)) return null;
      const note = asString(r.note);
      return { name, ...(note ? { note } : {}) } satisfies StructuredLodging;
    })
    .filter((x): x is StructuredLodging => !!x);
  const tips = (Array.isArray(data.tips) ? data.tips : [])
    .map((t) => asString(t).replace(/^[-*•\s]+/u, "").trim())
    .filter(Boolean);
  const title = asString(data.title);
  // 非按天型原文（只推荐景点/住宿的候选型回答）没有 days 也接受；
  // 四块全空才是无效输出。
  if (!days.length && !attractions.length && !lodging.length && !tips.length) return null;
  return { ...(title ? { title } : {}), days, attractions, lodging, tips };
}

export interface StructureVerdict {
  ok: boolean;
  reason?: string;
  missingUrls?: string[];
  fabricatedUrls?: string[];
}

/**
 * 内容守恒校验（不靠版式，靠原文事实）：
 *  - 天不能少：原文有几个 Day/表格天，结构里至少几个；
 *  - POI 链接不能丢：原文每个非住宿/交通链接都要在 days.spots/attractions 里出现；
 *  - 不许编链接：输出 URL 必须来自原文；
 *  - 明细不能压成一句话：结构化正文总字数不少于原文日程行的 30%。
 */
export function validateStructuredPlan(
  plan: StructuredTravelPlan,
  markdown: string,
): StructureVerdict {
  const sourceSpots = collectSourceSpots(markdown);
  const sourceUrls = new Set(sourceSpots.map((s) => s.url!));
  const allSourceUrls = collectAllUrls(markdown);
  const outUrls = new Set<string>();
  for (const d of plan.days) {
    for (const slot of d.slots) {
      for (const it of slot.items) {
        for (const s of it.spots ?? []) {
          if (s.url) outUrls.add(s.url);
        }
      }
    }
  }
  for (const a of plan.attractions) if (a.url) outUrls.add(a.url);

  const missingUrls = [...sourceUrls].filter((u) => !outUrls.has(u));
  // 链接必须原样保留：名字留在正文不等于「可点」，用户要的是点进去看详情，
  // 所以这里不做「名字出现就算保留」的宽容判定（2026-12-19 用户明确要求
  // 每个景点都有对应链接/图片）。
  const hardMissing = missingUrls;
  const fabricatedUrls = [...outUrls].filter((u) => !allSourceUrls.has(u));

  const expectDays = sourceDayCount(markdown);
  const outDayCount = plan.days.length;
  if (expectDays >= 2 && outDayCount < expectDays) {
    return {
      ok: false,
      reason: `天数缺失：原文 ${expectDays} 天，结构只有 ${outDayCount} 天`,
      missingUrls: hardMissing,
      fabricatedUrls,
    };
  }
  if (hardMissing.length) {
    return {
      ok: false,
      reason: `POI 链接缺失 ${hardMissing.length} 个`,
      missingUrls: hardMissing,
      fabricatedUrls,
    };
  }
  if (fabricatedUrls.length) {
    return {
      ok: false,
      reason: `出现原文没有的链接 ${fabricatedUrls.length} 个`,
      missingUrls: hardMissing,
      fabricatedUrls,
    };
  }
  const outChars = plan.days.reduce(
    (n, d) =>
      n +
      d.slots.reduce(
        (m, s) => m + s.items.reduce((k, it) => k + it.text.length, 0),
        0,
      ),
    0,
  );
  // 明细下限：每天至少要有实义内容（防模型只回标题/一句话骨架）。
  // 不做「全文 30%」硬比：哈尔滨的原文明细多在独立景点卡里，按天表格很短，
  // 用全文字数比会误杀正常结构。
  if (outChars < plan.days.length * 8) {
    return {
      ok: false,
      reason: `日程明细过短：${plan.days.length} 天合计 ${outChars} 字`,
      missingUrls: hardMissing,
      fabricatedUrls,
    };
  }
  return { ok: true, missingUrls: hardMissing, fabricatedUrls };
}

function cleanText(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/^\s*[-*•]\s*/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanHeading(text: string): string {
  return cleanText(text)
    .replace(/[（(]?\s*(?:[—\-–]{1,2}\s*)?基于飞猪搜索[^（）()]*[）)]?\s*$/u, "")
    .replace(/^[一二三四五六七八九十百\d]+[、.．]\s*/u, "")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .trim();
}

/** 首句/短评裁剪（模型写超时）。 */
function clip(text: string, max: number): string {
  const t = cleanText(text);
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const cut = Math.max(
    head.lastIndexOf("，"),
    head.lastIndexOf("。"),
    head.lastIndexOf("；"),
    head.lastIndexOf("、"),
  );
  return (cut >= Math.floor(max * 0.5) ? head.slice(0, cut) : head).replace(/[，。；、]+$/u, "");
}

/**
 * 把原文里的景点名替换成可点击链接（只替换第一次出现；名字长的先换，避免
 * 「厦门大学」把「厦门大学(思明校区)」截断）。原文没出现名字时追加到句尾。
 */
function linkifyText(text: string, spots: StructuredSpot[]): string {
  let out = cleanText(text);
  const used = new Set<string>();
  const sorted = [...spots].sort((a, b) => b.name.length - a.name.length);
  for (const s of sorted) {
    if (!s.url || used.has(s.name)) continue;
    const idx = out.indexOf(s.name);
    if (idx >= 0) {
      out = `${out.slice(0, idx)}[${s.name}](${s.url})${out.slice(idx + s.name.length)}`;
      used.add(s.name);
    }
  }
  const appended = sorted.filter((s) => s.url && !used.has(s.name));
  if (appended.length) {
    // 正文里没出现原名（模型写的是简称）时，不能把链接戳在句号后面晾着：
    // 用「，详见X」接在末句里，读起来是补充说明，也保证名字可点。
    const links = appended.map((s) => `[${s.name}](${s.url})`).join("、");
    if (/[。！？]$/u.test(out)) {
      out = `${out.replace(/[。！？]$/u, "")}，详见${links}。`;
    } else {
      out = `${out}，详见${links}。`;
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

const DISCLAIMER_RE = /基于飞猪搜索结果|请理性消费|实际以预订时|价格[^。]*参考|以上[^。]*参考/;
/** 时段前缀：正文自带「上午…」时，前面不再重复一个「**上午**：」。 */
const TIME_LEAD_RE = /^(?:凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|夜间|全天)[：:\s，,、\-—]*/u;

/**
 * 结构化稿渲染（自有稳定版式，与来源版式无关）：
 *   总标题 → 行程安排（Day → 时段 → 明细；每个景点图随条目）→ 必玩景点
 *   （未被日程用到的独立推荐）→ 住宿（纯文本+一句）→ 实用提醒。
 * 交通票务段永远不渲染（数据在候选里，用户要预订时再查）。
 */
const TERMINAL_PUNCT_RE = /[。！？!?…；;：:]$/u;
/** 条目收尾补句号：模型偶尔给出悬空半句（「若选晚班机（17:15）」），
 *  补上句号至少不让正文出现没结束的行；句子内容本身仍由提示词规则约束。 */
function ensureSentenceEnd(text: string): string {
  const t = text.trim();
  if (!t) return t;
  return TERMINAL_PUNCT_RE.test(t) ? t : `${t}。`;
}

export function renderStructuredTravelPlan(
  plan: StructuredTravelPlan,
  images?: Record<string, string>,
  /** 原文链接名（LLM 改写名字导致配图 key 对不上时，用 URL 回查原名） */
  sourceNameByUrl?: Map<string, string>,
): string {
  const out: string[] = [];
  const imgOf = (s: StructuredSpot): string => {
    const direct = s.name && images?.[s.name];
    if (direct) return direct;
    const original = s.url ? sourceNameByUrl?.get(s.url) : "";
    return original ? images?.[original] ?? "" : "";
  };
  const title = plan.title ? cleanHeading(plan.title) : "";
  if (title) {
    out.push(`## ${title}`, "");
  }
  const usedImages = new Set<string>();
  // 同一张图只能出一次：不同名字可能被媒体库别名命中到同一个景区
  // （「环岛路」与「厦门环岛路」、「中山路」与「中山路步行街」），
  // 按名字去重会把同一张照片在同一天里排两遍。
  const usedImageUrls = new Set<string>();
  const daySpotNames = new Set<string>();
  // 正文里只提名字、没有链接的 POI（原文只有加粗名）：图已经取到了，就按名字
  // 在正文里认出来补图——否则用户看到「去圣索菲亚大教堂」却没有配图。
  const imageNames = Object.keys(images ?? {}).sort((a, b) => b.length - a.length);
  if (plan.days.length) {
    out.push("### 行程安排", "");
    for (const day of plan.days) {
      out.push(`#### ${cleanHeading(day.label)}`, "");
      for (const slot of day.slots) {
        const time = cleanHeading(slot.time ?? "");
        slot.items.forEach((item, i) => {
          const spots = item.spots ?? [];
          for (const s of spots) if (isSpotName(s.name)) daySpotNames.add(s.name);
          const text = linkifyText(item.text, spots);
          const body = time && i === 0 ? text.replace(TIME_LEAD_RE, "") : text;
          out.push(`- ${time && i === 0 ? `**${time}**：` : ""}${ensureSentenceEnd(body)}`);
          for (const s of spots) {
            if (!isSpotName(s.name)) continue;
            // 只当路标出现的景点不配图：「夜游沙坡尾…距厦门大学地铁站 0.1 公里」
            // 里的厦大不是当天行程，配图会让用户以为 Day1 去了厦大。
            if (!visitedInText(item.text, s.name)) continue;
            const url = imgOf(s);
            if (!url || usedImages.has(s.name) || usedImageUrls.has(url)) continue;
            usedImages.add(s.name);
            usedImageUrls.add(url);
            out.push(`![${s.name}](${url})`);
          }
          for (const name of imageNames) {
            if (usedImages.has(name) || !isSpotName(name)) continue;
            if (!body.includes(name)) continue;
            // 按名字补图同样要排除「只当路标」的名字（含名字≠去了）
            if (!visitedInText(item.text, name)) continue;
            const url = images?.[name];
            if (!url || usedImageUrls.has(url)) continue;
            usedImages.add(name);
            usedImageUrls.add(url);
            out.push(`![${name}](${url})`);
          }
        });
        out.push("");
      }
    }
  }
  const attractions = plan.attractions.filter(
    (a) => a.name && !daySpotNames.has(a.name) && isSpotName(a.name),
  );
  if (attractions.length) {
    out.push("### 必玩景点", "");
    for (const a of attractions) {
      const spot: StructuredSpot = { name: a.name, ...(a.url ? { url: a.url } : {}) };
      out.push(`#### ${a.url ? `[${a.name}](${a.url})` : a.name}`);
      const summary = a.summary ? clip(a.summary, 40) : "";
      if (summary) out.push(summary);
      const url = imgOf(spot);
      if (url && !usedImages.has(a.name) && !usedImageUrls.has(url)) {
        usedImages.add(a.name);
        usedImageUrls.add(url);
        out.push(`![${a.name}](${url})`);
      }
      out.push("");
    }
  }
  if (plan.lodging.length) {
    out.push("### 住宿推荐", "");
    // 手机上列 8 家酒店只会淹掉行程本身，最多 6 家（原文优先级顺序）
    for (const h of plan.lodging.slice(0, 6)) {
      const note = h.note ? clip(h.note, 28) : "";
      out.push(note ? `- ${h.name}：${note}` : `- ${h.name}`);
    }
    out.push("");
  }
  const tips = plan.tips.filter((t) => t && !DISCLAIMER_RE.test(t)).slice(0, 6);
  if (tips.length) {
    out.push("### 实用提醒", "");
    for (const t of tips) out.push(`- ${clip(t, 120)}`);
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 结构化调用提示词：只归类/改写，所有事实与 URL 必须来自原文。 */
function structurePrompt(): string {
  return [
    "你是旅游行程编辑。输入是飞猪 ai-search 返回的行程 Markdown 原文，请改写成结构化的行程数据。",
    "只输出 JSON，不要解释。Schema：",
    '{"title":"行程标题","days":[{"label":"Day 1｜主题","slots":[{"time":"上午","items":[{"text":"这一时段的安排","spots":[{"name":"景点名","url":"原链接"}]}]}]}],"attractions":[{"name":"独立推荐的景点","url":"原链接","summary":"一句介绍"}],"lodging":[{"name":"酒店名","note":"一句点评"}],"tips":["实用提醒"]}',
    "硬规则：",
    "1) 按原文顺序整理 days；原文的 Day 1/第1天/行程表格 D1 都要成为一天，label 统一成「Day N｜主题」。",
    "2) 每天按时间段分 slots，time 只能是：清晨/上午/中午/下午/傍晚/晚上/夜间/全天。原文写明时段的必须放对应时段；没写的按上下文归入最合理的时段；实在判断不了就不填 time。同一天只有一项安排（或整天都在同一个地方）才用「全天」，否则必须拆成上午/中午/下午/晚上，一天里不要再出现「全天」加其它时段。",
    "3) text 必须是原文这一时段的具体安排：保留时间点、地点、开放/预约/耗时/换乘方式（地铁/公交/步行），删掉营销词、emoji、** 等格式符号；不要概括成一句，不要把不同时段合并，不要编造。",
    "4) 每个景点/街区/夜市/教堂/广场/公园/餐厅/博物馆等 POI 都要收进对应条目的 spots：name 用原文名字；原文有链接的 url 原样复制（包括 router.feizhu.com 长链接），没有链接的只写 name（渲染靠它配图，漏了用户就看不到图）。例如「晚上前往中央大街吃马迭尔冰棍」要写成 spots:[{\"name\":\"中央大街\"}]。text 里不要留 URL。原文里每个不同的链接都必须出现一次，不允许省略。",
    "5) 原文中不属于任何一天、单独推荐的景点放 attractions，summary 不超过 26 字，只写原文有的事实。",
    "6) 交通工具与票务细节一律丢弃：航班号、车次号、航空公司、起降机场/车站名、飞行或车程时长、票价、购票/抢票建议都不要出现在 days/attractions/lodging/tips，也不要写「某地飞某地」「乘飞机/高铁前往」这类交通方式描述。当天抵达只写「抵达{城市}」，返程只写「返回{城市}」或「返程」，可保留时间点与市内换乘方式；跨城转场写「前往{城市}」。",
    "7) 住宿放 lodging，note 不超过 20 字，只写位置/设施/明显短板；不写链接、不配图。",
    "8) tips 只保留预约、闭馆、天气、穿着、船票等实用提醒；删掉「基于飞猪搜索结果/价格参考/请理性消费」这类免责声明。",
    "9) title 去掉「——基于飞猪搜索结果」等署名与序号。",
    "10) 只能使用原文出现过的 URL，禁止编造、拼接或改写；宁可不写某个字段，也不能丢链接或编事实。",
    "11) 每条 text 都要是完整的句子：不要把原文括号里的内容截半（不要出现「（…」没闭合或悬空「）」），也不要以逗号结尾。禁止半截句——像「若选晚班机（17:15）」这种只有条件、没有动作的写法必须补全（写成「若选晚班机（17:15）返程」）或整条删掉。",
    "12) 只允许使用原文出现过的 POI 名（链接名或加粗名），不要自己添加原文没有的地点；不确定就写原文的说法。",
    "13) 不要把「只有营业信息、没有动作」的碎片单列成条目（如「开放，可眺望金门」）；这类信息要并进所属景点的 text 末尾。",
  ].join("\n");
}

/**
 * 一次模型调用：结构化 + 文案精简（替换旧的「只润色」调用，不增加调用次数）。
 * 无模型绑定/超时/非法 JSON/守恒校验不过 → 返回 null。这是唯一成稿路径，
 * 调用方不会回退到第二套渲染（2026-12-19 用户定稿）。
 */
export async function structureAiTravelPlan(
  markdown: string,
  actorId?: string,
  /** 测试/离线脚本注入（生产不传，走账号绑定） */
  llmOverride?: NonNullable<ReturnType<typeof unifiedLlmClient>>,
): Promise<StructuredTravelPlan | null> {
  const raw = (markdown ?? "").trim();
  if (raw.length < 40) return null;
  const resolved = llmOverride ?? unifiedLlmClient(actorId);
  if (!resolved) {
    console.warn("[ai-plan] 结构化模型跳过：当前账号无可用模型绑定");
    return null;
  }
  const { client, config } = resolved;
  const messages = [
    { role: "system" as const, content: structurePrompt() },
    { role: "user" as const, content: raw },
  ];
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 唯一成稿路径：没有可切换的兜底，超时即失败，预算给足（30s）。
  const timeoutMs = 30_000;
  try {
    const specific = chatRequestExtras(config.baseURL, config.model);
    const extras = Object.keys(specific).length ? specific : bypassChatRequestExtras();
    const req = client.chat.completions.create(
      {
        model: config.model,
        temperature: 0.2,
        // 长行程（7 天）的结构化 JSON 会写进 3k+ token；截断 = 这次成稿失败，
        // 不留兜底路径，预算给到 6000。
        max_tokens: 6000,
        response_format: { type: "json_object" },
        messages,
        ...extras,
      } as never,
      { maxRetries: 0, timeout: timeoutMs, signal: controller.signal },
    );
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const resp = await Promise.race([req, timeout]);
    if (!resp) {
      console.warn(`[ai-plan] 结构化模型超时（${timeoutMs / 1000}s），本次不出稿`);
      return null;
    }
    auditChatCompletion({
      stage: "travel_plan",
      messages,
      completion: resp,
      model: config.model,
      actorId,
    });
    const content = (resp as { choices?: Array<{ message?: { content?: string | null } }> })
      .choices?.[0]?.message?.content;
    if (!content) {
      console.warn("[ai-plan] 结构化模型返回空内容，本次不出稿");
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanJsonText(content));
    } catch {
      console.warn("[ai-plan] 结构化模型返回不是合法 JSON，本次不出稿");
      return null;
    }
    const plan = normalizePlan(parsed);
    if (!plan) {
      console.warn("[ai-plan] 结构化模型输出没有可用内容（无 days/attractions/lodging/tips），本次不出稿");
      return null;
    }
    repairUrlsAgainstSource(plan, raw);
    repairMissingSpotUrls(plan, raw);
    redistributeSlotsByTime(plan);
    const verdict = validateStructuredPlan(plan, raw);
    if (!verdict.ok) {
      // 守恒校验不过就是这次成稿不合格：直接失败，不补卡片、不换版式。
      const missing = verdict.missingUrls ?? [];
      console.warn(
        `[ai-plan] 结构化校验不通过（${verdict.reason}），本次不出稿` +
          (missing.length ? `；缺链接：${missing.slice(0, 3).join(" | ")}` : ""),
      );
      return null;
    }
    console.info(
      `[ai-plan] 结构化完成 ${plan.days.length} 天 / ${plan.attractions.length} 个独立景点 / ${plan.lodging.length} 家住宿（model=${config.model}，${Date.now() - startedAt}ms，单次请求）`,
    );
    return plan;
  } catch (err) {
    console.warn(
      "[ai-plan] 结构化模型失败，本次不出稿:",
      err instanceof Error ? err.message : err,
    );
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}