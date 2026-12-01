/**
 * browser_task 的意图元数据（只用于检索调权，**不再用作可见性开关**）。
 *
 * 去硬编码的关键区别在这里：旧 `agent-browser/intent.ts` 同时承担两件事——
 * BM25 调权 + 关键词命中就把整族工具塞进候选（`AGENT_BROWSER_CATEGORY_MAPPING`）。
 * 后者等于「用户说出'浏览器'三个字才允许调浏览器」，既漏召回（说"帮我把这页填了"
 * 不含关键词）又会反向诱导（说了词就硬上浏览器）。
 *
 * 现在：`browser_task` 常驻在工具面上（residency.ts），模型始终可见、按目标自决；
 * 本文件只提供语义标签，帮助它在被检索/被描述时排在合适位置。
 */
import type { ToolIntentRule } from "../../tool-search/intent-metadata.js";

export const BROWSER_TASK_INTENT_RULES: ToolIntentRule[] = [
  {
    exact: "browser_task",
    metadata: {
      aliases: [
        "browser task", "web automation", "operate website", "fill form", "click through",
        "log in to site", "check account page", "book on website",
        "浏览器任务", "网页操作", "帮我操作网页", "帮我填表", "帮我登录网站",
        "帮我在网页上下单", "帮我点", "去网站上办", "进后台看", "查我的订单",
        "抓取动态页面", "需要登录才能看",
      ],
      negativeAliases: [
        "search web", "read article", "fetch page", "summarize url", "news",
        "写代码", "总结文章", "搜一下", "看新闻",
      ],
      examples: [
        "帮我在携程查一下下周三贵阳到北京的机票，要最低价和航班号",
        "登录我的京东，看看那个订单发货了没有",
        "去这个网站把报名表填了，姓名手机号我发你",
        "帮我在这页点开「我的订单」把最近一笔的金额读出来",
        "把这个网页的搜索结果翻到第三页，看看有没有更便宜的",
      ],
      negativeExamples: [
        "帮我搜一下今天的新闻",
        "读一下这个链接讲了什么",
        "帮我写个爬虫脚本",
      ],
    },
  },
];
