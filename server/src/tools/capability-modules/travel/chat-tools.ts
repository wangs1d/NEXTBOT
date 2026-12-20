import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { ToolIntentRule } from "../../tool-search/intent-metadata.js";

/**
 * 出行能力 · 复合入口（2026-12-15 用户定稿）。
 *
 * 背景（真机事故）：用户「我这里到重庆有多远」，模型手上 13 个常驻工具里没有
 * travel.compute-route（会话工具面 lock 冻结把域预载静默吃掉），只剩 web_search，
 * 于是上网搜、搜不到又凭印象编了两个互相打架的公里数。
 *
 * 结论：出行是高频口语能力，不能赌会话中途的概率召回——收成一个复合工具放进
 * 统一常驻面（residency.ts），任何会话任何一轮都在手上。
 *
 * 边界（仍是分开的工具，不要合并）：
 *   - 叫车报价/下单 → ride_hailing（quote/book/status/cancel）
 *   - 机票/火车票/酒店实时比价下单 → travel_booking（search/book）
 *   - 到店餐厅预订 → restaurant；家政 → home_services
 *
 * action 契约的唯一实现处是 handlers.ts 的 ACTION_SPECS；本文件的 parameters
 * 只是给模型的入口表单——扁平字段 + options 兜住冷门参数，避免 13 个 action
 * 并集出 30+ 字段把常驻面 token 撑爆。缺参数由 handler 给出「缺什么、怎么填」
 * 的明确错误，绝不静默改动作。
 */
export const TRAVEL_TOOL_NAME = "travel";
export const TRAVEL_NAVIGATE_TOOL_NAME = "travel.navigate";

/** 复合工具的 action 全集（顺序即 description 里的说明顺序） */
export const TRAVEL_ACTIONS = [
  "plan",
  "route",
  "depart",
  "navigate",
  "poi",
  "destination",
  "itinerary",
  "edit",
  "approve",
  "pickup",
  "ticket",
  "tickets",
  "packing",
] as const;

export type TravelAction = (typeof TRAVEL_ACTIONS)[number];

/**
 * action → 实际执行的 travel.* Skill / 子工具名。
 *
 * 与 handlers.ts mapActionInput 的 skill 字段同源（该处逐 case 引用本表，禁止另写字面量）：
 * 模型侧只暴露复合工具 `travel`，但 forcedSkills / 卡面按钮仍传 `travel.plan-itinerary`
 * 这类细分名——反查宿主复合工具靠的就是这张表。
 */
export const TRAVEL_ACTION_SKILLS: Readonly<Record<TravelAction, string>> = {
  plan: "travel.plan-itinerary",
  route: "travel.compute-route",
  depart: "travel.departure-advice",
  navigate: TRAVEL_NAVIGATE_TOOL_NAME,
  poi: "travel.search-poi",
  destination: "travel.destination-info",
  itinerary: "travel.get-itinerary",
  edit: "travel.edit-itinerary",
  approve: "travel.approve-plan",
  pickup: "travel.pickup-answer",
  ticket: "travel.parse-ticket",
  tickets: "travel.list-tickets",
  packing: "travel.packing-list",
};

const TRAVEL_ACTION_DOC =
  "【action 与参数】" +
  "plan=整段行程/攻略/自由行首选：一步出完整方案（必填 text=用户原话；内部已含景点/住宿/交通建议与真实链接，不要先调用搜索或比价工具凑素材；可 destination/days/date=出发日/origin/preferences/options.party/wishlist/stayWishlist/region）；" +
  "route=两点距离与耗时（必填 to；可 from，from 省略=用户当前定位；mode=auto/walking/driving）；" +
  "depart=出发时间建议（必填 to；可 from/date=期望到达时间 YYYY-MM-DD HH:mm 或 HH:mm/mode）；" +
  "navigate=开始导航（必填 to；可 from/mode=driving/walking）；" +
  "poi=目的地景点/酒店/餐厅候选（必填 to；options.type=attraction|hotel|restaurant）；" +
  "destination=签证/货币/时区/插头等实用信息（必填 to）；" +
  "itinerary=查看已生成的行程（options.planId 或 to=目的地；options.day）；" +
  "edit=改行程某天（options.planId/action=add|remove|replace|update/day 必填，其余 item/name/type/patch/version）；" +
  "approve=行程定稿（options.planId 或 to）；" +
  "pickup=到站约车应答（options.planId/segmentNo/accepted 必填）；" +
  "ticket=票务入库（必填 text=短信/邮件原文；options.type=flight|train|hotel、carrier 等，能自己从原文提取就先提取）；" +
  "tickets=票夹列表（options.limit）；" +
  "packing=打包清单（必填 to=目的地；可 date/days/options.preferences）。";

