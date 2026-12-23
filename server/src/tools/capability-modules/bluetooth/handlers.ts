import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { getDataDir } from "../../../config/data-dir.js";
import type { ToolHandler, ToolRegistry } from "../../tool-registry.js";
import {
  BLUETOOTH_ACTIONS,
  BLUETOOTH_ACTION_SKILLS,
  BLUETOOTH_TOOL_NAME,
  type BluetoothAction,
} from "./chat-tools.js";

/**
 * 蓝牙复合工具的实现层（2026-12-22）。
 *
 * 分派原则：复合工具只做「参数归一 + 动作路由 + 结果整形」，真正干活的是
 * `.agents/skills/bluetooth-control/scripts/bt.py`（NextBot 项目内的技能目录）。
 *
 * 为什么 action 要显式白名单 + 每动作参数映射（而不是把入参原样透传）：
 * 模型只会照工具说明填扁平字段，而且常常换一种写法（target/address/mac、
 * char/特征/uuid、snake_case/camelCase、把 timeout 放 options 或顶层）——
 * 这里全部归一到 bt.py 的 argv；缺必填/自相矛盾（hex 与 text 同时给）时返回
 * 「缺什么、怎么填、先做什么」的中文错误，绝不静默猜测动作。
 *
 * 运行时：
 *   - 技能目录：NEXTBOT_BLUETOOTH_SKILL_DIR > 从 cwd / 模块路径向上找 `.agents/skills/bluetooth-control`
 *   - Python：NEXTBOT_BLUETOOTH_PYTHON / BT_PYTHON > `py -3.11` > `py` > `python`（探测装了 bleak + winrt）
 *   - 状态文件（别名/预设）：经 BT_DATA_DIR 指到 `<数据根>/bluetooth`
 */

type Bag = Record<string, unknown>;

const ACTIONS: ReadonlySet<string> = new Set(BLUETOOTH_ACTIONS);

/** 模型可能写出的 action 变体 → 规范 action（高命中率的关键之一：只接受能一一对应的同义写法） */
const ACTION_ALIASES: Readonly<Record<string, BluetoothAction>> = {
  scan: "scan",
  discover: "scan",
  search: "scan",
  devices: "scan",
  listdevices: "scan",
  扫描: "scan",
  搜索: "scan",
  扫描设备: "scan",
  扫描附近蓝牙: "scan",
  paired: "paired",
  listpaired: "paired",
  paireddevices: "paired",
  listpaireddevices: "paired",
  pairlist: "paired",
  已配对: "paired",
  已配对设备: "paired",
  info: "info",
  services: "info",
  describe: "info",
  describedevice: "info",
  gatt: "info",
  characteristics: "info",
  服务: "info",
  特征: "info",
  read: "read",
  readchar: "read",
  readcharacteristic: "read",
  读取: "read",
  write: "write",
  writechar: "write",
  writecharacteristic: "write",
  send: "write",
  sendcommand: "write",
  写入: "write",
  发送: "write",
  notify: "notify",
  subscribe: "notify",
  listen: "notify",
  notifylisten: "notify",
  subscribenotify: "notify",
  订阅: "notify",
  监听通知: "notify",
  pair: "pair",
  bond: "pair",
  配对: "pair",
  unpair: "unpair",
  removepairing: "unpair",
  forgetpairing: "unpair",
  取消配对: "unpair",
  解除配对: "unpair",
  rfcomm: "rfcomm",
  spp: "rfcomm",
  serial: "rfcomm",
  serialport: "rfcomm",
  串口: "rfcomm",
  串口收发: "rfcomm",
  alias: "alias",
  setalias: "alias",
  addalias: "alias",
  savealias: "alias",
  aliasadd: "alias",
  别名: "alias",
  保存别名: "alias",
  aliases: "aliases",
  listaliases: "aliases",
  aliaslist: "aliases",
  列出别名: "aliases",
  别名列表: "aliases",
  forget: "forget",
  deletealias: "forget",
  removealias: "forget",
  forgetalias: "forget",
  aliasdelete: "forget",
  删除别名: "forget",
  presets: "presets",
  listpresets: "presets",
  presetlist: "presets",
  列出预设: "presets",
  run: "run",
  runpreset: "run",
  presetrun: "run",
  execpreset: "run",
  执行预设: "run",
};

/** 键名归一：小写 + 去掉下划线/连字符（read_timeout / readTimeout / read-timeout → readtimeout） */
function normKey(k: string): string {
  return k.toLowerCase().replace(/[_\-]/g, "");
}

