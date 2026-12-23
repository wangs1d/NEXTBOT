import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { ToolIntentRule } from "../../tool-search/intent-metadata.js";

/**
 * 蓝牙能力 · 复合入口（2026-12-22）。
 *
 * 背景：`.agents/skills/bluetooth-control/` 技能脚本（bt.py）有 14 个子命令，
 * 如果拆成 14 个独立工具，模型要自己判断该拿哪个子工具、还要先 discover 两波才看得见；
 * 收成一个复合工具 `bluetooth`（单函数名 + action 枚举），schema 的 description
 * 就是「动作说明书」，每个 action 的必填/可选参数都写在里面。
 *
 * action 契约的唯一实现处是 handlers.ts 的 buildActionArgs；本文件的 parameters
 * 只是给模型的入口表单：常用字段扁平暴露（device / characteristic / hex / text /
 * alias / pin / preset / transport）+ `options` 兜住冷门参数（timeout / duration /
 * values / named / noResponse / uuid / listen / readTimeout）。缺参数由 handler 给出
 * 「缺什么、怎么填」的明确错误，绝不静默改动作。
 *
 * 暴露策略：按 residency.ts 准入规则，写操作（控设备）默认不常驻，走延迟目录发现——
 * 靠 description + intent 别名/例句 + category 关键词 + tool-category 的 bluetooth
 * 域（tool_discover({domain:"bluetooth"}) 可整族拉取）命中。
 */
export const BLUETOOTH_TOOL_NAME = "bluetooth";

/** 复合工具的 action 全集（顺序即 description 里的说明顺序，也是枚举顺序） */
export const BLUETOOTH_ACTIONS = [
  "scan",
  "paired",
  "info",
  "read",
  "write",
  "notify",
  "pair",
  "unpair",
  "rfcomm",
  "alias",
  "aliases",
  "forget",
  "presets",
  "run",
] as const;

export type BluetoothAction = (typeof BLUETOOTH_ACTIONS)[number];

/**
 * action → 回执里的 skill 名（诊断 / 审计 / 以后卡片解析按名找 action 用）。
 * 命名口径与 travel 一致：`bluetooth.<action>`。
 */
export const BLUETOOTH_ACTION_SKILLS: Readonly<Record<BluetoothAction, string>> = {
  scan: "bluetooth.scan",
  paired: "bluetooth.paired",
  info: "bluetooth.info",
  read: "bluetooth.read",
  write: "bluetooth.write",
  notify: "bluetooth.notify",
  pair: "bluetooth.pair",
  unpair: "bluetooth.unpair",
  rfcomm: "bluetooth.rfcomm",
  alias: "bluetooth.alias",
  aliases: "bluetooth.aliases",
  forget: "bluetooth.forget",
  presets: "bluetooth.presets",
  run: "bluetooth.run",
};

const BLUETOOTH_ACTION_DOC =
  "【action 与参数】" +
  "scan=扫描附近蓝牙设备（可 transport=ble|classic|both，默认 both；options.timeout=每种传输扫描秒数，默认 6；options.named=true 只看有名字的 BLE 设备）；" +
  "paired=列出系统已配对的蓝牙设备（经典+BLE）；" +
  "info=连接 BLE 设备并列出 GATT 服务/特征（必填 device；options.values=true 顺带读可读特征的当前值）；" +
  "read=读 BLE 特征值（必填 device、characteristic）；" +
  "write=写 BLE 特征（必填 device、characteristic，以及 hex 或 text 二选一；options.noResponse=true 强制无响应写）；" +
  "notify=订阅 BLE 通知 N 秒收集上报（必填 device、characteristic；options.duration 秒，默认 10）；" +
  "pair=配对经典蓝牙设备（必填 device；pin=配对码，HC-05/HC-06 常见 1234 或 0000；options.timeout 默认 30）；" +
  "unpair=取消配对/删除系统配对记录（必填 device；破坏性操作，仅在用户明确要求时用）；" +
  "rfcomm=经典蓝牙 RFCOMM/SPP 串口收发字节（必填 device；hex 或 text 要发送的内容；options.uuid=服务 UUID，默认 SPP 00001101-...；options.listen=发送后继续监听秒数；options.readTimeout 默认 2）；" +
  "alias=给设备地址起别名，之后 device 可直接填别名（必填 alias=别名、device=蓝牙地址 AA:BB:CC:DD:EE:FF）；" +
  "aliases=列出已保存的设备别名；" +
  "forget=删除设备别名（必填 alias）；" +
  "presets=列出预置指令序列；" +
  "run=按名称执行一条 BLE 预设指令序列（必填 preset；options.timeout 默认 12）。";

