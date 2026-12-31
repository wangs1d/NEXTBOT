/**
 * 召回查询理解（2026-12-31 统一召回权威源的一部分）。
 *
 * 主流混合召回（Mem0 / Zep / Graphiti）在检索前都会做 query 归一化与语义扩展，
 * 避免「用户说酒店、历史原话是和平饭店」这类词面不一致导致的漏召回。
 * 这里用确定性概念组做**查询扩展**（不调 LLM、不引入随机性）：只把同一概念
 * 群里的近义词作为检索提示，命中的扩展词在融合阶段权重低于用户原词。
 *
 * 本模块是纯函数，供跨会话检索、统一召回（episodic / history / primary）共用。
 */

/** 同义/上下位概念组：任一词出现在 query 中，组内其他词作为扩展检索词。 */
const CONCEPT_GROUPS: ReadonlyArray<{ id: string; terms: readonly string[] }> = [
  { id: "hotel", terms: ["酒店", "宾馆", "饭店", "民宿", "旅馆", "客栈", "住宿", "订房", "入住"] },
  { id: "dining", terms: ["吃饭", "吃什么", "吃点", "餐厅", "饭店", "美食", "好吃", "饮食", "菜品", "餐馆", "晚饭", "午饭", "早饭", "口味", "忌口"] },
  { id: "sport", terms: ["运动", "健身", "游泳", "跑步", "锻炼", "徒步", "爬山", "打球", "瑜伽"] },
  { id: "relax", terms: ["放松", "散心", "出去走走", "出去玩", "去哪儿玩", "去哪玩", "散步", "郊游", "度假", "休闲", "溜达"] },
  { id: "hobby", terms: ["爱好", "兴趣", "乐器", "吉他", "钢琴", "画画", "摄影", "特长", "打发时间"] },
  { id: "meeting", terms: ["会议", "开会", "碰头", "集合", "见面", "约见"] },
  { id: "travel", terms: ["旅游", "旅行", "行程", "攻略", "出行", "出差", "度假"] },
  { id: "residence", terms: ["居住", "住址", "住在", "搬家", "城市", "老家", "住哪", "家住", "住的小区", "小区", "住处"] },
  { id: "work", terms: ["工作", "职业", "公司", "上班", "职位", "岗位", "做什么的", "干什么工作", "做什么工作"] },
  { id: "family", terms: ["老婆", "妻子", "丈夫", "老公", "女朋友", "男朋友", "伴侣", "对象"] },
  { id: "health", terms: ["过敏", "忌口", "病史", "用药", "体检", "医院", "看病"] },
  { id: "finance", terms: ["股票", "持仓", "基金", "理财", "收入", "工资", "仓位", "重仓"] },
  { id: "gift", terms: ["礼物", "送礼", "生日", "惊喜", "纪念日"] },
  // 2026-12-31 深夜补：个人档案字段概念组。生日此前挂在 gift 组（扩展出礼物/惊喜
  // 属噪声），「我的生日你记得吗」与 fact「生日：6月18」词面失配（存量事实 predicate
  // 缺失时尤其如此）。residence/work 组同时补口语问法。
  { id: "birthday", terms: ["生日", "出生日期", "出生", "几月几号", "几月几日", "生辰", "哪天生日", "多大"] },
  { id: "age", terms: ["年龄", "几岁", "多大", "多少岁", "岁数"] },
  // 姓名概念组：「我叫什么名字」↔ fact「姓名：王铭川」词面失配；有 evidence 原话
  // 的 fact 靠证据语料对齐（见 unified-recall scoreRawHit），档案型 fact（无证据）
  // 靠这里扩展出「姓名」对上 predicate 词面。「称呼」（怎么称呼我）是另一个概念，
  // 单独成组——姓名问句不扩展出称呼。
  { id: "name", terms: ["姓名", "名字", "叫什么", "大名", "全名"] },
  { id: "address-of-user", terms: ["称呼", "怎么称呼", "叫我什么", "怎么叫我"] },
  // 2026-12-31 夜补：车辆相关概念组（「换什么车」→ 新能源/电动车/车型…），
  // 对齐「酒店→饭店/宾馆」这类口语换说法的召回缺口。
  { id: "car", terms: ["车", "汽车", "换车", "买车", "新能源", "电动车", "车型", "开车", "打车"] },
  // 宠物概念组：「我家猫叫什么」→ 宠物（predicate 词面失配的典型）。
  { id: "pet", terms: ["猫", "狗", "宠物", "猫名", "狗名", "养宠"] },
];

export type RecallQueryExpansion = {
  /** 归一化后的原始查询 */
  original: string;
  /** 原始查询 + 扩展词（供词法检索使用） */
  expanded: string;
  /** 本次新增的扩展词（不含原查询里已有的词） */
  addedTerms: string[];
  /** 命中的概念组 id（trace 用） */
  groups: string[];
};

/** CJK 按字 bigram + 连续 ASCII 词元（统一词法口径）。 */
export function tokenizeRecallText(text: string): string[] {
  const out: string[] = [];
  const lower = (text ?? "").toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_#@.]{2,}/g)) out.push(m[0]);
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, "");
  for (let i = 0; i + 1 < cjk.length; i++) out.push(cjk.slice(i, i + 2));
  if (cjk.length === 1) out.push(cjk);
  return out;
}

/** 查询扩展：确定性概念组，返回原始查询 + 同组近义词。
 *  excludeGroupIds 供评测 A/B（排除指定组，模拟扩展组补齐前的旧行为）。 */
