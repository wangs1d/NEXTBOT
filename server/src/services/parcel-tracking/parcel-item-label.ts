/**
 * 运单「商品/备注名」提取（2026-12-31）。
 *
 * 卡片上要回答「这买的是什么」。现实是没有电商订单 API，能用的原料只有
 * 与该单号关联的短信/通知/台账文本。规则定得很保守——**宁可不显示，也不能
 * 拿「您的包裹已到菜鸟驿站」这类模板话术冒充商品名**（与免 key 查询通道
 * 「不编造」同一原则）：
 *
 *   1. 只认明确的商品字样：
 *      《xxx》 / 「商品：xxx」 / 「商品名：xxx」 / 「您购买的xxx」 / 「宝贝：xxx」
 *   2. 提取结果再过一遍清洗：去引号边界外内容、压缩空白、限长。
 *   3. 一个都没有 → null（卡片上就不显示这个小组件）。
 */

/** 单个商品名片段的形状 */
export type ParcelItemLabelHit = { label: string; matched: string };

/** 保守提取正则：只认明确的商品指称（捕获类里排除冒号，避免「商品：笔」把冒号吃进去） */
const ITEM_PATTERNS: RegExp[] = [
  /《(.{1,30}?)》/,
  /商品[名为：:\s]*([^\s，。；;,、！!：:]{2,30})/,
  /购买的商品[:：]\s*([^\s，。；;,、！!：:]{2,30})/,
  /您购买的([^\s，。；;,、！!：:]{2,30})/,
  /宝贝[:：]\s*([^\s，。；;,、！!：:]{2,30})/,
];

/** 截断点：捕获段里一出现这些（模板词的开头/分隔符）就截断——「颈椎按摩仪已由顺丰揽收」→「颈椎按摩仪」 */
const STOP_RE = /已|由|请|凭|点击|查看|，|。|；|;|,|、|！|!|\s/;

/** 提取出来还要像「东西的名字」：清洗后仍含这些模板词就整体放弃 */
const BOILERPLATE_RE = /(快递|包裹|运单|取件码|驿站|快递柜|丰巢|菜鸟|签收|派送|揽收|发货|发出|领取|手机号|验证码|链接|http)/i;

/** 清洗一个提取片段：截断模板词、去尾部标点、压缩空白、限长 */
function cleanLabel(raw: string): string | null {
  let s = String(raw ?? "").replace(/\s+/g, " ").trim();
  // 在第一个截断点截断（无则原样）
  const stop = s.match(STOP_RE);
  if (stop && stop.index != null) s = s.slice(0, stop.index);
  s = s
    .replace(/[，。；;、！!：:]+$/g, "")
    .trim()
    .slice(0, 30)
    .trim();
  if (s.length < 2) return null;
  // 纯数字/字母串大概率是订单号而非商品名
  if (!/\p{Script=Han}/u.test(s)) return null;
  if (BOILERPLATE_RE.test(s)) return null;
  return s;
}

/** 从一段文本里提取商品名（拿不到返回 null） */
export function extractItemLabelFromText(text: string): ParcelItemLabelHit | null {
  const t = String(text ?? "").replace(/\s+/g, " ");
  if (!t) return null;
  for (const re of ITEM_PATTERNS) {
    const m = t.match(re);
    if (!m) continue;
    const label = cleanLabel(m[1] ?? "");
    if (label) return { label, matched: m[0] };
  }
  return null;
}

/**
 * 从「与该单号关联的多条文本」里提取商品名：
 *   - 只看正文里确实含这个单号的文本（大小写不敏感）；
 *   - 按给定顺序取第一个命中（调用方把「更可能含商品名的」排前面——
 *     通常是发货通知/购物通知，而不是签收通知）。
 */
export function extractItemLabelFromSources(
  texts: readonly string[],
  trackingNo: string,
): string | null {
  const no = String(trackingNo ?? "").trim().toUpperCase();
  if (!no) return null;
  for (const raw of texts) {
    const t = String(raw ?? "");
    if (!t.toUpperCase().includes(no)) continue;
    const hit = extractItemLabelFromText(t);
    if (hit) return hit.label;
  }
  return null;
}
