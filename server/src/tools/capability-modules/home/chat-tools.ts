import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { ToolIntentRule } from "../../tool-search/intent-metadata.js";

/**
 * 智能家居能力 · 复合入口 `home`（2026-12-22）。
 *
 * 定位：NextBot 的 Home Assistant 适配层。底层连接器（米家 Xiaomi Home、美的、
 * 格力、海尔、Aqara、涂鸦、石头、科沃斯、追觅、SwitchBot、Hue…）全部在 HA 里
 * 装好并登录用户的厂商账号；NextBot 只维护一个复合工具 `home`，通过 HA REST API
 * 做「查连接 / 配置 / 列房间 / 找实体 / 看状态 / 控制设备 / 列场景 / 执行场景」8 个
 * action。底层协议差异、OAuth 刷新、设备型号差异都在 HA 集成里，这里不重复实现。
 *
 * action 契约的唯一实现处是 handlers.ts 的 planControl / executeHomeAction；
 * 本文件的 parameters 是给模型的入口表单：常用字段扁平暴露（entity / domain /
 * area / keyword / operation / state / temperature / hvacMode / fanMode / swingMode /
 * presetMode / brightness / colorTemp / rgb / position / volume / source / speed /
 * humidity / url / token / scene）+ `options` 兜住冷门参数（transition / effect /
 * percentage / tiltPosition / tilt / value / option / text / direction / oscillate /
 * all / limit / extra service data）。
 *
 * 暴露策略：按 residency.ts 准入规则，控设备属写操作、默认不常驻，走延迟目录发现——
 * 靠 description + intent 别名/例句 + category 关键词 + tool-category 的 home 域
 * （tool_discover({domain:"home"}) 可整族拉取）命中。
 */
export const HOME_TOOL_NAME = "home";

/** 复合工具的 action 全集（顺序即 description 里的说明顺序，也是枚举顺序） */
export const HOME_ACTIONS = [
  "status",
  "configure",
  "link",
  "areas",
  "entities",
  "state",
  "control",
  "scenes",
  "run_scene",
] as const;

export type HomeAction = (typeof HOME_ACTIONS)[number];

/** action → 回执里的 skill 名（诊断 / 审计 / 卡片解析按名找 action 用）。 */
export const HOME_ACTION_SKILLS: Readonly<Record<HomeAction, string>> = {
  status: "home.status",
  configure: "home.configure",
  link: "home.link",
  areas: "home.areas",
  entities: "home.entities",
  state: "home.state",
  control: "home.control",
  scenes: "home.scenes",
  run_scene: "home.run_scene",
};

