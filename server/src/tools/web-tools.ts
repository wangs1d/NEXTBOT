import type { InfoHubService } from "../services/info-hub-service.js";
import type { UpstreamSearchService } from "../services/upstream-search-service.js";
import type { VideoGrabService } from "../services/video-grab-service.js";
import type { ToolRegistry } from "./tool-registry.js";
import { enrichVideosWithPlayable } from "./video-tools.js";
import { resolveActorId } from "../agent/actor-id.js";
import { mediaTurnFromContext } from "../services/library-meta.js";
import { fetchHotRankings, type HotRankSource } from "../services/hot-rankings.js";
import { registerReceiptShaper } from "./receipt-shaping.js";

function toBoundedLimit(input: unknown, fallback: number): number {
  const limit = Number(input ?? fallback);
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(25, Math.floor(limit)));
}

/**
 * 从用户原话解析图片张数（2026-11-22，与天气/日历/行情同构的 query 驱动）：
 * 权威意图源 = context.userText——用户明确说了「来 6 张 / 三张照片」时服务端
 * 直接按原话定张数，模型漏转填 limit 也不再丢；没说张数（泛问「找些照片」）
 * 返回 null，调用方固定 4 张。
 * 只匹配「N 张」量词形态，避免「对比4家酒店」「他今年8岁」误伤；张数不设
 * 硬上限（2026-12-05 用户口径：除默认 4 张外，其他张数完全由 query 动态决定）。
 * 纯函数、不读时钟。
 */
const CN_DIGIT: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function parseImageCountIntent(userText: string | undefined | null): number | null {
  const t = (userText ?? "").replace(/\s+/g, "");
  if (!t) return null;
  const m = t.match(/(\d{1,3}|[一二两三四五六七八九十])张/);
  if (!m) return null;
  const raw = m[1];
  const n = /^\d+$/.test(raw) ? Number(raw) : (CN_DIGIT[raw] ?? NaN);
  if (!Number.isFinite(n)) return null;
  if (n < 1) return null;
  return Math.floor(n);
}

/**
 * 热点榜单的 query 驱动裁剪意图（2026-12-07，与天气 parseWeatherQueryScope /
 * 行情 parseQuoteQueryScope 同构）：问什么条数就回什么条数。
 *
 * 背景：回执恒为全榜 20 条，schema 只能软约束「讲之前挑重点」——用户问
 * 「微博热搜第一」模型仍可能倒出一串榜单。根治同先例：用户原话是权威意图源，
 * 服务端解析问到的条数/平台，回执只放问到的。
 *
 * - topN：「第一/榜首/冠军」→1、「前三/前五/前十/前N」→N；null=没点名条数。
 * - platform：原话点名平台（微博/百度/知乎/B站）→ 权威覆盖模型参数。
 * 两者都解析不出 → null，走原全量回执（泛问「热搜都有啥」不裁）。
 * 纯函数、不读时钟。
 */
export interface HotListQueryScope {
  topN: number | null;
  platform: HotRankSource | null;
}

export function parseHotListQueryScope(userText: string | undefined | null): HotListQueryScope | null {
  const t = (userText ?? "").replace(/\s+/g, "").toLowerCase();
  if (!t) return null;
  let topN: number | null = null;
  if (/第一|第一名|榜首|冠军|头条/.test(t)) topN = 1;
  else if (/前三|前3|top3/.test(t)) topN = 3;
  else if (/前五|前5|top5/.test(t)) topN = 5;
  else if (/前十|前10|top10/.test(t)) topN = 10;
  else {
    const m = t.match(/前(\d{1,2})|第(\d{1,2})名/);
    if (m) topN = Math.max(1, Math.min(60, Number(m[1] ?? m[2])));
  }
  let platform: HotRankSource | null = null;
  if (/微博/.test(t)) platform = "weibo";
  else if (/百度/.test(t)) platform = "baidu";
  else if (/知乎/.test(t)) platform = "zhihu";
  else if (/b站|哔哩|bilibili/.test(t)) platform = "bilibili";
  if (topN == null && platform == null) return null;
  return { topN, platform };
}

/** 按榜单条数意图裁剪条目（每平台各自保留 rank<=topN）。null 或未点名条数时原样返回。 */
export function trimHotItemsByScope<T extends { rank: number }>(
  items: T[],
  scope: HotListQueryScope | null,
): T[] {
  const topN = scope?.topN;
  if (!topN || topN < 1) return items;
  return items.filter((i) => i.rank <= topN);
}

/**
 * 热榜回执条数裁剪（统一层 shaper，2026-12-07）：问「第一/前N」只留前 N 条。
 * 平台已在 handler 取数阶段收窄；未点名条数时原样返回（只裁平台不改条数）。
 */
