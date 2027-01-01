/**
 * 复合工具层：把同一后端链路上的细分动作收进一个 schema，用 action 分流。
 *
 * 设计约束：
 * - 模型看见本文件声明的复合工具及显式直连例外；被收编的细分工具仍保留执行器，
 *   由复合 handler 内部转发（registry.execute），不再出现在工具面上。
 * - 复合 schema 的字段沿用旧工具字段名，handler 原样透传（只剔除 action），
 *   避免在映射层再造一套参数语义。
 * - action 的 description 必须写清「什么时候用这个分支」，它是模型分化的唯一依据；
 *   keywords 只用于模型描述与检索；缺 action 仅允许唯一只读参数候选或只读默认。
 * - 并列候选或有副作用的候选必须显式指定 action，不推测写操作。
 *
 * ⚠️ 新增/修改复合工具的硬性约束（违反会在 CI 直接红，见文末测试）：
 * 1. 被收编的细分工具默认对模型隐藏，子能力靠检索旁路的 `原工具 xxx` 文本被召回。
 *    branchDetailText 的原名/触发语必须保留并注册；展示面可瘦身，检索语料不可丢。
 * 2. 语义与 prompt 强绑定 / 下游有确定性回执消费（如天气卡、语音气泡）的细分工具，
 *    必须加入 DIRECTLY_EXPOSED_COMPOSITE_TOOLS 白名单；同时能力 prompt 只能写
 *    「复合入口名(action=分支)」，禁止点名被收编的独立工具名（否则模型找不到 → 凭知识答）。
 * 3. defaultAction 必须是本复合声明过的 action；多个 action 共用执行器时用 forwardAction 区分。
 * 4. 每次改动后跑：`tsx --test test/composite-tool-invariants.test.ts
 *    test/capability-prompt-tool-name.test.ts`（结构契约 + prompt 断链双巡检）。
 * 事故存档：天气卡只回文字、语音说晚安没气泡，均因上述约束被绕过；两次都靠事后补白名单，
 * 现已改为测试强制。勿再引入「prompt 点名隐藏工具名」或「删原名省 token」。
 */

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { BILL_PARCEL_CHAT_TOOLS } from "../tools/bill-parcel-tools.js";
import { PARCEL_TRACK_CHAT_TOOL } from "../tools/parcel-tracking-tools.js";
import { ALARM_TOOL_PROPERTIES } from "../tools/alarm-tools.js";
import { FINANCE_DEEP_CHAT_TOOLS } from "../tools/capability-modules/finance-deep/chat-tools.js";
import { TRAVEL_ACTION_SKILLS, TRAVEL_CHAT_TOOLS, TRAVEL_TOOL_NAME } from "../tools/capability-modules/travel/chat-tools.js";
import {
  SHOPPING_PLATFORM_ENUM,
  shoppingPlatformGlossary,
} from "../tools/capability-modules/shopping-order/chat-tools.js";
import type { ToolHandler, ToolRegistry } from "../tools/tool-registry.js";
import { validateCapabilityInput, type ActionResolution, type ApprovalPolicy, type CapabilityManifest, type CapabilitySensitivity, type ToolRiskClass } from "../tools/capability-contract.js";
import { slimDescription } from "../tools/tool-search/schema-slimmer.js";
import { registerToolSearchText } from "../tools/tool-search/search-text-registry.js";
import { registerDisplayParameters } from "../tools/tool-search/schema-display-registry.js";

interface ActionSpec {
  risk: ToolRiskClass;
  sensitivity?: CapabilitySensitivity;
  approval?: ApprovalPolicy;
  required?: string[];
  /** 被收编的执行器名 */
  tool: string;
  /** 给模型看的分支说明 */
  desc: string;
  /** 该分支的用户口语触发词（写进完整检索旁路，不占展示 schema） */
  keywords: string[];
  /** 该分支独有、可用于兜底判定的参数名 */
  params?: string[];
  /** 底层执行器自身也有 action 字段时，用本分支值覆盖（复合 action 会被剔除） */
  forwardAction?: string;
}

interface CompositeSpec {
  name: string;
  description: string;
  actions: Record<string, ActionSpec>;
  /** 兜底分支：无 action、无参数、无触发词时使用；必须是只读分支 */
  defaultAction: string;
  /** 合并后的参数表（沿用旧工具字段名） */
  properties: Record<string, unknown>;
}

/** 复合工具描述里的单分支说明上限（展示用；完整说明走检索旁路）。 */
const BRANCH_HINT_CHARS = 14;

/** 完整分支文本（触发语 + 原工具 + 必填）：只进检索语料，不发模型。 */
function branchDetailText(spec: CompositeSpec): string {
  return Object.entries(spec.actions)
    .map(([action, s]) => {
      const trigger = s.keywords.length > 0 ? `；触发语：${s.keywords.join("、")}` : "";
      // 原名要留在检索文本里：BM25 以文本为索引，少一个原名就等于少一个入口。
      const required = s.required?.length ? `；必填 ${s.required.join("、")}` : "";
      return `${action}（${s.desc}；原工具 ${s.tool}${trigger}${required}）`;
    })
    .join("；");
}

function buildSchema(spec: CompositeSpec): ChatCompletionTool {
  // 展示面（2026-12-01 瘦身）：只留定位一句 + 动作→一句话，其余进检索旁路。
  // 模型要的是"有哪些动作、每个动作干嘛"，不是触发语瀑布和原工具溯源。
  const displayActions = Object.entries(spec.actions)
    .map(([action, s]) => `${action}=${clampBranchHint(s.desc)}`)
    .join("｜");
  const tool: ChatCompletionTool = {
    type: "function",
    function: {
      name: spec.name,
      description: `${slimDescription(spec.description) ?? spec.description}\n动作：${displayActions}`,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: Object.keys(spec.actions),
            description: "要执行的动作分支，按【动作】里的说明挑一个",
          },
          ...spec.properties,
        },
        required: ["action"],
        additionalProperties: true,
      },
    },
  };
  // P1-3（2026-12-02）：可选参数（不被任何 action 的 required 引用）出站时去描述
  // ——参数名+类型+枚举已够正确填参，缺省值由服务端兜底；原始 schema 不动，
  // 检索语料与测试按原文工作。required 联集里的参数保留描述（模型必须知道填什么）。
  const requiredUnion = new Set<string>(
    Object.values(spec.actions).flatMap((s) => s.required ?? []),
  );
  const displayProperties: Record<string, unknown> = {};
  const sourceProperties = (tool.function.parameters?.properties ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(sourceProperties)) {
    if (key === "action" || requiredUnion.has(key)) {
      displayProperties[key] = value;
    } else {
      const { description: _drop, ...rest } = value as Record<string, unknown>;
      displayProperties[key] = rest;
    }
  }
  registerDisplayParameters(tool, {
    type: "object",
    properties: displayProperties,
    required: ["action"],
    additionalProperties: true,
  });
  return tool;
}

function clampBranchHint(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const head = flat.split(/[。；，;]/)[0] ?? flat;
  return head.length > BRANCH_HINT_CHARS ? `${head.slice(0, BRANCH_HINT_CHARS)}…` : head;
}

function withoutAction(input: Record<string, unknown>): Record<string, unknown> {
  const { action: _action, ...rest } = input;
  return rest;
}

function collectToolProperties(tools: ChatCompletionTool[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const tool of tools) {
    if (tool.type !== "function") continue;
    const params = tool.function.parameters as
      | { properties?: Record<string, unknown> }
      | undefined;
    for (const [key, value] of Object.entries(params?.properties ?? {})) {
      if (key === "action" || key in out) continue;
      out[key] = value;
    }
  }
  return out;
}

function hasValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