const HOME_ACTION_DOC =
  "【action 与参数】" +
  "status=检查 Home Assistant 连接状态（返回版本、房间/实体数量、已接入集成）；" +
  "configure=连接或更换 Home Assistant（必填 url=http://192.168.1.10:8123、token=HA 长期访问令牌；先校验连通再保存到本机配置）；" +
  "link=品牌账号绑定/授权引导（可选 brand=米家|小米|海尔|美的|格力|涂鸦…，或 domain=集成域名如 xiaomi_home；不填则列出各品牌状态）。查该品牌在 HA 里是否已装集成、是否已用用户自己的厂商账号登录（OAuth）：已绑定→返回 linked=true；已装未登录/需重新登录→返回 user_action（含直达「添加集成 → 该品牌」的链接 url、opened_in_browser 是否已推送到内置浏览器、auto_continue 是否已登记自动检测，以及 steps）；未安装→返回安装指引+链接。**你绝不向用户索要厂商账号密码，也不替用户登录**；把链接和步骤告诉用户（url 是直达链接，不要改写）；needs_login 且 auto_continue.armed=true 时告诉用户「在页面里登录完就行，不用回来点按钮，我会自动继续」；否则等用户说登录好了再调一次 link 复查；" +
      "【手机端】手机 App「能力连接」→「智能家居」卡片可完成全部绑定（HA OAuth 授权一次 + 厂商账号向导一次）；如果 home 返回未配置（configured=false）或提示授权失效，让用户去该卡片点「连接/重新连接」，不要向用户索要 HA 长期令牌或厂商密码；" +
  "areas=列出所有房间/区域及各房间的设备；" +
  "entities=列出/搜索设备实体（可选 domain=light|switch|climate|cover|fan|lock|vacuum|media_player|humidifier|water_heater|scene|script…，area=房间名，keyword=关键词；默认只列可控设备，options.all=true 列全部含传感器）；" +
  "state=查看某个实体的状态与属性（必填 entity，可填 entity_id 如 climate.living_room_ac 或名称如 客厅空调）；" +
  "control=控制设备（必填 entity；operation 或字段表达动作：state=on|off|toggle；temperature=26 调温；hvacMode=cool|heat|dry|fan_only|auto|off 模式；fanMode=auto|low|medium|high 风速；swingMode 扫风；presetMode；brightness=0-100 亮度；colorTemp=色温K；rgb='255,200,100'或'#ffc864' 颜色；position=0-100 窗帘开合度；volume=0-100 音量；source 输入源；speed 扫地机吸力；humidity 湿度；options={…} 透传给 HA 服务的附加字段）；" +
  "scenes=列出可用场景/脚本；" +
  "run_scene=执行场景或脚本（必填 scene=场景名称或 entity_id，如 scene.home）。" +
  "【典型流程】不确定实体：先 action=entities（可用 keyword/area 过滤）或 action=areas → action=state 看能力与当前值 → action=control 控制（回执带 before/after 状态与 verified 是否真实生效）；场景先 action=scenes；未配置 HA 先 action=configure 或让用户填配置。" +
  "用户要去登录/绑定米家、海尔等厂商账号：action=link（可带 brand）→ 若返回 user_action.needed=true：把 user_action.url 作为可点击链接给用户（该链接一步直达该品牌的配置向导），把 steps 精简成 1-2 句告诉用户；若 opened_in_browser=true 说明页面已经弹在用户眼前，直接请用户在页面里登录；若 auto_continue.armed=true 告诉用户登录完自动继续、不用回聊天点按钮；否则用户回复已登录后再调 action=link 复查（linked=true）→ action=entities 看新设备。" +
  "【参数】entity 可填 entity_id（climate.living_room_ac）或中文名称（客厅空调）；名称匹配到多个实体时会返回候选列表让你选准确的 entity_id。" +
  "【边界】只控制已接入 Home Assistant 的设备：HA 里没有的实体（集成没装/没登录厂商账号/型号不支持）会如实返回找不到，不要编造设备或结果；" +
  "厂商账号登录必须由用户本人在 HA 页面完成（OAuth），凭据和刷新令牌只保存在用户自己的 HA 里，不要向用户索要小米/海尔账号密码，也不要说你能替用户登录；" +
  "ok=false 时不得说成已完成；verified=false 时如实说明「已发送但尚未确认生效」；" +
  "不要控制门锁/安防等高风险设备，除非用户明确要求并复述确认。";