export const TRAVEL_CHAT_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: TRAVEL_TOOL_NAME,
      description:
        "出行/旅游统一入口：整段行程/攻略/自由行直接 action=plan 一步出方案，text 传用户原话，信息不全别先追问也别并行搜/比价（自带景点住宿交通建议与链接）；也覆盖路程、出发时刻、导航、目的地信息、票夹。" +
        "凡是「去哪玩怎么安排」「X到Y多远/多久」「几点出门」「导航过去」「那边有什么好玩的/景点」「那边天气带什么」「我的机票行程」「把这张火车票记下」都用本工具，按 action 选动作。" +
        "地点/距离/耗时/路线必须走本工具取真实数据（高德实况路网），**禁止用网页搜索估距离或凭印象报公里数**。" +
        TRAVEL_ACTION_DOC +
        "边界：叫车报价下单用 ride_hailing；机票/火车票/酒店比价下单用 travel_booking；餐厅到店预订用 restaurant。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...TRAVEL_ACTIONS],
            description: "要执行的动作，见工具说明的 action 参数表",
          },
          to: {
            type: "string",
            description:
              "目的地/终点/城市。按用户原话填地名（不要改写、不要自行补省市），同名地点服务端会按用户定位就近选择；如「重庆」「上海虹桥火车站」「首都机场T3」",
          },
          from: {
            type: "string",
            description: "出发地/起点（地点名或「经度,纬度」）。省略=用户当前实时定位（问「我这里/我这」时直接省略，别反问）",
          },
          text: {
            type: "string",
            description: "用户原话（action=plan 必填）或票务原文（action=ticket 必填）",
          },
          date: {
            type: "string",
            description: "日期/时刻：depart=期望到达时间（YYYY-MM-DD HH:mm 或 HH:mm）；plan/packing=出发日 YYYY-MM-DD",
          },
          days: { type: "integer", description: "行程/清单天数（action=plan/packing）" },
          mode: {
            type: "string",
            enum: ["auto", "walking", "driving", "transit"],
            description: "交通方式。route 缺省 auto（≤1.5km 自动步行）；navigate 缺省 driving",
          },
          planId: { type: "string", description: "行程 id（itinerary/edit/approve/pickup 用，来自行程卡或上一轮回执）" },
          options: {
            type: "object",
            description:
              "该 action 的扩展参数（见 action 参数表）。如 poi 的 type、ticket 的 type/carrier、tickets 的 limit、packing 的 preferences、edit 的 day/name/patch",
            additionalProperties: true,
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: TRAVEL_NAVIGATE_TOOL_NAME,
      description:
        "开始导航（专门导航工具）：用户说「导航去X」「带我过去」「怎么走过去」时调用，直接下发 2D 路线导航卡（真实路网 + 全程距离/耗时 + 预计到达时刻），卡片可看路线详情或用地图 App/轻应用导航。" +
        "to=目的地（必填，地名或坐标）；from 省略=用户当前定位；mode=driving（缺省）/walking。" +
        "只问「多远/多久」不出发时用 travel(action=route)；要叫车用 ride_hailing。",
      parameters: {
        type: "object",
        properties: {
          to: {
            type: "string",
            description:
              "导航目的地（地名或站点）。按用户原话填（别改字、别补城市）；同名地点服务端按用户定位选最近的（如人在兴义说「街心花园」即兴义那个）",
          },
          from: { type: "string", description: "起点。省略=用户当前实时定位" },
          mode: {
            type: "string",
            enum: ["driving", "walking", "transit", "cycling"],
            description: "出行方式，缺省 driving",
          },
        },
        required: ["to"],
        additionalProperties: false,
      },
    },
  },
];

/** 意图规则（延迟目录/域卡检索补充；常驻面不依赖它，但保持与其它能力模块同构） */
export const TRAVEL_INTENT_RULES: ToolIntentRule[] = [
  {
    exact: TRAVEL_TOOL_NAME,
    metadata: {
      aliases: [
        "travel", "trip", "itinerary", "tour", "sightseeing",
        "多远", "多久", "怎么走", "几点出门", "行程规划", "旅游攻略", "自由行",
        "票夹", "机票行程", "打包清单", "签证", "货币", "带什么",
      ],
      negativeAliases: ["打车", "叫车", "网约车", "订酒店", "买机票", "比价"],
      examples: [
        "我这里到重庆有多远",
        "明天八点的飞机几点出门",
        "帮我规划去成都玩五天",
        "去大理要带什么",
        "我的行程还在吗",
      ],
      negativeExamples: ["帮我叫个车去机场", "查一下北京飞成都的机票", "附近有什么好吃的"],
    },
  },
  {
    exact: TRAVEL_NAVIGATE_TOOL_NAME,
    metadata: {
      aliases: ["导航", "开始导航", "带我过去", "怎么开过去", "指路", "开导航", "navigate"],
      negativeAliases: ["打车", "叫车", "报价"],
      examples: ["导航去解放碑", "带我回酒店", "开导航过去"],
      negativeExamples: ["帮我叫个车过去", "到那边要多少钱"],
    },
  },
];

/** 能力域分类映射（capability module 的 category 字段口径：name + keywords） */
export const TRAVEL_CATEGORY_MAPPING: { name: string; keywords: string[] } = {
  name: "travel",
  keywords: [
    "travel",
    "trip",
    "itinerary",
    "导航",
    "路线",
    "多远",
    "多久",
    "出发",
    "行程",
    "旅游",
    "攻略",
    "票夹",
    "打包",
  ],
};