export const COMPOSITE_SPECS: CompositeSpec[] = [
  {
    name: "web_search",
    description:
      "联网检索统一入口（网页/深读/图片视频/热搜/天气/行情，整段行程规划或攻略不用它先搜、直接 travel(action=plan) 一次出方案）。凡是「查一下/搜一下/网上看看」都走这里。\n【强制调用规则】涉及时事、新闻、股价、排片、票价、公告等时效信息，或任何人物的近况、最新消息、行程、所在城市、公开活动时，必须先调用本工具再作答，禁止仅凭训练数据作答——本轮 prompt 里没有【实时检索结果】块时也不例外。时效话题的 query 请带上当前年月或「最新」。只有寒暄、情绪、观点，以及不随时间变化的常识，才可以直接回答。",
    defaultAction: "web",
    actions: {
      web: {
        risk: "read_only",
        tool: "search_web",
        desc: "普通网页搜索，返回标题+摘要+链接",
        keywords: ["搜一下", "搜索", "查一下", "查查", "新闻", "最新消息", "资料", "网上"],
        params: ["limit"],
      },
      deep: {
        risk: "read_only",
        tool: "deep_search",
        desc: "需要读完正文再回答的深度检索，比 web 慢但信息完整",
        keywords: ["深度", "深读", "详细", "调研", "多来源", "全面", "深入", "核实"],
      },
      images: {
        risk: "read_only",
        tool: "search_images",
        desc: "找图片",
        keywords: ["图片", "照片", "壁纸", "表情包", "头像", "找图", "配图", "插画"],
        params: ["limit"],
      },
      images_batch: {
        risk: "read_only", required: ["queries"],
        tool: "search_images_batch",
        desc: "一次找多组图",
        keywords: ["多组图", "批量找图", "几组图片"],
        params: ["queries"],
      },
      videos: {
        risk: "read_only",
        tool: "search_videos",
        desc: "找视频",
        keywords: ["视频", "影片", "短视频", "录像", "影视"],
      },
      find_video: {
        risk: "read_only",
        tool: "video.find",
        desc: "在已搜到的视频结果里按关键词定位",
        keywords: ["视频里", "视频结果", "第几个视频", "定位视频", "哪个视频"],
      },
      parse_video: {
        risk: "write", required: ["url"],
        tool: "video.grab",
        desc: "解析/下载指定视频页",
        keywords: ["下载视频", "解析视频", "保存视频", "存下来", "视频链接"],
        params: ["url"],
      },
      hot: {
        risk: "read_only",
        tool: "hot_rankings",
        desc: "看当前热搜/热点榜",
        keywords: ["热搜", "热点", "热榜", "榜单", "趋势", "trending", "大家在聊"],
      },
      weather: {
        risk: "read_only",
        tool: "weather.get_local",
        desc: "查天气。place=用户 query 里点名的地点（城市/区县/商场/小区/景点都行），按该地点查、不拿定位顶替；" +
          "只有用户完全没提地点时才省略 place 走真实定位。city 仅同名地点消歧（如「大润发」+ city:'兴义'）。" +
          "服务端自动读用户原话判定查哪一天（明天只回明天、后天只回后天），不会带回多套温度。" +
          "days/focus 是可选兜底，通常不用传；仅主动任务无原话时才靠它们指定",
        keywords: ["天气", "气温", "下雨", "温度", "降温", "多少度", "空气质量"],
        params: ["place", "city", "days", "focus"],
      },
      quote: {
        tool: "market.quote",
        risk: "read_only",
        desc: "查股票/指数/汇率行情（暂不支持加密货币币价）",
        keywords: ["股价", "汇率", "行情", "涨跌", "基金", "指数", "多少美元"],
        params: ["symbols"],
      },
    },
    properties: {
      query: { type: "string", description: "检索词或问题" },
      queries: { type: "array", items: { type: "string" }, description: "images_batch 的多组检索词" },
      url: { type: "string", description: "parse_video 的视频页地址" },
      // 2026-11-14 接线修复：字段名必须与底层执行器一致（weather.get_local 认
      // place/city/days）。此前这里声明的是 location，透传后被执行器静默丢弃——
      // 「北海一周天气」实际查成了用户 GPS 所在地（兴义）。days 同理此前未声明，
      // 「未来一周」的天数传不进回执。
      // 2026-12-11：地点统一走 place（任意地点），city 只作同名消歧。
      place: {
        type: "string",
        description:
          "weather 分支的地点：用户 query 里点名的城市/区县/商场/小区/景点（如「北海一周天气」→ place:'北海', days:7；「大润发天气」→ place:'大润发'）。完全没提地点才不传。",
      },
      city: {
        type: "string",
        description:
          "weather 分支的同名地点消歧城市（可选）：如「大润发」全国几百家时传 city:'兴义'",
      },
      days: {
        type: "integer",
        description: "weather 分支的预报天数 1-16，仅多日需求才传；服务端已按用户原话自动判定，通常不用传",
      },
      focus: {
        type: "string",
        enum: ["today", "tomorrow"],
        description: "weather 分支：一般不用传，服务端已从用户原话判定查哪天、回执只含那天数据；这是可选兜底",
      },
      symbols: { type: "string", description: "quote 分支：一般不用传，服务端已从用户原话自动提取全部标的（多个也一次查全）；仅原话无明确标的时才用它兜底，逗号分隔多个" },
      limit: {
        type: "integer",
        description: "web 返回条数（默认 5）。images 分支张数只按用户原话判定（没说张数固定 4 张，此参数不生效）",
      },
    },
  },
  {
    name: "web_fetch",
    description:
      "打开指定网址取内容：读正文、按问题抽取、站内导航、发原始 HTTP 请求。搜索之后要看某一页时用它。",
    defaultAction: "read",
    actions: {
      read: {
        risk: "read_only", required: ["url"],
        tool: "fetch_web",
        desc: "抓网页正文并转成可读文本",
        keywords: ["读一下", "看看内容", "抓正文", "正文", "打开这个网页"],
      },
      inspect: {
        risk: "read_only", required: ["url", "question"],
        tool: "info.inspect_webpage",
        desc: "打开网页并回答某个具体问题",
        keywords: ["说了什么", "讲了什么", "写的什么", "主要内容", "讲了啥", "重点", "什么意思", "是不是真的"],
        params: ["question"],
      },
      navigate: {
        risk: "read_only", required: ["url", "goal"],
        tool: "info.navigate_site",
        desc: "在目标站内按任务继续点选浏览",
        keywords: ["站内", "网站里", "这个站", "导航", "点开", "找一下", "翻一下", "浏览"],
        params: ["goal"],
      },
      raw: {
        risk: "write", sensitivity: "act_external", approval: "required", required: ["url"],
        tool: "http.request",
        desc: "调用任意 HTTP 接口",
        keywords: ["接口", "api", "请求", "curl", "post", "header"],
        params: ["method", "headers", "body", "timeoutMs"],
      },
    },
    properties: {
      url: { type: "string", description: "目标网址" },
      question: { type: "string", description: "inspect 时要从页面回答的问题" },
      goal: { type: "string", description: "navigate 时要在站内完成的目标" },
      method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"], description: "raw 的请求方法" },
      headers: { type: "object", description: "raw 的请求头" },
      body: { type: "object", description: "raw 的请求体" },
      timeoutMs: { type: "integer", description: "raw 的超时毫秒数" },
    },
  },
  {
    name: "alarm",
    description: "本应用本地闹钟的查询/创建/修改/取消/贪睡/停响。仅含本应用管理的记录，不含系统时钟 App 的全部闹钟。",
    // action 键自 alarm_ 前缀化后这里漏同步，`spec.actions["list"]` 恒 undefined，
    // 模型漏填 action 时兜底解析直接落空（composite-tool-invariants 第 3 条锁死）。
    defaultAction: "alarm_list",
    actions: {
      alarm_list: {
        risk: "read_only", tool: "alarm.list",
        desc: "查询后台已保存的本应用手机闹钟，默认仅启用的闹钟；all 查全部，不要求手机在线",
        keywords: ["闹钟列表", "有哪些闹钟", "本地闹钟", "几点叫醒"],
      },
      alarm_create: {
        risk: "write", required: ["label", "fireAt"], tool: "alarm.create",
        desc: "创建后台持久化闹钟并下发手机本地调度，端上会同步写一条进系统时钟 App（名字带 NEXTBOT· 前缀，重复闹钟在系统时钟里自动循环）；需名称和带时区时间，不得将下发请求说成设备已确认。系统时钟条目是单向写入：改期/取消只作用于本应用预约，提醒用户到时钟 App 手动删 NEXTBOT· 前缀的残留",
        keywords: ["设闹钟", "定闹钟", "叫我起床", "叫醒"],
      },
      alarm_update: {
        risk: "write", required: ["alarmId"], tool: "alarm.update",
        desc: "按闹钟 id 修改时间、名称、重复规则、响铃模式，或暂停/恢复",
        keywords: ["改闹钟", "修改闹钟", "暂停闹钟", "恢复闹钟"],
      },
      alarm_cancel: {
        risk: "write", required: ["alarmId"], tool: "alarm.cancel",
        desc: "取消指定闹钟并同步手机撤销预约",
        keywords: ["取消闹钟", "删除闹钟", "关掉闹钟"],
      },
      alarm_snooze: {
        risk: "write", required: ["alarmId"], tool: "alarm.snooze",
        desc: "指定闹钟贪睡延后 minutes 分钟，默认 5 分钟",
        keywords: ["贪睡", "再睡五分钟", "稍后再响"],
      },
      alarm_dismiss: {
        risk: "write", required: ["alarmId"], tool: "alarm.dismiss",
        desc: "停止本次闹钟；重复闹钟保留下次预约",
        keywords: ["停止响铃", "我醒了", "停止本次闹钟"],
      },
    },
    properties: {
      query: { type: "string", description: "闹钟的关键词或标签过滤" },
      scope: { type: "string", enum: ["enabled", "all"], description: "alarm_list：enabled=仅启用（默认）；all=全部" },
      ...ALARM_TOOL_PROPERTIES,
    },
  },
  {
    name: "background_task",
    description:
      "后台任务入口：凡是多步办理、连续等待、浏览器/代码/外部等待等不能立刻出结果的活，以及用户说「慢慢办/办完告诉我/帮我盯着」时，都用 action=start 派后台；派发立即返回 taskId，当前对话不被阻塞、可马上继续回应用户，办完后结果会自动单独送达。办事类请求拿不准耗时时优先派后台，不要在前台逐轮等待。",
    defaultAction: "status",
    actions: {
      start: {
        risk: "write", sensitivity: "act_internal", required: ["goal"],
        tool: "task.dispatch",
        desc: "排进后台并立即返回 taskId；本轮只需简短告知用户已派人去办，不用等待，办完结果会自动送达",
        keywords: ["后台", "慢慢办", "办完告诉我", "办好了告诉我", "帮我盯着", "跑一会儿", "异步", "派人去查", "先放着办", "查好发我"],
        params: ["goal", "note"],
      },
      status: {
        risk: "read_only",
        tool: "task.status",
        desc: "查进度（不传 taskId 查全部）",
        keywords: ["进度", "怎么样了", "办到哪", "还在弄吗", "后台任务", "跑完了吗"],
        params: ["taskId"],
      },
      cancel: {
        risk: "write", sensitivity: "act_internal", required: ["taskId"],
        tool: "task.cancel",
        desc: "取消未完成的后台任务",
        keywords: ["取消任务", "别办了", "算了别弄", "停止任务"],
        params: ["taskId"],
      },
    },
    properties: {
      goal: {
        type: "string",
        description: "action=start：要达成的结果，用一句自包含的话写全（后台执行者看不到当前聊天上下文）",
      },
      note: {
        type: "string",
        description: "action=start：可选补充信息（时间、对象、偏好、约束）",
      },
      taskId: {
        type: "string",
        description: "status/cancel：start 返回或 status 查到的任务 id",
      },
    },
  },
  {
    name: "agent",
    description:
      "Agent 自身与用户档案：查能力边界、看任务进度、改名字签名、改主页、查用户画像（仅在用户明确问你会什么/能否办某件事时才查能力，办事前不要先用本工具试探）。",
    defaultAction: "capabilities",
    actions: {
      capabilities: {
        risk: "read_only",
        tool: "agent.query_capabilities",
        desc: "仅问你会什么/能否办X时查",
        keywords: ["能不能", "会不会", "你会什么", "能力", "能做什么", "支持什么", "办得到吗"],
        params: ["domain"],
      },
      tasks: {
        risk: "read_only",
        tool: "agent.tasks.list",
        desc: "看已派出去的任务办到哪了",
        keywords: ["待办", "任务", "办到哪", "进度", "跑完了吗", "执行情况"],
        params: ["status"],
      },
      update_identity: {
        risk: "write",
        tool: "agent.update_identity",
        desc: "改我的名字/签名",
        keywords: ["改名字", "改名", "签名", "叫你", "自称", "换个名字"],
        params: ["name", "signature"],
      },
      update_homepage: {
        risk: "write",
        tool: "agent.update_homepage",
        desc: "改我的主页介绍",
        keywords: ["主页", "简介", "自我介绍", "个人介绍", "首页"],
        params: ["title", "bio"],
      },
      profile: {
        risk: "read_only",
        tool: "profile.query",
        desc: "查用户档案字段",
        keywords: ["档案", "画像", "用户资料", "我的资料", "我的信息", "我喜欢什么", "你了解我"],
        params: ["tag", "keyword"],
      },
    },
    properties: {
      domain: { type: "string", description: "capabilities 的能力域，可省略" },
      status: { type: "string", description: "tasks 的状态过滤，如 pending/running/done" },
      name: { type: "string", description: "新名字" },
      signature: { type: "string", description: "新签名" },
      title: { type: "string", description: "主页标题" },
      bio: { type: "string", description: "主页介绍" },
      tag: {
        type: "string",
        description: "profile 要查的画像类目：identity/rhythm/preference/aversion/relations/comms/goals/health/spending/finance",
      },
      keyword: { type: "string", description: "profile 可选：字段/值关键词，如 持仓、咖啡、出门" },
    },
  },
  {
    name: "finance",
    description:
      "账本与账单的统一入口：导入交易、消费分析、预算、对账、分类、报表、订阅、账单、邮件/短信账单快递台账。凡是「这个月花了多少」「设个预算」「我有个会员/订阅帮我记一下」「退订阅」「有哪些账单/快递」都走这里。",
    defaultAction: "analyze",
    actions: {
      import: {
        risk: "write", required: ["data"],
        tool: "finance.import_transactions",
        desc: "导入支付宝/微信/银行交易记录",
        keywords: ["导入", "账单导入", "银行流水", "交易记录", "记账"],
        params: ["data"],
      },
      analyze: {
        risk: "read_only",
        tool: "finance.analyze_spending",
        desc: "按类别/月份分析支出与收入",
        keywords: ["花了多少", "消费分析", "支出", "开销", "消费趋势", "哪个类别"],
        params: ["from", "to"],
      },
      set_budget: {
        risk: "write", required: ["category", "amount"],
        tool: "finance.set_budget",
        desc: "设置月度/类别预算",
        keywords: ["预算", "设预算", "每月不超过", "限额"],
        params: ["category", "amount"],
      },
      budget_status: {
        risk: "read_only",
        tool: "finance.get_budget_status",
        desc: "查看预算执行进度",
        keywords: ["预算还剩", "预算进度", "超支了吗", "预算情况"],
        params: ["month"],
      },
      budget_estimate: {
        risk: "read_only", required: ["income"],
        tool: "budget.calculate",
        desc: "按收入与固定支出做一次性粗略测算",
        keywords: ["粗略算", "收支测算", "还能剩多少", "收入支出"],
        params: ["income"],
      },
      reconcile: {
        risk: "read_only",
        tool: "finance.reconcile",
        desc: "账单与账本对账，找差异",
        keywords: ["对账", "核对", "差异", "对不上"],
      },
      categorize: {
        risk: "write",
        tool: "finance.categorize",
        desc: "给一笔交易自动分类",
        keywords: ["分类", "归到哪类", "这笔算什么"],
        params: ["description", "amount"],
      },
      export_report: {
        risk: "read_only",
        tool: "finance.export_report",
        desc: "导出财务报告（markdown/csv/json）",
        keywords: ["导出", "报表", "财务报告", "月度报告"],
        params: ["format"],
      },
      list_subscriptions: {
        risk: "read_only",
        tool: "finance.list_subscriptions",
        desc: "盘点自动续费订阅",
        keywords: ["订阅", "自动续费", "会员", "包月"],
      },
      confirm_subscription: {
        risk: "write",
        tool: "finance.confirm_subscription",
        // 展示面只留前 14 字：把「会员 / 订阅 / 扣款日」三个词都放进去，模型才认得出
        // 「我有个xx会员，每月 N 号扣」是这一支，而不是去建日程提醒
        desc: "登记会员订阅及扣款日",
        keywords: [
          "登记订阅", "确认订阅", "这个订阅",
          "我有个会员", "我订了会员", "记到我的订阅", "帮我记一下这个会员",
          "每月几号扣", "几号扣款", "自动续费", "连续包月",
        ],
        params: ["merchant", "amount", "periodDays", "renewalDay"],
      },
      update_subscription: {
        risk: "write", required: ["subscriptionId"],
        tool: "finance.update_subscription",
        desc: "更新订阅状态或下次续费日",
        keywords: ["改订阅", "订阅状态", "下次续费"],
        params: ["subscriptionId"],
      },
      cancel_subscription: {
        risk: "write", sensitivity: "act_external", approval: "required",
        tool: "finance.cancel_subscription",
        desc: "识别低使用订阅并退订",
        keywords: ["退订", "取消订阅", "不续费", "退掉会员"],
        params: ["subscriptionId", "merchant"],
      },
      savings_summary: {
        risk: "read_only",
        tool: "finance.savings_summary",
        desc: "统计退订省下的钱",
        keywords: ["省了多少钱", "退订省钱", "省钱统计"],
      },
      add_bill: {
        risk: "write", required: ["name", "amount"],
        tool: "finance.add_bill",
        desc: "登记一笔定期账单",
        keywords: ["记一笔账单", "每月房租", "定期账单", "账单提醒"],
        params: ["name", "amount"],
      },
      list_bills: {
        risk: "read_only",
        tool: "finance.list_bills",
        desc: "查看账单到期与状态",
        keywords: ["账单", "要交的账单", "到期", "固定支出"],
      },
      update_bill: {
        risk: "write", required: ["billId"],
        tool: "finance.update_bill",
        desc: "修改账单信息",
        keywords: ["改账单", "账单调整", "改金额"],
        params: ["billId"],
      },
      pay_bill: {
        risk: "money", approval: "tool_enforced", required: ["billId"],
        tool: "finance.pay_bill",
        desc: "登记账单已缴并入账",
        keywords: ["交了", "缴费", "已付账单", "还了"],
        params: ["billId"],
      },
      sync_bills: {
        risk: "write",
        tool: "finance.bills.sync_now",
        desc: "立即用支付宝登录态拉取账单并入账",
        keywords: ["同步账单", "拉支付宝流水", "更新账单"],
      },
      auto_fetch_on: {
        risk: "write",
        tool: "finance.bills.auto_fetch",
        desc: "开启后台自动同步支付宝账单",
        keywords: ["自动同步账单", "以后自动拉账单", "开启账单同步"],
        params: ["intervalMin", "hour"],
        forwardAction: "on",
      },
      auto_fetch_off: {
        risk: "write",
        tool: "finance.bills.auto_fetch",
        desc: "关闭后台自动同步",
        keywords: ["别自动拉账单", "关闭账单同步", "停止同步账单"],
        forwardAction: "off",
      },
      auto_fetch_status: {
        risk: "read_only",
        tool: "finance.bills.auto_fetch",
        desc: "查看账单自动同步开关与最近结果",
        keywords: ["账单自动同步开着吗", "同步状态"],
        forwardAction: "status",
      },
      bill_parcel_list: {
        risk: "read_only",
        tool: "bill_parcel.list",
        desc: "查邮件/短信识别出的账单与快递条目",
        keywords: ["快递", "取件码", "物流", "账单明细"],
        params: ["category", "days"],
      },
      bill_parcel_summary: {
        risk: "read_only",
        tool: "bill_parcel.summary",
        desc: "汇总账单金额与快递件数",
        keywords: ["话费扣了多少", "快递几件", "账单汇总"],
        params: ["days"],
      },
    },
    properties: {
      ...collectToolProperties(FINANCE_DEEP_CHAT_TOOLS),
      ...collectToolProperties(BILL_PARCEL_CHAT_TOOLS),
      income: { type: "number", description: "budget_estimate 的月收入" },
      rent: { type: "number", description: "budget_estimate 的房租" },
      food: { type: "number", description: "budget_estimate 的餐饮支出" },
      transport: { type: "number", description: "budget_estimate 的交通支出" },
    },
  },
  {
    name: "payment",
    description:
      "支付与钱包统一入口：授权状态、发起支付、确认超限支付、查支付结果、退款、支付记录、授权开关，以及历史商户收款码通道。Agent 不代持资金；未授权先给授权链接，超免密额度必须用户明确确认。",
    defaultAction: "authorization_status",
    actions: {
      pay: {
        risk: "money", approval: "tool_enforced", required: ["amount", "subject"],
        tool: "payment.pay",
        desc: "发起一笔支付（自动走授权→额度→确认→渠道下单）",
        keywords: ["支付", "付款", "买单", "结账", "代付", "扫码付"],
        params: ["amount", "subject"],
      },
      confirm: {
        tool: "payment.pay_confirm",
        risk: "money", approval: "tool_enforced", required: ["confirmToken"],
        desc: "用户明确同意后确认超限支付",
        keywords: ["确认支付", "同意付款", "就付这个", "确认扣款"],
        params: ["confirmToken"],
      },
      resume: {
        risk: "money", approval: "tool_enforced", required: ["intentId"],
        tool: "payment.pay_resume",
        desc: "恢复一笔待继续的支付",
        keywords: ["继续支付", "接着付", "恢复支付"],
        params: ["intentId"],
      },
      status: {
        tool: "payment.pay_status",
        risk: "read_only", required: ["intentId"],
        desc: "向渠道核对支付结果",
        keywords: ["付了吗", "到账没有", "支付状态", "订单状态"],
        params: ["intentId"],
      },
      refund: {
        risk: "money", approval: "required", required: ["intentId"],
        tool: "payment.refund",
        desc: "原路退款",
        keywords: ["退款", "退钱", "退回", "退掉这笔"],
        params: ["intentId"],
      },
      receipt: {
        risk: "read_only",
        tool: "payment.receipt",
        desc: "查看支付记录与合计",
        keywords: ["支付记录", "消费记录", "花了多少", "账单"],
        params: ["limit"],
      },
      authorization_status: {
        risk: "read_only",
        tool: "payment.authorization_status",
        desc: "查看支付授权、额度与渠道可用性",
        keywords: ["授权状态", "额度", "免密", "能不能代付"],
      },
      revoke_authorization: {
        risk: "write", sensitivity: "act_external", approval: "required", required: ["authorizationId"],
        tool: "payment.revoke_authorization",
        desc: "撤销一条支付授权",
        keywords: ["撤销授权", "取消额度", "别再代付"],
        params: ["authorizationId"],
      },
      authorization_link: {
        risk: "write", approval: "tool_enforced",
        tool: "payment.authorization_link",
        desc: "生成支付授权页链接",
        keywords: ["授权链接", "开通额度", "去授权"],
        params: ["channel", "amount"],
      },
      merchant_create: {
        risk: "money", approval: "tool_enforced", required: ["amount", "description"],
        tool: "payment.create_order",
        desc: "历史商户收款码通道：按商户号创建订单并出二维码",
        keywords: ["收款码", "商户下单", "二维码支付", "微信支付", "支付宝支付"],
        params: ["amount", "description"],
      },
      merchant_query: {
        risk: "read_only", required: ["outTradeNo", "provider"],
        tool: "payment.query_order",
        desc: "历史商户订单查询",
        keywords: ["商户订单", "订单号查询", "查这笔订单"],
        params: ["outTradeNo", "provider"],
      },
      methods: {
        risk: "read_only",
        tool: "payment.list_methods",
        desc: "查看可用支付方式与护栏",
        keywords: ["支付方式", "支持哪些支付", "能用什么付"],
      },
    },
    properties: {
      amount: { type: "number", description: "金额（元）" },
      subject: { type: "string", description: "付款事由（如「打车费」）" },
      category: { type: "string", description: "类别，用于授权与护栏判定" },
      bizDomain: {
        type: "string",
        enum: ["travel", "ride", "delivery", "dining", "express", "utility", "shopping", "recharge", "service", "other"],
        description: "业务域",
      },
      bizRefId: { type: "string", description: "业务单据号（幂等/对账用）" },
      merchant: { type: "string", description: "收款方名称" },
      channel: { type: "string", description: "支付渠道；不传为 auto" },
      cashierUrl: { type: "string", description: "已有收银台链接" },
      idempotencyKey: { type: "string", description: "幂等键" },
      intentId: { type: "string", description: "支付意图 id" },
      confirmToken: { type: "string", description: "确认令牌" },
      sync: { type: "boolean", description: "status 时是否向渠道实时同步，默认 true" },
      reason: { type: "string", description: "退款原因" },
      limit: { type: "integer", description: "receipt 返回条数，默认 20" },
      authorizationId: { type: "string", description: "授权 id" },
      provider: { type: "string", enum: ["wechat", "alipay"], description: "历史商户通道的支付提供商" },
      method: { type: "string", enum: ["native", "h5"], description: "历史商户通道的支付方式" },
      description: { type: "string", description: "历史商户通道的商品描述" },
      outTradeNo: { type: "string", description: "历史商户通道的订单号" },
      metadata: { type: "object", description: "历史商户通道的附加元数据" },
    },
  },
  {
    name: "ride_hailing",
    description:
      "打车统一入口：报价、下单、查订单、取消。用户说「叫个车/打车去某地」时先走 quote 报价。\n" +
      "调用时机铁律：用户表达打车意图且给出目的地后**立即 quote**，目的地抄用户原话；" +
      "起点未指定时系统自动推送「选上车点」卡让用户点选，**禁止用文字追问起点/你在哪**。\n" +
      "book 为两阶段确认：先 confirm=false 拿订单摘要+token 并复述给用户，用户明确同意后再 confirm=true+token 真实下单。" +
      "BOOKING_MODE=mock（默认）结果为模拟（simulated=true），必须如实告知用户不是真实订单；Agent 不代付。",
    defaultAction: "quote",
    actions: {
      quote: {
        tool: "ride_hailing.quote",
        risk: "read_only",
        desc: "叫车报价：车型（经济/舒适/商务）+ 预估价，下单前必先报价",
        keywords: ["打车", "叫车", "网约车", "车费", "报价", "去机场", "送我去"],
        params: ["dropoff", "scheduleAt"],
      },
      book: {
        risk: "money", sensitivity: "act_external", approval: "two_phase", required: ["optionId"],
        tool: "ride_hailing.book",
        desc: "下单叫车（两阶段确认；optionId 来自 quote 返回）",
        keywords: ["下单", "叫车出发", "订车", "确认叫车"],
        params: ["optionId", "confirm", "confirmationToken", "passengerPhone"],
      },
      status: {
        tool: "ride_hailing.status",
        risk: "read_only",
        desc: "查行程进度/司机与车牌；不传 orderId 返回最近订单",
        keywords: ["司机到哪", "车牌", "订单状态", "行程进度", "接到我了吗"],
        params: ["orderId"],
      },
      cancel: {
        risk: "write", sensitivity: "act_external", approval: "two_phase", required: ["orderId"],
        tool: "ride_hailing.cancel",
        desc: "取消订单（两阶段确认）",
        keywords: ["取消订单", "不坐了", "取消叫车"],
        params: ["reason"],
      },
    },
    properties: {
      pickup: { type: "string", description: "上车点；仅用户明说了具体地点才传，缺省系统推送「选上车点」卡" },
      dropoff: { type: "string", description: "目的地地址，抄用户原话" },
      city: { type: "string", description: "城市（可选，提高地理编码准确度）" },
      scheduleAt: { type: "string", description: "用车时间（ISO 时间）；缺省立即" },
      provider: { type: "string", description: "provider key（可选，缺省自动选择）" },
      optionId: { type: "string", description: "报价返回的车型选项 id（如 eco/comfort/business）" },
      passengerPhone: { type: "string", description: "乘客电话（live 模式需要；须用户明确提供）" },
      confirm: { type: "boolean", description: "true=阶段二执行；缺省/false=阶段一返回摘要+token" },
      confirmationToken: { type: "string", description: "阶段一返回的确认 token（confirm=true 时必填）" },
      orderId: { type: "string", description: "本地订单号（bkg_ 开头）" },
      reason: { type: "string", description: "取消原因（可选）" },
    },
  },
  {
    name: "flyai",
    description:
      "飞猪（Fliggy）全品类实时检索统一入口：酒店、机票、火车票、景点门票、旅游商品/玩乐、万豪酒店与套餐、自然语言语义搜索。用户日常直接问这些就走这里，不必先做行程规划。\n" +
      "只读检索：不下单、不返回可下单 optionId。要订机票/火车票/酒店或比价，用 travel_booking.search → travel_booking.book。\n" +
      "景点探索与挑选完全由本工具承担（2026-12-13 定稿）：候选用文字转述给用户挑，点名后作为 wishlist 传 travel.plan-itinerary。多天完整行程（住宿组合/逐日安排）由规划编排流承接，本工具不替代规划。\n" +
      "所有筛选条件从用户本次原话提取，没提的不填；价格以飞猪页面为准，体验模式/脱敏价必须如实转告，缺字段不补造。",
    defaultAction: "ai_search",
    actions: {
      search_hotel: {
        risk: "read_only",
        required: ["city"],
        tool: "travel_booking.discover",
        desc: "按城市搜酒店",
        keywords: ["酒店", "住宿", "订房", "有房吗", "民宿", "客栈", "五星级", "附近酒店", "酒店推荐"],
        params: [
          "city", "hotelName", "poiName", "keyword", "hotelStars", "hotelTypes",
          "hotelBedTypes", "maxPrice", "sort", "checkInDate", "checkOutDate", "limit",
        ],
        forwardAction: "hotel",
      },
      search_flight: {
        risk: "read_only",
        required: ["from", "to"],
        tool: "travel_booking.discover",
        desc: "搜机票",
        keywords: ["机票", "航班", "直飞", "国际航班", "航班有哪些", "飞往"],
        params: [
          "from", "to", "departTime", "backDate", "depDateStart", "depDateEnd",
          "backDateStart", "backDateEnd", "journeyType", "transferCity",
          "depHourStart", "depHourEnd", "arrHourStart", "arrHourEnd",
          "maxDurationHour", "code", "seat", "maxPrice", "sort", "limit",
        ],
        forwardAction: "flight",
      },
      search_train: {
        risk: "read_only",
        required: ["from", "to"],
        tool: "travel_booking.discover",
        desc: "搜火车票",
        keywords: ["火车票", "高铁", "动车", "车次", "二等座", "还有票吗"],
        params: [
          "from", "to", "departTime", "backDate", "depDateStart", "depDateEnd",
          "backDateStart", "backDateEnd", "journeyType", "transferCity",
          "depHourStart", "depHourEnd", "arrHourStart", "arrHourEnd",
          "maxDurationHour", "code", "seat", "maxPrice", "sort", "limit",
        ],
        forwardAction: "train",
      },
      search_poi: {
        risk: "read_only",
        required: ["city"],
        tool: "travel_booking.discover",
        desc: "搜景点与门票价",
        keywords: ["景点", "景点门票", "门票多少钱", "门票价格", "主题乐园", "博物馆", "水族馆", "动物园"],
        params: ["city", "keyword", "poiLevel", "category", "limit"],
        forwardAction: "attraction",
      },
      keyword_search: {
        risk: "read_only",
        required: ["query"],
        tool: "travel_booking.discover",
        desc: "关键词搜旅游商品",
        keywords: ["一日游", "周边游", "跟团游", "自由行", "门票套餐", "旅游商品", "玩乐", "旅拍"],
        params: ["query", "limit"],
        forwardAction: "product",
      },
      ai_search: {
        risk: "read_only",
        required: ["query"],
        tool: "travel_booking.discover",
        desc: "自然语言语义搜索",
        keywords: ["带娃去", "有什么推荐", "飞猪搜", "飞猪查", "帮我找"],
        params: ["query", "limit"],
        forwardAction: "auto",
      },
      marriott_hotel: {
        risk: "read_only",
        required: ["city"],
        tool: "travel_booking.discover",
        desc: "搜万豪集团酒店",
        keywords: ["万豪", "万豪酒店", "marriott", "喜来登", "威斯汀", "丽思卡尔顿"],
        params: [
          "city", "hotelName", "keyword", "poiName", "hotelBedTypes",
          "maxPrice", "sort", "checkInDate", "checkOutDate", "limit",
        ],
        forwardAction: "marriott_hotel",
      },
      marriott_package: {
        risk: "read_only",
        tool: "travel_booking.discover",
        desc: "搜万豪酒店套餐",
        keywords: ["万豪套餐", "万豪套餐商品", "酒店套餐", "度假套餐"],
        params: ["query", "keyword", "hotelName", "city", "sort", "limit"],
        forwardAction: "package",
      },
    },
    properties: {
      query: {
        type: "string",
        description: "自然语言查询（keyword_search/ai_search/marriott_package）：如「三亚 一日游」「带娃去迪士尼有什么推荐」。",
      },
      city: { type: "string", description: "城市/目的地（search_hotel/search_poi/marriott_hotel 必填；marriott_package 作省份或城市）。" },
      keyword: { type: "string", description: "定向关键词（可选）：景点名、商品词、酒店特色，如「迪士尼」「海景」。" },
      poiName: { type: "string", description: "酒店商圈/地标（可选），如「外滩」「天河」「亚龙湾」。" },
      hotelName: { type: "string", description: "酒店名（可选，定向查询或万豪套餐）。" },
      from: { type: "string", description: "出发城市（search_flight/search_train 必填）。" },
      to: { type: "string", description: "到达城市（search_flight/search_train 必填）。" },
      departTime: { type: "string", description: "出发日期（可选），YYYY-MM-DD 或完整时间。" },
      backDate: { type: "string", description: "回程日期（往返查询，可选），YYYY-MM-DD。" },
      depDateStart: { type: "string", description: "出发日期范围起（可选，与 departTime 二选一），YYYY-MM-DD。" },
      depDateEnd: { type: "string", description: "出发日期范围止（可选），YYYY-MM-DD。" },
      backDateStart: { type: "string", description: "回程日期范围起（可选），YYYY-MM-DD。" },
      backDateEnd: { type: "string", description: "回程日期范围止（可选），YYYY-MM-DD。" },
      journeyType: { type: "string", enum: ["1", "2"], description: "1=只要直达，2=接受中转（可选）。用户说「直飞」填 1。" },
      transferCity: { type: "string", description: "中转城市（可选，逗号分隔）。用户指定中转地时填。" },
      depHourStart: { type: "number", description: "出发时段起（可选，0-23）。如「上午出发」→ 6。" },
      depHourEnd: { type: "number", description: "出发时段止（可选，0-23）。如「上午出发」→ 12。" },
      arrHourStart: { type: "number", description: "到达时段起（可选，0-23）。" },
      arrHourEnd: { type: "number", description: "到达时段止（可选，0-23）。" },
      maxDurationHour: { type: "number", description: "总时长上限（小时，可选）。用户说「3 小时内到」时填。" },
      checkInDate: { type: "string", description: "入住日期（可选），YYYY-MM-DD。" },
      checkOutDate: { type: "string", description: "退房日期（可选），YYYY-MM-DD。" },
      code: { type: "string", description: "航班号/车次（可选），如 MU5107 / G1027。" },
      seat: { type: "string", description: "舱位/席别（可选），如「经济舱」「二等座」。" },
      maxPrice: { type: "number", description: "最高价（可选，CNY）。用户给预算上限时填。" },
      hotelStars: { type: "string", description: "酒店星级（可选）：1-5 逗号分隔，如「4,5」。" },
      hotelTypes: { type: "string", description: "住宿类型（可选）：hotel / homestay / inn，逗号分隔。" },
      hotelBedTypes: { type: "string", description: "床型（可选）：king / twin / multi，逗号分隔。" },
      sort: {
        type: "string",
        description: "排序（可选）：酒店 price_asc/price_desc/rate_desc/distance_asc/no_rank；机票火车票 1-8（3=价格升序）；万豪套餐 price_asc/price_desc。没表达偏好就不填。",
      },
      poiLevel: { type: "number", description: "景点等级 1-5（可选）；用户说「5A 景区」时填 5。" },
      category: { type: "string", description: "景点类型（可选）：nature/theme park/water park/museum/zoo/aquarium/ancient town/hot spring 等。" },
      limit: { type: "number", description: "最多返回条数（可选，默认 12，上限 20）。" },
    },
  },
  {
    // 购物统一复合入口（2026-12-23 用户定稿）：把 shopping.compare（比价/调研/降价监控）
    // 与 shopping.order.* / shopping.pay.*（搜商品/两阶段下单/查单/取消/支付）收编成
    // 单个常驻入口，按 action 分流。执行器名保持不变（resolveEffectiveToolName 仍归一到
    // shopping.compare / shopping.order.* / shopping.pay.*），下游按真实执行器名消费的
    // 卡片/审计/幂等闸/敏感动作分级不受影响。
    name: "shopping",
    description:
      "🛒 购物统一入口：比价找货、降价监控、搜商品、真实下单（两阶段确认）、查订单物流、快递单号查询追踪、取消订单、支付状态。\n" +
      "价格只认工具回执里真实抓取的结果（带平台/链接/抓取时刻），没取到就如实说没取到，绝不能编价。\n" +
      "默认 action=prices 只读比价：用户说「比价/哪个平台便宜/帮我看看多少钱」直接走它，不要先去 web_search 凑价格；" +
      "免登录平台与已登录平台自动组池，未登录也能先出真实候选价，需要登录的平台在回执 missingPlatforms 里如实标注。\n" +
      "order_place / order_cancel 是两阶段确认：先 confirm=false 拿摘要+token 复述给用户，用户明确同意后再 confirm=true+token；" +
      "pay_submit 代付前必须先复述订单摘要并得到用户明确同意。\n" +
      "查快递分两种：平台订单号（带 platform）走 order_track；纯快递单号/运单号（如 SF1234567890、没有平台）走 parcel_track（查轨迹并接入后台持续追踪，状态变化主动提醒）。",
    defaultAction: "prices",
    actions: {
      prices: {
        risk: "read_only",
        tool: "shopping.compare",
        forwardAction: "prices",
        desc: "跨平台同款比价找最低价",
        keywords: ["比价", "哪个平台便宜", "哪家便宜", "最低价", "多少钱", "价格对比", "比一下价", "哪个划算"],
        params: ["query", "platforms", "maxPrice", "sort", "limit"],
      },
      research: {
        risk: "read_only",
        required: ["topic"],
        tool: "shopping.compare",
        forwardAction: "research",
        desc: "保险/服务类调研对比",
        keywords: ["保险对比", "保险比价", "套餐对比", "服务对比", "条款对比", "宽带对比", "调研对比", "哪个好"],
        params: ["topic", "limit"],
      },
      watch_add: {
        risk: "write",
        required: ["query", "platform", "targetPrice"],
        tool: "shopping.compare",
        forwardAction: "watch_add",
        desc: "加降价监控，到价主动提醒",
        keywords: ["降价提醒", "降到", "到价提醒", "盯着价格", "降了告诉我", "价格监控", "降价告诉我"],
        params: ["query", "platform", "targetPrice"],
      },
      watch_remove: {
        risk: "write",
        tool: "shopping.compare",
        forwardAction: "watch_remove",
        desc: "移除一条降价监控",
        keywords: ["取消降价监控", "别监控了", "移除监控", "删掉监控", "不用盯着了"],
        params: ["watchId", "query"],
      },
      watch_list: {
        risk: "read_only",
        tool: "shopping.compare",
        forwardAction: "watch_list",
        desc: "查看当前降价监控列表",
        keywords: ["监控列表", "我监控了哪些", "降价监控有哪些", "还在监控什么"],
      },
      order_search: {
        risk: "read_only",
        required: ["platform", "query"],
        tool: "shopping.order.search",
        desc: "在指定平台搜商品列表",
        keywords: ["淘宝搜", "京东找", "去美团搜", "在拼多多找", "搜商品", "找一下这个商品", "单平台搜索"],
        params: ["platform", "query", "filters"],
      },
      order_place: {
        risk: "money",
        sensitivity: "act_external",
        approval: "two_phase",
        required: ["platform", "item"],
        tool: "shopping.order.place",
        desc: "真实下单（两阶段确认）",
        keywords: ["下单", "帮我买", "买这个", "去结算", "提交订单", "购买这个", "拍下"],
        params: ["platform", "item", "quantity", "confirm", "confirmationToken"],
      },
      order_track: {
        risk: "read_only",
        required: ["platform"],
        tool: "shopping.order.track",
        desc: "查订单状态与物流进度",
        keywords: ["物流", "快递到哪了", "订单状态", "查订单", "发货了吗", "到哪了"],
        params: ["platform", "orderId"],
      },
      parcel_track: {
        risk: "write",
        required: ["trackingNo"],
        tool: "parcel.track",
        desc: "查快递单号并开始后台追踪（状态变化主动提醒）",
        keywords: [
          "查快递",
          "查一下快递",
          "查快递单号",
          "查单号",
          "帮我查快递",
          "快递单号",
          "运单号",
          "运单",
          "帮我盯着这个快递",
          "盯着快递",
          "包裹到哪了",
        ],
        params: ["trackingNo", "com", "phoneTail"],
      },
      order_cancel: {
        risk: "write",
        sensitivity: "act_external",
        approval: "two_phase",
        required: ["platform", "orderId"],
        tool: "shopping.order.cancel",
        desc: "取消订单（两阶段确认）",
        keywords: ["取消订单", "不想要了", "取消购买", "退掉订单", "别发货了"],
        params: ["platform", "orderId", "confirm", "confirmationToken"],
      },
      order_list: {
        risk: "read_only",
        tool: "shopping.order.list",
        desc: "查看本地订单列表（我买过什么）",
        keywords: ["我买过什么", "订单列表", "我的订单", "之前下的单", "历史订单"],
        params: ["platform", "includeFinished", "limit"],
      },
      pay_submit: {
        risk: "money",
        sensitivity: "act_external",
        approval: "tool_enforced",
        required: ["orderId"],
        tool: "shopping.pay.submit",
        desc: "支付宝收银台代付（用户本人确认扣款）",
        keywords: ["代付", "支付宝付款", "去支付", "帮我付", "付款"],
        params: ["orderId"],
      },
      pay_check: {
        risk: "read_only",
        required: ["orderId"],
        tool: "shopping.pay.check",
        desc: "查询订单支付状态并同步",
        keywords: ["付了没", "支付状态", "付成功了吗", "确认支付结果", "订单付了吗"],
        params: ["orderId"],
      },
    },
    properties: {
      query: {
        type: "string",
        description:
          "商品关键词（prices / watch_add / order_search 必填）。prices 尽量带品牌+规格（如「伊利纯牛奶 250ml*24盒」）提高同款归一准确度。",
      },
      platforms: {
        type: "array",
        items: { type: "string", enum: SHOPPING_PLATFORM_ENUM },
        description:
          "prices 参比平台。**一般留空**：服务端自动组池（免登录平台保底出真实价 + 已登录平台 + 缺登录态平台在回执标注待登录）；" +
          "仅当用户明确限定「只在某几家比」或外卖/演出票务时才传（外卖/闪购→meituan，演出→damai/maoyan）。",
      },
      maxPrice: { type: "number", description: "prices：价格上限（CNY），过滤超预算商品。" },
      sort: {
        type: "string",
        enum: ["default", "price_asc", "price_desc", "sales"],
        description: "prices / order_search：排序方式，默认 price_asc（价格升序）。",
      },
      limit: {
        type: "integer",
        description:
          "prices 每平台条数（默认 5，最大 10）；research 资料条数（默认 8，最大 12）；order_list 返回条数（默认 10，最大 50）。",
      },
      topic: {
        type: "string",
        description: "research 必填：调研主题，写具体（如「平安 e 生保 vs 好医保 长期医疗 保费 对比」）。",
      },
      platform: {
        type: "string",
        enum: SHOPPING_PLATFORM_ENUM,
        description:
          `平台 id（watch_add / order_search / order_place / order_track / order_cancel 必填；order_list 可选过滤）。${shoppingPlatformGlossary()}。`,
      },
      targetPrice: { type: "number", description: "watch_add 必填：降价目标（CNY），当前价 ≤ 目标价时提醒。" },
      watchId: { type: "string", description: "watch_remove：要移除的监控 id 或监控关键词。" },
      filters: {
        type: "object",
        properties: {
          maxPrice: { type: "number", description: "order_search：价格上限（CNY）。" },
          sort: { type: "string", enum: ["default", "price_asc", "price_desc", "sales"], description: "order_search：排序方式。" },
          limit: { type: "integer", description: "order_search：返回条数上限，默认 5，最大 10。" },
        },
        description: "order_search：过滤与排序（可选）。",
      },
      item: {
        type: "string",
        description:
          "order_place 必填：商品描述或商品详情页 URL（URL 直接打开该商品页；描述则先按关键词找第一个匹配商品）。",
      },
      quantity: { type: "integer", description: "order_place：购买数量，默认 1，上限 99。" },
      confirm: {
        type: "boolean",
        description:
          "order_place / order_cancel：false 或缺省=阶段一（走到结算页/生成取消 token，返回摘要+token）；true=阶段二（带 confirmationToken 真实提交）。",
      },
      confirmationToken: {
        type: "string",
        description: "order_place / order_cancel 阶段一返回的确认 token，仅在 confirm=true 时必填。",
      },
      orderId: {
        type: "string",
        description:
          "order_track：订单号（可选，不传返回最近订单）；order_cancel：要取消的订单号（必填）；pay_submit / pay_check：本地单号 so_*（pay_check 也支持平台单号）。",
      },
      includeFinished: { type: "boolean", description: "order_list：是否包含已完成/已取消/已失败终态订单，默认 true。" },
      ...collectToolProperties([PARCEL_TRACK_CHAT_TOOL]),
    },
  },
];