export const BLUETOOTH_CHAT_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: BLUETOOTH_TOOL_NAME,
      description:
        "蓝牙设备统一入口（本机 Windows 蓝牙适配器）：扫描附近蓝牙、查看已配对设备、连接并读写/订阅 BLE GATT 特征、配对经典蓝牙、" +
        "经 RFCOMM/SPP 串口收发字节、管理设备别名与预设指令。" +
        "凡是「扫描/找一下附近的蓝牙设备」「搜一下蓝牙」「看看配对了哪些蓝牙」「连接某个蓝牙设备」「用蓝牙开关灯/调颜色/调亮度」" +
        "「给蓝牙设备发指令/读数据」「订阅蓝牙通知」「配对 HC-05/HC-06 串口模块」「蓝牙串口收发」「蓝牙地址记个别名」都用本工具，按 action 选动作。" +
        BLUETOOTH_ACTION_DOC +
        "【典型流程】不知道地址：先 scan（或 paired 看已配对）→ 建议 alias 存别名 → info 摸清可写/可读/可通知特征 → write / read / notify；" +
        "经典串口模块：scan(transport=classic) 或 paired → pair（PIN 常见 1234）→ rfcomm。" +
        "【参数】device 可填 MAC 地址（AA:BB:CC:DD:EE:FF）或已保存的别名；characteristic 支持短 UUID（fff3）、完整 UUID 或 服务UUID/特征UUID（fff0/fff3）。" +
        "【边界】只支持本机 Windows 蓝牙与明文 GATT / RFCOMM 设备；米家 BLE、涂鸦 BLE Mesh 等加密私有协议不支持（如实告知用户）；" +
        "同一 BLE 设备同一时刻只能被一个主机连接（手机 App 占着时先断开手机）；unpair 会删除系统配对记录，非用户明确要求不要调用。",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [...BLUETOOTH_ACTIONS],
            description: "要执行的动作，见工具说明的 action 参数表",
          },
          device: {
            type: "string",
            description:
              "目标设备：MAC 地址（AA:BB:CC:DD:EE:FF）或已保存的别名（如「客厅灯带」）。scan/paired/aliases/presets 不需要",
          },
          characteristic: {
            type: "string",
            description:
              "BLE 特征 UUID（read/write/notify 必填）：短 UUID（ffe1）、完整 UUID，或 服务UUID/特征UUID（ffe0/ffe1，同 UUID 出现在多个服务时用）",
          },
          hex: {
            type: "string",
            description: "要写入/发送的十六进制字节（write/rfcomm 用，与 text 二选一），如 7e0404f00001ff00ef",
          },
          text: {
            type: "string",
            description: "要写入/发送的 UTF-8 文本（write/rfcomm 用，与 hex 二选一），如 ON",
          },
          alias: {
            type: "string",
            description: "设备别名（alias 必填=要保存的别名；forget 必填=要删除的别名）",
          },
          pin: {
            type: "string",
            description: "经典蓝牙配对码（action=pair 可选；HC-05/HC-06 常见 1234 或 0000）",
          },
          preset: {
            type: "string",
            description: "预设指令序列名（action=run 必填，来自 action=presets 或 presets.json）",
          },
          transport: {
            type: "string",
            enum: ["ble", "classic", "both"],
            description: "action=scan 的扫描传输：ble=低功耗蓝牙，classic=经典蓝牙，both=两者（缺省）",
          },
          options: {
            type: "object",
            description:
              "该 action 的扩展参数：timeout（秒）、duration（notify 监听秒数）、values（info 顺带读值）、named（scan 只看有名字）、noResponse（write 无响应写）、uuid（rfcomm 服务 UUID）、listen（rfcomm 持续监听秒数）、readTimeout（rfcomm 单次读超时秒数）",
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
 * 意图先验，中文口语 query 靠它命中「bluetooth」）。
 */
export const BLUETOOTH_INTENT_RULES: ToolIntentRule[] = [
  {
    exact: BLUETOOTH_TOOL_NAME,
    metadata: {
      aliases: [
        "bluetooth",
        "ble",
        "蓝牙",
        "蓝牙设备",
        "附近蓝牙",
        "附近蓝牙设备",
        "扫描蓝牙",
        "扫描附近蓝牙",
        "搜蓝牙",
        "搜索蓝牙",
        "查找蓝牙设备",
        "蓝牙适配器",
        "蓝牙连接",
        "连接蓝牙",
        "蓝牙配对",
        "配对蓝牙",
        "取消配对",
        "删除配对",
        "已配对设备",
        "已配对的蓝牙设备",
        "蓝牙灯带",
        "蓝牙灯",
        "灯带",
        "蓝牙彩灯",
        "蓝牙音箱",
        "蓝牙耳机",
        "蓝牙键盘",
        "蓝牙鼠标",
        "蓝牙传感器",
        "蓝牙温度计",
        "蓝牙手环",
        "蓝牙串口",
        "串口模块",
        "蓝牙模块",
        "HC-05",
        "HC-06",
        "RFCOMM",
        "SPP",
        "GATT",
        "特征值",
        "蓝牙指令",
        "蓝牙控制",
        "蓝牙开关灯",
        "蓝牙调颜色",
        "蓝牙调亮度",
        "蓝牙读写",
        "蓝牙通知",
        "蓝牙别名",
        "蓝牙预设",
      ],
      examples: [
        "帮我扫描一下附近的蓝牙设备",
        "搜一下附近有哪些蓝牙",
        "看看电脑已经配对了哪些蓝牙设备",
        "连接客厅灯带，把它打开",
        "用蓝牙把灯带调成暖白色",
        "给蓝牙串口模块发一条指令",
        "配对 HC-05，PIN 是 1234",
        "读取蓝牙设备的特征值",
        "订阅这个蓝牙特征的通知",
        "给这个蓝牙地址记个别名",
      ],
      negativeAliases: [
        "Wi-Fi",
        "wifi",
        "无线网络",
        "热点",
        "NFC",
        "红外",
        "米家",
        "小爱同学",
        "手机蓝牙开关",
      ],
      negativeExamples: [
        "附近有什么好吃的",
        "帮我查一下今天天气",
        "打开电脑的 Wi-Fi",
      ],
    },
  },
];

/** 能力域分类映射（capability module 的 category 字段口径：name + keywords） */
export const BLUETOOTH_CATEGORY_MAPPING: { name: string; keywords: string[] } = {
  name: "bluetooth",
  keywords: [
    "bluetooth",
    "ble",
    "蓝牙",
    "蓝牙设备",
    "附近蓝牙",
    "扫描蓝牙",
    "蓝牙灯带",
    "蓝牙串口",
    "蓝牙模块",
    "蓝牙配对",
    "蓝牙连接",
    "蓝牙控制",
    "hc-05",
    "hc-06",
    "rfcomm",
    "spp",
    "gatt",
    "特征值",
  ],
};