function isBag(v: unknown): v is Bag {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolveAction(raw: string): BluetoothAction | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (ACTIONS.has(lower)) return lower as BluetoothAction;
  const compact = normKey(trimmed).replace(/\s+/g, "");
  return ACTION_ALIASES[lower] ?? ACTION_ALIASES[compact] ?? null;
}

/**
 * 把顶层字段与 options（兼容 args）合并成一张归一化查找表；顶层字段优先。
 */
function buildLookup(input: Bag): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const containerKey of ["args", "options"]) {
    const nested = input[containerKey];
    if (!isBag(nested)) continue;
    for (const [k, v] of Object.entries(nested)) {
      if (v === undefined || v === null) continue;
      out.set(normKey(k), v);
    }
  }
  for (const [k, v] of Object.entries(input)) {
    if (k === "options" || k === "args" || v === undefined || v === null) continue;
    out.set(normKey(k), v);
  }
  return out;
}

function rawGet(lk: Map<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    const v = lk.get(normKey(name));
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    return v;
  }
  return undefined;
}

function getStr(lk: Map<string, unknown>, names: string[]): string | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "string") {
    const t = v.trim();
    return t || undefined;
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

function getNum(lk: Map<string, unknown>, names: string[]): number | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function getBool(lk: Map<string, unknown>, names: string[]): boolean | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(s)) return true;
    if (["false", "0", "no", "n", "off"].includes(s)) return false;
  }
  return undefined;
}