export function expandRecallQuery(query: string, excludeGroupIds?: ReadonlySet<string>): RecallQueryExpansion {
  const original = (query ?? "").replace(/\s+/g, " ").trim();
  if (!original) return { original: "", expanded: "", addedTerms: [], groups: [] };
  const added: string[] = [];
  const groups: string[] = [];
  for (const group of CONCEPT_GROUPS) {
    if (excludeGroupIds?.has(group.id)) continue;
    const hit = group.terms.some((term) => original.includes(term));
    if (!hit) continue;
    groups.push(group.id);
    for (const term of group.terms) {
      if (original.includes(term)) continue;
      if (added.includes(term)) continue;
      added.push(term);
    }
  }
  // 控制扩展词规模：最多 10 个，避免把查询词法向量稀释
  const addedTerms = added.slice(0, 10);
  const expanded = addedTerms.length > 0 ? `${original} ${addedTerms.join(" ")}` : original;
  return { original, expanded, addedTerms, groups };
}

/** predicate 与问句的字段级锚定判定，分两级特异性：
 *  - full：问句逐字含 predicate 整词（「生日」↔「生日」）→ 高置信；
 *  - bigram：predicate 的某 CJK bigram 出现在问句（「咖啡」↔「咖啡口味」）→
 *    弱置信信号——generic bigram（「城市」↔「常去城市」）会误触发，调用方须
 *    给 bigram 级明显低于 full 级的分值，让 BM25 强证据仍能排到前面。
 *  2026-12-31 实测：整词 0.78 / bigram 0.66 时「我住在哪个城市」里
 *  「常去城市」(0.66) 正确让位于 BM25 直击的「居住地」(0.72)，而
 *  「咖啡口味」(0.66 过隐式 gate) 仍能被召回。 */
export function predicateAnchorLevel(predicate: string, query: string): "full" | "bigram" | null {
  const p = (predicate ?? "").trim();
  const q = (query ?? "");
  if (!p || !q || p.length > 6) return null;
  if (q.includes(p)) return "full";
  if (!/[\u4e00-\u9fff]/.test(p)) return null;
  for (let i = 0; i + 1 < p.length; i++) {
    if (q.includes(p.slice(i, i + 2))) return "bigram";
  }
  return null;
}

/** 文本中命中的扩展词数量（用于融合阶段给「概念命中」加分）。 */
export function matchedExpansionTerms(addedTerms: readonly string[], text: string): string[] {
  if (!addedTerms.length || !text) return [];
  const haystack = text.toLowerCase();
  const out: string[] = [];
  for (const term of addedTerms) {
    if (term && haystack.includes(term.toLowerCase())) out.push(term);
  }
  return out;
}

/** 原查询词元对候选文本的覆盖率（0..1，等权口径；虚词稀释由 idfWeightedCoverage 解决）。 */
export function queryTokenCoverage(query: string, text: string): number {
  const q = new Set(tokenizeRecallText(query).filter((t) => t.length >= 2));
  if (q.size === 0 || !text) return 0;
  const tokens = new Set(tokenizeRecallText(text));
  let hit = 0;
  for (const t of q) if (tokens.has(t)) hit += 1;
  return hit / q.size;
}

/**
 * IDF 加权覆盖率（2026-12-31，取代已撤销的虚词表硬过滤）：每个查询词元按
 * 「1/(1+它在语料里出现的文档数)」加权，且**分母只统计语料内词元**（df≥1）——
 * 语料外碎片（「叫什」「么样」）匹配不了任何文档，不该稀释覆盖率；若查询
 * 全部词元都语料外（无先验可依），退化为等权全词元口径。
 * 口语填充词（我的/记得/什么）在语料里到处都是，权重自然趋零；字段词
 * （生日/居住地）只在一两条文档里出现，权重自然最高。权重随用户的记忆库
 * 自动演化，零人工词表、零硬规则（2026-12-31 用户裁定：虚词表是打地鼠，
 * 应该从根源上让语料统计自己说话）。
 *
 * df 为词元 → 出现文档数（primary.tokenDocumentFrequency(actor)）；不可用时退化为等权。
 */
export function idfWeightedCoverage(
  query: string,
  text: string,
  df: ReadonlyMap<string, number> | null | undefined,
): number {
  const qTokens = [...new Set(tokenizeRecallText(query).filter((t) => t.length >= 2))];
  if (qTokens.length === 0 || !text) return 0;
  const tokens = new Set(tokenizeRecallText(text));
  const weight = (t: string): number => 1 / (1 + (df?.get(t) ?? 0));
  if (!df || df.size === 0) {
    let hit = 0;
    for (const t of qTokens) if (tokens.has(t)) hit += 1;
    return hit / qTokens.length;
  }
  // 分母只计语料内词元（有 IDF 先验可依的）；全语料外时回落等权全词元。
  const inVocab = qTokens.filter((t) => (df.get(t) ?? 0) >= 1);
  if (inVocab.length === 0) {
    let hit = 0;
    for (const t of qTokens) if (tokens.has(t)) hit += 1;
    return hit / qTokens.length;
  }
  let numerator = 0;
  let denominator = 0;
  for (const t of inVocab) {
    const w = weight(t);
    denominator += w;
    if (tokens.has(t)) numerator += w;
  }
  return denominator > 0 ? numerator / denominator : 0;
}

/** 轻量去停用词/口头填充，得到隐式召回的检索查询（保留内容词）。 */
export function stripImplicitFillers(text: string): string {
  const raw = (text ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const stripped = raw
    .replace(/^(?:请问|麻烦|帮我|请帮我|我想|我要|我想问一下|问一下|那个|嗯+|哦+|诶+|哎+)[，,：:\s]*/g, "")
    .replace(/[。！？!?，,；;：:]+$/g, "")
    .trim();
  return stripped.length >= 2 ? stripped : raw;
}