export const HOME_CHAT_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: HOME_TOOL_NAME,
      description:
        "智能家居统一入口（Home Assistant 适配层）：查看/连接 Home Assistant，按房间/关键词找设备，查询设备状态，" +
        "控制家电（灯、空调、插座、窗帘、扫地机、风扇、门锁、热水器、媒体播放器等：开关/调温/模式/风速/亮度/颜色/开合度/音量），" +
        "列出并执行场景。" +
        "凡是「打开/关掉客厅的灯」「把空调调到 26 度制冷」「空调现在多少度」「家里有哪些设备/房间」「打开窗帘」「让扫地机扫地/回充」" +
        "「执行回家/睡眠场景」「查看某设备状态」「连接我的 Home Assistant」「把米家/小米/海尔/美的的账号设备接进来、我要登录米家账号、绑定智能家居账号」都用本工具，按 action 选动作。" +
        HOME_ACTION_DOC,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...HOME_ACTIONS],
            description: "要执行的动作，见工具说明的 action 参数表",
          },
          entity: {
            type: "string",
            description:
              "目标实体：entity_id（如 climate.living_room_ac、light.living_room）或名称（如 客厅空调、客厅灯）。state/control 必填；run_scene 可用场景名称",
          },
          brand: {
            type: "string",
            description: "action=link 的厂商/品牌：米家、小米、海尔、美的、格力、涂鸦（也接受 xiaomi / midea / gree / tuya / haier）；不填则返回各品牌绑定状态总览",
          },
          domain: {
            type: "string",
            description:
              "action=entities 的实体类型过滤：light/switch/climate/cover/fan/lock/vacuum/media_player/humidifier/water_heater/sensor/…（多个用逗号分隔）；action=link 时填 HA 集成域名（如 xiaomi_home、haier_hon）",
          },
          area: {
            type: "string",
            description: "action=entities 的房间/区域过滤（如 客厅），名称来自 action=areas",
          },
          keyword: {
            type: "string",
            description: "action=entities 的关键词搜索（匹配实体名或 entity_id，如 空调、灯、窗帘）",
          },
          scene: {
            type: "string",
            description: "action=run_scene 必填：场景/脚本名称（如 回家模式）或 entity_id（如 scene.home、script.sleep）",
          },
          url: {
            type: "string",
            description: "action=configure 必填：Home Assistant 地址，如 http://192.168.1.10:8123",
          },
          token: {
            type: "string",
            description: "action=configure 必填：Home Assistant 长期访问令牌（HA 个人资料 → 安全 → 长期访问令牌）",
          },
          operation: {
            type: "string",
            description:
              "action=control 的动作名（可选，缺省时从 state/temperature/brightness/position 等字段推断）：turn_on / turn_off / toggle / set_temperature / set_hvac_mode / set_fan_mode / set_swing_mode / set_preset_mode / open_cover / close_cover / set_cover_position / lock / unlock / start / pause / stop / return_to_base / press / volume_set / select_source 等，也接受中文：开/关/打开/关闭/切换/调温/模式/风速/扫风/开合",
          },
          state: {
            type: "string",
            description: "action=control 的目标开关状态：on/off/toggle（也接受 开/关/打开/关闭/切换、true/false）",
          },
          temperature: {
            type: "number",
            description: "action=control 的目标温度（℃，仅 climate / water_heater；范围看实体属性 min_temp~max_temp）",
          },
          hvacMode: {
            type: "string",
            description: "action=control 的空调模式：cool/heat/dry/fan_only/auto/off（也接受 制冷/制热/除湿/送风/自动/关闭）",
          },
          fanMode: {
            type: "string",
            description: "action=control 的风速/风扇模式：auto/low/medium/high/…（以实体 fan_modes 为准）",
          },
          swingMode: {
            type: "string",
            description: "action=control 的扫风模式（以实体 swing_modes 为准，如 vertical/horizontal/off）",
          },
          presetMode: {
            type: "string",
            description: "action=control 的预设模式（以实体 preset_modes 为准）",
          },
          brightness: {
            type: "number",
            description: "action=control 的灯光亮度百分比 0-100（仅 light；>100 时按 HA 0-255 亮度自动换算）",
          },
          colorTemp: {
            type: "number",
            description: "action=control 的灯光色温（开尔文 K，如 2700 暖光 / 6500 冷光；<1000 视为 mired 自动换算）",
          },
          rgb: {
            type: "string",
            description: "action=control 的灯光颜色：'255,200,100' 或 '#ffc864' 或颜色名（红/暖白/冷白/蓝…）",
          },
          position: {
            type: "number",
            description: "action=control 的窗帘开合度 0-100（仅 cover / 风扇百分比等，看实体类型）",
          },
          volume: {
            type: "number",
            description: "action=control 的音量 0-100（或 0-1，仅 media_player）",
          },
          source: {
            type: "string",
            description: "action=control 的媒体输入源（仅 media_player）",
          },
          speed: {
            type: "string",
            description: "action=control 的扫地机吸力档位（仅 vacuum，如 quiet/standard/strong/max）",
          },
          humidity: {
            type: "number",
            description: "action=control 的目标湿度 0-100（仅 humidifier）",
          },
          options: {
            type: "object",
            description:
              "扩展参数：all（entities 含传感器等只读实体）、limit（entities 返回上限，默认 30）、transition（灯光/场景过渡秒数）、effect、percentage、tiltPosition、value、option、direction、oscillate、text，以及要透传给 HA 服务的其它字段",
            additionalProperties: true,
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
];

