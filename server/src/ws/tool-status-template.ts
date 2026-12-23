/**
 * 工具名 + 入参 → 用户可见的进行时短句（服务端确定性模板）。
 *
 * 为什么不交给模型写：`userStatusLine` 只是工具入参里的**可选**字段，模型给不给
 * 不由我们控制；而「现在在干什么」是**事实**，应当由拿到事实的一侧用模板渲染，
 * 而不是再赌一次模型配合。所以这里只做确定性拼装：命中即返回，没命中返回
 * `null`（让客户端退回自己的工具族映射表，避免两端各写一套通用话术）。
 *
 * 三条硬约束：
 *  - 只读白名单字段，绝不遍历任意字段猜语义；
 *  - 参数值一律去换行、去引号、截断（[MAX_PARAM_CHARS]），不把长文本搬进状态位；
 *  - 参数值里出现内部标识（dotted / snake_case）或 URL 就丢弃该值——
 *    状态位是给人看的一句话，不是工程日志。
 */

import { normalizeImageSearchQuery } from "../services/image-query-normalizer.js";
import { isBingImagePageFallbackOnly } from "../services/search-api-provider.js";

/** 参数值最大展示长度（含省略号前的部分）。 */
const MAX_PARAM_CHARS = 14;

/** 参数字段白名单（按优先级从具体到泛化）。 */
const PARAM_KEYS = {
  query: ["query", "keyword", "keywords", "q", "searchQuery", "search_query"],
  city: ["city", "location", "area", "destinationCity"],
  product: ["productName", "product_name", "product", "item", "goods", "title"],
  title: ["title", "summary", "subject", "name"],
  person: ["contactName", "contact_name", "contact", "recipient", "to", "name"],
  app: ["appName", "app_name", "application", "app"],
  device: ["deviceName", "device_name", "device"],
  file: ["fileName", "file_name", "filename", "file", "path"],
  from: ["from", "origin", "departure", "fromCity"],
  to: ["to", "destination", "target", "toCity"],
} as const;

/** 内部标识：`shopping.order.place` / `desktop_uia_query`。 */
const INTERNAL_IDENTIFIER = /[a-z][a-z0-9]*(?:[._][a-z0-9]+)+/i;

function sanitizeParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // 换行/多空格压成单空格：状态位只有一行。
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  // 引号会把模板的「」包坏，直接剥掉外层引号。
  text = text.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, "").trim();
  if (!text) return null;
  // URL / 内部标识不是人话，宁可不说。
  if (/^https?:\/\//i.test(text)) return null;
  if (INTERNAL_IDENTIFIER.test(text)) return null;
  if (text.length > MAX_PARAM_CHARS) {
    text = `${text.slice(0, MAX_PARAM_CHARS)}…`;
  }
  return text;
}

function pick(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = sanitizeParam(input[key]);
    if (value) return value;
  }
  return null;
}

function hasPrefix(tool: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => tool.startsWith(prefix));
}

/**
 * 渲染工具进行时短句；**没有可用的参数就返回 `null`**。
 *
 * 返回值只用于「补充信息」：客户端仍以工具族映射表兜底，所以这里不必覆盖
 * 所有工具，覆盖「参数里带着用户关心的那个名词」的高价值场景即可。
 */
