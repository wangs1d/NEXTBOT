/**
 * 蓝牙复合工具（bluetooth）契约测试（2026-12-22）。
 *
 * 锁六件事：
 *   1. 单入口 schema：名字 bluetooth、action 枚举 = BLUETOOTH_ACTIONS、必填 action；
 *   2. 14 个 action 的参数映射逐个对上 bt.py 的 argv（复合工具最大的坑是参数错位）；
 *   3. 模型常见写法归一（action 别名、target/char/uuid、snake_case、options 合并）；
 *   4. 缺必填 / 互斥冲突 / 未知 action 给「缺什么、怎么填」的可自愈错误，不执行命令；
 *   5. 回执整形：错误带 hint、info 给 capabilities 候选、scan 给 summary+next、超时/乱输出兜底；
 *   6. 命中率：中文口语 query 经延迟目录检索能召回 bluetooth，且域归属 bluetooth 可整族拉取。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import test from "node:test";
import assert from "node:assert/strict";

import {
  BLUETOOTH_ACTIONS,
  BLUETOOTH_CHAT_TOOLS,
  BLUETOOTH_INTENT_RULES,
  BLUETOOTH_TOOL_NAME,
} from "../src/tools/capability-modules/bluetooth/chat-tools.js";
import {
  createBluetoothHandler,
  registerBluetoothTools,
  type BluetoothExecResult,
} from "../src/tools/capability-modules/bluetooth/handlers.js";
import {
  domainDefByName,
  domainsForTool,
  resolveDomainDef,
  toolsInDomain,
} from "../src/tools/tool-search/tool-category.js";
import {
  buildDeferredCatalog,
  topToolMatchesForQuery,
} from "../src/tools/tool-search/index.js";
import { searchDeferredTools } from "../src/tools/tool-search/catalog.js";
import { setExtraIntentRules } from "../src/tools/tool-search/intent-metadata.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";

type Bag = Record<string, unknown>;
type Call = { argv: string[]; timeoutMs: number };

const ctx = { sessionId: "bt-test" } as never;

function makeHandler(reply?: (argv: string[]) => BluetoothExecResult): {
  handler: ReturnType<typeof createBluetoothHandler>;
  calls: Call[];
} {
  const calls: Call[] = [];
  const handler = createBluetoothHandler({
    run: async (argv, opts) => {
      calls.push({ argv, timeoutMs: opts.timeoutMs });
      if (reply) return reply(argv);
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    },
  });
  return { handler, calls };
}

const OK = (body: Bag = {}): BluetoothExecResult => ({
  code: 0,
  stdout: JSON.stringify({ ok: true, ...body }),
  stderr: "",
});

test("单入口 schema：名字 bluetooth、action 枚举完整、必填 action", () => {
  assert.equal(BLUETOOTH_CHAT_TOOLS.length, 1, "蓝牙只暴露一个复合工具");
  const tool = BLUETOOTH_CHAT_TOOLS[0]!;
  assert.equal(tool.type, "function");
  if (tool.type !== "function") return;
  assert.equal(tool.function.name, BLUETOOTH_TOOL_NAME);
  const params = tool.function.parameters as {
    properties: { action: { enum: string[] }; device?: unknown; characteristic?: unknown };
    required: string[];
  };
  assert.deepEqual(params.properties.action.enum, [...BLUETOOTH_ACTIONS]);
  assert.deepEqual(params.required, ["action"]);
  assert.equal(BLUETOOTH_ACTIONS.length, 14);
  const desc = tool.function.description ?? "";
  for (const action of BLUETOOTH_ACTIONS) {
    assert.ok(desc.includes(`${action}=`), `工具说明缺少 action=${action} 的解释`);
  }
});

test("action 参数映射：14 个动作逐个对上 bt.py 的 argv", async () => {
  const cases: Array<[string, Bag, string[]]> = [
    ["scan 缺省 both", { action: "scan" }, ["scan", "--transport", "both", "--timeout", "6"]],
    [
      "scan classic+named",
      { action: "scan", transport: "classic", options: { timeout: 4, named: true } },
      ["scan", "--transport", "classic", "--timeout", "4", "--named"],
    ],
    ["paired", { action: "paired" }, ["paired"]],
    [
      "info + values",
      { action: "info", device: "AA:BB:CC:DD:EE:FF", options: { values: true } },
      ["info", "AA:BB:CC:DD:EE:FF", "--timeout", "12", "--values"],
    ],
    ["read", { action: "read", device: "客厅灯带", characteristic: "ffe2" }, ["read", "客厅灯带", "ffe2", "--timeout", "12"]],
    [
      "write hex",
      { action: "write", device: "客厅灯带", characteristic: "fff3", hex: "7e0404f00001ff00ef" },
      ["write", "客厅灯带", "fff3", "--hex", "7e0404f00001ff00ef", "--timeout", "12"],
    ],
    [
      "write text + noResponse",
      { action: "write", device: "A", characteristic: "fff3", text: "ON", options: { noResponse: true } },
      ["write", "A", "fff3", "--text", "ON", "--no-response", "--timeout", "12"],
    ],
    [
      "notify duration",
      { action: "notify", device: "X", characteristic: "fff4", options: { duration: 5 } },
      ["notify", "X", "fff4", "--duration", "5", "--timeout", "12"],
    ],
    ["pair pin(number)", { action: "pair", device: "98:D3:31:F5:11:11", pin: 1234 }, ["pair", "98:D3:31:F5:11:11", "--pin", "1234", "--timeout", "30"]],
    ["unpair", { action: "unpair", device: "98:D3:31:F5:11:11" }, ["unpair", "98:D3:31:F5:11:11"]],
    [
      "rfcomm text + listen",
      { action: "rfcomm", device: "98:D3:31:F5:11:11", text: "LED_ON", options: { listen: 5, readTimeout: 2 } },
      ["rfcomm", "98:D3:31:F5:11:11", "--text", "LED_ON", "--listen", "5", "--read-timeout", "2", "--timeout", "15"],
    ],
    [
      "rfcomm hex + uuid",
      {
        action: "rfcomm",
        device: "98:D3:31:F5:11:11",
        hex: "0102ff",
        options: { uuid: "00001101-0000-1000-8000-00805f9b34fb" },
      },
      ["rfcomm", "98:D3:31:F5:11:11", "--hex", "0102ff", "--uuid", "00001101-0000-1000-8000-00805f9b34fb", "--read-timeout", "2", "--timeout", "15"],
    ],
    ["alias", { action: "alias", alias: "客厅灯带", device: "AA:BB:CC:DD:EE:FF" }, ["alias", "客厅灯带", "AA:BB:CC:DD:EE:FF"]],
    ["aliases", { action: "aliases" }, ["aliases"]],
    ["forget", { action: "forget", alias: "客厅灯带" }, ["forget", "客厅灯带"]],
    ["presets", { action: "presets" }, ["presets"]],
    ["run", { action: "run", preset: "light_on" }, ["run", "light_on", "--timeout", "12"]],
  ];

  for (const [label, input, expect] of cases) {
    const { handler, calls } = makeHandler();
    let r: Bag;
    try {
      r = (await handler(input, ctx)) as Bag;
    } catch (e) {
      throw new Error(`[${label}] handler threw: ${e instanceof Error ? e.message : String(e)}; input=${JSON.stringify(input)}`);
    }
    assert.equal(r.ok, true, `${label} 应成功: ${JSON.stringify(r)}`);
    assert.equal(r.action, input.action, `${label} 回执应带 action`);
    assert.equal(r.skill, `bluetooth.${String(input.action)}`, `${label} 回执应带 skill`);
    assert.equal(calls.length, 1, `${label} 应恰好执行一次`);
    assert.deepEqual(calls[0]!.argv, expect, `${label} argv 不符`);
    assert.ok(calls[0]!.timeoutMs >= 5_000 && calls[0]!.timeoutMs <= 55_000, `${label} 超时预算应在合理区间`);
  }
});

test("模型常见写法归一：action 别名、字段别名、snake_case、options 合并、顶层优先", async () => {
  {
    const { handler, calls } = makeHandler();
    const r = (await handler({ action: "扫描" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.equal(r.action, "scan");
    assert.deepEqual(calls[0]!.argv, ["scan", "--transport", "both", "--timeout", "6"]);
  }
  {
    const { handler, calls } = makeHandler();
    const r = (await handler({ action: "list_paired" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.equal(r.action, "paired");
    assert.deepEqual(calls[0]!.argv, ["paired"]);
  }
  {
    const { handler, calls } = makeHandler();
    const r = (await handler({ action: "subscribe", target: "AA:BB:CC:DD:EE:FF", char: "fff4", duration: 3 }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.equal(r.action, "notify");
    assert.deepEqual(calls[0]!.argv, ["notify", "AA:BB:CC:DD:EE:FF", "fff4", "--duration", "3", "--timeout", "12"]);
  }
  {
    const { handler, calls } = makeHandler();
    const r = (await handler(
      { action: "write", address: "AA:BB:CC:DD:EE:FF", uuid: "fff3", hex: "00", no_response: "true" },
      ctx,
    )) as Bag;
    assert.equal(r.ok, true);
    assert.deepEqual(calls[0]!.argv, ["write", "AA:BB:CC:DD:EE:FF", "fff3", "--hex", "00", "--no-response", "--timeout", "12"]);
  }
  {
    // 顶层字段优先于 options 里的同名字段；device/characteristic 可全放 options
    const { handler, calls } = makeHandler();
    await handler({ action: "info", device: "flat", options: { device: "nested", values: "yes" } }, ctx);
    assert.deepEqual(calls[0]!.argv, ["info", "flat", "--timeout", "12", "--values"]);
  }
  {
    const { handler, calls } = makeHandler();
    const r = (await handler({ action: "read", options: { device: "AA:BB:CC:DD:EE:FF", characteristic: "ffe2" } }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.deepEqual(calls[0]!.argv, ["read", "AA:BB:CC:DD:EE:FF", "ffe2", "--timeout", "12"]);
  }
  {
    const { handler, calls } = makeHandler();
    const r = (await handler({ action: "scan", transport: "经典", timeout: "5" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.deepEqual(calls[0]!.argv, ["scan", "--transport", "classic", "--timeout", "5"]);
  }
});

test("缺必填 / 互斥冲突 / 未知 action：给可自愈错误，不执行命令", async () => {
  const bad: Array<[Bag, RegExp]> = [
    [{}, /缺少 action/],
    [{ action: "teleport" }, /未知 action/],
    [{ action: "read" }, /缺少 device/],
    [{ action: "read", device: "x" }, /缺少 characteristic/],
    [{ action: "write", device: "x", characteristic: "fff3" }, /hex 或 text/],
    [{ action: "write", device: "x", characteristic: "fff3", hex: "00", text: "ON" }, /只能给一个/],
    [{ action: "write", device: "x", hex: "00" }, /缺少 characteristic/],
    [{ action: "alias", device: "AA:BB:CC:DD:EE:FF" }, /缺少 alias/],
    [{ action: "alias", alias: "灯带" }, /缺少 device/],
    [{ action: "forget" }, /缺少 alias/],
    [{ action: "run" }, /缺少 preset/],
    [{ action: "scan", transport: "wifi" }, /transport/],
    [{ action: "pair" }, /缺少 device/],
    [{ action: "rfcomm" }, /缺少 device/],
    [{ action: "rfcomm", device: "x", hex: "00", text: "a" }, /只能给一个/],
  ];
  for (const [input, pattern] of bad) {
    const { handler, calls } = makeHandler();
    const r = (await handler(input, ctx)) as Bag;
    assert.equal(r.ok, false, `${JSON.stringify(input)} 应失败`);
    assert.match(String(r.error), pattern, `${JSON.stringify(input)} 错误文案不符: ${String(r.error)}`);
    assert.equal(calls.length, 0, `${JSON.stringify(input)} 不应执行命令`);
  }
  // 缺 device 时提示先 scan/paired，减少模型卡死
  const { handler } = makeHandler();
  const r = (await handler({ action: "read" }, ctx)) as Bag;
  assert.match(String(r.hint), /scan|paired/);
});

test("回执整形：info 给 capabilities 候选；scan 给 summary+next；错误带 hint", async () => {
  const infoBody = {
    address: "AA:BB:CC:DD:EE:FF",
    name: "BLEDOM",
    services: [
      {
        uuid: "0000fff0-0000-1000-8000-00805f9b34fb",
        characteristics: [
          { uuid: "0000fff3-0000-1000-8000-00805f9b34fb", properties: ["write-without-response", "write"] },
          { uuid: "0000fff4-0000-1000-8000-00805f9b34fb", properties: ["notify"] },
          { uuid: "0000ffe2-0000-1000-8000-00805f9b34fb", properties: ["read"] },
        ],
      },
    ],
  };
  {
    const { handler } = makeHandler(() => OK(infoBody));
    const r = (await handler({ action: "info", device: "AA:BB:CC:DD:EE:FF" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    const caps = r.capabilities as { writable: string[]; readable: string[]; notify: string[]; characteristicCount: number };
    assert.deepEqual(caps.writable, ["fff0/fff3"]);
    assert.deepEqual(caps.notify, ["fff0/fff4"]);
    assert.deepEqual(caps.readable, ["fff0/ffe2"]);
    assert.equal(caps.characteristicCount, 3);
    assert.match(String(r.summary), /可写特征 fff0\/fff3/);
    assert.ok(String(r.next).includes("write"));
  }
  {
    const { handler } = makeHandler(() =>
      OK({
        ble: [
          { address: "AA:BB:CC:DD:EE:11", name: "灯带", rssi: -54 },
          { address: "AA:BB:CC:DD:EE:22", name: null, rssi: -70 },
        ],
        classic: [],
      }),
    );
    const r = (await handler({ action: "scan", transport: "both" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.match(String(r.summary), /2 个 BLE 设备/);
    assert.match(String(r.summary), /0 个经典蓝牙设备/);
    assert.match(String(r.next), /alias/);
  }
  {
    // bt.py 结构化失败（exit 1 + {ok:false,error}）→ 透传错误并补 hint
    const { handler } = makeHandler(() => ({
      code: 1,
      stdout: JSON.stringify({ ok: false, error: "BLE connect failed for AA:BB:CC:DD:EE:FF: BleakError: boom" }),
      stderr: "",
    }));
    const r = (await handler({ action: "read", device: "AA:BB:CC:DD:EE:FF", characteristic: "ffe2" }, ctx)) as Bag;
    assert.equal(r.ok, false);
    assert.equal(r.action, "read");
    assert.equal(r.skill, "bluetooth.read");
    assert.match(String(r.error), /BLE connect failed/);
    assert.match(String(r.hint), /上电|scan|paired/);
  }
  {
    // stdout 前面混了无关输出：仍能抠出 JSON 对象
    const { handler } = makeHandler(() => ({
      code: 0,
      stdout: 'some warning\n{"ok":true,"alias":"客厅灯带","address":"AA:BB:CC:DD:EE:FF"}\n',
      stderr: "",
    }));
    const r = (await handler({ action: "alias", alias: "客厅灯带", device: "AA:BB:CC:DD:EE:FF" }, ctx)) as Bag;
    assert.equal(r.ok, true);
    assert.match(String(r.summary), /客厅灯带/);
  }
  {
    // 完全不是 JSON → 明确报「无法解析」并带 stderr 片段
    const { handler } = makeHandler(() => ({ code: 1, stdout: "", stderr: "boom traceback here" }));
    const r = (await handler({ action: "paired" }, ctx)) as Bag;
    assert.equal(r.ok, false);
    assert.match(String(r.error), /无法解析/);
    assert.match(String(r.error), /boom traceback here/);
  }
  {
    // 超时 / 取消
    const timedOut = createBluetoothHandler({ run: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) });
    const r1 = (await timedOut({ action: "pair", device: "AA:BB:CC:DD:EE:FF" }, ctx)) as Bag;
    assert.equal(r1.ok, false);
    assert.match(String(r1.error), /超时/);
    assert.match(String(r1.hint), /上电|scan/);

    const aborted = createBluetoothHandler({ run: async () => ({ code: null, stdout: "", stderr: "", aborted: true }) });
    const r2 = (await aborted({ action: "scan" }, ctx)) as Bag;
    assert.equal(r2.ok, false);
    assert.match(String(r2.error), /已取消/);
  }
  {
    // runner 抛错（如找不到技能目录/解释器）→ 结构化错误而不是抛异常
    const failing = createBluetoothHandler({
      run: async () => {
        throw new Error("未找到装有依赖的 Python（需要 bleak 与 winrt）");
      },
    });
    const r = (await failing({ action: "scan" }, ctx)) as Bag;
    assert.equal(r.ok, false);
    assert.match(String(r.error), /无法执行蓝牙命令/);
    assert.match(String(r.error), /bleak/);
  }
});

test("命中率：中文口语 query 经延迟目录检索能把 bluetooth 召回", () => {
  setExtraIntentRules(BLUETOOTH_INTENT_RULES);
  const corpus = [...BLUETOOTH_CHAT_TOOLS];

  const queries = [
    "帮我扫描一下附近的蓝牙设备",
    "搜一下附近有哪些蓝牙",
    "用蓝牙把灯带调成暖白色",
    "配对 HC-05 串口模块，PIN 是 1234",
    "看看电脑已经配对了哪些蓝牙设备",
    "给蓝牙串口模块发一条指令",
  ];
  for (const q of queries) {
    const hits = topToolMatchesForQuery(q, corpus, 3);
    assert.ok(hits.length > 0, `query「${q}」应至少召回一个工具`);
    assert.equal(hits[0]!.name, BLUETOOTH_TOOL_NAME, `query「${q}」应首位召回 bluetooth：${JSON.stringify(hits)}`);
  }

  // 延迟目录直搜（tool_discover 的检索面）
  const catalog = buildDeferredCatalog(corpus);
  const found = searchDeferredTools(catalog, "扫描蓝牙设备", 5);
  assert.ok(found.some((m) => m.name === BLUETOOTH_TOOL_NAME), `tool_discover 搜索应命中 bluetooth：${JSON.stringify(found)}`);

  // 噪声护栏：与蓝牙无关的 query 不应把 bluetooth 顶进 top 结果
  for (const q of ["今天天气怎么样", "嗯嗯好的"]) {
    const hits = topToolMatchesForQuery(q, corpus, 3);
    assert.ok(
      !hits.some((h) => h.name === BLUETOOTH_TOOL_NAME),
      `无关 query「${q}」不应召回 bluetooth：${JSON.stringify(hits)}`,
    );
  }
});

test("域归属与注册：bluetooth 自成一域可整族拉取，handler 注册进 ToolRegistry", () => {
  assert.deepEqual(domainsForTool(BLUETOOTH_TOOL_NAME), ["bluetooth"]);
  assert.equal(domainDefByName("bluetooth")?.name, "bluetooth");
  assert.equal(resolveDomainDef("bluetooth").name, "bluetooth");
  assert.equal(toolsInDomain([...BLUETOOTH_CHAT_TOOLS], "bluetooth").length, 1);

  const registry = new ToolRegistry();
  registerBluetoothTools(registry);
  assert.ok(registry.list().includes(BLUETOOTH_TOOL_NAME), "registry.list() 应包含 bluetooth");
});