/**
 * 旧工具名 → 复合 action 的兼容别名表（自动从 COMPOSITE_SPECS 派生）。
 *
 * 只做「名字归一」，不做语义打分：模型按旧提示词/历史习惯把 `action` 填成
 * `search_images` 这类原工具名时，直接映射到对应分支，而不是被当成非法值
 * 静默降级到 defaultAction（曾导致「找图」实际执行 search_web 只回文本）。
 */
const COMPOSITE_ACTION_ALIASES: Record<string, Record<string, string>> = (() => {
  const out: Record<string, Record<string, string>> = {};
  for (const spec of COMPOSITE_SPECS) {
    const map: Record<string, string> = Object.create(null);
    const targets = new Map<string, string[]>();
    for (const [action, actionSpec] of Object.entries(spec.actions)) {
      map[action] = action;
      for (const alias of new Set([actionSpec.tool, actionSpec.tool.replace(/\./g, "_")])) {
        targets.set(alias, [...(targets.get(alias) ?? []), action]);
      }
    }
    for (const [alias, actions] of targets) {
      if (actions.length === 1 && !Object.hasOwn(map, alias)) map[alias] = actions[0];
    }
    out[spec.name] = map;
  }
  return out;
})();

/** action 归一：合法 action 或旧工具名别名 → 标准 action；未知返回 null。 */
export function normalizeCompositeAction(
  toolName: string,
  rawAction: unknown,
): string | null {
  const map = Object.hasOwn(COMPOSITE_ACTION_ALIASES, toolName) ? COMPOSITE_ACTION_ALIASES[toolName] : undefined;
  if (!map) return null;
  const key = typeof rawAction === "string" ? rawAction.trim() : "";
  if (!key) return null;
  return Object.hasOwn(map, key) ? map[key] : null;
}

