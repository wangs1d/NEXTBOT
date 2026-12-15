/**
 * 地名归一与匹配（2026-12-14）
 *
 * 背景：旅游链路的 POI 名字来自多个源，同一地点叫法不同——
 *   - 高德 POI：全名（「厦门市园林植物园」「故宫博物院」「西大洋水库风景区」）
 *   - 飞猪 ai-search 成稿：简称（「植物园」「故宫」「西大洋水库」）
 *   - 媒体库 poiKey：写入时的那个叫法
 * 精确 key 命中率因此极低（线上实测 431 个 POI 只有 52 个有图，12%）。
 *
 * 本模块只做「确定性、保守」的对齐：名称变体生成 + 包含度评分。
 * 原则：**宁可不匹配，也不跨 POI 串图**（串图比没图更糟——2026-12-09
 * 「国家博物馆」在北京和马尔代夫共用一条媒体记录的事故定调）。
 *
 * 同时收敛「脏目的地」清洗：用户原句切片会产出「用户从贵州兴」这类假城市名，
 * 共用 POI 库会把它们永久留在库里污染统计口径（线上已有一条）。
 */

/** 名称归一：去空白 + 常见标点，转小写（与媒体库 poiKey 同口径，改动须同步） */
export function normPlaceName(name: string): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/[\s·•・()（）\-—_'"「」『』【】,，。.、!！?？:：;；]/g, '')
    .trim();
}

/** 目的地归一：忽略大小写/括号注记/空白，剥尾部行政区划后缀（「杭州市」≈「杭州」） */
export function normDestinationKey(destination: string | undefined): string {
  return (destination ?? '')
    .trim()
    .toLowerCase()
    .replace(/[（(].*?[)）]/g, '')
    .replace(/\s+/g, '')
    .replace(/(特别行政区|自治州|地区|市|县|盟)$/, '');
}

/**
 * 装饰性后缀：景点/场馆名后面常挂的行政或业态修饰词。
 * 只收「剥掉之后仍是同一地点」的词——剥完不足 2 字就放弃。
 *
 * 馆类（博物院/博物馆/纪念馆）是刻意收进来的：「故宫博物院」↔「故宫」、
 * 「南京博物院」↔「南京博物院」是成稿里最常见的长短名差异。风险是
 * 「陕西历史博物馆」→「陕西历史」这种截断式变体会命中库里真叫「陕西历史」
 * 的条目——现实中不存在这种 POI，误配面远小于收益。
 */
const DECOR_SUFFIXES = [
  '风景名胜区',
  '旅游度假区',
  '国家森林公园',
  '森林公园',
  '湿地公园',
  '主题公园',
  '海洋公园',
  '博物院',
  '博物馆',
  '纪念馆',
  '游乐园',
  '风景区',
  '旅游区',
  '度假区',
  '景区',
  '古镇',
  '老街',
  '广场',
  '公园',
] as const;

/** 括号注记（「定窑考古遗址公园(装修中)」→「定窑考古遗址公园」） */
const TRAILING_PAREN_RE = /[（(][^（()）]*[)）]\s*$/;

/**
 * 生成名称变体（保序，精确名永远在第一位）。
 * @param name 原始名称
 * @param destination 目的地（给了就剥掉名称里的目的地前缀，如「厦门市园林植物园」→「园林植物园」）
 */
export function placeNameVariants(name: string, destination?: string): string[] {
  const base = normPlaceName(name);
  if (!base) return [];
  const out: string[] = [];
  const push = (v: string): void => {
    const n = normPlaceName(v);
    if (n.length >= 2 && !out.includes(n)) out.push(n);
  };
  push(base);

  const seeds: string[] = [base];
  const destKey = normDestinationKey(destination);
  if (destKey && base.startsWith(destKey)) {
    // 目的地前缀 + 可选行政区划后缀（「厦门市…」/「杭州市…」）
    const rest = base
      .slice(destKey.length)
      .replace(/^(特别行政区|自治州|地区|市|县|盟|区)/, '');
    if (rest.length >= 2) {
      push(rest);
      seeds.push(rest);
    }
  }

  // 去括号注记要在归一化**之前**做：归一化本身会把括号当标点删掉，
  // 删完「定窑考古遗址公园(装修中)」就变成「定窑考古遗址公园装修中」，
  // 括号边界没了就再也剥不掉注记。
  const noParenRaw = (name ?? '').replace(TRAILING_PAREN_RE, '');
  const noParen = normPlaceName(noParenRaw);
  if (noParen && noParen !== base) {
    push(noParen);
    seeds.push(noParen);
  }

  // 剥装饰后缀（最多两轮，互不叠加的变体都收）
  for (const seed of [...seeds]) {
    let cur = seed;
    for (let round = 0; round < 2; round++) {
      const hit = DECOR_SUFFIXES.find((s) => cur.endsWith(s) && cur.length - s.length >= 2);
      if (!hit) break;
      cur = cur.slice(0, -hit.length);
      push(cur);
      seeds.push(cur);
    }
  }
  return out;
}

/**
 * 两个归一化名称的匹配分（0~1）。
 * 相等 = 1；一方包含另一方时按长度比给分，长度比 < 0.5 视为不同实体
 * （「鼓浪屿」vs「鼓浪屿耶稣君王堂」= 0.33 → 拒绝）。
 */
export function placeNameScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2) return 0;
  if (!long.includes(short)) return 0;
  const ratio = short.length / long.length;
  return ratio >= 0.5 ? ratio * 0.95 : 0;
}

/** 变体交叉打分取最高（「故宫博物院」的变体「故宫」能精确命中「故宫」） */
export function placeNameMatchScore(
  a: string,
  b: string,
  destA?: string,
  destB?: string,
): number {
  const va = placeNameVariants(a, destA);
  const vb = placeNameVariants(b, destB);
  let best = 0;
  for (const x of va) {
    for (const y of vb) {
      const s = placeNameScore(x, y);
      if (s > best) best = s;
      if (best === 1) return 1;
    }
  }
  return best;
}

// ======================== 脏目的地清洗 ========================

/** 用户原句里的人称/请求词，绝不会是地名开头 */
const LEADING_NOISE_RE = /^(?:用户|我们|我想|我要|我要去|帮我|请问|麻烦|你好|大家好|有人|对方|这个人)+/;

/** 出现这些语素说明抓到的是原句片段而不是地名 */
const NON_PLACE_RE = /(用户|我们|我想|帮我|请问|出发|怎么|如何|几天|多少钱|预算|安排)/;

/**
 * 清洗目的地候选；明显不是地名时返回 null（调用方按「无目的地」处理）。
 * 只做便宜的确定性判断，不做地理编码（那是网络调用，不放在纯函数里）。
 */
export function sanitizeDestination(raw: string | undefined): string | null {
  let s = (raw ?? '').trim().replace(/\s+/g, '');
  if (!s) return null;
  s = s.replace(LEADING_NOISE_RE, '');
  // 「从贵州兴义」→「贵州兴义」；「从江」「自贡」这类真地名长度 2 不剥
  if (/^[从去来到往飞]/.test(s) && s.length > 2) s = s.slice(1);
  if (s.length < 2 || s.length > 12) return null;
  if (NON_PLACE_RE.test(s)) return null;
  if (s === '未指定') return null;
  return s;
}