/**
 * 意图规则（延迟目录 BM25 检索补充：aliases / examples 会进 searchText 与
 * 意图先验，中文口语 query 靠它命中「home」）。
 *
 * 与 home_service（家政/保洁/维修）区分：negativeAliases 明确压住家政类 query。
 */
export const HOME_INTENT_RULES: ToolIntentRule[] = [
  {
    exact: HOME_TOOL_NAME,
    metadata: {
      aliases: [
        "smart home",
        "home assistant",
        "homeassistant",
        "hass",
        "ha",
        "智能家居",
        "智能家电",
        "家居控制",
        "家电控制",
        "控制家电",
        "控制家居",
        "家里设备",
        "家里的设备",
        "家居设备",
        "米家",
        "小米家电",
        "美的",
        "格力",
        "海尔",
        "空调",
        "客厅空调",
        "卧室空调",
        "开空调",
        "关空调",
        "调空调",
        "调温度",
        "制冷",
        "制热",
        "风速",
        "开灯",
        "关灯",
        "灯光",
        "亮度",
        "色温",
        "灯带",
        "客厅灯",
        "卧室灯",
        "开关",
        "插座",
        "窗帘",
        "开窗帘",
        "关窗帘",
        "扫地机",
        "扫地机器人",
        "回充",
        "热水器",
        "风扇",
        "门锁",
        "场景",
        "回家模式",
        "睡眠模式",
        "离家模式",
        "设备状态",
        "房间",
        "智能插座",
        "空气净化器",
      ],
      examples: [
        "把客厅空调调到 26 度制冷",
        "打开客厅的灯",
        "关一下卧室的灯",
        "把客厅灯调亮一点",
        "空调现在多少度",
        "看看家里有哪些设备",
        "家里有几个房间，各有哪些设备",
        "帮我把窗帘打开",
        "让扫地机器人回充",
        "执行回家场景",
        "看看客厅空调的状态",
        "帮我关掉插座",
        "连接我的 Home Assistant",
        "家里米家的空调怎么控制",
        "我要连接我的米家账号",
        "怎么把米家设备接进来，需要登录小米账号吗",
        "帮我把海尔账号绑定到智能家居",
        "绑定智能家居账号",
        "米家登录好了，看看设备",
      ],
      negativeAliases: [
        "家政",
        "保洁",
        "钟点工",
        "小时工",
        "上门服务",
        "维修",
        "搬家",
        "美容",
        "宠物照料",
        "home_service",
        "预约保洁",
        "快递",
        "外卖",
        "打车",
      ],
      negativeExamples: [
        "找个小时工做深度保洁",
        "周末约个搬家公司",
        "帮我查一下快递到哪了",
        "家里灯泡坏了找人上门维修",
      ],
    },
  },
];

/** 能力域分类映射（capability module 的 category 字段口径：name + keywords） */
export const HOME_CATEGORY_MAPPING: { name: string; keywords: string[] } = {
  name: "home",
  keywords: [
    "smart home",
    "home assistant",
    "homeassistant",
    "hass",
    "智能家居",
    "智能家电",
    "家居控制",
    "家电控制",
    "控制家电",
    "米家",
    "小米账号",
    "登录米家",
    "绑定账号",
    "账号授权",
    "oauth",
    "添加集成",
    "接入米家",
    "空调",
    "调温度",
    "制冷",
    "制热",
    "开灯",
    "关灯",
    "灯光",
    "亮度",
    "色温",
    "窗帘",
    "扫地机",
    "扫地机器人",
    "回充",
    "热水器",
    "插座",
    "开关",
    "场景",
    "回家模式",
    "睡眠模式",
    "离家模式",
    "device control",
    "turn on",
    "turn off",
    "air conditioner",
    "thermostat",
  ],
};