function clamp(n: number | undefined, lo: number, hi: number, dflt: number): number {
  if (n === undefined || !Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

function secs(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/** device 的字段别名：device / target / address / mac / addr（以及 options 里的同名键） */
const DEVICE_KEYS = ["device", "target", "address", "mac", "addr", "deviceaddress", "macaddress"];
/** characteristic 的字段别名：characteristic / char / ch；read/write/notify 场景下 uuid 也视作特征 */
const CHAR_KEYS = ["characteristic", "char", "characteristicuuid", "charuuid", "ch", "uuid"];

const HINT_SCAN_FIRST =
  "先 action=scan 扫描附近设备（或 action=paired 看已配对设备），把返回的 address 填进 device；也可以先用 action=alias 给地址存个别名";
const HINT_INFO_FIRST =
  "先 action=info 看设备有哪些特征（可写/可读/可通知），characteristic 填短 UUID（如 fff3）或 服务UUID/特征UUID（如 fff0/fff3）";

type ArgBuild =
  | { ok: true; argv: string[]; timeoutMs: number }
  | { ok: false; error: string; hint?: string };

function buildActionArgs(action: BluetoothAction, lk: Map<string, unknown>): ArgBuild {
  const needDevice = (): { device: string } | { fail: { ok: false; error: string; hint?: string } } => {
    const device = getStr(lk, DEVICE_KEYS);
    if (!device) {
      return {
        fail: {
          ok: false,
          error: `action=${action} 缺少 device（蓝牙地址 AA:BB:CC:DD:EE:FF 或已保存的别名）`,
          hint: HINT_SCAN_FIRST,
        },
      };
    }
    return { device };
  };
  const needChar = (): { char: string } | { fail: { ok: false; error: string; hint?: string } } => {
    const char = getStr(lk, CHAR_KEYS);
    if (!char) {
      return {
        fail: {
          ok: false,
          error: `action=${action} 缺少 characteristic（BLE 特征 UUID，如 fff3 或 fff0/fff3）`,
          hint: HINT_INFO_FIRST,
        },
      };
    }
    return { char };
  };

  switch (action) {
    case "scan": {
      const rawTransport = (getStr(lk, ["transport", "scanTransport"]) ?? "both").toLowerCase();
      let transport: "ble" | "classic" | "both";
      if (rawTransport === "ble" || rawTransport === "低功耗" || rawTransport === "低功耗蓝牙") transport = "ble";
      else if (rawTransport === "classic" || rawTransport === "经典" || rawTransport === "经典蓝牙" || rawTransport === "br") transport = "classic";
      else if (rawTransport === "both" || rawTransport === "all" || rawTransport === "全部" || rawTransport === "两者") transport = "both";
      else {
        return { ok: false, error: `action=scan 的 transport 只能是 ble / classic / both（收到「${rawTransport}」）` };
      }
      // bt.py 的 timeout 是「每种传输」各自的扫描秒数；both 会串行跑两次
      const perTransport = clamp(getNum(lk, ["timeout", "scantimeout", "seconds"]), 1, 12, 6);
      const named = getBool(lk, ["named", "onlynamed", "namedonly"]) === true;
      const argv = ["scan", "--transport", transport, "--timeout", secs(perTransport)];
      if (named) argv.push("--named");
      const legs = transport === "both" ? 2 : 1;
      return { ok: true, argv, timeoutMs: (perTransport * legs + 15) * 1000 };
    }

    case "paired":
      return { ok: true, argv: ["paired"], timeoutMs: 20_000 };

    case "info": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const timeout = clamp(getNum(lk, ["timeout"]), 3, 25, 12);
      const argv = ["info", d.device, "--timeout", secs(timeout)];
      if (getBool(lk, ["values", "readvalues", "withvalues"]) === true) argv.push("--values");
      return { ok: true, argv, timeoutMs: (timeout + 12) * 1000 };
    }

    case "read": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const c = needChar();
      if ("fail" in c) return c.fail;
      const timeout = clamp(getNum(lk, ["timeout"]), 3, 25, 12);
      return {
        ok: true,
        argv: ["read", d.device, c.char, "--timeout", secs(timeout)],
        timeoutMs: (timeout + 10) * 1000,
      };
    }

    case "write": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const c = needChar();
      if ("fail" in c) return c.fail;
      const hex = getStr(lk, ["hex", "hexdata", "hexpayload", "bytes"]);
      const text = getStr(lk, ["text", "message", "payload", "data", "command", "content"]);
      if (hex && text) {
        return {
          ok: false,
          error: `action=write 的 hex 与 text 只能给一个（收到 hex「${hex}」和 text「${text}」）`,
          hint: "十六进制指令字节用 hex（如 7e0404f00001ff00ef）；普通文本用 text（如 ON）",
        };
      }
      if (!hex && !text) {
        return {
          ok: false,
          error: "action=write 缺少要写入的内容：hex 或 text 必须给一个",
          hint: "hex=十六进制字节（如 7e0404f00001ff00ef）；text=UTF-8 文本（如 ON）。常见灯带协议见 .agents/skills/bluetooth-control/references/protocols.md",
        };
      }
      const timeout = clamp(getNum(lk, ["timeout"]), 3, 25, 12);
      const argv = ["write", d.device, c.char, hex ? "--hex" : "--text", hex ?? text ?? ""];
      if (getBool(lk, ["noresponse", "withouresponse", "forcenoresponse"]) === true) argv.push("--no-response");
      argv.push("--timeout", secs(timeout));
      return { ok: true, argv, timeoutMs: (timeout + 10) * 1000 };
    }

    case "notify": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const c = needChar();
      if ("fail" in c) return c.fail;
      const duration = clamp(getNum(lk, ["duration", "durationsec", "durationseconds", "seconds", "listen"]), 1, 20, 10);
      const timeout = clamp(getNum(lk, ["timeout"]), 3, 25, 12);
      return {
        ok: true,
        argv: ["notify", d.device, c.char, "--duration", secs(duration), "--timeout", secs(timeout)],
        timeoutMs: (timeout + duration + 10) * 1000,
      };
    }

    case "pair": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const pin = getStr(lk, ["pin", "pincode", "passkey"]);
      const timeout = clamp(getNum(lk, ["timeout"]), 5, 45, 30);
      const argv = ["pair", d.device];
      if (pin) argv.push("--pin", pin);
      argv.push("--timeout", secs(timeout));
      return { ok: true, argv, timeoutMs: (timeout + 10) * 1000 };
    }

    case "unpair": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      return { ok: true, argv: ["unpair", d.device], timeoutMs: 20_000 };
    }

    case "rfcomm": {
      const d = needDevice();
      if ("fail" in d) return d.fail;
      const hex = getStr(lk, ["hex", "hexdata", "hexpayload", "bytes"]);
      const text = getStr(lk, ["text", "message", "payload", "data", "command", "content"]);
      if (hex && text) {
        return {
          ok: false,
          error: `action=rfcomm 的 hex 与 text 只能给一个（收到 hex「${hex}」和 text「${text}」）`,
          hint: "十六进制字节用 hex（如 0102ff）；文本用 text（如 LED_ON）",
        };
      }
      const uuid = getStr(lk, ["uuid", "serviceuuid", "service", "rfcommuuid", "sppuuid"]);
      const listenRaw = getNum(lk, ["listen", "listenseconds", "listensec"]);
      const readTimeout = clamp(getNum(lk, ["readtimeout", "readtimeoutsec"]), 0.5, 10, 2);
      const timeout = clamp(getNum(lk, ["timeout", "connecttimeout"]), 3, 30, 15);
      const argv = ["rfcomm", d.device];
      if (hex) argv.push("--hex", hex);
      else if (text) argv.push("--text", text);
      if (uuid) argv.push("--uuid", uuid);
      if (listenRaw !== undefined && Number.isFinite(listenRaw)) argv.push("--listen", secs(clamp(listenRaw, 0.5, 30, 5)));
      argv.push("--read-timeout", secs(readTimeout), "--timeout", secs(timeout));
      const listen = listenRaw !== undefined ? clamp(listenRaw, 0.5, 30, 5) : (hex || text ? readTimeout : Math.max(readTimeout, 3));
      return { ok: true, argv, timeoutMs: (timeout + listen + 10) * 1000 };
    }

    case "alias": {
      const alias = getStr(lk, ["alias", "aliasname", "name"]);
      const d = needDevice();
      if (!alias) {
        return {
          ok: false,
          error: "action=alias 缺少 alias（要给设备起的别名，如「客厅灯带」）",
          hint: "把扫描到的 address 和你想用的名字一起传：{action:\"alias\", alias:\"客厅灯带\", device:\"AA:BB:CC:DD:EE:FF\"}",
        };
      }
      if ("fail" in d) {
        return {
          ok: false,
          error: "action=alias 缺少 device（必须是蓝牙地址 AA:BB:CC:DD:EE:FF）",
          hint: "别名只能绑定 MAC 地址：取 scan / paired 返回的 address（如果只有别名想改名，先 alias 用新名字覆盖即可）",
        };
      }
      return { ok: true, argv: ["alias", alias, d.device], timeoutMs: 10_000 };
    }

    case "aliases":
      return { ok: true, argv: ["aliases"], timeoutMs: 10_000 };

    case "forget": {
      const alias = getStr(lk, ["alias", "aliasname", "name"]);
      if (!alias) {
        return {
          ok: false,
          error: "action=forget 缺少 alias（要删除的别名）",
          hint: "先用 action=aliases 查看已保存的别名",
        };
      }
      return { ok: true, argv: ["forget", alias], timeoutMs: 10_000 };
    }

    case "presets":
      return { ok: true, argv: ["presets"], timeoutMs: 10_000 };

    case "run": {
      const preset = getStr(lk, ["preset", "presetname", "name"]);
      if (!preset) {
        return {
          ok: false,
          error: "action=run 缺少 preset（预设指令序列名）",
          hint: "先 action=presets 列出可用预设（保存在 <数据根>/bluetooth/presets.json）",
        };
      }
      const timeout = clamp(getNum(lk, ["timeout"]), 3, 25, 12);
      return { ok: true, argv: ["run", preset, "--timeout", secs(timeout)], timeoutMs: (timeout + 15) * 1000 };
    }

    default:
      return { ok: false, error: `未知 action「${String(action)}」。可选：${BLUETOOTH_ACTIONS.join(" / ")}` };
  }
}

