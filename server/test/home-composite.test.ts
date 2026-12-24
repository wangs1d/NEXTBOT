/**
 * 智能家居复合工具（home · Home Assistant 适配）契约测试（2026-12-22）。
 *
 * 锁这些事：
 *   1. 单入口 schema：名字 home、action 枚举 = HOME_ACTIONS、必填 action、说明覆盖每个 action；
 *   2. 8 个 action 全链路跑通（status / configure / areas / entities / state / control /
 *      scenes / run_scene）：假 HA 客户端（内存实体 + 服务语义）验证参数映射、服务调用与回执；
 *   3. 命中率：中文口语 query 经延迟目录检索能召回 home（含噪声护栏：家政/天气类 query 不召回）；
 *   4. action 别名 / 字段别名 / options 合并 / 顶层优先；
 *   5. 错误可自愈：缺必填、未知实体、名称歧义带候选、超范围温度/亮度/开合度、模式不在可选列表；
 *   6. 验证闭环：控制后回读状态 → verified=true；状态没变 → verified=false + warning；服务报错 → ok=false；
 *   7. 域归属与注册：home 自成一域可整族拉取，handler 注册进 ToolRegistry；
 *   8. 「未配置 HA」路径：不用客户端时给 configured=false + configure 提示。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HOME_ACTIONS,
  HOME_CHAT_TOOLS,
  HOME_INTENT_RULES,
  HOME_TOOL_NAME,
} from "../src/tools/capability-modules/home/chat-tools.js";
import {
  createHomeHandler,
  registerHomeTools,
  type HaState,
  type HomeAssistantClient,
  type HomeLinkHandoffInput,
} from "../src/tools/capability-modules/home/handlers.js";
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
import { getToolCategory, getToolMetadata } from "../src/agent/loop/tool-metadata.js";

type Bag = Record<string, unknown>;

const ctx = { sessionId: "home-test" } as never;

// ═══════════════════════════════════════════════════════════════════
// 假 HA 客户端：内存实体 + HA 服务语义（供 handler 全链路测试）
// ═══════════════════════════════════════════════════════════════════

function makeEntities(): HaState[] {
  const st = (entity_id: string, state: string, attributes: Bag = {}): HaState => ({
    entity_id,
    state,
    attributes: { friendly_name: attributes.friendly_name ?? entity_id, ...attributes },
    last_changed: "2026-12-22T10:00:00+08:00",
    last_updated: "2026-12-22T10:00:00+08:00",
  });
  return [
    st("climate.living_room_ac", "cool", {
      friendly_name: "客厅空调",
      temperature: 26,
      current_temperature: 27.5,
      min_temp: 16,
      max_temp: 30,
      hvac_modes: ["off", "cool", "heat", "dry", "fan_only", "auto"],
      fan_mode: "auto",
      fan_modes: ["auto", "low", "medium", "high"],
      swing_mode: "off",
      swing_modes: ["off", "vertical", "horizontal"],
      preset_mode: "none",
      preset_modes: ["none", "eco", "sleep"],
    }),
    st("light.living_room", "off", {
      friendly_name: "客厅灯",
      color_mode: "color_temp",
      color_temp_kelvin: 4000,
      min_color_temp_kelvin: 2700,
      max_color_temp_kelvin: 6500,
      brightness: 255,
      supported_color_modes: ["color_temp", "rgb"],
    }),
    st("switch.tv_plug", "off", { friendly_name: "电视插座" }),
    st("cover.living_room_curtain", "closed", { friendly_name: "客厅窗帘", current_position: 0 }),
    st("vacuum.roborock", "docked", {
      friendly_name: "石头扫地机",
      battery_level: 100,
      fan_speed: "standard",
      fan_speed_list: ["quiet", "standard", "strong", "max"],
    }),
    st("lock.front_door", "locked", { friendly_name: "大门锁" }),
    st("media_player.tv", "off", {
      friendly_name: "客厅电视",
      volume_level: 0.3,
      source: "HDMI 1",
      source_list: ["HDMI 1", "HDMI 2"],
    }),
    st("fan.bedroom_fan", "off", { friendly_name: "卧室风扇", percentage: 0 }),
    st("humidifier.bedroom", "off", {
      friendly_name: "卧室加湿器",
      humidity: 50,
      available_modes: ["auto", "low", "high"],
    }),
    st("sensor.living_room_temp", "24.5", { friendly_name: "客厅温度", unit_of_measurement: "°C" }),
    st("scene.home", "2026-12-22T12:00:00+08:00", { friendly_name: "回家模式" }),
    st("script.sleep", "off", { friendly_name: "晚安脚本" }),
    st("input_boolean.test_plug", "off", { friendly_name: "测试插座" }),
    st("input_number.test_temp", "16.0", { friendly_name: "测试温度", min: 16, max: 30 }),
  ];
}

const AREAS = [
  {
    area_id: "living_room",
    name: "客厅",
    entities: [
      "climate.living_room_ac",
      "light.living_room",
      "switch.tv_plug",
      "cover.living_room_curtain",
      "sensor.living_room_temp",
      "media_player.tv",
    ],
  },
  { area_id: "bedroom", name: "卧室", entities: ["fan.bedroom_fan", "humidifier.bedroom"] },
  { area_id: "balcony", name: "阳台", entities: ["vacuum.roborock"] },
  { area_id: "hallway", name: "玄关", entities: ["lock.front_door"] },
];

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function applyService(states: Map<string, HaState>, domain: string, service: string, data: Bag): void {
  const id = typeof data.entity_id === "string" ? data.entity_id : "";
  const st = states.get(id);
  if (!st) return;
  const a = st.attributes;
  const d = domain || id.split(".")[0] || "";
  switch (d) {
    case "climate":
      if (service === "set_temperature") {
        a.temperature = data.temperature;
        if (typeof data.hvac_mode === "string") st.state = data.hvac_mode;
      } else if (service === "set_hvac_mode") {
        st.state = String(data.hvac_mode);
      } else if (service === "set_fan_mode") {
        a.fan_mode = data.fan_mode;
      } else if (service === "set_swing_mode") {
        a.swing_mode = data.swing_mode;
      } else if (service === "set_preset_mode") {
        a.preset_mode = data.preset_mode;
      } else if (service === "turn_off") {
        st.state = "off";
      } else if (service === "turn_on") {
        if (st.state === "off") st.state = "cool";
      }
      break;
    case "light":
      if (service === "turn_on") {
        st.state = "on";
        if (typeof data.brightness === "number") a.brightness = data.brightness;
        if (typeof data.color_temp_kelvin === "number") a.color_temp_kelvin = data.color_temp_kelvin;
        if (Array.isArray(data.rgb_color)) a.rgb_color = data.rgb_color;
      } else if (service === "turn_off") {
        st.state = "off";
      } else if (service === "toggle") {
        st.state = st.state === "on" ? "off" : "on";
      }
      break;
    case "switch":
    case "input_boolean":
      if (service === "turn_on") st.state = "on";
      else if (service === "turn_off") st.state = "off";
      else if (service === "toggle") st.state = st.state === "on" ? "off" : "on";
      break;
    case "cover":
      if (service === "open_cover") {
        st.state = "open";
        a.current_position = 100;
      } else if (service === "close_cover") {
        st.state = "closed";
        a.current_position = 0;
      } else if (service === "set_cover_position") {
        const pos = Number(data.position ?? 0);
        a.current_position = pos;
        st.state = pos > 0 ? "open" : "closed";
      } else if (service === "stop_cover") {
        st.state = "stopped";
      } else if (service === "toggle") {
        st.state = st.state === "open" ? "closed" : "open";
      }
      break;
    case "lock":
      if (service === "lock") st.state = "locked";
      else if (service === "unlock") st.state = "unlocked";
      break;
    case "vacuum":
      if (service === "start") st.state = "cleaning";
      else if (service === "stop") st.state = "idle";
      else if (service === "pause") st.state = "paused";
      else if (service === "return_to_base") st.state = "docked";
      else if (service === "clean_spot") st.state = "cleaning";
      else if (service === "set_fan_speed") a.fan_speed = data.fan_speed;
      break;
    case "media_player":
      if (service === "turn_on") st.state = "on";
      else if (service === "turn_off") st.state = "off";
      else if (service === "volume_set") a.volume_level = data.volume_level;
      else if (service === "select_source") a.source = data.source;
      else if (service === "media_play") st.state = "playing";
      else if (service === "media_pause") st.state = "paused";
      else if (service === "media_stop") st.state = "idle";
      else if (service === "volume_mute") a.is_volume_muted = data.is_volume_muted;
      break;
    case "fan":
      if (service === "turn_on") {
        st.state = "on";
        if (typeof data.percentage === "number") a.percentage = data.percentage;
        if (typeof data.preset_mode === "string") a.preset_mode = data.preset_mode;
      } else if (service === "turn_off") st.state = "off";
      else if (service === "toggle") st.state = st.state === "on" ? "off" : "on";
      break;
    case "humidifier":
      if (service === "turn_on") st.state = "on";
      else if (service === "turn_off") st.state = "off";
      else if (service === "set_humidity") a.humidity = data.humidity;
      else if (service === "set_mode") a.mode = data.mode;
      break;
    case "scene":
      if (service === "turn_on") st.state = new Date(Date.now() + 1000).toISOString();
      break;
    case "script":
      if (service === "turn_on") a.last_triggered = new Date(Date.now() + 1000).toISOString();
      else if (service === "turn_off") st.state = "off";
      break;
    case "input_number":
      if (service === "set_value") st.state = String(data.value);
      break;
    case "input_text":
      if (service === "set_value") st.state = String(data.value);
      break;
    case "input_select":
      if (service === "select_option") st.state = String(data.option);
      break;
    default:
      break;
  }
}

type FakeHa = {
  client: HomeAssistantClient;
  serviceCalls: Array<{ domain: string; service: string; data: Bag }>;
  states: Map<string, HaState>;
};

function makeFakeHa(opts: {
  entities?: HaState[];
  failConfig?: boolean;
  failService?: { domain: string; service: string };
  noopServices?: boolean;
  entries?: Array<{ domain?: string; title?: string; state?: string }>;
  components?: string[];
  flowHandlers?: string[];
  renderTemplateUnsupported?: boolean;
} = {}): FakeHa {
  const states = new Map<string, HaState>((opts.entities ?? makeEntities()).map((s) => [s.entity_id, clone(s)] as const));
  const serviceCalls: Array<{ domain: string; service: string; data: Bag }> = [];
  const client: HomeAssistantClient = {
    baseUrl: "http://ha.test:8123",
    async getConfig() {
      if (opts.failConfig) return { ok: false, status: 401, error: "Home Assistant 拒绝认证（401）：访问令牌无效或已过期", hint: "重新创建令牌" };
      return {
        ok: true,
        data: {
          version: "2026.12.3",
          location_name: "NextBot Home",
          time_zone: "Asia/Shanghai",
          state: "RUNNING",
          components: opts.components ?? ["climate", "light", "switch", "sensor", "xiaomi_home"],
        },
      };
    },
    async getStates() {
      return { ok: true, data: [...states.values()].map((s) => clone(s)) };
    },
    async getState(entityId: string) {
      const st = states.get(entityId);
      if (!st) return { ok: false, status: 404, error: `Home Assistant 里没有实体 ${entityId}（404）` };
      return { ok: true, data: clone(st) };
    },
    async callService(domain: string, service: string, data: Bag) {
      serviceCalls.push({ domain, service, data: clone(data) });
      if (opts.failService && opts.failService.domain === domain && opts.failService.service === service) {
        return { ok: false, status: 400, error: "Home Assistant 拒绝了请求（400）：Entity does not support this service", hint: "用 action=\"state\" 查看实体属性与可用模式" };
      }
      if (!opts.noopServices) applyService(states, domain, service, data);
      return { ok: true, data: [] };
    },
    async renderTemplate(tpl: string) {
      if (opts.renderTemplateUnsupported) return { ok: false, status: 404, error: "404" };
      if (tpl.includes("areas()")) return { ok: true, data: JSON.stringify(AREAS) };
      if (tpl.includes("area_entities(")) {
        const m = /area_entities\("((?:[^"\\]|\\.)*)"\)/.exec(tpl);
        const area = m ? (JSON.parse(`"${m[1]}"`) as string) : "";
        const found = AREAS.find((a) => a.name === area || a.area_id === area);
        return { ok: true, data: JSON.stringify(found ? found.entities : []) };
      }
      if (tpl.includes("area_name(")) {
        const m = /area_name\("((?:[^"\\]|\\.)*)"\)/.exec(tpl);
        const id = m ? (JSON.parse(`"${m[1]}"`) as string) : "";
        const found = AREAS.find((a) => a.entities.includes(id));
        return { ok: true, data: found ? found.name : "" };
      }
      return { ok: false, error: "unsupported template" };
    },
    async getConfigEntries() {
      return {
        ok: true,
        data: opts.entries ?? [
          { domain: "xiaomi_home", title: "Xiaomi Home (米家)", state: "loaded" },
          { domain: "hacs", title: "HACS", state: "loaded" },
          { domain: "http", title: "http", state: "loaded" },
        ],
      };
    },
    async getFlowHandlers() {
      return { ok: true, data: opts.flowHandlers ?? [] };
    },
  };
  return { client, serviceCalls, states };
}

function makeHandler(fake: FakeHa): ReturnType<typeof createHomeHandler> {
  return createHomeHandler({ client: fake.client, sleep: async () => {}, verifyMs: 0 });
}

test("单入口 schema：名字 home、action 枚举完整、必填 action、说明覆盖每个 action", () => {
  assert.equal(HOME_CHAT_TOOLS.length, 1, "智能家居只暴露一个复合工具");
  const tool = HOME_CHAT_TOOLS[0]!;
  assert.equal(tool.type, "function");
  if (tool.type !== "function") return;
  assert.equal(tool.function.name, HOME_TOOL_NAME);
  const params = tool.function.parameters as {
    properties: { action: { enum: string[] } };
    required: string[];
  };
  assert.deepEqual(params.properties.action.enum, [...HOME_ACTIONS]);
  assert.deepEqual(params.required, ["action"]);
  assert.deepEqual([...HOME_ACTIONS], ["status", "configure", "link", "areas", "entities", "state", "control", "scenes", "run_scene"]);
  const desc = tool.function.description ?? "";
  for (const action of HOME_ACTIONS) {
    assert.ok(desc.includes(`${action}=`), `工具说明缺少 action=${action} 的解释`);
  }
});

// ═══════════════════════════════════════════════════════════════════
// 各 action 主路径
// ═══════════════════════════════════════════════════════════════════

test("status：返回版本/实体计数/域分布/已接入集成，过滤基础集成", async () => {
  const fake = makeFakeHa();
  const r = (await makeHandler(fake)({ action: "status" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.action, "status");
  assert.equal(r.skill, "home.status");
  assert.equal(r.connected, true);
  assert.equal(r.version, "2026.12.3");
  assert.equal(r.location_name, "NextBot Home");
  assert.equal(r.entity_count, 14);
  assert.equal(r.controllable_count, 13, "14 个实体里只有 sensor.living_room_temp 是不可控只读传感器");
  const integrations = r.integrations as Array<{ domain: string }>;
  assert.ok(integrations.some((i) => i.domain === "xiaomi_home"), "应列出米家集成");
  assert.ok(!integrations.some((i) => i.domain === "http"), "基础集成 http 应被过滤");
  assert.match(String(r.summary), /2026\.12\.3/);
  assert.match(String(r.summary), /xiaomi_home/);
});

test("status：连不上 HA 时如实失败并带 hint", async () => {
  const fake = makeFakeHa({ failConfig: true });
  const r = (await makeHandler(fake)({ action: "status" }, ctx)) as Bag;
  assert.equal(r.ok, false);
  assert.equal(r.action, "status");
  assert.match(String(r.error), /401/);
  assert.match(String(r.hint), /令牌/);
});

test("entities：默认只列可控设备；domain/area/keyword/all/limit 过滤", async () => {
  const fake = makeFakeHa();
  const handler = makeHandler(fake);

  const all = (await handler({ action: "entities" }, ctx)) as Bag;
  assert.equal(all.ok, true);
  assert.equal(all.action, "entities");
  const ids = (all.entities as Array<{ entity_id: string }>).map((e) => e.entity_id);
  assert.ok(ids.includes("climate.living_room_ac"));
  assert.ok(ids.includes("light.living_room"));
  assert.ok(!ids.includes("sensor.living_room_temp"), "默认不应列只读传感器");
  assert.equal(all.total, 13);

  const kw = (await handler({ action: "entities", keyword: "空调" }, ctx)) as Bag;
  assert.equal(kw.total, 1);
  assert.equal((kw.entities as Array<{ entity_id: string }>)[0]!.entity_id, "climate.living_room_ac");

  const byArea = (await handler({ action: "entities", area: "卧室" }, ctx)) as Bag;
  assert.equal(byArea.ok, true);
  assert.deepEqual(
    (byArea.entities as Array<{ entity_id: string }>).map((e) => e.entity_id).sort(),
    ["fan.bedroom_fan", "humidifier.bedroom"],
  );

  const sensor = (await handler({ action: "entities", domain: "sensor" }, ctx)) as Bag;
  assert.equal(sensor.total, 1);
  assert.equal((sensor.entities as Array<{ entity_id: string }>)[0]!.entity_id, "sensor.living_room_temp");

  const allFlag = (await handler({ action: "entities", options: { all: true } }, ctx)) as Bag;
  assert.equal(allFlag.total, 14, "options.all=true 应含只读传感器");

  const limited = (await handler({ action: "entities", options: { limit: 2 } }, ctx)) as Bag;
  assert.equal((limited.entities as Array<unknown>).length, 2);
  assert.equal(limited.total, 13);
  assert.ok(String(limited.note).includes("前 2 个"));

  const unknownArea = (await handler({ action: "entities", area: "车库" }, ctx)) as Bag;
  assert.equal(unknownArea.ok, false);
  assert.match(String(unknownArea.error), /没有找到房间「车库」/);
  assert.match(String(unknownArea.error), /现有房间：客厅/);
  assert.match(String(unknownArea.hint), /area/);

  const none = (await handler({ action: "entities", keyword: "洗衣机" }, ctx)) as Bag;
  assert.equal(none.ok, true);
  assert.equal(none.total, 0);
  assert.match(String(none.hint), /Xiaomi Home|集成/);
});

test("areas：按房间聚合设备，可控优先；模板不可用时降级给出提示", async () => {
  const handler = makeHandler(makeFakeHa());
  const r = (await handler({ action: "areas" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.action, "areas");
  assert.equal(r.count, 4);
  const areas = r.areas as Array<{ name: string; controllable_count: number; entity_count: number; entities: Array<{ entity_id: string; controllable: boolean }> }>;
  const living = areas.find((a) => a.name === "客厅")!;
  assert.equal(living.entity_count, 6);
  assert.equal(living.controllable_count, 5, "客厅里 sensor 不可控，其余 5 个可控");
  assert.equal(living.entities[0]!.controllable, true, "可控设备排前面");
  assert.equal(living.entities[living.entities.length - 1]!.entity_id, "sensor.living_room_temp");
  assert.match(String(r.summary), /客厅（5 个可控/);

  const degraded = (await makeHandler(makeFakeHa({ renderTemplateUnsupported: true }))({ action: "areas" }, ctx)) as Bag;
  assert.equal(degraded.ok, true);
  assert.deepEqual(degraded.areas, []);
  assert.match(String(degraded.summary), /未能读取房间/);
  assert.match(String(degraded.hint), /entities/);
});

test("state：按名称/entity_id 查状态，名称歧义给候选，未知实体给 hint", async () => {
  const handler = makeHandler(makeFakeHa());

  const byName = (await handler({ action: "state", entity: "客厅空调" }, ctx)) as Bag;
  assert.equal(byName.ok, true);
  assert.equal(byName.entity_id, "climate.living_room_ac");
  assert.equal(byName.domain, "climate");
  assert.equal(byName.state, "cool");
  assert.equal(byName.area, "客厅");
  assert.equal(byName.controllable, true);
  assert.match(String(byName.summary), /制冷/);
  assert.match(String(byName.summary), /设定 26℃/);
  assert.match(String(byName.summary), /室温 27\.5℃/);
  const attrs = byName.attributes as Bag;
  assert.equal(attrs.temperature, 26);
  assert.ok(Array.isArray(attrs.hvac_modes));

  const byId = (await handler({ action: "state", entity_id: "light.living_room" }, ctx)) as Bag;
  assert.equal(byId.ok, true);
  assert.equal(byId.entity_id, "light.living_room");
  assert.match(String(byId.summary), /客厅灯.*关/);

  const sensor = (await handler({ action: "state", entity: "客厅温度" }, ctx)) as Bag;
  assert.equal(sensor.ok, true);
  assert.equal(sensor.controllable, false);
  assert.match(String(sensor.summary), /24\.5 °C/);
  assert.match(String(sensor.next), /只读/);

  // 歧义：「客厅」匹配多个实体 → 候选列表
  const ambiguous = (await handler({ action: "state", entity: "客厅" }, ctx)) as Bag;
  assert.equal(ambiguous.ok, false);
  assert.match(String(ambiguous.error), /匹配到 \d+ 个实体/);
  const candidates = ambiguous.candidates as Array<{ entity_id: string }>;
  assert.ok(candidates.length >= 2);
  assert.ok(candidates.every((c) => typeof c.entity_id === "string"));
  assert.match(String(ambiguous.hint), /entity_id/);

  const missing = (await handler({ action: "state", entity: "洗衣机" }, ctx)) as Bag;
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /没有找到叫「洗衣机」的实体/);
  assert.match(String(missing.hint), /entities/);

  const noEntity = (await handler({ action: "state" }, ctx)) as Bag;
  assert.equal(noEntity.ok, false);
  assert.match(String(noEntity.error), /缺少 entity/);
});

// ═══════════════════════════════════════════════════════════════════
// control：domain 映射 + 验证闭环
// ═══════════════════════════════════════════════════════════════════

test("control：空调/灯/开关/窗帘/扫地机/门锁/媒体/风扇/加湿器/场景/脚本/input_* 逐个映射到 HA 服务", async () => {
  const cases: Array<[string, Bag, Array<{ service: string; data?: Bag }>]> = [
    ["空调调温+模式", { action: "control", entity: "客厅空调", temperature: 24, hvacMode: "制热" }, [{ service: "climate.set_temperature", data: { temperature: 24, hvac_mode: "heat" } }]],
    ["空调只调模式", { action: "control", entity: "客厅空调", hvacMode: "dry" }, [{ service: "climate.set_hvac_mode", data: { hvac_mode: "dry" } }]],
    ["空调组合：温度+风速+扫风+预设", { action: "control", entity: "客厅空调", temperature: "25", fanMode: "高", swingMode: "上下", presetMode: "睡眠" }, [
      { service: "climate.set_temperature", data: { temperature: 25 } },
      { service: "climate.set_fan_mode", data: { fan_mode: "high" } },
      { service: "climate.set_swing_mode", data: { swing_mode: "vertical" } },
      { service: "climate.set_preset_mode", data: { preset_mode: "sleep" } },
    ]],
    ["空调关闭", { action: "control", entity: "客厅空调", state: "关" }, [{ service: "climate.turn_off", data: {} }]],
    ["灯打开+亮度", { action: "control", entity: "客厅灯", state: "on", brightness: 60 }, [{ service: "light.turn_on", data: { brightness: 153 } }]],
    ["灯只给亮度", { action: "control", entity: "客厅灯", brightness: "40%" }, [{ service: "light.turn_on", data: { brightness: 102 } }]],
    ["灯色温(mired 自动换算)", { action: "control", entity: "客厅灯", brightness: 80, colorTemp: 370 }, [{ service: "light.turn_on", data: { brightness: 204, color_temp_kelvin: 2703 } }]],
    ["灯颜色 #hex", { action: "control", entity: "客厅灯", rgb: "#ffc864", state: "on" }, [{ service: "light.turn_on", data: { rgb_color: [255, 200, 100] } }]],
    ["灯关闭", { action: "control", entity: "客厅灯", state: "off" }, [{ service: "light.turn_off", data: {} }]],
    ["灯切换", { action: "control", entity: "客厅灯", operation: "toggle" }, [{ service: "light.toggle", data: {} }]],
    ["插座打开", { action: "control", entity: "电视插座", state: "打开" }, [{ service: "switch.turn_on", data: {} }]],
    ["插座切换", { action: "control", entity: "电视插座", operation: "toggle" }, [{ service: "switch.toggle", data: {} }]],
    ["窗帘打开", { action: "control", entity: "客厅窗帘", state: "on" }, [{ service: "cover.open_cover", data: {} }]],
    ["窗帘开合度", { action: "control", entity: "客厅窗帘", position: 50 }, [{ service: "cover.set_cover_position", data: { position: 50 } }]],
    ["窗帘停止", { action: "control", entity: "客厅窗帘", operation: "stop" }, [{ service: "cover.stop_cover", data: {} }]],
    ["扫地机回充", { action: "control", entity: "石头扫地机", operation: "回充" }, [{ service: "vacuum.return_to_base", data: {} }]],
    ["扫地机开始+吸力", { action: "control", entity: "石头扫地机", operation: "start", speed: "strong" }, [
      { service: "vacuum.start", data: {} },
      { service: "vacuum.set_fan_speed", data: { fan_speed: "strong" } },
    ]],
    ["门锁解锁", { action: "control", entity: "大门锁", operation: "unlock" }, [{ service: "lock.unlock", data: {} }]],
    ["门锁上锁(state off)", { action: "control", entity: "大门锁", state: "off" }, [{ service: "lock.lock", data: {} }]],
    ["电视音量+静音", { action: "control", entity: "客厅电视", volume: 55, operation: "mute" }, [
      { service: "media_player.volume_set", data: { volume_level: 0.55 } },
      { service: "media_player.volume_mute", data: { is_volume_muted: true } },
    ]],
    ["电视播放", { action: "control", entity: "客厅电视", operation: "play" }, [{ service: "media_player.media_play", data: {} }]],
    ["电视输入源", { action: "control", entity: "客厅电视", source: "hdmi 2" }, [{ service: "media_player.select_source", data: { source: "HDMI 2" } }]],
    ["风扇打开+风速", { action: "control", entity: "卧室风扇", state: "on", options: { percentage: 70 } }, [{ service: "fan.turn_on", data: { percentage: 70 } }]],
    ["加湿器湿度", { action: "control", entity: "卧室加湿器", humidity: 55 }, [{ service: "humidifier.set_humidity", data: { humidity: 55 } }]],
    ["场景控制", { action: "control", entity: "回家模式", state: "on" }, [{ service: "scene.turn_on", data: {} }]],
    ["input_boolean", { action: "control", entity: "测试插座", state: "on" }, [{ service: "input_boolean.turn_on", data: {} }]],
    ["input_number", { action: "control", entity: "测试温度", value: 22 }, [{ service: "input_number.set_value", data: { value: 22 } }]],
  ];

  for (const [label, input, expects] of cases) {
    const fake = makeFakeHa();
    let r: Bag;
    try {
      r = (await makeHandler(fake)(input, ctx)) as Bag;
    } catch (e) {
      throw new Error(`[${label}] handler threw: ${e instanceof Error ? e.message : String(e)}; input=${JSON.stringify(input)}`);
    }
    assert.equal(r.ok, true, `${label} 应成功: ${JSON.stringify(r)}`);
    assert.equal(r.action, "control", `${label} 回执 action`);
    assert.equal(r.skill, "home.control", `${label} 回执 skill`);
    assert.equal(fake.serviceCalls.length, expects.length, `${label} 服务调用次数不符: ${JSON.stringify(fake.serviceCalls)}`);
    expects.forEach((exp, i) => {
      const call = fake.serviceCalls[i]!;
      assert.equal(`${call.domain}.${call.service}`, exp.service, `${label} 第 ${i + 1} 个服务不符`);
      if (exp.data) {
        for (const [k, v] of Object.entries(exp.data)) {
          assert.deepEqual(call.data[k], v, `${label} 第 ${i + 1} 个服务 data.${k} 不符: ${JSON.stringify(call.data)}`);
        }
      }
      assert.equal(typeof call.data.entity_id, "string", `${label} 服务调用应带 entity_id`);
    });
    assert.equal(r.verified, true, `${label} 假 HA 已应用状态变更 → 应 verified=true: ${JSON.stringify(r)}`);
    // 停止/场景执行没有确定的目标状态，只校验服务调用成功；其余动作都有可核对的状态预期。
    const serviceOkOnly = new Set(["窗帘停止", "场景控制"]);
    assert.equal(r.verify_method, serviceOkOnly.has(label) ? "service_ok" : "state_check", `${label} 校验方式`);
    assert.ok(typeof r.summary === "string" && (r.summary as string).length > 0, `${label} 应有 summary`);
    assert.ok(r.before && r.after, `${label} 回执应带 before/after`);
  }
});

test("control：before/after 展示真实反馈（空调 26→24 制冷）", async () => {
  const fake = makeFakeHa();
  const r = (await makeHandler(fake)({ action: "control", entity: "客厅空调", temperature: 24, hvacMode: "cool" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  const before = r.before as { state: string; summary: string };
  const after = r.after as { state: string; summary: string; attributes: Bag };
  assert.equal(before.state, "cool");
  assert.match(before.summary, /设定 26℃/);
  assert.equal(after.state, "cool");
  assert.equal(after.attributes.temperature, 24);
  assert.match(after.summary, /设定 24℃/);
  assert.equal(r.changed, true);
  assert.match(String(r.summary), /客厅空调/);
  assert.match(String(r.summary), /24℃/);
});

test("control：幂等（原本就是目标状态）→ verified=true + changed=false 并说明", async () => {
  const fake = makeFakeHa();
  const r = (await makeHandler(fake)({ action: "control", entity: "客厅空调", hvacMode: "cool" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.verified, true);
  assert.equal(r.changed, false);
  assert.match(String(r.note), /原本就处于目标状态/);
});

test("control：服务成功但状态没变 → verified=false + warning（不得假报成功）", async () => {
  const fake = makeFakeHa({ noopServices: true });
  const r = (await makeHandler(fake)({ action: "control", entity: "客厅空调", temperature: 22 }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.verified, false);
  assert.equal(r.verify_method, "state_check");
  assert.match(String(r.warning), /已接受命令/);
  assert.match(String(r.warning), /期望/);
  assert.match(String(r.hint), /state/);
});

test("control：HA 服务报错 → ok=false，带服务名与 hint，不谎报成功", async () => {
  const fake = makeFakeHa({ failService: { domain: "climate", service: "set_temperature" } });
  const r = (await makeHandler(fake)({ action: "control", entity: "客厅空调", temperature: 24 }, ctx)) as Bag;
  assert.equal(r.ok, false);
  assert.equal(r.action, "control");
  assert.match(String(r.error), /控制失败（climate\.set_temperature）/);
  assert.match(String(r.error), /400/);
  assert.match(String(r.hint), /state/);
  assert.equal(r.entity_id, "climate.living_room_ac");
  const calls = r.calls as Array<{ service: string }>;
  assert.equal(calls[0]!.service, "climate.set_temperature");
});

test("control：参数校验错误（温度范围/模式/亮度/开合度/只读实体/缺动作）可自愈且不发服务调用", async () => {
  const bad: Array<[Bag, RegExp, RegExp?]> = [
    [{ action: "control", entity: "客厅空调", temperature: 35 }, /高于「客厅空调」的上限 30℃/, /16~30℃/],
    [{ action: "control", entity: "客厅空调", temperature: "abc" }, /缺少对「客厅空调」/, /temperature/],
    [{ action: "control", entity: "客厅空调", hvacMode: "turbo" }, /模式「turbo」无法识别/, /off \/ cool \/ heat/],
    [{ action: "control", entity: "客厅空调", hvacMode: "heat_cool" }, /不支持模式 heat_cool/, /hvac_modes|off \/ cool/],
    [{ action: "control", entity: "客厅空调", fanMode: "超大风" }, /风速「超大风」不在/, /auto \/ low \/ medium \/ high/],
    [{ action: "control", entity: "客厅灯", brightness: 300 }, /亮度 300 超出范围/, /0-100/],
    [{ action: "control", entity: "客厅灯", colorTemp: 900 }, /色温 900（按 mired 换算为 1111K）\s*超出/, /2700~6500K/],
    [{ action: "control", entity: "客厅灯", rgb: "not-a-color" }, /颜色「not-a-color」无法解析/, /#ffc864/],
    [{ action: "control", entity: "客厅窗帘", position: 150 }, /开合度 150 超出范围/, /0-100/],
    [{ action: "control", entity: "客厅温度", state: "on" }, /类型 sensor 不支持控制/, /只读实体/],
    [{ action: "control", entity: "测试温度", value: 99 }, /大于「测试温度」的上限 30/, /16~30/],
    [{ action: "control", entity: "石头扫地机", operation: "跳舞" }, /没看懂要对「石头扫地机」做什么/, /return_to_base/],
    [{ action: "control", entity: "客厅电视", operation: "快进" }, /不支持操作「快进」/, /play \/ pause/],
    [{ action: "control", entity: "客厅电视", volume: 150 }, /音量 150 超出范围/, /0-100/],
    [{ action: "control", entity: "不存在的设备", state: "on" }, /没有找到叫「不存在的设备」的实体/, /entities/],
    [{ action: "control", state: "on" }, /缺少 entity/, /entities/],
  ];
  for (const [input, errPattern, hintPattern] of bad) {
    const fake = makeFakeHa();
    const r = (await makeHandler(fake)(input, ctx)) as Bag;
    assert.equal(r.ok, false, `${JSON.stringify(input)} 应失败: ${JSON.stringify(r)}`);
    assert.match(String(r.error), errPattern, `${JSON.stringify(input)} 错误文案不符: ${String(r.error)}`);
    if (hintPattern) assert.match(String(r.hint), hintPattern, `${JSON.stringify(input)} hint 不符: ${String(r.hint)}`);
    assert.equal(fake.serviceCalls.length, 0, `${JSON.stringify(input)} 校验失败不应调用 HA 服务`);
  }
});

test("control：options 透传（transition/effect）+ 顶层优先 + snake_case 字段别名", async () => {
  {
    const fake = makeFakeHa();
    const r = (await makeHandler(fake)(
      { action: "control", entity: "客厅灯", state: "on", options: { brightness: 50, transition: 2, effect: "rainbow" } },
      ctx,
    )) as Bag;
    assert.equal(r.ok, true);
    const call = fake.serviceCalls[0]!;
    assert.equal(call.service, "turn_on");
    assert.equal(call.data.brightness, 128, "options 里的 brightness 应被识别为亮度百分比");
    assert.equal(call.data.transition, 2);
    assert.equal(call.data.effect, "rainbow");
  }
  {
    // 顶层优先于 options
    const fake = makeFakeHa();
    await makeHandler(fake)({ action: "control", entity: "客厅空调", temperature: 23, options: { temperature: 29 } }, ctx);
    assert.equal(fake.serviceCalls[0]!.data.temperature, 23);
  }
  {
    // snake_case + 别名：entity_id / hvac_mode / target_temp
    const fake = makeFakeHa();
    const r = (await makeHandler(fake)(
      { action: "control", entity_id: "climate.living_room_ac", target_temp: 27, hvac_mode: "fan_only" },
      ctx,
    )) as Bag;
    assert.equal(r.ok, true);
    assert.deepEqual(
      { t: fake.serviceCalls[0]!.data.temperature, m: fake.serviceCalls[0]!.data.hvac_mode },
      { t: 27, m: "fan_only" },
    );
  }
});

// ═══════════════════════════════════════════════════════════════════
// scenes / run_scene
// ═══════════════════════════════════════════════════════════════════

test("scenes / run_scene：列场景 → 按名称执行 → 场景状态变化 verified=true；未知场景给可用列表", async () => {
  const fake = makeFakeHa();
  const handler = makeHandler(fake);

  const list = (await handler({ action: "scenes" }, ctx)) as Bag;
  assert.equal(list.ok, true);
  assert.equal(list.count, 2);
  const scenes = list.scenes as Array<{ entity_id: string; name: string; domain: string }>;
  assert.deepEqual(scenes.map((s) => s.entity_id), ["scene.home", "script.sleep"]);
  assert.match(String(list.summary), /回家模式/);

  const run = (await handler({ action: "run_scene", scene: "回家模式" }, ctx)) as Bag;
  assert.equal(run.ok, true);
  assert.equal(run.action, "run_scene");
  assert.equal(run.entity_id, "scene.home");
  assert.equal(run.service, "scene.turn_on");
  assert.equal(run.verified, true);
  assert.equal(fake.serviceCalls[0]!.domain, "scene");
  assert.equal(fake.serviceCalls[0]!.service, "turn_on");
  assert.match(String(run.summary), /回家模式/);

  const runScript = (await handler({ action: "run_scene", scene: "script.sleep" }, ctx)) as Bag;
  assert.equal(runScript.ok, true);
  assert.equal(runScript.domain, "script");
  assert.equal(runScript.verified, true);
  assert.equal(fake.serviceCalls[1]!.domain, "script");

  const unknown = (await handler({ action: "run_scene", scene: "离家模式" }, ctx)) as Bag;
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.error), /没有找到场景「离家模式」/);
  assert.match(String(unknown.hint), /回家模式（scene\.home）/);

  const missing = (await handler({ action: "run_scene" }, ctx)) as Bag;
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /缺少 scene/);

  const fuzzy = (await handler({ action: "run_scene", scene: "回家" }, ctx)) as Bag;
  assert.equal(fuzzy.ok, true, "模糊匹配唯一场景应执行");
  assert.equal(fuzzy.entity_id, "scene.home");
});

// ═══════════════════════════════════════════════════════════════════
// action 别名 / 错误路径 / 未配置路径
// ═══════════════════════════════════════════════════════════════════

test("模型常见写法归一：action 别名、中文操作词、options 合并", async () => {
  const fake = makeFakeHa();
  const handler = makeHandler(fake);

  const cases: Array<[Bag, string]> = [
    [{ action: "检查连接" }, "status"],
    [{ action: "list_devices" }, "entities"],
    [{ action: "get_state", entity: "客厅灯" }, "state"],
    [{ action: "列出房间" }, "areas"],
    [{ action: "场景列表" }, "scenes"],
    [{ action: "执行场景", scene: "回家模式" }, "run_scene"],
    [{ action: "turn_on", entity: "电视插座" }, "control"],
    [{ action: "控制设备", entity: "电视插座", state: "开" }, "control"],
  ];
  for (const [input, expectAction] of cases) {
    const r = (await handler(input, ctx)) as Bag;
    assert.equal(r.ok, true, `${JSON.stringify(input)} 应成功: ${JSON.stringify(r)}`);
    assert.equal(r.action, expectAction, `${JSON.stringify(input)} action 归一不符`);
  }
  // 中文操作词 → 服务
  const fake2 = makeFakeHa();
  const r2 = (await makeHandler(fake2)({ action: "开关", entity: "电视插座", 操作: "打开" }, ctx)) as Bag;
  assert.equal(r2.ok, true);
  assert.equal(fake2.serviceCalls[0]!.service, "turn_on");
});

test("未知 action / 缺 action 给可选清单与下一步提示", async () => {
  const handler = makeHandler(makeFakeHa());
  const noAction = (await handler({}, ctx)) as Bag;
  assert.equal(noAction.ok, false);
  assert.match(String(noAction.error), /缺少 action/);
  assert.match(String(noAction.error), /control/);

  const unknown = (await handler({ action: "teleport" }, ctx)) as Bag;
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.error), /未知 action「teleport」/);
  assert.match(String(unknown.hint), /entities/);
});

test("未配置 HA：status 返回 configured=false + configure 提示；不依赖客户端", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-home-cfg-"));
  const prevCfg = process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  const prevUrl = process.env.NEXTBOT_HOME_ASSISTANT_URL;
  const prevToken = process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
  const prevHA = process.env.HOME_ASSISTANT_URL;
  const prevHAT = process.env.HOME_ASSISTANT_TOKEN;
  try {
    process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = join(dir, "home-assistant.json");
    delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
    delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
    delete process.env.HOME_ASSISTANT_URL;
    delete process.env.HOME_ASSISTANT_TOKEN;

    const handler = createHomeHandler();
    const r = (await handler({ action: "status" }, ctx)) as Bag;
    assert.equal(r.ok, false);
    assert.equal(r.action, "status");
    assert.equal(r.configured, false);
    assert.match(String(r.error), /还没有配置 Home Assistant/);
    assert.match(String(r.hint), /configure/);
    assert.ok(String(r.hint).includes("home-assistant.json"));

    const r2 = (await handler({ action: "entities" }, ctx)) as Bag;
    assert.equal(r2.ok, false);
    assert.match(String(r2.hint), /configure/);
  } finally {
    if (prevCfg === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
    else process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = prevCfg;
    if (prevUrl === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
    else process.env.NEXTBOT_HOME_ASSISTANT_URL = prevUrl;
    if (prevToken === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
    else process.env.NEXTBOT_HOME_ASSISTANT_TOKEN = prevToken;
    if (prevHA === undefined) delete process.env.HOME_ASSISTANT_URL;
    else process.env.HOME_ASSISTANT_URL = prevHA;
    if (prevHAT === undefined) delete process.env.HOME_ASSISTANT_TOKEN;
    else process.env.HOME_ASSISTANT_TOKEN = prevHAT;
  }
});

test("configure：缺 url/token 报错；校验通过才写配置；地址归一；401 不写文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-home-cfg-"));
  const cfgPath = join(dir, "home-assistant.json");
  const prevCfg = process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  const prevUrl = process.env.NEXTBOT_HOME_ASSISTANT_URL;
  const prevToken = process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
  process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = cfgPath;
  delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
  delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;

  type FetchCall = { url: string; init?: RequestInit };
  const calls: FetchCall[] = [];
  let authorized = true;
  const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    if (url.endsWith("/api/config")) {
      if (!authorized || auth !== "Bearer good-token") {
        return new Response(JSON.stringify({ message: "Invalid token" }), { status: 401 });
      }
      return new Response(JSON.stringify({ version: "2026.12.3", location_name: "NextBot Home" }), { status: 200 });
    }
    if (url.endsWith("/api/states")) {
      return new Response(JSON.stringify([{ entity_id: "switch.a", state: "on", attributes: {} }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const handler = createHomeHandler({ fetchImpl: fakeFetch });

    const noUrl = (await handler({ action: "configure", token: "good-token" }, ctx)) as Bag;
    assert.equal(noUrl.ok, false);
    assert.match(String(noUrl.error), /缺少 url/);

    const noToken = (await handler({ action: "configure", url: "http://192.168.1.10:8123" }, ctx)) as Bag;
    assert.equal(noToken.ok, false);
    assert.match(String(noToken.error), /缺少 token/);
    assert.match(String(noToken.hint), /长期访问令牌/);

    authorized = true;
    const ok = (await handler({ action: "configure", url: "192.168.1.10", token: "good-token" }, ctx)) as Bag;
    assert.equal(ok.ok, true, `configure 应成功: ${JSON.stringify(ok)}`);
    assert.equal(ok.url, "http://192.168.1.10:8123", "无协议/无端口应归一为 http://…:8123");
    assert.equal(ok.token_saved, true);
    assert.equal(ok.config_file, cfgPath);
    assert.equal(ok.version, "2026.12.3");
    assert.equal(ok.entity_count, 1);
    assert.ok(existsSync(cfgPath), "校验通过后应写入配置");
    const saved = JSON.parse(readFileSync(cfgPath, "utf8")) as { url: string; version: number; auth: string; credentials_encrypted: string };
    assert.equal(saved.url, "http://192.168.1.10:8123");
    assert.equal(saved.version, 2);
    assert.equal(saved.auth, "long_lived");
    assert.ok(saved.credentials_encrypted);
    assert.ok(!readFileSync(cfgPath, "utf8").includes("good-token"), "令牌不得以明文落盘");
    assert.ok(!JSON.stringify(ok).includes("good-token"), "回执不得回显 token");
    // 校验请求带 Bearer
    const cfgCall = calls.find((c) => c.url.endsWith("/api/config"))!;
    assert.equal((cfgCall.init?.headers as Record<string, string>).Authorization, "Bearer good-token");

    // 401 → 报错，且不覆盖已保存的配置
    const bad = (await handler({ action: "configure", url: "http://192.168.1.99:8123", token: "bad-token" }, ctx)) as Bag;
    assert.equal(bad.ok, false);
    assert.match(String(bad.error), /连接 Home Assistant 失败/);
    assert.match(String(bad.error), /401|令牌/);
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, "utf8")), saved);
  } finally {
    if (prevCfg === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
    else process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = prevCfg;
    if (prevUrl === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
    else process.env.NEXTBOT_HOME_ASSISTANT_URL = prevUrl;
    if (prevToken === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
    else process.env.NEXTBOT_HOME_ASSISTANT_TOKEN = prevToken;
  }
});

// ═══════════════════════════════════════════════════════════════════
// 命中率 / 域归属 / 元数据
// ═══════════════════════════════════════════════════════════════════

test("命中率：中文口语 query 经延迟目录检索能把 home 召回；家政/无关 query 不召回", () => {
  setExtraIntentRules(HOME_INTENT_RULES);
  const corpus = [...HOME_CHAT_TOOLS];

  const queries = [
    "把客厅空调调到 26 度制冷",
    "打开客厅的灯",
    "关一下卧室的灯",
    "空调现在多少度",
    "看看家里有哪些设备",
    "家里有几个房间",
    "帮我把窗帘打开",
    "让扫地机器人回充",
    "执行回家场景",
    "空调风速调高一点",
  ];
  for (const q of queries) {
    const hits = topToolMatchesForQuery(q, corpus, 3);
    assert.ok(hits.length > 0, `query「${q}」应至少召回一个工具`);
    assert.equal(hits[0]!.name, HOME_TOOL_NAME, `query「${q}」应首位召回 home：${JSON.stringify(hits)}`);
  }

  const catalog = buildDeferredCatalog(corpus);
  const found = searchDeferredTools(catalog, "控制家里的空调", 5);
  assert.ok(found.some((m) => m.name === HOME_TOOL_NAME), `tool_discover 搜索应命中 home：${JSON.stringify(found)}`);

  // 噪声护栏：与智能家居无关 / 属于家政（home_service）的 query 不应召回 home
  for (const q of ["今天天气怎么样", "嗯嗯好的", "帮我找个小时工做深度保洁", "周末约个搬家公司"]) {
    const hits = topToolMatchesForQuery(q, corpus, 3);
    assert.ok(
      !hits.some((h) => h.name === HOME_TOOL_NAME),
      `无关 query「${q}」不应召回 home：${JSON.stringify(hits)}`,
    );
  }
});

test("域归属与注册：home 自成一域可整族拉取，handler 注册进 ToolRegistry，元数据正确", () => {
  assert.deepEqual(domainsForTool(HOME_TOOL_NAME), ["home"]);
  assert.equal(domainDefByName("home")?.name, "home");
  assert.equal(resolveDomainDef("home").name, "home");
  assert.equal(toolsInDomain([...HOME_CHAT_TOOLS], "home").length, 1);

  const registry = new ToolRegistry();
  registerHomeTools(registry);
  assert.ok(registry.list().includes(HOME_TOOL_NAME), "registry.list() 应包含 home");

  assert.equal(getToolCategory("home"), "life");
  const meta = getToolMetadata("home");
  assert.equal(meta.requireHonestFailure, true, "home 必须禁止假成功");
  assert.equal(meta.sideEffect, "external", "home 单入口混只读/写，保守判 external");
});

test("HTTP 客户端：401/404/网络错误 映射成中文可自愈错误；getStates 过滤脏数据", async () => {
  const mk = (responder: (url: string) => Response | Promise<Response>): HomeAssistantClient =>
    createHomeAssistantClientForTest(responder);

  const c401 = mk(() => new Response(JSON.stringify({ message: "Unauthorized", code: "unauthorized" }), { status: 401 }));
  const r401 = await c401.getConfig();
  assert.equal(r401.ok, false);
  if (!r401.ok) {
    assert.equal(r401.status, 401);
    assert.match(r401.error, /401/);
    assert.match(String(r401.hint), /令牌/);
  }

  const c400 = mk((url) =>
    url.endsWith("/api/services/climate/set_temperature")
      ? new Response(JSON.stringify({ message: "Entity climate.x does not support this service" }), { status: 400 })
      : new Response("{}", { status: 200 }),
  );
  const r400 = await c400.callService("climate", "set_temperature", { entity_id: "climate.x", temperature: 30 });
  assert.equal(r400.ok, false);
  if (!r400.ok) {
    assert.match(r400.error, /400/);
    assert.match(r400.error, /does not support/);
  }

  const cNet = mk(() => {
    throw new TypeError("fetch failed");
  });
  const rNet = await cNet.getStates();
  assert.equal(rNet.ok, false);
  if (!rNet.ok) assert.match(rNet.error, /连不上 Home Assistant/);

  const cDirty = mk(
    () =>
      new Response(
        JSON.stringify([
          { entity_id: "switch.a", state: "on", attributes: { friendly_name: "A" } },
          { entity_id: "bad" },
          null,
          { entity_id: "light.b", state: "off" },
        ]),
        { status: 200 },
      ),
  );
  const rStates = await cDirty.getStates();
  assert.equal(rStates.ok, true);
  if (rStates.ok) {
    assert.deepEqual(rStates.data.map((s) => s.entity_id), ["switch.a", "light.b"]);
    assert.deepEqual(rStates.data[1]!.attributes, {});
  }

  // 204/空响应体：callService 正常返回
  const cEmpty = mk(() => new Response("", { status: 200 }));
  const rEmpty = await cEmpty.callService("scene", "turn_on", { entity_id: "scene.x" });
  assert.equal(rEmpty.ok, true);
});

// 用真实 createHomeAssistantClient + 注入 fetchImpl，避免测试里直接裸调 fetch
import { createHomeAssistantClient } from "../src/tools/capability-modules/home/handlers.js";
function createHomeAssistantClientForTest(responder: (url: string) => Response | Promise<Response>): HomeAssistantClient {
  const fakeFetch = (async (input: RequestInfo | URL) => responder(String(input))) as typeof fetch;
  return createHomeAssistantClient({ url: "http://ha.test:8123", token: "t" }, { fetchImpl: fakeFetch, timeoutMs: 3000 });
}

// ═══════════════════════════════════════════════════════════════════
// link：品牌账号绑定状态 + 用户自登录（OAuth）引导
// ═══════════════════════════════════════════════════════════════════

test("link：已绑定品牌返回 linked=true，不产生 user_action", async () => {
  const fake = makeFakeHa({
    components: ["climate", "light", "xiaomi_home"],
    entries: [{ domain: "xiaomi_home", title: "Xiaomi Home (米家)", state: "loaded" }],
  });
  const r = (await makeHandler(fake)({ action: "link", brand: "米家" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.action, "link");
  assert.equal(r.skill, "home.link");
  assert.equal(r.brand, "xiaomi");
  assert.equal(r.domain, "xiaomi_home");
  assert.equal(r.status, "linked");
  assert.equal(r.linked, true);
  assert.equal(r.user_action, undefined, "已绑定时不应再要求用户操作");
  assert.equal(fake.serviceCalls.length, 0, "link 不应调用任何 HA 服务");
  assert.match(String(r.summary), /已绑定/);
});

test("link：已装未登录（HACS 自定义集成未加载，只在 flow_handlers 里）→ user_action 深链 + 步骤，不索要密码、不调用服务", async () => {
  const fake = makeFakeHa({ components: ["climate"], flowHandlers: ["xiaomi_home"], entries: [] });
  const r = (await makeHandler(fake)({ action: "link", brand: "小米账号" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.status, "needs_login");
  assert.equal(r.linked, false);
  assert.equal(r.installed, true);
  assert.equal(r.domain, "xiaomi_home");
  const ua = r.user_action as Bag;
  assert.equal(ua.needed, true);
  assert.equal(ua.mode, "user_oauth");
  // needs_login：url 一步直达 HA 的「添加集成 → Xiaomi Home」配置向导（前端路由表 config_flow_start → dashboard/add?domain=…）
  assert.equal(ua.url, "http://ha.test:8123/config/integrations/dashboard/add?domain=xiaomi_home");
  assert.equal(ua.deep_link, "http://ha.test:8123/config/integrations/dashboard/add?domain=xiaomi_home");
  assert.equal(ua.my_link, "https://my.home-assistant.io/redirect/config_flow_start/?domain=xiaomi_home");
  assert.equal(ua.opened_in_browser, false);
  // 单测无 task-plan store：自动检测登记不了时优雅降级为“用户回来说登录好了”，不抛错
  assert.equal((ua.auto_continue as Bag).armed, false);
  const steps = ua.steps as string[];
  assert.ok(steps.length >= 3, "应有登录步骤");
  assert.ok(steps.some((s) => /直接弹出/.test(s)), "步骤应说明链接会一步弹出配置向导");
  assert.ok(!steps.some((s) => /搜索\s*[“"]/.test(s)), "直达链接已替用户搜好集成，不应再让用户手动搜索");
  assert.ok(steps.some((s) => /小米/.test(s) && /登录/.test(s)), "步骤应指导用户用自己的小米账号登录");
  assert.ok(steps.some((s) => /登录好了/.test(s)), "未登记自动检测时应有完成后回来说的步骤");
  assert.ok(!steps.some((s) => /^安装/.test(s)), "集成已装，不应再让用户安装");
  assert.match(String(ua.note), /不会索要.*密码/);
  assert.equal(fake.serviceCalls.length, 0);
});

test("link：needs_login 时把配置向导推进内置浏览器 + 登记自动检测等待步（最简绑定：点一下→弹出→登录完自动继续）", async () => {
  const fake = makeFakeHa({ components: ["climate"], flowHandlers: ["xiaomi_home"], entries: [] });
  const opened: string[] = [];
  const handoffs: HomeLinkHandoffInput[] = [];
  const handler = createHomeHandler({
    client: fake.client,
    sleep: async () => {},
    verifyMs: 0,
    openUrl: async (url) => {
      opened.push(url);
      return { ok: true };
    },
    requestHandoff: (input) => {
      handoffs.push(input);
      return { ok: true, stepId: "step-1" };
    },
  });
  const r = (await handler({ action: "link", brand: "米家" }, { sessionId: "s1", userId: "u1" } as never)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.status, "needs_login");
  assert.deepEqual(opened, ["http://ha.test:8123/config/integrations/dashboard/add?domain=xiaomi_home"]);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0]!.actorId, "u1");
  assert.equal(handoffs[0]!.sessionId, "s1");
  assert.equal(handoffs[0]!.domain, "xiaomi_home");
  assert.equal(handoffs[0]!.openedInline, true);
  const ua = r.user_action as Bag;
  assert.equal(ua.opened_in_browser, true);
  const ac = ua.auto_continue as Bag;
  assert.equal(ac.armed, true);
  assert.equal(ac.step_id, "step-1");
  const steps = ua.steps as string[];
  assert.ok(steps.some((s) => /不用回来点按钮/.test(s)), "已登记自动检测时应告诉用户不用回来点按钮");
  assert.ok(!steps.some((s) => /登录好了/.test(s)), "已登记自动检测时不应再让用户回来说登录好了");
  assert.match(String(r.summary), /已直接推送到内置浏览器/);
  assert.equal(fake.serviceCalls.length, 0);
});

test("link：内置浏览器未打开 → 回退为可点击链接，仍登记自动检测（openedInline=false）", async () => {
  const fake = makeFakeHa({ components: ["climate"], flowHandlers: ["xiaomi_home"], entries: [] });
  const handoffs: HomeLinkHandoffInput[] = [];
  const handler = createHomeHandler({
    client: fake.client,
    sleep: async () => {},
    verifyMs: 0,
    openUrl: async () => ({ ok: false, error: "客户端内置浏览器未打开" }),
    requestHandoff: (input) => {
      handoffs.push(input);
      return { ok: true, stepId: "step-2" };
    },
  });
  const r = (await handler({ action: "link", brand: "小米" }, { sessionId: "s2", userId: "u2" } as never)) as Bag;
  const ua = r.user_action as Bag;
  assert.equal(ua.opened_in_browser, false);
  assert.match(String(ua.browser_note), /内置浏览器未打开/);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0]!.openedInline, false, "未推进浏览器时交接指引应说“请点击链接”");
  assert.equal((ua.auto_continue as Bag).armed, true);
  assert.match(String(r.summary), /未检测到已打开的内置浏览器/);
});

test("link：已绑定时不推浏览器、不登记交接", async () => {
  const fake = makeFakeHa({
    components: ["xiaomi_home"],
    entries: [{ domain: "xiaomi_home", title: "Xiaomi Home", state: "loaded" }],
  });
  let openedCount = 0;
  let handoffCount = 0;
  const handler = createHomeHandler({
    client: fake.client,
    sleep: async () => {},
    verifyMs: 0,
    openUrl: async () => {
      openedCount += 1;
      return { ok: true };
    },
    requestHandoff: () => {
      handoffCount += 1;
      return { ok: true, stepId: "x" };
    },
  });
  const r = (await handler({ action: "link", brand: "米家" }, { sessionId: "s3", userId: "u3" } as never)) as Bag;
  assert.equal(r.linked, true);
  assert.equal(openedCount, 0);
  assert.equal(handoffCount, 0);
});

test("link：未安装集成 → status=not_installed，步骤包含安装指引与官方仓库", async () => {
  const fake = makeFakeHa({ components: ["climate", "light"], entries: [] });
  const r = (await makeHandler(fake)({ action: "link", brand: "米家" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.status, "not_installed");
  assert.equal(r.linked, false);
  assert.equal(r.installed, false);
  // 未安装时直达配置向导打不开，仍回集成面板
  assert.equal((r.user_action as Bag).url, "http://ha.test:8123/config/integrations/dashboard");
  const src = r.source as Bag;
  assert.equal(src.kind, "hacs");
  assert.match(String(src.repo), /xiaomi/i);
  const steps = (r.user_action as Bag).steps as string[];
  assert.ok(/安装/.test(steps[0]!), "未安装时第一步应是安装指引");
  assert.ok(steps.some((s) => /Xiaomi Home/.test(s) && /HACS/.test(s)));
  // 海尔：无官方 OAuth，如实说明
  const rH = (await makeHandler(fake)({ action: "link", brand: "海尔" }, ctx)) as Bag;
  assert.equal(rH.ok, true);
  assert.equal(rH.status, "not_installed");
  assert.equal(rH.brand, "haier");
  assert.ok(((rH.user_action as Bag).steps as string[]).some((s) => /没有.*官方 OAuth/.test(s)));
});

test("link：集成条目异常（setup_error）→ needs_reauth，引导重新登录", async () => {
  const fake = makeFakeHa({
    components: ["xiaomi_home"],
    entries: [{ domain: "xiaomi_home", title: "Xiaomi Home", state: "setup_error" }],
  });
  const r = (await makeHandler(fake)({ action: "link", brand: "xiaomi" }, ctx)) as Bag;
  assert.equal(r.ok, true);
  assert.equal(r.status, "needs_reauth");
  assert.equal(r.linked, false);
  assert.deepEqual(r.entries, [{ title: "Xiaomi Home", state: "setup_error" }]);
  const steps = (r.user_action as Bag).steps as string[];
  assert.ok(steps.some((s) => /重新配置|修复/.test(s)), "应引导用户重新配置/修复");
});

test("link：总览列出各支持品牌状态；未知品牌可自愈；指定 domain 可查任意集成", async () => {
  const fake = makeFakeHa({
    components: ["climate", "xiaomi_home"],
    entries: [{ domain: "xiaomi_home", title: "Xiaomi Home", state: "loaded" }],
  });
  const handler = makeHandler(fake);

  const all = (await handler({ action: "link" }, ctx)) as Bag;
  assert.equal(all.ok, true);
  assert.equal(all.action, "link");
  assert.equal(all.skill, "home.link");
  const brands = all.brands as Array<{ brand: string; status: string; linked: boolean }>;
  assert.equal(brands.find((b) => b.brand === "xiaomi")!.linked, true);
  assert.equal(brands.find((b) => b.brand === "haier")!.status, "not_installed");
  assert.match(String(all.summary), /小米/);
  assert.match(String(all.hint), /brand/);

  const unknown = (await handler({ action: "link", brand: "火星牌" }, ctx)) as Bag;
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.error), /火星牌/);
  assert.match(String(unknown.hint), /米家|小米/);

  // 直接传 domain 查任意集成（如 demo）→ 已加载则 linked
  const fake2 = makeFakeHa({ components: ["demo"], entries: [{ domain: "demo", title: "Demo", state: "loaded" }] });
  const byDomain = (await makeHandler(fake2)({ action: "link", domain: "demo" }, ctx)) as Bag;
  assert.equal(byDomain.ok, true);
  assert.equal(byDomain.domain, "demo");
  assert.equal(byDomain.linked, true);
});

test("link：未配置 HA 时返回 configured=false 与 configure 提示", async () => {
  const oldCfg = process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  const oldUrl = process.env.NEXTBOT_HOME_ASSISTANT_URL;
  const oldTok = process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
  process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = join(mkdtempSync(join(tmpdir(), "nextbot-home-link-")), "none.json");
  delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
  delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
  try {
    const r = (await createHomeHandler()({ action: "link", brand: "米家" }, ctx)) as Bag;
    assert.equal(r.ok, false);
    assert.equal(r.configured, false);
    assert.match(String(r.hint ?? r.error), /configure|home-assistant\.json/);
  } finally {
    if (oldCfg === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
    else process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = oldCfg;
    if (oldUrl === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
    else process.env.NEXTBOT_HOME_ASSISTANT_URL = oldUrl;
    if (oldTok === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
    else process.env.NEXTBOT_HOME_ASSISTANT_TOKEN = oldTok;
  }
});

test("HTTP 客户端：OAuth 401 时刷新一次并用新 token 重试，不重复死循环", async () => {
  const calls: Array<{ url: string; authorization: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const authorization = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    calls.push({ url: String(input), authorization });
    if (calls.length === 1) return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
    return new Response(JSON.stringify({ version: "2026.12.3", location_name: "NextBot Home" }), { status: 200 });
  }) as typeof fetch;
  let refreshes = 0;
  const client = createHomeAssistantClient(
    { url: "http://127.0.0.1:8123", token: "OLD" },
    {
      fetchImpl: fakeFetch,
      onUnauthorized: async () => {
        refreshes += 1;
        return "NEW";
      },
    },
  );
  const result = await client.getConfig();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.authorization, "Bearer OLD");
  assert.equal(calls[1]?.authorization, "Bearer NEW");
  assert.equal(refreshes, 1);
});