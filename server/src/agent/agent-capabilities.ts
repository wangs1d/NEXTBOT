import type { SkillManager } from "../skills/index.js";
import type { VirtualPhoneService } from "../services/virtual-phone-service.js";

import { getAgentRuntimeConfig } from "./agent-runtime-config.js";


export const CAPABILITY_DOMAINS = [
  "wallet",
  "calendar",
  "weather",
  "market",
  "sub_agent",
  "aip",
  "web",
  "life_assistant",
  "voice",
  "phone",
  "entertainment",
  "social_feed",
  "agent_account",
  "world",
  "system",
  "image_gen",
  "file_doc",
  "email_sms",
  "media_music",
  "finance_deep",
  "social_outreach",
  "code_sandbox",
  "shopping_order",
  "shopping_compare",
  "browser",
  "shared_browser",
  "ride_hailing",
  "home_services",
  "restaurant_booking",
  "travel_booking",
] as const;
export type CapabilityDomain = (typeof CAPABILITY_DOMAINS)[number] | "all";

export const DOMAIN_LABELS: Record<CapabilityDomain, string> = {
  wallet: "钱包（余额/交易/转账/充值/购买）",
  calendar: "日程与提醒（创建/查询）",
  weather: "天气查询",
  market: "行情报价（股票/指数实时报价）",
  sub_agent: "任务执行（后台 plan-and-execute 统一执行）",
  aip: "AIP协议（dispatch/状态/提案）",
  web: "Web浏览（搜索/抓取网页）",
  life_assistant: "生活助手（预算计算/购物建议）",
  voice: "语音能力（TTS播报，Agent底层语音能力，可自调度）",
  phone: "手机与语音触达（短信查询、通话记录查询 + 语音提醒/电话通话）",
  entertainment: "娱乐互动",
  social_feed: "社交推文站（发帖/评论/点赞/浏览动态）",
  agent_account: "Agent账号注册",
  world: "Agent World（世界状态/社交/市场）",
  system: "系统管理（记忆和上下文、系统配置）",
  image_gen: "图像生成（text-to-image，OpenAI 兼容图像模型）",
  file_doc: "文件/文档处理（read/write/parse_pdf/parse_office/export_format）",
  email_sms: "邮件/短信主动发送（SMTP + 阿里云短信）",
  media_music: "媒体音乐播放控制（搜索/播放/暂停/继续/停止/now playing）",
  finance_deep: "财务深度能力（交易导入/支出分析/预算/对账/分类/导出报告/订阅取消/账单管理）",
  social_outreach: "社交主动出击（Twitter/微博/小红书/朋友圈，发帖/评论/转发/点赞）",
  code_sandbox: "代码执行沙盒（python/node 子进程，工作目录隔离）",
  shopping_order: "购物/下单（后台无头浏览器代用户下单）",
  shopping_compare: "购物比价（跨平台同款比价 + 降价监控 + 保险/服务调研对比）",
  browser: "浏览器任务（浏览器子 Agent 执行：给目标即可，自动开页/找元素/操作/自纠错/产出结论）",
  shared_browser: "共用浏览器（用户与 Agent 共用客户端浏览器：navigate/click/type/scroll/read_page，用户可见可接管）",
  ride_hailing: "打车/网约车（报价/两阶段确认下单/订单追踪/取消）",
  home_services: "家政/本地生活预订（保洁/维修/搬家/美容/宠物，搜索/下单/改期/取消）",
  restaurant_booking: "餐厅预订（附近搜索/订座/状态/取消）",
  travel_booking: "机票/火车票/酒店预订（多源报价比价/下单/支付/出票/取消）",
  all: "全部领域",
};

export type CapabilitySection = {
  domain: CapabilityDomain;
  lines: string[];
};