// ═══════════════════════════════════════════════════════════════════
// 结果整形（把 bt.py 的 JSON 变成模型可直接复述的回执）
// ═══════════════════════════════════════════════════════════════════

const BASE_BT_UUID_RE = /^([0-9a-f]{8})-0000-1000-8000-00805f9b34fb$/i;

function shortUuid(uuid: string): string {
  const m = BASE_BT_UUID_RE.exec(uuid.trim());
  if (!m) return uuid;
  const hex = m[1]!.toLowerCase();
  if (hex.startsWith("0000")) return hex.slice(4);
  return hex;
}

function charSpec(serviceUuid: string, charUuid: string): string {
  const s = shortUuid(serviceUuid);
  const c = shortUuid(charUuid);
  return s.length <= 8 && c.length <= 8 ? `${s}/${c}` : `${serviceUuid}/${charUuid}`;
}

function listPreview(items: string[], max = 6): string {
  if (items.length === 0) return "无";
  const head = items.slice(0, max).join("、");
  return items.length > max ? `${head} 等 ${items.length} 个` : head;
}

function formatBytes(n: unknown): string {
  return typeof n === "number" && Number.isFinite(n) ? String(n) : "0";
}

type Enriched = { extra?: Bag; summary?: string; next?: string };

function enrichSuccess(action: BluetoothAction, result: Bag): Enriched {
  switch (action) {
    case "scan": {
      const ble = Array.isArray(result.ble) ? result.ble : null;
      const classic = Array.isArray(result.classic) ? result.classic : null;
      const bleList = (ble ?? []) as Bag[];
      const classicList = (classic ?? []) as Bag[];
      const parts: string[] = [];
      if (ble) parts.push(`${bleList.length} 个 BLE 设备`);
      if (classic) parts.push(`${classicList.length} 个经典蓝牙设备`);
      const namedPreview = [...bleList, ...classicList]
        .filter((d) => typeof d.name === "string" && d.name)
        .slice(0, 4)
        .map((d) => `${String(d.name)}（${String(d.address)}，RSSI ${d.rssi === null || d.rssi === undefined ? "未知" : String(d.rssi)}）`);
      return {
        summary: `扫描完成：发现 ${parts.join("、") || "0 个设备"}${namedPreview.length ? `；靠前的有名字设备：${namedPreview.join("；")}` : ""}。`,
        next: "挑中设备后：建议先 action=alias 给 address 存别名 → action=info 查看服务/特征再 read/write/notify；经典蓝牙串口模块先 action=pair（PIN 常见 1234）再 action=rfcomm。",
      };
    }
    case "paired": {
      const devices = Array.isArray(result.devices) ? (result.devices as Bag[]) : [];
      const preview = devices
        .slice(0, 6)
        .map((d) => `${String(d.name ?? "未命名")}（${String(d.address)}，${String(d.transport ?? "?")}${d.paired === false ? "，未配对" : ""}）`);
      return {
        summary: `系统已配对设备 ${devices.length} 个${preview.length ? `：${preview.join("；")}` : ""}。`,
        next: "BLE 设备可直接 action=info 看服务/特征；经典蓝牙串口模块先 action=pair（PIN 常见 1234）再 action=rfcomm。",
      };
    }
    case "info": {
      const services = Array.isArray(result.services) ? (result.services as Bag[]) : [];
      const writable: string[] = [];
      const readable: string[] = [];
      const notify: string[] = [];
      let charCount = 0;
      for (const svc of services) {
        const svcUuid = String(svc.uuid ?? "");
        const chars = Array.isArray(svc.characteristics) ? (svc.characteristics as Bag[]) : [];
        for (const ch of chars) {
          charCount += 1;
          const props = Array.isArray(ch.properties) ? ch.properties.map((p) => String(p).toLowerCase()) : [];
          const spec = charSpec(svcUuid, String(ch.uuid ?? ""));
          if (props.includes("write") || props.includes("write-without-response")) writable.push(spec);
          if (props.includes("read")) readable.push(spec);
          if (props.includes("notify") || props.includes("indicate")) notify.push(spec);
        }
      }
      const label = result.name ? `${String(result.name)}（${String(result.address ?? "")}）` : String(result.address ?? "设备");
      return {
        extra: {
          capabilities: {
            serviceCount: services.length,
            characteristicCount: charCount,
            writable,
            readable,
            notify,
          },
        },
        summary:
          `已连接 ${label}：${services.length} 个服务、${charCount} 个特征；` +
          `可写特征 ${listPreview(writable)}；可读特征 ${listPreview(readable)}；可通知特征 ${listPreview(notify)}。`,
        next: "控制时 action=write（hex 或 text）、action=read、action=notify，device 填地址或别名，characteristic 填上面的规格（如 fff0/fff3）。常见设备协议（如 ELK-BLEDOM 灯带）见 .agents/skills/bluetooth-control/references/protocols.md。",
      };
    }
    case "read":
      return {
        summary: `已读取 ${String(result.char ?? "")}：hex=${String(result.hex ?? "")}${typeof result.text === "string" && result.text ? `（文本：${result.text}）` : ""}。`,
      };
    case "write":
      return {
        summary: `已向 ${String(result.char ?? "")} 写入 ${formatBytes(result.sent_len)} 字节（${String(result.sent_hex ?? "")}）。`,
      };
    case "notify": {
      const events = Array.isArray(result.events) ? (result.events as Bag[]) : [];
      return {
        summary: `已订阅 ${String(result.char ?? "")} ${formatBytes(result.duration)} 秒，收到 ${events.length} 条通知${
          events.length ? `：${events.slice(0, 3).map((e) => String(e.hex ?? "")).join("、")}` : ""
        }。`,
      };
    }
    case "pair":
      if (result.already_paired === true) {
        return { summary: `设备 ${String(result.address ?? "")} 已经是配对状态，无需重复配对。` };
      }
      return { summary: `配对成功：${String(result.name ?? result.address ?? "设备")}（${String(result.address ?? "")}）。` };
    case "unpair":
      if (result.already_unpaired === true) {
        return { summary: `设备 ${String(result.address ?? "")} 本就未配对。` };
      }
      return { summary: `已取消配对并删除系统配对记录：${String(result.address ?? "")}。` };
    case "rfcomm": {
      const sentHex = typeof result.sent_hex === "string" ? result.sent_hex : "";
      const sentBytes = sentHex ? Math.floor(sentHex.length / 2) : 0;
      return {
        summary: `RFCOMM 通信完成：已发送 ${sentBytes} 字节，收到 ${formatBytes(result.received_len)} 字节${
          typeof result.received_text === "string" && result.received_text ? `（文本：${result.received_text}，hex=${String(result.received_hex ?? "")}）` : result.received_hex ? `（hex=${String(result.received_hex)}）` : ""
        }。`,
      };
    }
    case "alias":
      return { summary: `已保存别名「${String(result.alias ?? "")}」→ ${String(result.address ?? "")}，之后 device 可直接填这个别名。` };
    case "aliases": {
      const aliases = isBag(result.aliases) ? Object.keys(result.aliases) : [];
      return { summary: `已保存 ${aliases.length} 个设备别名${aliases.length ? `：${listPreview(aliases, 8)}` : ""}。` };
    }
    case "forget": {
      const removed = Array.isArray(result.removed) ? result.removed.map(String) : [];
      return {
        summary: removed.length > 0 ? `已删除别名：${removed.join("、")}。` : "没有找到要删除的别名（action=aliases 可查看现有别名）。",
      };
    }
    case "presets": {
      const presets = isBag(result.presets) ? result.presets : {};
      const names = Object.keys(presets);
      return {
        summary: `共 ${names.length} 个预设指令${names.length ? `：${listPreview(names, 8)}` : "（暂无；可在 <数据根>/bluetooth/presets.json 添加）"}。`,
      };
    }
    case "run": {
      const log = Array.isArray(result.log) ? result.log : [];
      return { summary: `预设「${String(result.preset ?? "")}」执行完成，共 ${log.length} 步。` };
    }
    default:
      return {};
  }
}

