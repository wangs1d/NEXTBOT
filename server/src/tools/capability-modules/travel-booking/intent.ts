/**
 * travel_booking.* 工具意图元数据 + 关键词分类映射。
 *
 * 边界区分：
 *   - ride_hailing.*：市内打车，非城际交通票务
 *   - travel.plan-itinerary / travel.search-poi：行程规划与 POI 候选浏览，不报价不下单
 *   - travel_booking.discover：飞猪全品类只读探索（景点门票/旅游商品/度假套餐/万豪/
 *     酒店与航班列表），给真实价格与飞猪链接，不返回 optionId、不承接下单
 *   - travel.departure-advice：出发时间建议
 */
import type { ToolIntentRule } from "../../tool-search/intent-metadata.js";

/**
 * 飞猪全品类探索语料（2026-12-13）。
 *
 * 同一份语料挂两个入口：
 *   - `flyai`：模型可见的复合工具（action 分流 8 个垂直场景）；
 *   - `travel_booking.discover`：被收编的真实执行器（复合层内部转发，模型面隐藏）。
 * 检索层对两者都要能召回，所以语料共用，避免只改一边造成入口断链。
 */
const FLYAI_DISCOVER_ALIASES = [
  "景点门票", "门票价格", "门票多少钱", "主题乐园", "游乐园", "水族馆", "动物园", "博物馆",
  "景点推荐", "景点有哪些", "有什么好玩的", "好玩的地方", "必玩景点", "热门景点",
  "旅游商品", "玩乐", "一日游", "周边游", "跟团游", "自由行套餐",
  "度假套餐", "酒店套餐", "门票套餐", "演出门票", "旅拍",
  "万豪", "万豪酒店", "万豪套餐", "marriott",
  "酒店推荐", "附近酒店", "有什么酒店", "有房吗", "五星级酒店", "民宿推荐",
  "航班有哪些", "有哪些航班", "直飞航班", "国际航班",
  "飞猪搜", "飞猪查",
];

const FLYAI_DISCOVER_EXAMPLES = [
  "上海外滩附近有什么好酒店",
  "广州天河五星级酒店有哪些",
  "深圳今晚还有房吗",
  "带娃去迪士尼有什么推荐",
  "三亚周边一日游有哪些",
  "北京故宫门票多少钱",
  "三亚亚特兰蒂斯有什么度假套餐",
  "万豪在三亚有哪些酒店",
];

const FLYAI_DISCOVER_NEGATIVE_ALIASES = [
  // 规划/下单类说法不归 discover：完整行程规划走编排器规划流与 plan-itinerary，
  // 订单操作走 booking 族（2026-12-13 起「景点推荐/有什么好玩的」已翻正——
  // 景点探索完全由飞猪 Search 承担，destination-guide 本地种草卡已冻结）。
  "行程规划", "帮我规划", "攻略", "怎么安排",
  "确认下单", "取消订单", "改签", "退票",
];