/**
 * 复合调用 → 真实执行器名（下游语义判断的唯一依据）。
 *
 * 媒体卡、搜索卡、状态行、预算/超时、缓存族等消费方都按**真实执行器名**
 * 匹配；复合工具名只出现在模型接口层。非复合工具原样返回。
 */
export function resolveEffectiveToolName(
  toolName: string,
  input?: Record<string, unknown>,
): string {
  const spec = compositeByName.get(toolName.trim().toLowerCase());
  if (!spec) return getCompositeCapability(toolName, input)?.effectiveTool ?? toolName;
  const action = resolveCompositeAction(spec.name, input ?? {});
  const target = action ? spec.actions[action]?.tool : undefined;
  return target ?? toolName;
}

/**
 * 展示用 schema 与检索语料分离（2026-12-01）：
 *   - 发给模型的 description 只留「定位一句 + 动作=一句话」；
 *   - 完整分支文本（含原工具名、触发语、必填）注册到检索旁路，
 *     BM25 / embedding 仍按原文召回 —— 瘦身不得打穿召回。
 */
export const COMPOSITE_CHAT_TOOLS: ChatCompletionTool[] = COMPOSITE_SPECS.map((spec) => {
  const tool = buildSchema(spec);
  registerToolSearchText(
    tool,
    `${spec.description}\n【action 选择】${branchDetailText(spec)}`,
  );
  return tool;
});