/** 失败时的下一步提示（按 bt.py 的错误文本归类，机器可读 + 可自愈） */
function hintForError(errorText: string): string | undefined {
  const t = errorText;
  if (/Insufficient authentication|not permitted|not authorized|encryption|insufficient/i.test(t)) {
    return "该特征需要配对加密：经典蓝牙设备用 action=pair 配对（PIN 常见 1234）；BLE 设备请用户在 Windows 设置 → 蓝牙和其他设备里配对后再试。";
  }
  if (/ambiguous/i.test(t)) {
    return "同一 UUID 出现在多个服务里：characteristic 改用 服务UUID/特征UUID 的写法（如 fff0/fff3）。";
  }
  if (/missing python package|dependencies are not installed|ModuleNotFoundError/i.test(t)) {
    return '缺少 Python 依赖：执行一次 py -3.11 -m pip install -r ".agents\\skills\\bluetooth-control\\scripts\\requirements.txt"，或用环境变量 NEXTBOT_BLUETOOTH_PYTHON 指定解释器。';
  }
  if (/timed out|timeout|超时/i.test(t)) {
    return "确认设备已上电、在附近（RSSI 优于 -80）、没被手机等其他主机占用，然后用 action=scan / paired 确认设备状态再重试。";
  }
  if (/connect failed|failed to connect|BleakError|not found|unknown device|can_pair=false|no RFCOMM service/i.test(t)) {
    return "确认设备已上电且在附近，先 action=scan 或 action=paired 拿到准确地址/别名；经典串口模块需先 action=pair 配对成功；同一 BLE 设备同一时刻只能被一个主机连接（手机 App 占着时先断开手机）。";
  }
  return undefined;
}