export function renderToolStatusLine(
  toolName: string,
  input: Record<string, unknown>,
): string | null {
  const tool = (toolName ?? "").trim();
  if (!tool || !input) return null;

  const query = pick(input, PARAM_KEYS.query);
  const city = pick(input, PARAM_KEYS.city);
  const product = pick(input, PARAM_KEYS.product);
  const title = pick(input, PARAM_KEYS.title);
  const person = pick(input, PARAM_KEYS.person);
  const app = pick(input, PARAM_KEYS.app);
  const device = pick(input, PARAM_KEYS.device);
  const file = pick(input, PARAM_KEYS.file);
  const from = pick(input, PARAM_KEYS.from);
  const to = pick(input, PARAM_KEYS.to);

  // ── 天气 / 检索 / 网页 ──
  if (hasPrefix(tool, ["weather"])) {
    return city ? `我看下${city}的天气` : null;
  }
  if (hasPrefix(tool, ["search_images"])) {
    // 与执行侧同源：只有图片搜索实际落到「爬必应图片页」时才显示净化后的词
    // （用户口径：纯人名约束只针对必应这一层）。接入真正的图片搜索 API 后
    // 查询词原样透传，状态位也照原样显示。
    const shown = isBingImagePageFallbackOnly() ? normalizeImageSearchQuery(query ?? "") : query;
    return shown ? `我找找「${shown}」的图` : null;
  }
  if (hasPrefix(tool, ["search_videos"])) {
    return query ? `我找个「${query}」的视频` : null;
  }
  if (
    hasPrefix(tool, [
      "search_web",
      "deep_search",
      "internet.",
      "desktop.web_search",
    ])
  ) {
    return query ? `我在查「${query}」` : null;
  }
  if (
    hasPrefix(tool, [
      "fetch_web",
      "fetch_page",
      "browser.fetch_page",
      "desktop.web_fetch",
      "info.inspect_webpage",
      "shared_browser.read_page",
    ])
  ) {
    // 这族工具的入参只有 URL，能抽出来的唯一「名词」就是域名。
    // 「我在读example.com」既生硬也没信息量——域名不该亮给用户，
    // 直接放弃参数化，让客户端的工具族文案兜底（「我上网读读这篇」）。
    return null;
  }
  if (hasPrefix(tool, ["memory.", "obs_recall"])) {
    return query ? `我翻翻「${query}」相关的` : null;
  }
  if (hasPrefix(tool, ["panel."])) {
    return query ? `我在面板里翻「${query}」` : null;
  }

  // ── 购物 / 消费 ──
  // shopping：购物统一复合入口（2026-12-23）——按 action 区分进行时文案。
  if (tool === "shopping") {
    const act = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
    const goods = query ?? product;
    if (act === "prices" || act === "research") return goods ? `我在比「${goods}」的价` : null;
    if (act === "watch_add" || act === "watch_remove" || act === "watch_list") return goods ? `我在管「${goods}」的降价监控` : null;
    if (act === "order_place" || act === "order_track" || act === "order_cancel") return goods ? `我在处理「${goods}」这一单` : null;
    if (act === "order_search") return goods ? `我在搜「${goods}」` : null;
    if (act === "order_list" || act === "pay_submit" || act === "pay_check") return goods ? `我在翻「${goods}」的订单` : "我在翻订单";
    return null;
  }
  if (hasPrefix(tool, ["shopping.compare"])) {
    return product ? `我在比「${product}」的价` : null;
  }
  if (hasPrefix(tool, ["shopping.order.place", "shopping.order.track"])) {
    return product ? `我在处理「${product}」这一单` : null;
  }
  if (hasPrefix(tool, ["shopping.order"])) {
    return product ? `我在翻「${product}」的订单` : null;
  }
  if (hasPrefix(tool, ["restaurant.book"])) {
    const where = title ?? city;
    return where ? `我在订${where}的位子` : null;
  }
  if (hasPrefix(tool, ["restaurant.search"])) {
    return city ? `我在找${city}的餐厅` : null;
  }

  // ── 出行 ──
  if (hasPrefix(tool, ["ride_hailing.book"])) {
    return to ? `我叫车去${to}` : null;
  }
  if (hasPrefix(tool, ["travel_booking"])) {
    if (from && to) return `我在看${from}到${to}的票`;
    if (to) return `我在看去${to}的票`;
    return null;
  }
  // 出行复合工具 / 专门导航（2026-12-15）：必须按 action 给状态，
  // 不能掉进下面票务分支——此前 travel.navigate 命中 `travel.` 前缀被写成
  // 「我在看从兴义到街心花园的票」，用户只是要导航。
  if (tool === "travel" || tool === "travel.navigate") {
    const bag =
      input.options && typeof input.options === "object" && !Array.isArray(input.options)
        ? ({ ...(input.options as Record<string, unknown>), ...input } as Record<string, unknown>)
        : input;
    const tto = pick(bag, PARAM_KEYS.to) ?? to;
    const tfrom = pick(bag, PARAM_KEYS.from) ?? from;
    const action =
      tool === "travel.navigate"
        ? "navigate"
        : typeof input.action === "string"
          ? input.action.trim().toLowerCase()
          : "";
    if (action === "navigate" || action === "route") {
      if (!tto) return action === "navigate" ? "我在规划导航路线" : null;
      return action === "navigate" ? `我在导航去${tto}` : `我在看从你这到${tto}多远`;
    }
    if (action === "plan") return tto ? `我在规划${tto}的行程` : "我在规划行程";
    if (action === "depart") return tto ? `我在算去${tto}几点出门` : null;
    if (action === "poi") return tto ? `我在找${tto}的景点和酒店` : null;
    if (action === "destination") return tto ? `我在查${tto}的实用信息` : null;
    if (action === "itinerary" || action === "edit" || action === "approve") return "我在整理你的行程";
    if (action === "packing") return tto ? `我在整理去${tto}的行李清单` : "我在整理行李清单";
    if (action === "pickup") return "我在安排接送";
    if (action === "ticket" || action === "tickets") {
      if (tfrom && tto) return `我在看${tfrom}到${tto}的票`;
      if (tto) return `我在看去${tto}的票`;
      return null;
    }
    return null;
  }
  // 旧细分技能名（legacy 工具面）里只有票务族继续用「看票」话术
  if (/^travel\..*(ticket|booking|flight|train|hotel)/.test(tool)) {
    if (from && to) return `我在看${from}到${to}的票`;
    if (to) return `我在看去${to}的票`;
    return null;
  }

  // ── 日程 / 提醒 ──
  if (hasPrefix(tool, ["calendar"])) {
    return title ? `我在排「${title}」` : null;
  }

  // ── 沟通 ──
  if (hasPrefix(tool, ["phone.dial", "phone.call_user"])) {
    return person ? `我打给${person}` : null;
  }

  // ── 桌面 / 设备 / 文件 / 代码 ──
  if (hasPrefix(tool, ["desktop.open", "desktop_open"])) {
    return app ? `我打开${app}` : null;
  }
  if (hasPrefix(tool, ["file.parse", "file.read"])) {
    return file ? `我在读「${file}」` : null;
  }
  if (hasPrefix(tool, ["code.write_file", "code.read_file"])) {
    return file ? `我在改 ${file}` : null;
  }

  return null;
}
