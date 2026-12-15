/**
 * 境外景点配图兜底：cn.bing.com 图片页扒图（2026-12-15 用户定调）。
 *
 * 为什么需要它：阿里云 ECS 到 Wikimedia / Wikipedia **完全不通**（commons、
 * en.wikipedia、api.openai.com、google 四个境外域实测全 FAIL），Wikimedia 整条
 * 链路已下线；飞猪官图又只收录「有商品在售」的景点（凡尔赛宫、巴士底狱 0 收录）。
 * 境外于是没有任何可用图源。用户定调：加必应网页图搜，专门补境外兜底。
 *
 * 定位：**只做兜底，不做主源**。必应结果是全网转载（知乎 / 新浪 / 携程 / 昵图网…），
 * 归属靠标题相关性自证，授权不可控，因此：
 *   1. 只用国内可达的 cn.bing.com（www 版实测不通，不排队等它超时）；
 *   2. 尺寸 + 水印站 + 脏文件名三道过滤（复用 image-url-filters，与既有链路同口径）；
 *   3. 每景点最多 1~2 张，宁缺毋滥。
 *
 * 实测（线上 ECS，2026-12-15）：凡尔赛宫 12 候选、埃菲尔铁塔 35 候选、巴士底狱 0
 * —— 冷门到没有中文图搜结果的景点仍然无图，这是必应链路的固有上限。
 */
import { isCleanImageUrl, isStockWatermarkHost } from './image-url-filters.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Safari/605.1.15';

/** 单端点超时：兜底链路上不值得为一张图等更久 */
const FETCH_TIMEOUT_MS = 8_000;
/** 最小尺寸：排除缩略图/图标（必应在结果 JSON 里直接给 w/h，不用先下载） */
const MIN_WIDTH = 800;
const MIN_HEIGHT = 500;

interface BingItem {
  murl: string;
  title: string;
  width: number;
  height: number;
}

/** 解 HTML 实体（必应把结果 JSON 塞在 m 属性里，引号被转义） */
function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * 解析必应图片页：结果以 `m="{...json...}"` 属性内联，取 murl / t / w / h。
 * 与 services/upstream-search-service 的同名解析同源，这里内联一份是为了避免
 * 旅游链路被那个大模块的依赖图拖住（后者会连带引入搜索端口与媒体转存栈）。
 */