function parseJsonObject(text: string): Bag | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isBag(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
        return isBag(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function outputTail(text: string, max = 300): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export type BluetoothExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
};

export type BluetoothRunOptions = { timeoutMs: number; signal?: AbortSignal };

/** 执行层可注入（单测用 mock runner 捕获 argv；生产走 defaultRunner spawn bt.py） */
export type BluetoothRunner = (argv: string[], opts: BluetoothRunOptions) => Promise<BluetoothExecResult>;

export function buildBluetoothResult(
  action: BluetoothAction,
  built: { argv: string[]; timeoutMs: number },
  exec: BluetoothExecResult,
): Record<string, unknown> {
  const skill = BLUETOOTH_ACTION_SKILLS[action];
  if (exec.timedOut) {
    return {
      ok: false,
      action,
      skill,
      error: `蓝牙操作超时（超过 ${Math.round(built.timeoutMs / 1000)} 秒未完成，命令：${built.argv.join(" ")}）`,
      hint: hintForError("timeout"),
    };
  }
  if (exec.aborted) {
    return { ok: false, action, skill, error: "蓝牙操作已取消" };
  }
  const parsed = parseJsonObject(exec.stdout);
  if (!parsed) {
    const detail = outputTail(exec.stderr || exec.stdout);
    return {
      ok: false,
      action,
      skill,
      error: `蓝牙命令输出无法解析（退出码 ${exec.code ?? "空"}）${detail ? `：${detail}` : ""}`,
      hint: hintForError(detail),
    };
  }
  if (parsed.ok === false) {
    const errorText = typeof parsed.error === "string" && parsed.error ? parsed.error : `蓝牙命令执行失败（退出码 ${exec.code ?? "空"}）`;
    const hint = (typeof parsed.hint === "string" && parsed.hint) || hintForError(errorText);
    return {
      ...parsed,
      ok: false,
      action,
      skill,
      error: errorText,
      ...(hint ? { hint } : {}),
    };
  }
  const enriched = enrichSuccess(action, parsed);
  return {
    ...parsed,
    ...(enriched.extra ?? {}),
    ok: true,
    action,
    skill,
    ...(enriched.summary ? { summary: enriched.summary } : {}),
    ...(enriched.next ? { next: enriched.next } : {}),
  };
}

// ═══════════════════════════════════════════════════════════════════
// 运行环境：技能目录、Python 探测、子进程执行
// ═══════════════════════════════════════════════════════════════════

/** 定位 `.agents/skills/bluetooth-control`（环境变量覆盖 > 从 cwd / 模块路径逐级向上找） */
export function resolveBluetoothSkillDir(): string | null {
  const candidates: string[] = [];
  const envDir = process.env.NEXTBOT_BLUETOOTH_SKILL_DIR?.trim();
  if (envDir) candidates.push(resolve(envDir));
  const starts: string[] = [process.cwd()];
  try {
    starts.push(dirname(fileURLToPath(import.meta.url)));
  } catch {
    // 极简环境无 import.meta.url，忽略
  }
  for (const start of starts) {
    let dir = resolve(start);
    for (let depth = 0; depth < 10; depth += 1) {
      candidates.push(join(dir, ".agents", "skills", "bluetooth-control"));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const c of candidates) {
    if (existsSync(join(c, "scripts", "bt.py"))) return c;
  }
  return null;
}

type PythonLaunch = { cmd: string; pre: string[] };

const PYTHON_PROBE =
  "import importlib.util as u,sys; sys.exit(0 if (u.find_spec('bleak') and u.find_spec('winrt')) else 1)";

function probePython(cmd: string, pre: string[]): Promise<boolean> {
  return new Promise((resolveProbe) => {
    try {
      execFile(cmd, [...pre, "-c", PYTHON_PROBE], { timeout: 8000, windowsHide: true }, (err) => {
        resolveProbe(!err);
      });
    } catch {
      resolveProbe(false);
    }
  });
}

let pythonCache: Promise<PythonLaunch | null> | null = null;

/** 找第一个装了 bleak + winrt 的 Python（进程内缓存；失败不缓存以便装完依赖后重试） */
export async function resolveBluetoothPython(): Promise<PythonLaunch | null> {
  if (pythonCache) return pythonCache;
  const pending = (async (): Promise<PythonLaunch | null> => {
    const envPy = process.env.NEXTBOT_BLUETOOTH_PYTHON?.trim() || process.env.BT_PYTHON?.trim();
    const candidates: PythonLaunch[] = [];
    if (envPy) candidates.push({ cmd: envPy, pre: [] });
    if (process.platform === "win32") {
      candidates.push({ cmd: "py", pre: ["-3.11"] }, { cmd: "py", pre: [] });
    }
    candidates.push({ cmd: "python", pre: [] });
    candidates.push({ cmd: "python3", pre: [] });
    for (const cand of candidates) {
      if (await probePython(cand.cmd, cand.pre)) return cand;
    }
    return null;
  })();
  pythonCache = pending;
  const resolved = await pending;
  if (!resolved) pythonCache = null;
  return resolved;
}

/** 单测/热更新用：清掉 Python 探测缓存 */
export function resetBluetoothRuntimeCache(): void {
  pythonCache = null;
}

function spawnCollect(
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv },
): Promise<BluetoothExecResult> {
  return new Promise((resolveExec) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { windowsHide: true, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolveExec({ code: null, stdout: "", stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    const MAX_OUTPUT = 512 * 1024;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      resolveExec({ code, stdout, stderr, timedOut, aborted });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // 进程可能已退出
      }
    }, Math.max(1000, opts.timeoutMs));
    const onAbort = (): void => {
      aborted = true;
      try {
        child.kill();
      } catch {
        // 进程可能已退出
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString();
    });
    child.on("error", (err: Error) => {
      stderr += `${stderr ? "\n" : ""}${err.message}`;
      finish(null);
    });
    child.on("close", (code: number | null) => finish(code));
  });
}