const compositeByName = new Map(COMPOSITE_SPECS.flatMap((spec) => [
  [spec.name, spec] as const, [spec.name.replace(/\./g, "_"), spec] as const,
]));
export function isCompositeToolName(name: string): boolean {
  return compositeByName.has(name.trim().toLowerCase());
}

/** Preserve available branches' semantic cues when runtime projection removes other actions. */
export function describeAvailableCompositeActions(name: string, available: readonly string[]): string {
  const spec = compositeByName.get(name);
  if (!spec) return name;
  const allowed = new Set(available);
  const schema = buildSchema({ ...spec, description: `${spec.name} 当前可用能力如下，按 action 选择。`,
    actions: Object.fromEntries(Object.entries(spec.actions).filter(([action]) => allowed.has(action))) });
  return schema.type === "function" ? schema.function.description ?? name : name;
}

/** Full retrieval cues for the surviving actions; display compression must not erase them. */
export function getAvailableCompositeSearchText(name: string, available: readonly string[]): string {
  const spec = compositeByName.get(name);
  if (!spec) return name;
  const allowed = new Set(available);
  return `${name} 当前可用能力如下\n${branchDetailText({ ...spec,
    actions: Object.fromEntries(Object.entries(spec.actions).filter(([action]) => allowed.has(action))) })}`;
}