export function parseBingImageHtml(html: string, limit: number): BingItem[] {
  const out: BingItem[] = [];
  const seen = new Set<string>();
  const attrRe = /\bm=(["'])([\s\S]*?)\1/gi;
  let m: RegExpExecArray | null = null;
  while ((m = attrRe.exec(html))) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(decodeEntities(m[2] ?? ''));
    } catch {
      continue;
    }
    const murl = typeof data.murl === 'string' ? data.murl : '';
    if (!/^https?:\/\//i.test(murl)) continue;
    const key = murl.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      murl,
      title: typeof data.t === 'string' ? data.t : '',
      width: Number(data.w) || 0,
      height: Number(data.h) || 0,
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function fetchHtml(url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

/**
 * 历史画作 / 史料图黑名单（2026-12-15 用户定调加入）。
 *
 * 背景：地名对应的实体已经不存在时，必应按名字召回的是**历史画作**而不是现状照片
 * ——实测「巴士底狱」返回的是「攻占巴士底狱」油画/版画，放在旅游行程里是错图。
 * 只收「明确不是照片」的词；`百科/图册` 这类容器名不收（凡尔赛宫_百度百科里
 * 也常是正常实拍照）。
 */
const HISTORICAL_ART_RE =
  /(攻占|油画|国画|版画|素描|水彩|水墨|手绘|插画|漫画|绘本|绘画作品|美术作品|历史画|画园|美术馆|藏品|展品|图册|史料|老照片|旧照|纪念邮票|邮票|明信片)/;

/**
 * 旅游平台图床优先（2026-12-15）。
 *
 * 必应同一关键词下的候选质量差异极大：携程/去哪儿这类 OTA 图床放的是**该景点的
 * 实拍/景区供图**，而百科图册、艺术站、内容农场放的是转载图和画作。命中集合里
 * 只要有一张来自 OTA 图床，就优先用它——这是零成本的质量提升。
 */
const OTA_HOST_RE = /(c-ctrip\.com|ctrip\.com|qunar\.com|qunarzz\.com|mafengwo\.net|mafengwo\.com|tuniu\.com|ly\.com|trip\.com|youimg\d*\.)/i;

/**
 * OTA 缩略图 URL 还原成原图（2026-12-15 实测）。
 *
 * 去哪儿图床的缩略图带 `_r_宽x高x质量_哈希` 后缀（如 `_r_640x480x70_95c8`）：
 *   带后缀 → 实测 403（防盗链）/ 640×480
 *   去掉后缀 → 200，**2048×1536 / 451KB 原图**
 * 必应召回里这类缩略图很常见，而它的 w/h 字段经常是 0，尺寸闸拦不住；
 * 在 URL 层还原最省事，下不到时 localize 会保留原 URL，不会把图丢掉。
 */
export function upgradeOtaThumbUrl(url: string): string {
  // 实测后缀带扩展名：`...7502fcb.jpg_r_640x480x70_95c8499d.jpg`
  return url.replace(/_r_\d+x\d+x\d+_[0-9a-f]+(\.(?:jpe?g|png|webp))?(?=$|[?#])/i, '');
}

const NORM_RE = /[\s·•・()（）\-—_'"「」『』【】,，。.、!！?？:：;；|\/]/g;

/**
 * 标题是否提到这个地点（必应采用**包含**判定，不能用打分）。
 *
 * 为什么不用 placeNameMatchScore：那个函数按长度比重合度算分，专门给「同一实体
 * 的不同写法」用（故宫 / 故宫博物院）。必应标题是整句描述（「法国凡尔赛宫【9】
 * 外景、正门、大理石庭院…」），长度比一摊薄就是 0 分——实测 35 条候选全部
 * 0.00，全被误杀。这里要的只是「标题里出现了这个地名」这一件事。
 */
export function titleMentionsPlace(name: string, title: string): boolean {
  const n = (name ?? '').replace(NORM_RE, '').toLowerCase();
  const t = (title ?? '').replace(NORM_RE, '').toLowerCase();
  if (!n || !t) return false;
  return t.includes(n) || n.includes(t);
}

/**
 * 候选过滤（导出给回归测试直接用）：
 * 尺寸（必应部分端点不给 w/h，给了才判）→ 水印站/脏文件名 → 标题是否提到该地点。
 * 标题是唯一能自证归属的信号；没有标题时不拦，尺寸与域名闸仍然生效。
 */
export function pickBingImages(name: string, items: BingItem[], limit: number): string[] {
  const picked: string[] = [];
  // OTA 图床优先，其余保持原顺序（稳定排序）
  const ordered = [
    ...items.filter((it) => OTA_HOST_RE.test(it.murl)),
    ...items.filter((it) => !OTA_HOST_RE.test(it.murl)),
  ];
  for (const it of ordered) {
    const url = upgradeOtaThumbUrl(it.murl);
    if (isStockWatermarkHost(url) || !isCleanImageUrl(url)) continue;
    if (it.width > 0 && it.height > 0 && (it.width < MIN_WIDTH || it.height < MIN_HEIGHT)) continue;
    if (it.title && !titleMentionsPlace(name, it.title)) continue;
    if (it.title && HISTORICAL_ART_RE.test(it.title)) continue;
    if (picked.includes(url)) continue;
    picked.push(url);
    if (picked.length >= limit) break;
  }
  return picked;
}

/**
 * 按景点名 + 目的地扒必应图片。
 *
 * 先只用景点名（中文专名在中文图搜里命中率最高，加修饰词反而掉召回——
 * 2026-11-09 修饰词矩阵实测 17/17 全灭）；一个都没捞到时再用「目的地 + 景点名」。
 */
export async function fetchBingAttractionImages(
  name: string,
  destination?: string,
  limit = 2,
): Promise<string[]> {
  const clean = (name ?? '').trim();
  if (!clean || clean.length > 40) return [];
  const dest = (destination ?? '').trim();
  // 两路 query 一起发（2026-12-15 用户定调：能并行的并行，别一路一路等）。
  // 原来先打「景点名」、空了再打「目的地+景点名」，最坏叠两轮 ≈ 3s；现在一次
  // 扇出 4 个请求（2 个 query × 搜索页/异步接口），墙钟 ≈ 单请求，结果按
  // 「景点名优先」的顺序合并。
  const queries = [clean];
  if (dest && dest !== clean && !clean.includes(dest)) queries.push(`${dest} ${clean}`);
  const settled = await Promise.all(
    queries.flatMap((q) => {
      const enc = encodeURIComponent(q);
      return [
        fetchHtml(`https://cn.bing.com/images/search?q=${enc}&form=HDRSC2`),
        fetchHtml(
          `https://cn.bing.com/images/async?q=${enc}&first=0&count=35&relp=35&lostate=r&mmasync=1`,
        ),
      ];
    }),
  );
  const items: BingItem[] = [];
  for (const html of settled) {
    if (html) items.push(...parseBingImageHtml(html, 35));
  }
  return pickBingImages(clean, items, limit);
}