function shapeHotReceipt(
  result: Record<string, unknown>,
  scope: HotListQueryScope,
  _userText: string | undefined | null,
): Record<string, unknown> {
  const rawItems = Array.isArray(result.items) ? (result.items as Array<{ rank: number }>) : [];
  const items = trimHotItemsByScope(rawItems, scope);
  if (scope.topN) {
    console.log(`[hot_rankings] query 裁剪 topN=${scope.topN} → ${items.length} 条`);
  }
  return {
    ...result,
    items,
    ...(scope.topN ? { queryScope: `top${scope.topN}` } : {}),
  };
}

/** 截断正文，控制返回 token 量。 */
function trimContent(text: string, maxChars: number): string {
  const t = text.trim();
  if (t.length <= maxChars) return t;
  return t.slice(0, maxChars) + "\n…[正文过长已截断]";
}

/**
 * search_images 同轮单次搜索闸的备忘表：键 = `actorId:chatUserMessageId`，
 * 值 = 首次执行的 Promise。同轮第二次调用直接复用，不重复搜索/下载/落库。
 * 空结果或失败时摘除（允许换词重试）；超容量整体清空（轮次生命周期短，够用）。
 */
const imageSearchTurnMemo = new Map<string, Promise<Record<string, unknown>>>();

/** 测试隔离用：清空同轮单次搜索闸的备忘表（模块级状态，跨用例会残留）。 */
export function resetImageSearchTurnMemoForTest(): void {
  imageSearchTurnMemo.clear();
}