function manifestFor(spec: CompositeSpec, action: string): CapabilityManifest {
  const item = spec.actions[action]!;
  const sensitivity = item.sensitivity ?? (item.risk === "read_only" ? "read" : item.risk === "money" ? "act_external" : "act_internal");
  return {
    exposedTool: spec.name, action, effectiveTool: item.tool, risk: item.risk, sensitivity,
    approval: item.approval ?? (sensitivity === "act_external" ? "required" : "none"),
    idempotency: item.risk === "money" || item.risk === "irreversible" ? "required" : "none",
    inputSchema: { type: "object", properties: spec.properties, required: item.required ?? [], additionalProperties: true },
    aliases: [action, item.tool, item.tool.replace(/\./g, "_")], resultContract: "tool-result-v1",
  };
}

export const COMPOSITE_CAPABILITIES: readonly CapabilityManifest[] = COMPOSITE_SPECS.flatMap(
  (spec) => Object.keys(spec.actions).map((action) => manifestFor(spec, action)),
);
const capabilitiesByTarget = new Map<string, CapabilityManifest[]>();
for (const capability of COMPOSITE_CAPABILITIES) {
  for (const name of new Set([capability.effectiveTool, capability.effectiveTool.replace(/\./g, "_")])) {
    capabilitiesByTarget.set(name, [...(capabilitiesByTarget.get(name) ?? []), capability]);
  }
}