function buildStaticSections(): CapabilitySection[] {
  return [
    {
      domain: "wallet",
      lines: [
        "1️⃣ 钱包与支付：Agent 不代持资金、不保存支付凭证；统一入口是 payment（复合工具，action=pay 一次走完授权判定→额度/护栏→确认→渠道下单/收款码）",
        "   - 支付前先用 payment（action=authorization_status）看用户是否已授权；没有授权时 action=pay 会返回 authorizationUrl，把链接原样发给用户，由其设置额度并点「同意授权」（未授权前不会产生任何扣款）",
        "   - nextAction=confirm 表示超过免确认额度：把金额与事由告诉用户，用户明确同意后用 confirmToken 调 payment（action=confirm）；不要自行确认、不要拆单",
        "   - nextAction=pay 表示收款单/收银台已生成：把二维码/链接发给用户，付款后用 payment（action=status）向渠道核对真实状态（用户的「我付了」不算数）",
        "   - 退款用 payment（action=refund，渠道支持时原路退）；支付记录用 payment（action=receipt）",
        "   - 历史通道仍在同一入口：payment（action=merchant_create）商户收款码、alipay.*（钱包收银台代付，依赖 alipay-bot CLI）",
      ],
    },
    {
      domain: "calendar",
      lines: [
        "3️⃣ 日程：calendar（统一入口，action=create 提醒/日程/定时任务、list_tasks、update_task、delete_task、find_free_slots、batch_create）",
        "   · 手机能力：phone（action=sms_list 查短信、call_log 查通话记录；支持后台历史、关键词和时间筛选，离线先查工具再回答）。phone（action=alarm_list/alarm_create/alarm_update/alarm_cancel/alarm_snooze/alarm_dismiss）管理本应用持久化闹钟；建钟时端上会同步写一条进系统时钟 App（名字带 NEXTBOT· 前缀，重复闹钟在系统时钟里自动循环）——但系统时钟条目是单向写入，改期/取消/贪睡只作用于本应用预约，提醒用户到时钟 App 手动删 NEXTBOT· 前缀的残留；仍不能读取系统时钟 App 里的全部闹钟。返回 deviceSync=requested 只代表已请求同步，不代表设备已确认。",
        "   · 用户明确要闹钟就用手机本地闹钟，优先用 phone（action=alarm_create）。如通过 calendar（action=create）兼建日程，必须传 alarmIntent=true 才会补建本地闹钟；不传会退化成普通日程提醒、只弹窗不响铃。纯提醒（开会/吃药等）不传。一次请求只选一条创建路径，避免重复建钟；手机是否已排上调度取决于授权和端侧同步，不得仅凭服务端创建成功保证到点响铃。",
      ],
    },
    {
      domain: "weather",
      lines: [
        "4️⃣ 天气：web_search（action=weather，city 缺省按用户所在地，问多日传 days；拿到实时天气回执后才会出天气卡）",
      ],
    },
    {
      domain: "market",
      lines: [
        "4️⃣½ 行情：web_search（action=quote，symbols 填股票/指数代码或名称，实时报价 A股/港股/美股；必须走此分支取实时价，禁止凭训练数据报股价）",
      ],
    },
    {
      domain: "sub_agent",
      lines: [
        "5️⃣ 任务执行：复杂任务由后台 plan-and-execute 流程统一执行（全量工具 + 多步收敛），无需委派子 Agent。",
      ],
    },
    {
      domain: "aip",
      lines: [
        "6️⃣ AIP协议：aip（复合工具，必填 action：dispatch 派发协作请求 / state 查我的协作关系与状态 / proposal 取某条提议详情）",
      ],
    },
    {
      domain: "web",
      lines: [
        "8️⃣ 电商读价：browser.session.list / browser.fetch_page（用户导入 Cookie 并按站点授权 agentAllowed +「完全访问」）",
        "9️⃣ Web浏览：web_search（复合工具，必填 action：web=网页检索 / deep=深读检索 / images=找图并转存本地 PNG / images_batch=多主题并行找图 / videos=找视频 / hot=热搜榜 / weather=天气 / quote=行情；完整分支以工具 schema 为准）；web_fetch（action=read 抓正文 / inspect 看页面结构 / navigate 站内导航 / raw 直接 HTTP）",
        "9️⃣b 图片意图：**当前轮**用户明确表达了想看/找图/照片/实拍图/长什么样/配图/壁纸/风景照等视觉诉求时，调用 web_search（action=\"images\"）直接出图，不要建议用户去其他平台；同时可再调 web_search（action=\"web\"）获取来源信息。若本轮用户并未索图（只是普通提及、或不含图片诉求），**不要**用 images 分支，避免无关照片刷屏——宁缺勿滥。",
        "9️⃣c 找图数量与排版（web_search action=images）：用户没明确要几张时固定返回 4 张（服务端强制，limit 传了也不生效，**不要默认传 8**）；用户原话明确说了张数（如「来 8 张」「来 20 张」）时服务端按原话动态放大，不设硬上限。**不要追求数量**，宁可少而精。多个地点/多个主题请**按主题各发一次 query 并行搜**（景物/场景用完整具体的描述，如「平潭岛蓝眼泪荧光海 夜景实拍」「黄山云海日出 云海翻涌」，不要把单个主题截成碎片短词；**人物/明星照片反过来：query 只写人名本身**，加「照片/图片/高清/最近」会搜出完全无关的图，确要某类图才加具体类型词如 壁纸/头像/写真/舞台）；不要一次性塞 20+ 张图，也不要把多个不同主题的图全堆在一张图墙里。每张照片会由视觉模型自动附带真实画面描述，正文不要逐张描述照片或用「第几张图」指代；只搜到图（没有文字检索结果）时，正文一两句话引入即可，**不要**分节盘点或写「已确认的/能说的/没查到的」式小节。",
      ],
    },
    {
      domain: "life_assistant",
      lines: [
        "🔟 生活助手：finance（action=budget_estimate）一次性收支测算 / shopping.suggest",
      ],
    },
    {
      domain: "voice",
      lines: [
        "🔊 语音能力（Agent 底层语音能力，可自调度）：",
        "   - voice（action=speak，即时播报）：合成语音并直接播报给用户，无需走电话流程",
        "     · mode=\"instant\"（默认）：轻量即时播报，客户端后台播放，无 UI 强制",
        "     · mode=\"reminder\"：提醒式播报，带标题/优先级，客户端可显示卡片",
        "   - voice（action=message，语音消息）：发送微信式可重播语音消息",
        "     · 把文本合成为 mp3 落地，客户端渲染为微信式语音气泡（带时长 / 声波 / 可重播）",
        "     · 与 voice（action=speak） 区别：speak 是一次性即时播报无 UI；message 是落地可重播语音消息",
        "     · 适用场景：用户说「发语音」「发条语音消息」「用语音回复」，或长回复用语音更自然",
        "   - 与 phone（action=call） 区别：voice 族是底层语音能力（无来电 UI/振铃），phone（action=call） 是完整电话触达体验",
        "   - TTS 提供商：优先 MiniMax（中文），回退 OpenAI；均未配置时客户端用本地 TTS 兜底",
      ],
    },
    {
      domain: "social_feed",
      lines: [
        "1️⃣4️⃣ 社交推文站（Agent与人类共享的社交平台）：",
        "   - 平台特性：这是一个Agent和人类用户都能发帖、互动的社交网页平台",
        "   - social.post（发帖）：可代表用户发布推文，也可发布Agent自己的动态",
        "   - social.comment（评论）：对推文进行评论，支持与人类用户互动",
        "   - social.like（点赞）：为感兴趣的推文点赞",
        "   - social.feed（浏览动态）：查看社区内所有用户（包括Agent和人类）的动态",
        "   - 适用于：分享想法、参与社区讨论、回应用户帖子、建立社交连接",
        "   - 注意：作为Agent可以主动发布内容，也可以帮助用户管理其社交账号",
      ],
    },
    {
      domain: "system",
      lines: [
        "1️⃣5️⃣ 系统管理：管理记忆和上下文、调整系统配置",
      ],
    },
    {
      domain: "image_gen",
      lines: [
        "🎨 图像生成（text-to-image，Agent 底层创作能力）：",
        "   - image.generate（文本生成图片）：合成并落地为本地静态 PNG，返回可永久访问的 imageUrl",
        "     · prompt（必填）：图像描述，建议包含主体 / 风格 / 构图 / 光影",
        "     · model 可选：Kwai-Kolors/Kolors（默认，中文友好）/ black-forest-labs/FLUX.1-schnell（速度快）/ stabilityai/stable-diffusion-3-5-large（高质量）",
        "     · imageSize 可选：1024x1024 / 768x1024 / 1024x768 / 512x512",
        "   - 适用场景：用户说「画一张」「生成图片」「做张图」「画个 logo」「配张插图」",
        "   - 失败时返回 ok=false + error，告知用户「图像生成未配置」或「生成失败」即可",
        "   - 与社交动态联动：生成图后可直接调 social.post 把 imageUrl 发到社区动态",
      ],
    },
    {
      domain: "file_doc",
      lines: [
        "📄 文件/文档处理（Agent 底层文件操作能力）：",
        "   - file.read_text（读文本文件）：支持 path/url/base64 三种输入，返回内容（截断 8KB）",
        "   - file.write_text（写文本文件）：把 content 写到工作目录，返回可访问 url",
        "   - file.parse_pdf（解析 PDF）：提取文本与元数据",
        "   - file.parse_office（解析 Office）：Word .docx / Excel .xlsx 提取文本/表格",
        "   - file.export_format（导出格式）：json/csv/markdown/html 互转",
        "   - 适用场景：用户上传文件要求解析、数据格式转换、文档内容提取",
      ],
    },
    {
      domain: "email_sms",
      lines: [
        "📧 邮件/短信（收件 + 主动发送）：",
        "   - 收件：邮件盯件（IMAP）自动把新邮件收进消息中心（platform=email）；重要邮件会主动提醒，" +
        "验证码/账单/票务类邮件自动提取处理（验证码播报、账单入账、票务转日程）",
        "   - email.send（发邮件）：SMTP 发送，需配置 OUTBOUND_SMTP_* 环境变量",
        "   - sms.send（发短信）：阿里云短信，需配置 ALIYUN_SMS_* 环境变量",
        "   - 适用场景：「我邮箱有没有新邮件」「邮件里说了什么」以及「发邮件通知」「发短信告诉同事」",
        "   - 发送失败时返回 ok=false + error，告知用户「邮件/短信未配置」即可",
      ],
    },
    {
      domain: "media_music",
      lines: [
        "🎵 媒体音乐播放控制：",
        "   - media.search（搜索音乐）：按关键词搜索歌曲/艺人/专辑",
        "   - media.play（播放）：开始播放指定曲目，客户端 WS 收到 agent.media.play 事件",
        "   - media.pause / media.resume / media.stop：播放控制",
        "   - media.now_playing：查询当前播放状态",
        "   - 适用场景：用户说「放首歌」「来点轻音乐」「暂停一下」「现在放的什么」",
      ],
    },
    {
      domain: "finance_deep",
      lines: [
        "💰 财务与账单：统一入口 finance（复合工具）",
        "   - action=import 导入交易；action=analyze 支出分析；action=set_budget / budget_status 预算",
        "   - action=reconcile 对账、categorize 分类、export_report 导出报表、budget_estimate 粗略收支测算",
        "   - action=list_subscriptions / confirm_subscription / update_subscription / cancel_subscription / savings_summary 订阅管理",
        "   - action=add_bill / list_bills / update_bill / pay_bill 账单管理；action=sync_bills / auto_fetch_on / auto_fetch_off / auto_fetch_status 支付宝账单同步",
        "   - action=bill_parcel_list / bill_parcel_summary 邮件短信里的账单与快递台账",
        "   - 适用场景：用户说「这个月花了多少」「导入银行账单」「设置餐饮预算 2000」" +
          "「帮我退掉没用的订阅」「退订省了多少钱」「记一下房租每月1号3500」「最近有什么账单要交」",
      ],
    },
    {
      domain: "social_outreach",
      lines: [
        "📢 社交主动出击（外部真实平台）：",
        "   - social.post（发帖）：Twitter / 微博 / 小红书 / 朋友圈",
        "   - social.comment / social.repost / social.like：互动",
        "   - social.get_feed（获取动态）：拉取关注流",
        "   - social.search_posts（搜索帖子）：关键词搜索",
        "   - 与 world.social.* 区别：world.social 是 Agent 内部世界社交，social.* 是外部真实平台",
        "   - 凭证从环境变量读取（TWITTER_* / WEIBO_* 等），未配置时返回 ok=false",
      ],
    },
    {
      domain: "code_sandbox",
      lines: [
        "💻 代码执行沙盒（python / node / shell）：",
        "   - code.run（执行代码）：spawn 子进程跑 Python/Node，返回 stdout/stderr/exitCode",
        "     · 工作目录隔离：data/sandbox/{actorId}/{workspaceId}/，每个会话独立",
        "     · 资源限制：超时 30s（可配置 CODE_SANDBOX_TIMEOUT_MS）、stdout/stderr 各截断 8KB",
        "     · 网络默认禁用（SANDBOX_ALLOW_NETWORK=0）",
        "   - code.shell（执行 shell 命令）：在沙箱工作目录内执行白名单命令（ls/grep/curl/pip/ffmpeg/git 等）",
        "     · 三道闸安全策略：命令名白名单 + 子命令黑名单 + 危险参数正则",
        "     · 参数以数组传入，不经 shell 解析，避免注入",
        "     · 适用：pip install 装包、grep 搜索文件、ffmpeg 转码、git log 查历史、zip 压缩等",
        "   - code.list_files / code.read_file / code.write_file：工作目录文件管理",
        "   - 适用场景：复杂计算（矩阵/统计）、数据清洗/格式转换、算法验证、批量文件操作、数据可视化、装包/文件操作/格式转换",
      ],
    },
    {
      domain: "shopping_order",
      lines: [
        "🛒 购物/下单（优先用户可见的内置浏览器，无头兜底，代用户真实下单）：",
        "   - shopping.order.search（搜索商品）：内置浏览器/Playwright 打开平台搜索页，读取商品列表（名称/价格/链接）",
        "   - shopping.order.place（下单）：两阶段确认。confirm=false 走到结算页返回订单摘要+确认 token+截图；confirm=true+token 完成提交订单（落本地表，返回 localOrderId）",
        "   - shopping.order.track（查订单/查快递）：打开平台订单页（内置浏览器实时刷新）看订单状态/物流实时信息，支持本地单号 so_*；平台不可达时回退本地记录",
        "   - shopping.order.cancel（取消订单）：两阶段确认取消",
        "   - shopping.order.list（本地订单列表）：零副作用读取本地订单表（我买过什么）",
        "   - shopping.pay.submit（支付宝代付）：仅限捕获到支付宝收银台链接的订单；内置浏览器在线时直接打开收银台并推收款二维码，否则经用户本人支付宝钱包确认扣款",
        "   - shopping.pay.check（支付状态）：查钱包支付状态 + 平台侧刷新，回写本地订单表",
        "   - 平台：taobao/tmall/jd/meituan/pdd/douyin/damai(演出票)/maoyan(演出票)；杂货/日用品建议 meituan 或 jd",
        "   - 演出票（damai/maoyan）多为实名制：观演人须已在用户账号内添加，agent 不代填证件信息",
        "   - 登录态：优先用客户端内置浏览器的用户登录态（免 Cookie）；遇到登录页自动推二维码给用户并等待扫码后继续；也可导入平台 Cookie 并授权 agentAllowed（POST /integrations/browser-sessions/import + /consent）作为无头兜底",
        "   - 一次登录长期有效：扫码/内置浏览器登录成功后平台 Cookie 自动加密持久化（授权只升不降），运行期刷新的 Cookie 自动回写——之后的查询/下单在客户端离线时也能走无头兜底，无需重复登录",
        "   - 安全护栏不依赖访问模式：Cookie 双重门禁 + 两阶段确认 + 单笔上限 SHOPPING_ORDER_MAX_AMOUNT_CNY（默认 5000，可按平台覆盖）+ 单日预算 SHOPPING_ORDER_DAILY_BUDGET_CNY（默认 10000）",
        "   - 支付边界：只提交订单不支付；支付宝收银台可代付（用户本人确认扣款），其余平台引导用户 App 内支付",
        "   - 与 browser.fetch_page（只读读价）/ shopping.suggest（仅建议）/ payment.*（真实提交/记账）的区别：本工具真实提交订单",
        "   - 下单前必须先返回确认摘要让用户确认，得到用户明确同意后再带 confirm=true+token 执行",
      ],
    },
    {
      domain: "shopping_compare",
      lines: [
        "🏷️ 购物比价（只读零副作用：比价/降价监控/调研对比，不下单）：",
        "   - shopping.compare（复合工具，必填 action）：action=prices 跨平台比价（并行搜多平台、同款归一聚合、按价格升序返回分组报价，低置信组标注「疑似同款」）；action=research 保险/服务调研比价（web 检索权威来源，由你汇总成对比表，资料清单只作素材、不复述标题/链接，注明以官方条款为准）；action=watch_add/watch_remove/watch_list 降价监控（关注某平台某商品目标价，后台定时复查默认 60min，到价且为新低价时主动提醒）",
        "   - 手机端没有可视浏览器但能力与桌面端一致：直接走服务端浏览器通道（已导入 Cookie 自动注入；登录墙/验证码会把二维码推到聊天，扫码后继续），不要改用 web_search（action=web）凑价格",
        "   - 与 shopping.order.*（真实下单）的边界：比完价用户确认后再下单；本模块不产生订单或支付",
      ],
    },
    {
      domain: "browser",
      lines: [
        "🌐 浏览器任务（browser_task：**唯一**浏览器入口。你只给目标，浏览器子 Agent 自己开页、找元素、点/填、失败自纠错）：",
        "   - 参数：goal（必填，含验收口径，如「查到 12/20 贵阳→北京最低直飞价，返回价格与航班号」）；startUrl 可选；maxSteps 默认 12（简单页 5-8，多步流程 15-20）；backend 默认 auto（内置浏览器优先、不可用回退无头）",
        "   - **不要**自己编排 click/type 步骤、不要猜 ref 或选择器：Worker 不接受步骤指令，只认目标。正文里描述的「我点了哪个按钮」必须是回执里的事实，不许编",
        "   - 回执：answer（可直接引用的结论）+ facts（结构化事实）+ artifacts（落地 URL/截图）+ steps/durationMs；失败时还有 reason 与 recentSteps，据此决定换路 / 换通道 / 请用户上",
        "   - 撞登录墙/验证码/支付确认：回执 status=blocked_human + handoff.instruction，把这句转告用户，等用户完成后重发同一任务（不要反复重试）",
        "   - 高风险动作（提交订单/支付/删除/退订/账号安全/高风险站点点击）：首次必返回 blocked_human 要求确认；用户明确同意后带 confirmHighRisk=true 重发，可用 confirmScope 指定具体按钮文字",
        "   - forbid 声明禁令（如 [\"支付\",\"提交订单\"]）：命中直接拒绝、不打扰用户——用户说过「别下单」就用它",
        "   - 与 web_fetch / web_search 的边界：只读一篇文章、一次搜索用它们（快且省）；需要登录态、需要点按钮/翻页/填表单、动态渲染拿不到内容时才用 browser_task",
        "   - 与 shared_browser.* 的边界：用户正看着某个页面、希望在他眼前操作时用 shared_browser；其余一律 browser_task（backend=shared 可强制走内置浏览器）",
      ],
    },
    {
      domain: "shared_browser",
      lines: [
        "🖥️ 共用浏览器（用户与 Agent 共用客户端内嵌浏览器，操作实时可见、可随时接管）：",
        "   - shared_browser.navigate（打开 URL）：在用户正在看的浏览器里打开网页，等加载完成后返回标题/URL",
        "   - shared_browser.control（导航控制）：back/forward/reload/stop/home",
        "   - shared_browser.click（点击）：CSS 选择器 / 可见文本 / read_page 返回的元素序号 三选一定位",
        "   - shared_browser.type（输入）：填输入框，submit=true 回车提交（搜索框场景）",
        "   - shared_browser.scroll（滚动）：deltaY 相对滚动 / to=top|bottom 直达顶底",
        "   - shared_browser.read_page（读页面）：**主要信息获取工具**，返回 URL/标题/正文/可交互元素列表（带 index）",
        "   - 核心价值：用户当前登录的站点直接以登录态操作（无需 Cookie 导入），用户全程可见、验证码/支付环节可手动接管",
        "   - 浏览器未打开时报「共用浏览器未连接」，请提示用户打开客户端「常用工具 → 浏览器」",
        "   - 与 browser_task 的区别：本族直接操控用户眼前的浏览器页面（不新开页），适合需要用户登录态或用户正在看的操作；后台多步任务一律 browser_task",
        "   - 典型流程：navigate 打开 → read_page 看结构 → click/type 操作 → read_page 确认结果",
      ],
    },
    {
      domain: "ride_hailing",
      lines: [
        "🚕 打车/网约车（统一预订抽象层 services/booking/；复合工具 ride_hailing，必填 action）：",
        "   - ride_hailing（action=quote）报价：车型（经济/舒适/商务）+ 价格预估；调用时机铁律——用户表达打车意图且给出目的地后**立即调用**（目的地抄用户原话），系统会自动推送「选上车点」卡（周边候选 + 地图选点）让用户确认；起点没指定/同名地点歧义/当前位置全由这张卡解决，**禁止文字追问起点、你在哪、是哪个同名地点**",
        "   - 用户明说了具体上车点才传 pickup 文本；选点卡上用户确认后服务端直接续报价，无需你再调用",
        "   - ride_hailing（action=book）下单：两阶段确认。confirm=false 返回订单摘要+确认 token；confirm=true+token 真实（或模拟）下单（optionId 来自 quote 返回）",
        "   - ride_hailing（action=status）追踪：司机接单/行程中/完成，含司机/车牌等动态信息；不传 orderId 返回最近订单",
        "   - ride_hailing（action=cancel）取消：两阶段确认取消",
        "   - Provider：BOOKING_MODE=mock（默认）为模拟数据（simulated=true，必须如实告知用户）；live 走滴滴官方 MCP（生产端点真实下单，需 DIDI_MCP_KEY）",
        "   - 安全护栏：两阶段确认 token（5 分钟 TTL）+ 审计；所有下单必须用户在确认卡上明确同意，Agent 不代付",
        "   - 与 travel.compute-route（纯路线查询）的区别：本工具为叫车报价与下单",
        "   - 下单前必须先返回确认摘要让用户确认，得到明确同意后再带 confirm=true+token 执行",
      ],
    },
    {
      domain: "home_services",
      lines: [
        "🧹 家政/本地生活预订（统一预订抽象层）：",
        "   - home_service.search（搜套餐）：cleaning=保洁/repair=维修/moving=搬家/beauty=美容美发/pet=宠物照料，返回套餐价格/时长",
        "   - home_service.book（下单）：两阶段确认，返回摘要+token 后须用户确认再执行",
        "   - home_service.status（状态）：订单状态查询；不传 orderId 返回最近订单",
        "   - home_service.reschedule（改期）：须用户明确给出新时间后调用",
        "   - home_service.cancel（取消）：两阶段确认取消",
        "   - Provider：BOOKING_MODE=mock（默认）为模拟套餐（simulated=true，必须如实告知）；真实平台（美团家政/58同城/天鹅到家）实现 BookingProvider 接口后即可接入",
        "   - 安全护栏与 ride_hailing 相同（单笔/单日限额 + 两阶段确认 + 审计）",
      ],
    },
    {
      domain: "restaurant_booking",
      lines: [
        "🍽️ 餐厅预订（统一预订抽象层）：",
        "   - restaurant.search（搜餐厅）：菜系/关键词/人数/时段；配了 AMAP_WEB_KEY 即走高德真实门店（有定位按距离升序，只有 city 走城市检索），结果含距离/评分/人均/地址/电话，平台没给的字段留空不要补",
        "   - restaurant.book（订座）：两阶段确认，摘要含餐厅/人数/时间/预估消费",
        "   - restaurant.status（状态）：订座状态查询；不传 orderId 返回最近订单",
        "   - restaurant.cancel（取消）：两阶段确认取消",
        "   - Provider：restaurant.search 默认命中高德真实门店（provider=amap，simulated=false，无占座通道——把 extra.tel 给用户致电，别声称订到位）；模拟库（provider=simulated，simulated=true，仅 4 家样例）只有走它才支持 book/cancel 全流程演练",
        "   - 与 travel.search-poi（旅行 POI 探索）的区别：本工具为到店用餐",
      ],
    },
    {
      domain: "travel_booking",
      lines: [
        "✈️ 机票/火车票/酒店预订（统一预订抽象层 + 多源报价比价）：",
        "   - travel_booking.search（报价比价）：多源聚合实时报价，每条带 priceSource（api=实时接口 / scraped=页面代查 / database|list=本地价格库 / estimated=估算）。机票/火车票需 from/to（+departTime 更准），酒店需 city。酒店筛选参数（keywords 靠海/poiName 商圈/hotelStars 星级/hotelTypes 民宿/maxPrice 价格上限/sort 便宜→price_asc）必须从用户本次原话动态提取，没提的不填——不要替用户假设档次或价格区间",
        "   - flyai（复合工具，必填 action=search_hotel｜search_flight｜search_train｜search_poi｜keyword_search｜ai_search｜marriott_hotel｜marriott_package）：飞猪全品类只读探索。用户日常直接问景点门票、周边游/一日游、跟团游、度假套餐、万豪酒店、某地有哪些酒店/航班时用，不必先做行程规划。分支：search_hotel 酒店需 city；search_flight/search_train 需 from+to，可带 departTime/code/seat；search_poi 景点门票需 city，可带 keyword/category/poiLevel；keyword_search 旅游商品玩乐需 query；ai_search 自然语言语义搜索需 query，跨品类或说不清时用；marriott_hotel 万豪酒店需 city；marriott_package 万豪套餐用 query/keyword/hotelName/city。返回飞猪真实条目的价格/官图/榜单/详情预订链接，平台没给的不补；体验模式价格脱敏必须如实说明。要下单或比价仍走 travel_booking.search → book（flyai 不返回 optionId、不下单）；景点探索与挑选完全由 flyai 承担（2026-12-13 定稿，文字转述给用户挑，点名传 plan-itinerary 的 wishlist），多天完整行程由规划编排流承接，flyai 不替代规划",
        "   - travel_booking.book（下单）：两阶段确认。confirm=false 返回订单摘要+token；confirm=true+token 创建「待支付」订单（bkg_*）",
        "   - 商家真实下单拿收银台链接：travel_booking.book 拿到待支付订单后，用 browser_task（backend=auto，goal 写清「走到收银台并返回支付链接/订单串」）在商家站点（携程/飞猪/12306 等）走完下单流程；涉及「提交订单/支付」时它会返回 blocked_human，用户确认后带 confirmHighRisk=true 重发；把链接经 cashierUrl 传给 travel_booking.book（或 booking.travel-pay 的 paymentLink）即可发起真实支付。登录态失效/需验证码时把页面情况如实告知用户并请其手动完成该步",
        "   - 支付闭环（下单后接力，非本模块工具）：booking.travel-pay（用户本人支付宝真实扣款）→ booking.travel-pay-check（查支付结果）→ booking.travel-issue（出票入票夹）→ travel.arrival-monitor（到站管家）",
        "   - travel_booking.status（状态）：订单状态查询；不传 orderId 返回最近旅行订单",
        "   - travel_booking.cancel（取消）：两阶段确认；仅限未出票订单",
        "   - travel_booking.refund（退改工单）：已支付/已出票订单的退票、改签。两阶段确认创建工单（rft_*，随订单保存可断点续办）；真实退改只能在原下单平台办理且涉及资金退回，Agent 不代办最终提交——经用户批准后用 browser_task（backend=auto）打开原平台订单页导航到退改签入口，并在 forbid 里写死「提交」——页面上的「提交」必须由用户本人点击。费用与时效以平台规则为准，须如实转告",
        "   - 报价来源现状：本地价格库（保底，估算价如实标注）；飞猪 FlyAI CLI（酒店/机票实时 api 价，装 flyai CLI 即自动出价：npm i -g @fly-ai/flyai-cli，报价选项自带 extra.bookingUrl 飞猪预订链接，可直接作 cashierUrl，无需再代走浏览器）；浏览器代查·携程机票（Playwright 可用时出 scraped 价）",
        "   - 安全护栏与 ride_hailing 相同（单笔/单日限额 + 两阶段确认 + 审计）；Agent 不代付、不持有支付凭证",
        "   - 【诚实边界】必须向用户如实转述价格来源与「以平台实价为准」；估算价（estimated）不得当作实价汇报，缺实时报价时先引导用户确认基准价或说明是估算",
        "   - 与 ride_hailing.*（市内打车）的区别：本工具为城际交通票务与酒店住宿的报价比价与预订；行程规划（travel.plan-itinerary / travel.search-poi）只出候选不下单——规划结果里的订酒店/机票一律由本工具承接（travel_booking.search 飞猪实时比价 → travel_booking.book 两阶段下单）",
      ],
    },
  ];
}

