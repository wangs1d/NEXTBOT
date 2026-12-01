import type { ChatCompletionTool } from "openai/resources/chat/completions";

/**
 * 浏览器任务（browser_task）—— 对外**唯一**的浏览器入口。
 *
 * 与旧 `agent_browser`（9 个原子动作）的根本区别：
 *   - 主 Agent 给的是**目标**，不是步骤。找元素、点哪个 ref、失败换路径、
 *     什么时候该停下找人，全部由 Worker（浏览器子 Agent）自己决定；
 *   - 回执是**结论 + 事实 + 证据**，不是「当前页 120 个可交互元素」。
 *
 * 为什么合并成一个：主模型每步都要重新读一遍页面快照（≈1.2k token）并重新推理
 * 下一步，一个 12 步任务就是 12 次主模型往返 + 15k~40k 额外输入 token，页面噪声
 * 还会持续污染后续对话。把执行循环搬进 Worker 后，主模型只付 1 次委派 + 1 次验收。
 *
 * 安全：写动作（click/type）在 Worker 内部过风险分级，high 风险（提交/支付/删除/
 * 高风险站点）**必须**用户确认——首次调用会返回 blocked_human 让你去问用户，
 * 用户同意后用 confirmHighRisk=true（可带 confirmScope 限定目标）重发同一条任务。
 */
export const BROWSER_TASK_CHAT_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "browser_task",
      description:
        "把一件「要在网页上操作」的事交给浏览器子 Agent 完成：它自己开页、找元素、点/填、失败自纠错、必要时停下找人。\n" +
        "**只给目标与验收口径，不要列 click/type 步骤**（列了也执行不了，Worker 不接受步骤指令）。\n" +
        "返回：结论 answer（可直接引用）+ 结构化 facts（价格/单号/时间等）+ 证据（落地 URL/截图）+ 步数与耗时。\n" +
        "何时用：需要登录态、需要点按钮/填表单/翻页、单页抓取拿不到信息（动态渲染/需交互）。\n" +
        "何时不要用：只读一篇文章/一次搜索 → 用 web_fetch / web_search（更快更省）；纯计算/写作不涉及网页。\n" +
        "登录墙/验证码/支付确认：Worker 会自己停下并带 handoff.instruction 回来，你只需把这句转告用户，别反复重试。\n" +
        "高风险动作（提交订单/支付/删除/退订）：首次会返回 status=blocked_human 要求确认；用户明确同意后用 confirmHighRisk=true 重发同一任务（可加 confirmScope 指明具体按钮文字）。",
      parameters: {
        type: "object",
        properties: {
          goal: {
            type: "string",
            description:
              "要达成什么，含验收口径。写清「拿到什么算成功」，例如「在携程查到 12/20 贵阳→北京 最低直飞经济舱价格，返回价格与航班号」。",
          },
          startUrl: {
            type: "string",
            description: "已知入口网址（可省略；省略时 Worker 自己找入口，可能多花 1-2 步）。",
          },
          maxSteps: {
            type: "integer",
            description: "步数上限（1-30，默认 12）。简单查一页给 5-8，多步流程给 15-20。",
          },
          deadlineMs: {
            type: "integer",
            description: "总时长上限（毫秒，默认 120000）。",
          },
          backend: {
            type: "string",
            enum: ["auto", "shared", "headless"],
            description:
              "执行通道：auto=内置浏览器优先（可见、可接管）、不可用回退无头；shared=必须用用户当前打开的浏览器页面；headless=后台无头。默认 auto。",
          },
          forbid: {
            type: "array",
            items: { type: "string" },
            description: "禁止动作关键词（如 [\"提交订单\",\"支付\",\"退款\"]）：命中即拒绝执行，不再询问用户。",
          },
          evidence: {
            type: "string",
            enum: ["final", "each_step", "none"],
            description: "证据粒度：final=结束时留一张截图（默认）；each_step=每步留证（贵）；none=不留。",
          },
          carryOver: {
            type: "string",
            description: "已确认的上下文（用户偏好、已选参数、上一轮结论），避免 Worker 重复追问。",
          },
          confirmHighRisk: {
            type: "boolean",
            description: "用户已明确同意执行高风险动作时才置 true（见 status=blocked_human 的 handoff）。",
          },
          confirmScope: {
            type: "string",
            description: "用户确认的具体动作文字（如「提交订单」）。填了就只放行命中该文字的高风险动作。",
          },
        },
        required: ["goal"],
        additionalProperties: false,
      },
    },
  },
];