/** Same policy for the exposed entry and direct target; forwardAction disambiguates shared targets. */
export function getCompositeCapability(toolName: string, input: Record<string, unknown> = {}): CapabilityManifest | null {
  toolName = toolName.trim().toLowerCase();
  const spec = compositeByName.get(toolName);
  if (spec) {
    const resolution = resolveCompositeActionDetailed(spec.name, input);
    return resolution.status === "resolved" ? manifestFor(spec, resolution.action) : null;
  }
  const candidates = capabilitiesByTarget.get(toolName) ?? [];
  if (candidates.length <= 1) return candidates[0] ?? null;
  return candidates.find((item) => compositeByName.get(item.exposedTool)?.actions[item.action]?.forwardAction === input.action) ?? null;
}

export type ResolvedCompositeCall =
  | { ok: true; capability: CapabilityManifest; resolution: ActionResolution; input: Record<string, unknown> }
  | { ok: false; errorCode: "INVALID_ACTION" | "AMBIGUOUS_ACTION" | "VALIDATION_ERROR"; error: string; candidates?: string[]; details?: string[] };

/**
 * 参数校验错误自解释化（2026-12-19）。
 *
 * 病灶：原先只回 `{errorCode:"VALIDATION_ERROR", error:"Invalid web_search.weather input",
 * details:["$.place: required"]}`。对能力有限的模型这等于「只说错了、不说怎么改」，
 * 修复率低——一次参数错就白烧一整次 LLM 往返（成稿类还要再叠加 17–25s 工具延迟），
 * 还会引发「换个工具再试」「先道个歉收尾」这类返工分支。
 *
 * 做法：把校验错误翻译成**可照抄的修复指引**。字段说明直接引用 schema.description
 * （它本就写着示例，如 place 的「北海一周天气」→ place:'北海'），可选值直接列 enum，
 * 最后给一个补齐后的最小正确示例。纯确定性拼装：零 LLM 成本、零额外调用。
 */
function buildRepairableValidationError(
  toolName: string,
  action: string,
  schema: Record<string, unknown>,
  details: string[],
): string {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const clip = (value: unknown, max = 160): string => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };
  const lines: string[] = [];
  for (const detail of details.slice(0, 6)) {
    const matched = /^\$\.([A-Za-z0-9_]+)(?::\s*(.*))?$/.exec(detail.trim());
    if (!matched) {
      lines.push(clip(detail));
      continue;
    }
    const field = matched[1]!;
    const reason = (matched[2] ?? "").trim();
    const prop = properties[field] ?? {};
    const desc = clip(prop.description ?? "");
    if (reason === "required") {
      lines.push(`缺必填参数 ${field}${desc ? `：${desc}` : ""}`);
    } else if (reason.includes("invalid enum")) {
      const allowed = Array.isArray(prop.enum) ? prop.enum.map(String) : [];
      lines.push(`${field} 只能填 ${allowed.join(" / ")}${desc ? `；${desc}` : ""}`);
    } else if (reason.startsWith("expected")) {
      lines.push(`${field} 类型应为 ${reason.replace(/^expected\s*/, "")}${desc ? `：${desc}` : ""}`);
    } else if (reason.includes("unexpected property")) {
      lines.push(`没有 ${field} 这个参数；本工具可用参数：${Object.keys(properties).join(" / ")}`);
    } else {
      lines.push(`${field}：${reason}${desc ? `（${desc}）` : ""}`);
    }
  }
  const example: Record<string, unknown> = { action };
  for (const field of required) {
    if (field === "action") continue;
    const prop = properties[field] ?? {};
    const fromDesc = /[「'"]([^」'"]{1,24})[」'"]/.exec(String(prop.description ?? ""))?.[1];
    if (fromDesc) example[field] = fromDesc;
  }
  const hints = [`${toolName}(action=${action}) 参数校验未通过。按下面改完直接重发这一次调用，不要改成别的工具、也不用重新查已有结果：`];
  for (const line of lines) hints.push(`· ${line}`);
  if (Object.keys(example).length > 1) hints.push(`可照抄的写法：${JSON.stringify(example)}`);
  else if (required.length) {
    const missing = required
      .filter((field) => field !== "action")
      .map((field) => {
        const desc = clip((properties[field] ?? {}).description ?? "", 40);
        return desc ? `${field}（${desc}）` : field;
      });
    hints.push(`本次需要补齐的必填参数：${missing.join(" / ")}`);
  }
  return hints.join("\n");
}

/** 把内部解析原因的英文串翻成模型能直接用的中文（模型弱时英文原因等于没说）。 */
function localizedActionReason(reason: string): string {
  if (reason.startsWith("未知 action")) return reason;
  if (reason.includes("explicit action required")) return "这个请求能对上不止一个分支，必须显式指定 action";
  if (reason.includes("no safe read-only default")) return "缺少 action，且没有可直接使用的只读默认分支";
  if (reason.includes("non-empty string")) return "action 必须是非空字符串";
  if (reason.startsWith("Unknown composite")) return `未知工具 ${reason.split(":")[1]?.trim() ?? ""}`;
  return reason;
}

/**
 * action 选错/含糊时的提示（2026-12-19）。
 *
 * 原先只列 `可用 action: a / b / c`——对能力有限的模型，光有名字仍选不对分支
 * （不知道该用哪个，于是退回凭知识作答或换工具重试）。这里把每个 action 的
 * 一句话用途（spec 里本就维护的 desc）一并给出，并在已知候选上标注，等于把
 * 「分词表」变成「选择题选项」。纯确定性拼装，不增加任何调用。
 */
function buildActionChoiceHint(
  spec: CompositeSpec,
  reason: string,
  candidates: readonly string[] | undefined,
): string {
  const clip = (value: unknown, max = 60): string => {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };
  const preferred = new Set(candidates ?? []);
  const entries = Object.entries(spec.actions);
  // 只有「确实收窄到子集」时才标注候选：invalid 分支返回的是全部 action，
  // 全标一遍等于没标，反而让模型以为每个都对。
  const narrowed = preferred.size > 0 && preferred.size < entries.length;
  const lines = [`${localizedActionReason(reason)}。${spec.name} 的 action 按用途选一个：`];
  for (const [action, item] of entries.slice(0, 8)) {
    const mark = narrowed
      ? preferred.size === 1 && preferred.has(action)
        ? "（按你的问题看是这一项）"
        : preferred.has(action)
          ? "（候选）"
          : ""
      : "";
    lines.push(`· ${action}${mark}：${clip((item as { desc?: string }).desc ?? "")}`);
  }
  if (entries.length > 8) lines.push(`· 另有 ${entries.length - 8} 个 action，见工具说明`);
  lines.push(`重发时务必带上 action 字段，例如 {"action":"${entries[0]?.[0] ?? "..."}"}。`);
  return lines.join("\n");
}

/** Resolve once before any side effect. The registry still gates both wrapper and target. */
export function resolveCompositeCall(toolName: string, input: Record<string, unknown>): ResolvedCompositeCall | null {
  const spec = compositeByName.get(toolName.trim().toLowerCase());
  if (!spec) return null;
  const resolution = resolveCompositeActionDetailed(spec.name, input);
  if (resolution.status !== "resolved") return {
    ok: false, errorCode: resolution.status === "invalid" ? "INVALID_ACTION" : "AMBIGUOUS_ACTION",
    error: buildActionChoiceHint(spec, resolution.reason, resolution.candidates),
    candidates: resolution.candidates,
  };
  const capability = manifestFor(spec, resolution.action);
  const raw = withoutAction(input);
  const validationInput = { ...raw };
  for (const [from, to] of [["location", "city"], ["symbol", "symbols"], ["count", "limit"], ["timeout_ms", "timeoutMs"]]) {
    if (!hasValue(validationInput[to]) && hasValue(raw[from])) validationInput[to] = raw[from];
  }
  const details = validateCapabilityInput(validationInput, capability.inputSchema);
  if (details.length) return {
    ok: false, errorCode: "VALIDATION_ERROR",
    error: buildRepairableValidationError(spec.name, resolution.action, capability.inputSchema, details),
    details,
  };
  const actionSpec = spec.actions[resolution.action]!;
  if (actionSpec.forwardAction) raw.action = actionSpec.forwardAction;
  return { ok: true, capability, resolution, input: adaptForwardInput(capability.effectiveTool, raw) };
}