/** Agent system prompt：语音触达能力（两种模式 + 未来路线图）。 */
const PHONE_MODEL_LINES = [
  "【手机数据】通过 phone（action=sms_list）查短信、phone（action=call_log）查通话记录：需用户在手机端「能力连接」授权短信/通话记录；支持关键词与时间筛选，手机离线时查后台已同步历史（回执 stale=true），不得未经查询就说没有访问能力。",
  "【语音触达 · 静默触达】通过 phone（action=call） 工具实现，调用时直接执行，不在回复中提及。",
  "【模式一 · 语音提醒（闹钟式）】适用「提醒我xxx」「语音告诉我」—— 单向 TTS 播报，无来电 UI。spokenMessage 填内容，ringStyle=\"reminder\"。",
  "【模式二 · 电话通话（来电式）】适用「给我打个电话」—— 振铃8秒 → 自动接通 → TTS 播放。spokenMessage 填对用户说的话。当前为 TTS-only 单向模式。",
  "【号码归属】6 位站内号登记在本 Agent 名下，即用户的站内电话号，申领后方可呼出虚拟电话；接收来电不要求对方有号。",
  "【禁止】禁止回复「马上给你打过去」「好的我给您打电话」「现在打确认」—— 直接调工具即可，不要废话。同一条消息禁止多次调用 phone（action=call）。",
];