export const TRAVEL_BOOKING_INTENT_RULES: ToolIntentRule[] = [
  {
    prefix: "travel_booking.",
    metadata: {
      aliases: [
        "flight", "air ticket", "plane ticket", "train ticket", "rail", "hotel booking",
        "book flight", "book hotel", "ticket price", "fare", "compare prices",
        "机票", "航班", "火车票", "高铁", "动车", "车票", "酒店", "订房", "住宿",
        "订票", "订机票", "订酒店", "查票价", "比价", "价格对比", "多少钱",
        "去机场的机票", "出差", "差旅", "改签", "退票", "退改",
        // 全品类探索入口（2026-12-13）：飞猪 CLI 不只服务订票，日常问景点门票/
        // 周边游/度假套餐/万豪酒店也要能把本能力族拉进候选。
        "景点", "景点门票", "门票", "门票价格", "一日游", "周边游", "跟团游",
        "自由行", "度假套餐", "酒店套餐", "万豪", "主题乐园", "乐园",
        "酒店推荐", "附近酒店", "有房吗", "民宿", "直飞", "国际航班",
      ],
      negativeAliases: [
        "taxi", "ride hailing", "call a car", "打车", "叫车", "网约车",
        "itinerary planning", "travel guide", "行程规划", "攻略",
        "takeout", "外卖",
      ],
      examples: [
        "帮我查明天北京到上海的机票价格",
        "对比一下成都春熙路附近酒店的价格",
        "订一张后天去广州的高铁票",
        "MU5107 这个航班多少钱",
        "我要订国庆去三亚的机票和酒店",
      ],
      negativeExamples: [
        "帮我叫个车去机场",
        "规划一个成都三日游行程",
        "附近有什么好吃的",
      ],
    },
  },
  {
    exact: "travel_booking.search",
    metadata: {
      // 口语语料（2026-12-11）：报价工具长期被同域支付技能按 BM25 词面压过——
      // 「买张高铁票/机票多少钱/酒店一晚多少钱」这类真实说法必须与 search 有
      // 词面重叠，否则本轮预载为空、模型零工具调用退回常识作答。
      aliases: [
        "search flight", "flight price", "hotel price",
        "查机票", "查航班", "航班价格", "机票多少钱", "机票价格",
        "查票价", "票价", "火车票价格", "车票价格", "高铁票价",
        "高铁票", "动车票", "还有票吗", "有票吗", "余票",
        "酒店价格", "酒店多少钱", "一晚多少钱", "住一晚多少钱",
        "查酒店", "订房价格", "报价", "实时报价", "真实价格", "比价",
      ],
      examples: [
        "看看下周飞深圳的机票",
        "这家酒店一晚多少钱",
        "帮我订一张明天去上海的高铁票",
        "我想买张明天去上海的高铁票",
        "明天去上海的高铁还有票吗",
        "北京到上海明天的机票有吗",
        "帮我看看下周去三亚的酒店价格",
        "三亚亚特兰蒂斯酒店一晚上多少钱",
      ],
      negativeAliases: ["行程规划", "旅游攻略", "怎么安排", "景点推荐", "周边游攻略", "帮我规划"],
      negativeExamples: ["确认下单", "取消订单"],
    },
  },
  {
    exact: "travel_booking.discover",
    metadata: {
      // 全场景探索（2026-12-13）：飞猪 CLI 的 8 条子命令里，景点门票/旅游商品/
      // 度假套餐/万豪酒店/语义搜索此前没有对话入口——用户日常单独问这些时，
      // 不能只靠旅游规划 skill 的内部调用，必须能被工具检索直接召回到本工具。
      aliases: FLYAI_DISCOVER_ALIASES,
      examples: FLYAI_DISCOVER_EXAMPLES,
      negativeAliases: FLYAI_DISCOVER_NEGATIVE_ALIASES,
      negativeExamples: [
        "帮我规划成都三日游行程",
        "就订这个航班，确认下单",
        "把我那张机票退了",
      ],
    },
  },
  {
    // 复合入口名（模型可见面）。语料与 discover 共用：模型按「景点门票/万豪/
    // 一日游」这类日常说法检索应命中 flyai，而不是只命中被收编的执行器名。
    exact: "flyai",
    metadata: {
      aliases: FLYAI_DISCOVER_ALIASES,
      examples: FLYAI_DISCOVER_EXAMPLES,
      negativeAliases: FLYAI_DISCOVER_NEGATIVE_ALIASES,
    },
  },
  {
    exact: "travel_booking.book",
    metadata: {
      aliases: ["book ticket", "order flight", "reserve hotel", "订票", "下单", "订这个航班", "就订这家酒店"],
      examples: ["就订这个航班，确认下单", "帮我订下来"],
      negativeExamples: ["先看看价格", "取消订单"],
    },
  },
  {
    exact: "travel_booking.status",
    metadata: {
      aliases: ["order status", "booking status", "订单状态", "机票订单", "查订单"],
      examples: ["我那个机票订单怎么样了", "查一下酒店订单状态"],
      negativeExamples: ["重新订一张"],
    },
  },
  {
    exact: "travel_booking.cancel",
    metadata: {
      aliases: ["cancel booking", "cancel order", "取消订单", "取消订票", "不要了"],
      examples: ["取消刚才的机票订单", "酒店订单帮我取消"],
      negativeExamples: ["改签到明天"],
    },
  },
  {
    exact: "travel_booking.refund",
    metadata: {
      aliases: ["refund ticket", "change flight", "reschedule train", "退票", "退签", "改签", "航班改签", "火车票改签", "退改"],
      examples: ["帮我把这张机票退了", "高铁票改签到明天上午", "酒店订单想退掉"],
      negativeExamples: ["还没付的订单直接取消"],
    },
  },
];

export const TRAVEL_BOOKING_CATEGORY_MAPPING: { name: string; keywords: string[] } = {
  name: "travel_booking",
  keywords: [
    "flight", "air ticket", "train ticket", "rail", "high-speed rail", "hotel",
    "机票", "航班", "火车票", "高铁", "动车", "车票", "酒店", "订房",
    "订票", "查票价", "比价", "票价", "舱位", "经济舱", "二等座",
    "出差", "差旅", "往返", "单程", "直飞", "中转",
    // 飞猪全品类探索（景点/商品/套餐/万豪）
    "景点", "景点门票", "门票", "门票价格", "一日游", "周边游", "跟团游",
    "自由行", "度假套餐", "酒店套餐", "万豪", "万豪酒店", "民宿",
    "主题乐园", "乐园", "博物馆", "有房吗", "酒店推荐", "国际航班",
  ],
};