/** 供测试/巡检读取的复合工具与 action 声明。 */
export const COMPOSITE_ACTION_SPECS: ReadonlyArray<{
  name: string;
  defaultAction: string;
  actions: ReadonlyArray<{ action: string; tool: string }>;
}> = COMPOSITE_SPECS.map((spec) => ({
  name: spec.name,
  defaultAction: spec.defaultAction,
  actions: Object.entries(spec.actions).map(([action, s]) => ({ action, tool: s.tool })),
}));

/** 被复合收编、不再对模型暴露的细分工具体名。 */
export const COMPOSITE_ABSORBED_TOOL_NAMES: ReadonlySet<string> = new Set(
  COMPOSITE_SPECS.flatMap((spec) => Object.values(spec.actions).map((a) => a.tool)),
);

/**
 * 细分工具名 → 所属复合工具 + 动作（自动从 COMPOSITE_SPECS 派生）。
 *
 * 用途：forcedSkills 传的是技能/旧工具名（如 `travel.plan-itinerary`），模型侧
 * 只暴露复合工具 `travel`（action=plan）；按名精确匹配永远落空（2026-12-19
 * 真机核查：强制技能「保证可见」分支对旅行规划实际是空操作，仅靠 travel 常驻兜底）。
 */
const ABSORBED_TOOL_INVOCATIONS: ReadonlyMap<string, { tool: string; action: string }> = (() => {
  const map = new Map<string, { tool: string; action: string }>();
  for (const spec of COMPOSITE_SPECS) {
    for (const [action, actionSpec] of Object.entries(spec.actions)) {
      if (!map.has(actionSpec.tool)) map.set(actionSpec.tool, { tool: spec.name, action });
    }
  }
  // travel 复合工具定义在 capability-modules/travel（不走 COMPOSITE_SPECS），补进来：
  // travel.plan-itinerary → { tool: "travel", action: "plan" } 等 12 个动作。
  // 例外：travel.navigate 同时是独立暴露的工具（见 TRAVEL_CHAT_TOOLS），forcedSkills
  // 点名它时按自身工具名即可命中，不折成 travel(action=navigate)。
  const travelExposedToolNames = new Set(
    TRAVEL_CHAT_TOOLS.map((t) => (t.type === "function" ? t.function?.name ?? "" : "")).filter(Boolean),
  );
  for (const [action, skill] of Object.entries(TRAVEL_ACTION_SKILLS)) {
    if (travelExposedToolNames.has(skill)) continue;
    if (!map.has(skill)) map.set(skill, { tool: TRAVEL_TOOL_NAME, action });
  }
  return map;
})();

/** 细分工具/技能名归一到复合工具调用形态；非收编名返回 undefined。 */
export function compositeInvocationForAbsorbedTool(
  toolName: string,
): { tool: string; action: string } | undefined {
  return ABSORBED_TOOL_INVOCATIONS.get(toolName.trim());
}

/**
 * 例外：语义与 prompt 强绑定、下游有确定性回执消费的细分入口必须同时暴露给模型。
 *
 * 2026-12-18 语音入口收口：原 `voice` 复合工具与常驻 `voice.send_message` 重复暴露，
 * 模型在两者间漏填 action 时会退回正文伪调用（`[voice_send_message]\ntext: …`）。
 * 现删除 `voice` 复合工具，`voice.send_message` 直接常驻、不再被复合收编（不在
 * COMPOSITE_ABSORBED_TOOL_NAMES 中，无需白名单）；本集合保留给未来收编例外场景。
 *
 * 根因（天气，2026-11-21）：prompt 4️⃣ 曾明写「天气：weather.get_local」，卡链路也只认
 * `effectiveTool === "weather.get_local"` 的回执（weather.scene.ts）。但复合收编后模型
 * 只看得到 `web_search`，且 `resolveCompositeAction` 不再按关键词打分——模型选 `web`
 * 分支或直接凭知识作答时天气回执为空，天气卡恒不出，用户只拿到一段文字。
 * 2026-12-14：天气收敛为单入口——prompt 与 schema 都只写 `web_search(action=weather)`，
 * 独立的 weather.get_local 工具面已删除（执行器保留，是 weather 分支的后端；
 * effectiveTool 仍归一到 weather.get_local，天气卡链路不变）。
 */
export const DIRECTLY_EXPOSED_COMPOSITE_TOOLS: ReadonlySet<string> = new Set();

/**
 * 解析 action：显式合法值 > 参数签名 > 只读兜底分支。
 *
 * 语义判断交给模型：分支适用场景写在 schema 描述里，模型按描述选择。
 * 这里只保留两类确定性证据——模型显式给出的 action，以及模型已经结构化
 * 填进参数的意图（url→parse_video、question→web_fetch.inspect）。
 * 不再按自然语言关键词打分：措辞歧义应由模型重选，服务端猜只会掩盖问题。
 */
export function resolveCompositeAction(
  toolName: string,
  input: Record<string, unknown>,
): string | null {
  const resolved = resolveCompositeActionDetailed(toolName, input);
  return resolved.status === "resolved" ? resolved.action : null;
}

export function resolveCompositeActionDetailed(toolName: string, input: Record<string, unknown>): ActionResolution {
  const spec = compositeByName.get(toolName.trim().toLowerCase());
  if (!spec) return { status: "invalid", candidates: [], reason: `Unknown composite: ${toolName}` };
  if (input.action !== undefined && (typeof input.action !== "string" || !input.action.trim())) return { status: "invalid", candidates: Object.keys(spec.actions), reason: "action must be a non-empty string" };
  const explicit = typeof input.action === "string" ? input.action.trim() : "";
  if (explicit) {
    // 显式给了 action 就只认它：合法值或旧工具名别名；无法识别时返回 null，
    // 由 handler 明确报错——绝不静默降级到 defaultAction（会掩盖模型选错分支）。
    const action = normalizeCompositeAction(spec.name, explicit);
    return action ? { status: "resolved", action, mode: "explicit" } : { status: "invalid", candidates: Object.keys(spec.actions), reason: `未知 action: ${explicit}` };
  }

  let best: string[] = [];
  let bestScore = 0;
  for (const [action, actionSpec] of Object.entries(spec.actions)) {
    let score = 0;
    for (const param of actionSpec.params ?? []) {
      if (hasValue(input[param])) score += 3;
    }
    if (score > bestScore) {
      best = [action];
      bestScore = score;
    } else if (score > 0 && score === bestScore) {
      best.push(action);
    }
  }
  if (best.length === 1 && spec.actions[best[0]].risk === "read_only") return { status: "resolved", action: best[0], mode: "inferred" };
  if (best.length > 0) return { status: "ambiguous", candidates: best, reason: "Missing action: explicit action required for ties or side effects" };
  if (spec.actions[spec.defaultAction]?.risk === "read_only") return { status: "resolved", action: spec.defaultAction, mode: "default" };
  return { status: "ambiguous", candidates: Object.keys(spec.actions), reason: "Missing action: no safe read-only default" };
}

/**
 * 复合参数 → 执行器参数适配（2026-11-14 接线审计）。
 *
 * 复合层声明的字段名必须与底层执行器一致，透传才不丢参。本函数归一两类残留：
 * 1) 模型按历史习惯传的旧字段名（location/symbol/count/timeout_ms）；
 * 2) 复合层语义名与执行器实现名不同源的（navigate 的 url/goal → startUrl/goalKeywords）。
 * 丢参后果分级：weather 查错城市、quote 直接报错、images/timeout 静默降级——
 * 全部在此收口，不再各自为战。
 */
function adaptForwardInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  const pickRename = (from: string, to: string): Record<string, unknown> | null => {
    if (hasValue(input[to]) || !hasValue(input[from])) return null;
    const { [from]: legacy, ...rest } = input;
    return { ...rest, [to]: legacy };
  };
  switch (tool) {
    case "weather.get_local":
      // 旧字段 location → place（2026-12-11 起地点统一走 place；city 只作消歧）
      return pickRename("location", "place") ?? input;
    case "market.quote":
      return pickRename("symbol", "symbols") ?? input;
    case "search_images":
      return pickRename("count", "limit") ?? input;
    case "http.request":
      return pickRename("timeout_ms", "timeoutMs") ?? input;
    case "info.navigate_site": {
      const adapted = { ...input };
      if (!hasValue(adapted.startUrl) && hasValue(adapted.url)) adapted.startUrl = adapted.url;
      if (!hasValue(adapted.goalKeywords) && hasValue(adapted.goal)) {
        adapted.goalKeywords = String(adapted.goal)
          .split(/[,，、\s]+/)
          .filter(Boolean);
      }
      delete adapted.url;
      delete adapted.goal;
      return adapted;
    }
    default:
      return input;
  }
}

/** 注册复合执行器到 ToolRegistry（在旧执行器注册完成后调用）。 */
export function registerCompositeTools(registry: ToolRegistry): void {
  for (const spec of COMPOSITE_SPECS) {
    const handler: ToolHandler = async (input, context) => {
      const resolved = resolveCompositeCall(spec.name, input)!;
      if (!resolved.ok) {
        // 业务失败标记（ok:false）必须回流：执行层只认抛异常，下游按
        // isBusinessFailurePayload 判 error，否则失败会被包装成「成功但没数据」。
        return {
          ...resolved,
        };
      }
      const result = await registry.execute(resolved.capability.effectiveTool, resolved.input, context);
      // 透传底层 ok：被收编执行器失败时，复合层不能伪装成功（否则不重试、不报错）。
      // 仅显式 ok:false 视为失败，兼容旧 handler 返回裸结果的形态。
      if (result.ok !== false) return result.result;
      const payload =
        result.result && typeof result.result === "object" && !Array.isArray(result.result)
          ? (result.result as Record<string, unknown>)
          : { error: String(result.result ?? "工具执行失败") };
      return { ...payload, ok: false };
    };
    registry.register(spec.name, handler);
  }
}