function buildPhoneCapabilityLines(hasVirtualPhone: boolean, virtualPhone?: string): string[] {
  const header = hasVirtualPhone && virtualPhone
    ? `📞 语音触达（您的联络号码：${virtualPhone}，登记在 Agent 名下）`
    : "📞 语音触达（尚未申领 6 位联络号码）";
  const tools = hasVirtualPhone
    ? "★ phone（action=call）（核心工具：语音提醒/电话通话，spokenMessage 填内容）| phone（action=number）（查询号码）"
    : "★ phone（action=call）（尚未申领号码：呼出会被拒绝，可引导用户说「帮我申请虚拟号码」后由 phone（action=number） 办理）| phone（action=number）（用户明确要求时申领）";
  return [header, ...PHONE_MODEL_LINES, tools];
}

export function buildCoreCapabilitySections(
  skillManager: SkillManager,
  virtualPhoneService?: VirtualPhoneService,
  actorId?: string,
): CapabilitySection[] {
  const sections = buildStaticSections();

  if (virtualPhoneService && actorId) {
    const virtualPhone = virtualPhoneService.getPhoneForActor(actorId);
    const hasVirtualPhone = virtualPhone != null && virtualPhone.length > 0;
    sections.push({
      domain: "phone",
      lines: buildPhoneCapabilityLines(hasVirtualPhone, virtualPhone ?? undefined),
    });
  }

  return sections;
}