const defaultRunner: BluetoothRunner = async (argv, opts) => {
  if (process.platform !== "win32") {
    throw new Error("蓝牙控制目前仅支持 Windows 主机（依赖 WinRT 蓝牙 API）");
  }
  const skillDir = resolveBluetoothSkillDir();
  if (!skillDir) {
    throw new Error(
      "找不到蓝牙技能目录 .agents/skills/bluetooth-control/scripts/bt.py（可在项目根查找，或用 NEXTBOT_BLUETOOTH_SKILL_DIR 指定）",
    );
  }
  const launch = await resolveBluetoothPython();
  if (!launch) {
    throw new Error(
      '未找到装有依赖的 Python（需要 bleak 与 winrt）：先执行一次 py -3.11 -m pip install -r ".agents\\skills\\bluetooth-control\\scripts\\requirements.txt"，或用 NEXTBOT_BLUETOOTH_PYTHON 指定解释器',
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BT_DATA_DIR: join(getDataDir(), "bluetooth"),
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
  };
  return spawnCollect(launch.cmd, [...launch.pre, join(skillDir, "scripts", "bt.py"), ...argv], {
    timeoutMs: Math.min(opts.timeoutMs, 55_000),
    signal: opts.signal,
    env,
  });
};

// ═══════════════════════════════════════════════════════════════════
// 复合工具 handler / 注册
// ═══════════════════════════════════════════════════════════════════

export function createBluetoothHandler(deps: { run?: BluetoothRunner } = {}): ToolHandler {
  const run = deps.run ?? defaultRunner;
  return async (input, context): Promise<Record<string, unknown>> => {
    const rawAction = typeof input.action === "string" ? input.action.trim() : "";
    if (!rawAction) {
      return { ok: false, error: `缺少 action。可选：${BLUETOOTH_ACTIONS.join(" / ")}（见工具说明）` };
    }
    const action = resolveAction(rawAction);
    if (!action) {
      return {
        ok: false,
        error: `未知 action「${rawAction}」。可选：${BLUETOOTH_ACTIONS.join(" / ")}`,
      };
    }
    const lookup = buildLookup(input);
    const built = buildActionArgs(action, lookup);
    if (!built.ok) {
      return {
        ok: false,
        action,
        skill: BLUETOOTH_ACTION_SKILLS[action],
        error: built.error,
        ...(built.hint ? { hint: built.hint } : {}),
      };
    }

    let exec: BluetoothExecResult;
    try {
      exec = await run(built.argv, { timeoutMs: built.timeoutMs, signal: context?.signal });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        ok: false,
        action,
        skill: BLUETOOTH_ACTION_SKILLS[action],
        error: `无法执行蓝牙命令：${msg}`,
        ...(hintForError(msg) ? { hint: hintForError(msg) } : {}),
      };
    }
    return buildBluetoothResult(action, built, exec);
  };
}

/** 注册蓝牙复合工具到 ToolRegistry。 */
export function registerBluetoothTools(registry: ToolRegistry): void {
  registry.register(BLUETOOTH_TOOL_NAME, createBluetoothHandler());
}