const DIRECT_CLOCK_RE =
  /现在.*几点|几点了|当前.*时间|今天.*几号|今天.*星期|我.*在哪|当前位置|current time|what time|where am i/i;

const RELATIVE_REMINDER_RE =
  /([一二三四五六七八九十\d]+)\s*(分钟|小时|天|周|minute|hour|day|week)\s*(后|later).{0,20}(提醒|叫|喊|remind|wake)/i;

const MULTI_STEP_RE =
  /然后|并且|同时|接着|以及|另外|先.+再|再然后|下一步再|一方面|另一方面|第一步|第二步|首先|其次|最后/i;

/**
 * 轻量本地工具组合（2026-12-24）：只是「查本地清单/状态 + 记一条备忘/提醒/设一个闹钟」
 * 这类一两个独立轻工具动作时，主模型同一波并行 tool_calls 即可完成，不值得额外付一次
 * 显式规划 LLM 调用（task_plane_plan 实测 1.1s + 2.3k token 且 0 缓存命中）并切换独立
 * pe 会话（还会诱发日历/闹钟职责混淆绕圈）。含网页检索/多步顺序依赖/行程编排的不在此列。
 */
const LIGHT_LOCAL_COMBO_RE =
  /(闹钟|日程|日程表|日历|备忘|记一下|记着|提醒|待办|清单|快递|天气|气温|记账|账单)/;
export function isLightLocalToolCombo(message: string): boolean {
  const t = message.trim();
  if (!t || t.length > 120) return false;
  if (/(攻略|行程|规划|计划表|多步|分步|步骤|阶段|先.*再.*然后|搜索|调研|研究|分析一下|写一?个?(脚本|程序|网页|文章|报告)|帮我写|做一?个?网站|部署|批量)/.test(t)) {
    return false;
  }
  return LIGHT_LOCAL_COMBO_RE.test(t);
}

const FACT_LOOKUP_RE =
  /搜索|查一下|查询|联网|浏览|天气|新闻|最新|最近|价格|赛程|日程|版本|电影|排片|热映|订票|购票|股价|行情|公告|search|look up|weather|news|latest|recent|price|schedule|version|movie|ticket|stock/i;

export function isSimpleDirectTask(message: string): boolean {
  const t = message.trim();
  if (!t) return true;
  if (DIRECT_CLOCK_RE.test(t)) return true;
  if (RELATIVE_REMINDER_RE.test(t)) return true;
  return false;
}

/**
 * 显式计划门槛（2026-10-21）：复杂任务才值得多一次规划调用。
 *
 * 与 requiresTaskDecomposition 的区别：后者把「查一下天气」这类单步事实查询也算
 * 需要拆解（它服务于工具面选择），而显式「计划→执行」只在真正多步/长任务上
 * 划算——加一次 LLM 调用必须换回更少的废波次。故这里排除简单直办、单独事实查询，
 * 只认多步连接词 / 多分句 / 长任务。
 */
export function requiresExplicitPlan(message: string): boolean {
  if (isSimpleDirectTask(message)) return false;
  const t = message.trim();
  if (!t) return false;
  if (isLightLocalToolCombo(t)) return false;
  if (MULTI_STEP_RE.test(t)) return true;
  const clauses = t.split(/[，；,;]/).filter((s) => s.trim().length > 4);
  if (clauses.length >= 3) return true;
  return t.length > 160;
}

export function requiresTaskDecomposition(message: string): boolean {
  if (isSimpleDirectTask(message)) return false;

  const t = message.trim();
  if (MULTI_STEP_RE.test(t)) return true;
  if (FACT_LOOKUP_RE.test(t)) return true;

  const clauses = t.split(/[，；,;]/).filter((s) => s.trim().length > 4);
  if (clauses.length >= 2) return true;

  return t.length > 96;
}