export function registerWebTools(
  toolRegistry: ToolRegistry,
  infoHubService: InfoHubService,
  upstreamSearchService: UpstreamSearchService,
  videoGrabService?: VideoGrabService,
): void {
  // query 驱动回执整形统一层（2026-12-07）：榜单条数按原话裁剪（平台覆盖影响
  // 取数参数，留在 hot_rankings handler 内）。
  registerReceiptShaper("hot_rankings", {
    parseScope: parseHotListQueryScope,
    shape: shapeHotReceipt,
  });
  toolRegistry.register("search_web", async (input) => {
    const query = String(input.query ?? "").trim();
    const limit = toBoundedLimit(input.limit, 12);
    if (!query) return { provider: "none", items: [], notes: ["query 不能为空"] };
    return upstreamSearchService.searchWeb(query, limit);
  });

  toolRegistry.register("search_images", async (input, context) => {
    // 查询词原样透传：纯人名约束只针对「爬必应图片页」这一层（2026-11-09 用户
    // 口径），净化做在 upstream-search-service 的必应分支里——接入真正的图片
    // 搜索 API 后查询词应保持完整，不在工具层裁剪。
    const query = String(input.query ?? "").trim();
    // 张数只由「用户原话」决定（2026-11-22，query 驱动同构）：原话明确说了
    // 「来6张/三张照片」时服务端按原话动态定张数（不设 8 张硬上限）；原话没说
    // 张数时**固定 4 张**，不采纳模型转填的 limit（2026-12-05 真机：模型习惯性
    // 传 8/12，服务端放行后用户实际收到 8 张，与「默认 4」口径相悖）。
    // 一轮最多调用一次本工具（见下方同轮单次搜索闸）；需要多角度/多主题
    // 出图时用 search_images_batch（一次调用内部自行拆维度）。
    const fromText = parseImageCountIntent(context.userText);
    const limit = fromText ?? 4;
    if (!query) return { provider: "none", mediaType: "image", items: [], notes: ["query 不能为空"] };

    // 同轮单次搜索闸（2026-11-12 用户口径「一轮就搜索一次」）：同轮内第二次
    // search_images 直接复用首次执行结果，不重复下载、不重复落库——此前模型
    // 按「拆成多次并行调用」的旧引导对同一人名扇出多个 query，一次落库 8 张、
    // 前端渲染层裁到 4 张，造成渲染/资料库数量错位。键 = actor + 本轮用户消息
    // id（主对话路径必有）；无消息 id 的主动任务/后台路径不设闸（渲染侧
    // splitMediaCardsByTopic 对账兜底仍然生效）。空结果/失败时摘除备忘，
    // 允许模型按降级策略换词重试一次。
    const actorId = resolveActorId(context);
    const turnMessageId = context.chatUserMessageId?.trim() ?? "";
    const memoKey = turnMessageId ? `${actorId}:${turnMessageId}` : "";
    if (memoKey && imageSearchTurnMemo.has(memoKey)) {
      console.log(`[search_images] 同轮单次闸命中，复用首次结果 actor=${actorId} turn=${turnMessageId}`);
      return imageSearchTurnMemo.get(memoKey)!;
    }
    const exec = upstreamSearchService.searchImages(
      query,
      limit,
      actorId,
      context.sessionId,
      mediaTurnFromContext(context),
    );
    // 张数来源观测（query 驱动排查口径，与天气 rangeFromUserText 同构）：
    const countSource = fromText != null ? "user-text" : "default-4";
    if (memoKey) {
      if (imageSearchTurnMemo.size > 256) imageSearchTurnMemo.clear();
      imageSearchTurnMemo.set(memoKey, exec);
      void exec
        .then((result) => {
          const items = Array.isArray(result.items) ? result.items.length : 0;
          if (items === 0 && imageSearchTurnMemo.get(memoKey) === exec) {
            imageSearchTurnMemo.delete(memoKey);
          }
        })
        .catch(() => {
          if (imageSearchTurnMemo.get(memoKey) === exec) imageSearchTurnMemo.delete(memoKey);
        });
    }
    console.log(`[search_images] 张数=${limit} 来源=${countSource} query=${query.slice(0, 40)}`);
    return exec.then((result) =>
      fromText != null
        ? { ...result, requestedCount: fromText, countFromUserText: true }
        : result,
    );
  });

  /**
   * 对比式批量图片搜索：一次调用按「多个对比维度 + 每维度两侧」并行出图。
   *
   * 适用：用户要「A 和 B 对比」且希望**多方面对比**（水屋/沙屋/餐厅/泳池/潜水…），
   * 或要「每个维度两侧都要图」。本工具在**代码层**自动把用户意图拆成多组 query：
   *   - 多维度：自动拆多个维度（水屋/沙屋/餐厅…），并注入 prompt 引导 LLM 明确维度清单
   *   - 每维度两侧：维度 query 内含 `A vs B`/`A对比B` 时自动拆成两侧并行搜索
   * 返回分组结构 mediaGroups：每个 group 含维度标题 + 该维度下两侧（sideA/sideB）的图片列表。
   *
   * 不匹配任何对比/多面意图时退化为普通 search_images（items 为平铺结果）。
   */
  toolRegistry.register("search_images_batch", async (input, context) => {
    const query = String(input.query ?? "").trim();
    const actorId = resolveActorId(context);
    if (!query) {
      return { provider: "none", mediaType: "image", items: [], mediaGroups: [], notes: ["query 不能为空"] };
    }
    const limitPerGroup = Math.max(1, Math.min(4, Math.floor(Number(input.limit_per_group ?? 3)) || 3));
    // 多维对比维度列表（如 ["持久度","价格","色号"]）；缺省时由服务端按 LCS/对比词推断
    const dimensions = (Array.isArray(input.dimensions) ? input.dimensions : [])
      .map((d: unknown) => String(d).trim())
      .filter((d: string) => d.length > 0);
    return upstreamSearchService.searchImagesBatch(
      query,
      dimensions.length > 0 ? dimensions : undefined,
      limitPerGroup,
      actorId,
      context.sessionId,
      mediaTurnFromContext(context),
    );
  });

  toolRegistry.register("search_videos", async (input) => {
    const query = String(input.query ?? "").trim();
    const limit = toBoundedLimit(input.limit, 8);
    if (!query) return { provider: "none", mediaType: "video", items: [], notes: ["query 不能为空"] };
    const search = await upstreamSearchService.searchVideos(query, limit);
    // 装配了视频抓取服务时对候选做可播流解析（与 video.find 同链路）——模型无论选
    // 哪个视频工具，带 videoUrl 的条目都能被确定性附成内联播放卡（2026-10-02 根修：
    // 模型习惯性选 search_videos 导致「看视频」只出链接列表）。
    if (!videoGrabService) return search;
    const { items, playable } = await enrichVideosWithPlayable(search, videoGrabService, 3);
    return {
      ...search,
      items,
      notes: [
        ...search.notes,
        ...(playable.length > 0
          ? ["items 中带 videoUrl 的条目可内联播放（前端会自动渲染播放卡）"]
          : []),
      ],
    };
  });

  toolRegistry.register("fetch_web", async (input) => {
    const url = String(input.url ?? "").trim();
    if (!url) return { title: "", content: "", summary: "url 不能为空" };
    const includeLinks = input.include_links === true;
    const result = await infoHubService.readWebpage(url);
    // 空正文兜底：readWebpage 在反爬/需登录页面会返回空壳 {title:"Untitled",content:"",summary:""}，
    // 原样返回会被压缩成空 JSON 泄漏给用户。这里补一句语义化说明，让 LLM 能如实向用户交代。
    const enriched = result.content?.trim()
      ? result
      : {
          ...result,
          summary:
            result.summary?.trim() || "页面内容为空或无法读取（可能被反爬拦截或需登录），未能获取到正文。",
        };
    // 如果需要链接，额外调用 inspectWebpage 补充
    if (includeLinks) {
      const inspect = await infoHubService.inspectWebpage(url);
      return { ...enriched, links: inspect.links, sameHostLinks: inspect.sameHostLinks };
    }
    return enriched;
  });

  /**
   * 深度搜索：一次调用完成「搜索 + 抓取 Top 网页正文」。
   * 先按 query 搜索，再并行读取前 fetch_pages 条结果的完整正文（去噪后纯文本），
   * 一条结果同时带 snippet 与 content。避免 Agent 先 search_web 拿到链接、
   * 再逐个 fetch_web 的来回跳跃，贴近扣子的「搜索含正文」体验。
   */
  toolRegistry.register("deep_search", async (input) => {
    const query = String(input.query ?? "").trim();
    if (!query) return { results: [], notes: ["query 不能为空"] };
    const searchLimit = toBoundedLimit(input.limit, 8);
    const maxPages = Math.max(1, Math.min(10, Math.floor(Number(input.fetch_pages ?? 3)) || 3));
    const contentLimit = Math.max(800, Math.min(6000, Math.floor(Number(input.content_limit ?? 2200)) || 2200));

    const res = await upstreamSearchService.searchWeb(query, searchLimit);

    const toRead = res.items.filter((item) => item.url && /^https?:\/\//i.test(item.url)).slice(0, maxPages);
    if (toRead.length === 0) {
      return { query, provider: res.provider, results: res.items, notes: ["未找到可深读的有效链接，只有摘要"] };
    }

    const readResults = await Promise.allSettled(toRead.map((item) => infoHubService.readWebpage(item.url!)));

    const results: Array<{
      title: string;
      url: string;
      source?: string;
      snippet: string;
      content: string;
      summary: string;
    }> = [];
    for (let i = 0; i < toRead.length; i++) {
      const item = toRead[i];
      const entry = readResults[i];
      const page = entry.status === "fulfilled" ? entry.value : null;
      results.push({
        title: page?.title || item.title,
        url: item.url!,
        source: item.source,
        snippet: item.snippet || "",
        content: page ? trimContent(page.content, contentLimit) : "",
        summary: page?.summary || "",
      });
    }

    // 未被深读的剩余条目标记只有 snippet
    for (const item of res.items.slice(maxPages)) {
      if (!item.url) continue;
      results.push({
        title: item.title,
        url: item.url,
        source: item.source,
        snippet: item.snippet || "",
        content: "",
        summary: "",
      });
    }

    return { query, provider: res.provider, results };
  });

  /**
   * 实时热点榜单：聚合微博/百度/知乎/B站 当前热门话题。
   * 平台权威覆盖（2026-12-07）：原话点名平台 → 覆盖模型参数，影响取数参数，
   * 留在 handler；条数裁剪收口到统一层 receipt-shaping（见 shapeHotReceipt）。
   */
  toolRegistry.register("hot_rankings", async (input, context) => {
    const scope = parseHotListQueryScope(context?.userText);
    const rawPlatforms = Array.isArray(input.platforms)
      ? input.platforms.map((p) => String(p).trim().toLowerCase()).filter(Boolean)
      : [];
    const allowed = new Set<HotRankSource>(["weibo", "baidu", "zhihu", "bilibili"]);
    // 原话点名的平台权威覆盖模型参数（模型漏传/传错都不再偏航）。
    const platforms = (scope?.platform ? [scope.platform] : rawPlatforms.filter((p) => allowed.has(p as HotRankSource))) as HotRankSource[];
    const limit = Math.max(1, Math.min(60, Math.floor(Number(input.limit ?? 20)) || 20));
    // 点名条数时保证抓够：每平台至少抓 topN 条再由统一层裁。
    const fetchLimit = scope?.topN ? Math.max(limit, scope.topN) : limit;
    const result = await fetchHotRankings(fetchLimit, platforms);
    return {
      items: result.items,
      fetchedSources: result.fetchedSources,
      notes: result.notes,
    };
  });

  toolRegistry.register("info.inspect_webpage", async (input) => {
    const url = String(input.url ?? "").trim();
    if (!url) return { title: "", summary: "url 不能为空", contentPreview: "", links: [], sameHostLinks: [] };
    return infoHubService.inspectWebpage(url);
  });

  toolRegistry.register("info.navigate_site", async (input) => {
    const startUrl = String(input.startUrl ?? "").trim();
    if (!startUrl) return { ok: false, error: "startUrl 不能为空" };
    const goalKeywords = Array.isArray(input.goalKeywords)
      ? input.goalKeywords.map((k) => String(k).trim()).filter(Boolean)
      : undefined;
    const maxDepth = Number(input.maxDepth);
    const maxPages = Number(input.maxPages);
    const sameHostOnly = input.sameHostOnly !== false;
    return infoHubService.navigateSite({
      startUrl,
      goalKeywords,
      maxDepth: Number.isFinite(maxDepth) ? maxDepth : undefined,
      maxPages: Number.isFinite(maxPages) ? maxPages : undefined,
      sameHostOnly,
    });
  });
}
