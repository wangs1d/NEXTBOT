/**
 * 实体关系三元组辅助（图谱边由 L1 事实确定性投影，读侧 BFS 不做持久化联想合成）。
 * 每条三元组都必须能落到具体 user L0 原话证据，且 object 为实体或明确关系属性值。
 */

export interface RelationTripleDraft {
  subject: string;
  predicate: string;
  object: string;
  evidenceQuote?: string;
  validFrom?: string;
}

export function normalizeSubjectEntity(s: string | undefined): string {
  const v = (s ?? "").trim().replace(/[「」""'']/g, "");
  if (!v || /^(我|本人|自己|user|self|User)$/i.test(v)) return "user";
  return v.slice(0, 40);
}

export function entityKeyOf(s: string | undefined): string {
  const subj = normalizeSubjectEntity(s);
  if (subj === "user") return "user";
  return subj
    .toLowerCase()
    .replace(/[\s，。！？,.!?；;：:、"'“”‘’（）()【】\[\]《》<>—\-_/\\|]/g, "")
    .slice(0, 60);
}

export function canonicalRelationPredicate(predicate: string): string {
  const p = (predicate ?? "").trim();
  const map: Record<string, string> = {
    居住: "居住地", 住在: "居住地", 住址: "居住地",
    任职于: "公司", 就职于: "公司", 工作单位: "公司",
    养: "宠物", 养了: "宠物",
  };
  return map[p] ?? p;
}

/** 关系三元组默认按多值处理（一个人可以有多个朋友/同事/爱好），明确单值关系除外 */
export function relationArity(predicate: string): "single" | "multi" {
  if (/^(妻子|老婆|丈夫|老公|配偶|老板|居住地|工作地点|公司|所在地|located_in|lives_in|spouse)$/.test(predicate)) return "single";
  return "multi";
}

/** 把三元组投影为图的边（谓词白名单之外：entity != user 或 objectIsEntity 也投影） */
export const GRAPH_ATTRIBUTE_PREDICATES = new Set([
  "职业", "工作地点", "公司", "居住地", "喜欢", "爱好", "宠物", "专业", "学校", "毕业院校", "配偶", "妻子", "丈夫", "伴侣",
  "works_at", "lives_in", "likes", "loves", "hobby", "job", "friend", "friends_with", "partner", "spouse", "owns", "has",
]);

/** 确定性常见中文/英文关系模式兜底（高精度，quote 由调用方回填为原句） */
export function extractDeterministicRelationTriples(text: string): RelationTripleDraft[] {
  const t = (text ?? "").trim();
  if (!t || /[？?]\s*$/.test(t)) return [];
  const out: RelationTripleDraft[] = [];
  const seen = new Set<string>();
  const push = (subject: string, predicate: string, object: string) => {
    const s = normalizeSubjectEntity(subject);
    const o = (object ?? "").trim().replace(/^(?:是|叫|在|到|的)+/, "").replace(/[，。；,.!！?？\s]+$/, "");
    if (!o || o.length < 1 || o.length > 30 || s === entityKeyOf(o) && s === o) return;
    const key = `${entityKeyOf(s)}|${predicate}|${entityKeyOf(o)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ subject: s, predicate, object: o });
  };

  // X的朋友/同事/老婆/女儿叫Y（或「X的朋友是Y」）
  const relRe = /([\u4e00-\u9fa5A-Za-z]{1,12}|我)的(朋友|同事|老婆|妻子|老公|丈夫|女儿|儿子|老板|老师|猫|狗|宠物)(?:叫|是)([\u4e00-\u9fa5A-Za-z]{1,10})/g;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(t)) !== null) push(m[1]!, m[2]!, m[3]!);

  // 无主语「我的朋友叫小林」/「我的朋友叫小林，他喜欢摄影」类跨句由 LLM relations 处理；这里补单句宾语属性
  // English: "X works at Y" / "X lives in Y" / "X is married to Y" / "X's friend is Y"
  const enRe = /\b([A-Z][a-zA-Z]{1,20})\s+(works at|lives in|is friends with|is married to|likes)\s+([A-Z][a-zA-Z ]{1,30}|[a-zA-Z]{2,20})/g;
  let em: RegExpExecArray | null;
  while ((em = enRe.exec(t)) !== null) {
    push(em[1]!, em[2]!, em[3]!);
  }

  return out;
}
