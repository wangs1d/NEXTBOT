// Task 15 生活节律测试：
//  1. detectSevereWeatherAlerts：暴雨/雷暴/冻雨/大雪/高温/寒潮/大风 确定性检测
//  2. EveningDigestService：明日速览主动推送面（2026-12-02 完整恢复：明日日程
//     + 天气 + DDL L2 + 重要日子 + 一两句闲聊）+ 问答数据面（同一份取数）
//     + 没内容不发（skipped）
import assert from "node:assert/strict";
import { test } from "node:test";

import { detectSevereWeatherAlerts } from "../src/services/weather-service.js";
import {
  EveningDigestService,
  hasEveningDigestContent,
} from "../src/services/evening-digest-service.js";
import { renderTomorrowPreviewFacts } from "../src/render/scenes/tomorrow-preview.scene.js";

const SESSION = "actor-evening-digest-test";

/** 与 EveningDigestService.localDateKey 同口径的本地日历日键 */
const dayKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// ── 1. 恶劣天气预警检测 ──────────────────────────────

test("预警检测：暴雨/雷暴/冻雨/大雪按天气码与文本兜底", () => {
  // 强降雨（大雨 WMO 65 / 强阵雨 82 / 文本"暴雨"）
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 65, weatherText: "大雨" }), ["强降雨"]);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 0, weatherText: "暴雨橙色预警" }), ["强降雨"]);
  // 雷暴
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 95, weatherText: "雷暴" }), ["雷暴"]);
  // 冻雨
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 66, weatherText: "冻雨" }), ["冻雨"]);
  // 大雪
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 75, weatherText: "大雪" }), ["大雪"]);
  // 无预警
  assert.deepEqual(detectSevereWeatherAlerts({ weatherCode: 1, weatherText: "大部晴朗", maxC: 26 }), []);
});

test("预警检测：高温/寒潮/大风按阈值", () => {
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", maxC: 36 }), ["高温"]);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", maxC: 34 }), []);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", minC: -10 }), ["寒潮"]);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", minC: -5 }), []);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", windKmh: 45 }), ["大风"]);
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", windKmh: 30 }), []);
  // 复合预警（高温 + 大风）
  assert.deepEqual(detectSevereWeatherAlerts({ weatherText: "晴", maxC: 37, windKmh: 50 }), ["高温", "大风"]);
});

// ── 2. EveningDigestService：一次取数、两个出口 ─────────────────────

/** 明天（真实明天，9:30「项目周会」）+ 一条后天的事（不该出现在明日数据里） */
function scheduleMock() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowIso = new Date(
    tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate(), 9, 30,
  ).toISOString();
  return {
    listTasksBySession: (sessionId: string) => {
      assert.equal(sessionId, SESSION);
      return [
        { taskId: "task-1", title: "项目周会", nextRunAt: tomorrowIso, runAt: tomorrowIso, reminderMessage: "" },
        // 后天的任务（不进明日数据）
        {
          taskId: "task-2",
          title: "后天的事",
          nextRunAt: new Date(tomorrow.getTime() + 86_400_000).toISOString(),
          runAt: "",
        },
      ];
    },
  };
}

/** 明日天气报文：雷暴 17~23℃、雨集中下午 14–18 点（daily 按被预告那天取数） */
function weatherMock() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  return {
    getBrief: async () => ({
      source: "open-meteo" as const,
      latitude: 39.9,
      longitude: 116.4,
      timezone: "Asia/Shanghai",
      locationLabel: "北京市",
      currentTempC: 20,
      apparentTempC: 19,
      humidityPct: 60,
      windKmh: 10,
      precipitationMm: 0,
      weatherCode: 65,
      weatherText: "大雨",
      todayMinC: 18,
      todayMaxC: 24,
      peakRainPct: 90,
      clothingAdvice: "",
      hourlyForecast: [],
      daily: [
        { date: dayKey(new Date()), weatherCode: 65, weatherText: "大雨", minC: 18, maxC: 24, rainPct: 90 },
        { date: dayKey(tomorrow), weatherCode: 95, weatherText: "雷暴", minC: 17, maxC: 23, rainPct: 85 },
      ],
      tomorrow: {
        weatherCode: 95,
        weatherText: "雷暴",
        minC: 17,
        maxC: 23,
        rainPct: 85,
        rainWindow: { period: "下午", startHour: 14, endHour: 18, peakPct: 85, label: "下午 14–18 点", alreadyPassed: false },
      },
    }),
  };
}

const prefsMock = {
  get: (sessionId: string) => {
    assert.equal(sessionId, SESSION);
    return { sessionId, latitude: 39.9, longitude: 116.4, timezone: "Asia/Shanghai", label: "北京市" };
  },
};

/** 行程 + 天气齐备的服务：两个出口都拿得到（默认无 LLM → 走确定性兜底文案） */
const makeFullService = (
  deps: ConstructorParameters<typeof EveningDigestService>[0] = {},
) =>
  new EveningDigestService({
    scheduleTaskService: scheduleMock() as never,
    weatherService: weatherMock() as never,
    weatherPrefsService: prefsMock as never,
    ...deps,
  });

test("明日速览推送面：完整恢复——日程/天气/DDL/重要日子同卡（2026-12-02）", async () => {
  // 明天（1 天后）的生日：7 天窗口内、daysUntil=1 → 卡与文案都带
  const soon = new Date();
  soon.setDate(soon.getDate() + 3);
  const soonMMDD = `${String(soon.getMonth() + 1).padStart(2, "0")}-${String(soon.getDate()).padStart(2, "0")}`;
  const svc = makeFullService({
    ddlRadar: {
      forEvening: () => ({
        tomorrow: [
          {
            id: "commitment:hw",
            title: "交数据结构作业",
            source: "commitment",
            tier: "tomorrow",
            dayDiff: 1,
            hoursLeft: 20,
            overdue: false,
            dueAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
          },
        ],
        overdue: [],
      }),
    },
    importantDaysStore: {
      getSnapshot: () => ({
        revision: 1,
        entries: {
          important_dates: [{ id: "d1", name: "妈妈", date: soonMMDD, type: "birthday" }],
        },
      }),
    } as never,
  });

  const digest = await svc.generateDigest(SESSION);

  // 天气块照旧
  assert.equal(digest.tomorrowWeather?.text, "雷暴");
  assert.deepEqual(digest.tomorrowWeather?.alerts, ["雷暴"]);
  assert.equal(digest.tomorrowWeather?.rainWindowLabel, "下午 14–18 点");

  // 完整恢复的四块都在卡上：行程 / 截止 / 重要日子 / 天气
  assert.equal(digest.tomorrowSchedule[0]?.title, "项目周会");
  assert.equal(digest.deadlineReminders?.[0]?.title, "交数据结构作业");
  assert.equal(digest.importantDays?.[0]?.name, "妈妈");
  assert.equal(hasEveningDigestContent(digest), true);

  // 兜底文案：DDL 最要紧排最前，然后日程，再天气；3 天后的生日不进文案
  assert.match(digest.narrationText, /要交的《交数据结构作业》/);
  assert.match(digest.narrationText, /明天 09:30 项目周会/);
  assert.match(digest.narrationText, /雷暴/);
  assert.match(digest.narrationText, /伞/);
  assert.doesNotMatch(digest.narrationText, /妈妈/);

  // 同一份数据的问答面四块也都在（一次取数、两个出口）
  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal(facts.tomorrowSchedule[0]?.title, "项目周会");
  assert.equal(facts.deadlineReminders?.[0]?.title, "交数据结构作业");
  assert.equal(facts.importantDays?.[0]?.name, "妈妈");
  assert.equal(facts.tomorrowWeather?.text, "雷暴");
});

test("两个出口共享同一份取数：推送面喂场景块同样列全行程", async () => {
  const svc = makeFullService();

  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal(facts.tomorrowSchedule.length, 1);
  assert.equal(facts.tomorrowSchedule[0]!.title, "项目周会");
  assert.equal(facts.tomorrowWeather?.text, "雷暴");

  // 问答面喂给 tomorrow_preview 场景：事实块里行程行还在（模型据此答全）
  const factsBlock = renderTomorrowPreviewFacts(facts);
  assert.match(factsBlock, /行程：/);
  assert.match(factsBlock, /- 09:30 项目周会/);
  assert.match(factsBlock, /天气：雷暴 17–23℃|天气：雷暴 17~23℃/);

  // 推送面同一份取数：场景块照样列全（问答与推送形状一致）
  const digest = await svc.generateDigest(SESSION);
  const pushBlock = renderTomorrowPreviewFacts(digest);
  assert.match(pushBlock, /行程：/);
  assert.match(pushBlock, /项目周会/);
  assert.match(pushBlock, /雷暴/);
});

test("闲聊素材：取用口给的话进文案，最多两句、空行不凑数", async () => {
  const svc = makeFullService({
    previewMaterialProvider: () => ({
      lines: ["今天那篇你下午存的文章还没看", "这周都一两点才睡，有点晚", "", "第三条不会要"],
    }),
  });
  const digest = await svc.generateDigest(SESSION);
  assert.deepEqual(digest.chatLines, [
    "今天那篇你下午存的文章还没看",
    "这周都一两点才睡，有点晚",
  ]);
  assert.match(digest.narrationText, /雷暴/);
  assert.match(digest.narrationText, /你下午存的文章/);
  assert.doesNotMatch(digest.narrationText, /第三条/);
});

test("没内容不发兜底话术：所有源都拿不到 → 文案空串（调度器据此 skipped）", async () => {
  const svc = new EveningDigestService({});
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.tomorrowWeather, null);
  assert.equal(digest.tomorrowSchedule.length, 0);
  assert.equal(digest.narrationText, "");
  assert.doesNotMatch(digest.narrationText, /明天没安排|早点睡|晚安/);
  assert.equal(hasEveningDigestContent(digest), false);
});

test("只有行程也有内容：兜底文案点出明日安排（不再要求天气在场）", async () => {
  const svc = new EveningDigestService({
    scheduleTaskService: scheduleMock() as never,
  });
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.tomorrowWeather, null);
  assert.match(digest.narrationText, /明天 09:30 项目周会/);
  assert.equal(hasEveningDigestContent(digest), true);

  // 问答面同一次取数照样有行程
  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal(facts.tomorrowSchedule.length, 1);
});

test("天气拿不到但有闲聊素材 → 照发，正文就是那一句", async () => {
  const svc = new EveningDigestService({
    previewMaterialProvider: () => ({ lines: ["这周都一两点才睡，试着提前半小时"] }),
  });
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.tomorrowWeather, null);
  assert.match(digest.narrationText, /一两点才睡/);
  assert.equal(hasEveningDigestContent(digest), true);
});

test("作息周报只搭周日那一格（非周日给了也不上卡）", async () => {
  // previewDate = 下周一 → 虚拟"今天"是周日；再取下周三 = 虚拟"今天"周一
  const t = new Date();
  const nextMonday = new Date(
    t.getFullYear(), t.getMonth(), t.getDate() + ((8 - t.getDay()) % 7 || 7),
  );
  const nextWednesday = new Date(
    t.getFullYear(), t.getMonth(), t.getDate() + ((9 - t.getDay()) % 7 || 7),
  );
  const material = { weeklyRhythmReport: ["工作日平均 1:20 睡", 1, ""] };
  const make = (previewDate: Date) =>
    new EveningDigestService({
      previewMaterialProvider: () => material,
    } as never);

  const sunday = await make(nextMonday).generateDigest(SESSION, {
    previewDate: dayKey(nextMonday),
  });
  assert.deepEqual(sunday.rhythmReport, ["工作日平均 1:20 睡", "1"]);
  assert.match(sunday.narrationText, /工作日平均 1:20 睡/);

  const monday = await make(nextWednesday).generateDigest(SESSION, {
    previewDate: dayKey(nextWednesday),
  });
  assert.equal(monday.rhythmReport, undefined);
  assert.equal(hasEveningDigestContent(monday), false, "非周日 + 无天气 → 不发");
});

test("晚间 digest：天气取数失败（抛错）也只丢天气块，行程照常上卡", async () => {
  const svc = new EveningDigestService({
    scheduleTaskService: scheduleMock() as never,
    weatherService: {
      getBrief: async () => {
        throw new Error("open-meteo down");
      },
    } as never,
    weatherPrefsService: prefsMock as never,
  });
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.tomorrowWeather, null);
  assert.match(digest.narrationText, /项目周会/, "天气挂了日程兜底文案照说");
  assert.equal(hasEveningDigestContent(digest), true);
  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal(facts.tomorrowSchedule.length, 1, "天气挂了不影响行程取数");
});

test("晚间 digest：文案主路交 agent —— system 走 soul、数据段带全四块", async () => {
  let capturedSystem: string | undefined;
  let capturedPrompt = "";
  const svc = new EveningDigestService({
    scheduleTaskService: scheduleMock() as never,
    weatherService: weatherMock() as never,
    weatherPrefsService: prefsMock as never,
    previewMaterialProvider: () => ({ lines: ["今天下午聊的那件事"] }),
    soulProvider: () => "【人格·静态】\n你是用户的私人管家兼搭档，叫测试员。",
    ddlRadar: {
      forEvening: () => ({
        tomorrow: [
          {
            id: "commitment:hw",
            title: "交数据结构作业",
            source: "commitment",
            tier: "tomorrow",
            dayDiff: 1,
            hoursLeft: 20,
            overdue: false,
            dueAt: new Date(Date.now() + 20 * 3_600_000).toISOString(),
          },
        ],
        overdue: [],
      }),
    },
    llmComplete: async (prompt, opts) => {
      capturedPrompt = prompt;
      capturedSystem = opts?.systemPrompt;
      return "明天雷暴，雨大概集中在下午两点到六点，伞放包里。今天下午聊的那件事我记着。";
    },
  });
  const digest = await svc.generateDigest(SESSION);

  // 数据段：安排（含时刻）+ 截止 + 天气 + 素材都在 prompt 里
  const dataSection = capturedPrompt.split("写法：")[0] ?? "";
  assert.match(dataSection, /明天（\d+月\d+日 周.）的安排：/);
  assert.match(dataSection, /09:30 项目周会/);
  assert.match(dataSection, /要交的东西/);
  assert.match(dataSection, /《交数据结构作业》/);
  assert.match(dataSection, /明天的天气：雷暴 17~23℃/);
  assert.match(dataSection, /雨集中在下午 14–18 点/);
  assert.match(dataSection, /今天下午聊的那件事/);
  // 贫嘴禁令沿用（口吻纪律仍在写法段，人格走 system 单点）
  assert.match(capturedPrompt, /贫嘴/);
  assert.match(capturedSystem ?? "", /人格·静态/);
  assert.equal(
    digest.narrationText,
    "明天雷暴，雨大概集中在下午两点到六点，伞放包里。今天下午聊的那件事我记着。",
  );

  // 包裹引号/围栏被净化剥掉
  const messySvc = new EveningDigestService({
    weatherService: weatherMock() as never,
    weatherPrefsService: prefsMock as never,
    llmComplete: async () => "```「明天雷暴，伞放包里。」```",
  });
  assert.equal((await messySvc.generateDigest(SESSION)).narrationText, "明天雷暴，伞放包里。");

  // LLM 抛错 → 确定性兜底顶上（日程 + 天气都说）
  const failSvc = makeFullService({
    llmComplete: async () => {
      throw new Error("llm down");
    },
  });
  const failDigest = await failSvc.generateDigest(SESSION);
  assert.match(failDigest.narrationText, /项目周会/);
  assert.match(failDigest.narrationText, /雷暴/);
  assert.doesNotMatch(failDigest.narrationText, /晚上好|晚安/);
});

test("skipNarration：问答/补推路径只要数据，不白花一次 LLM", async () => {
  let llmCalls = 0;
  const svc = makeFullService({
    llmComplete: async () => {
      llmCalls += 1;
      return "不该被调用";
    },
  });
  const digest = await svc.generateDigest(SESSION, { skipNarration: true });
  assert.equal(llmCalls, 0);
  assert.equal(digest.narrationText, "");
  // 数据块照算（天气在，只是文案留给调用方另说）
  assert.equal(digest.tomorrowWeather?.text, "雷暴");
});

test("晚间 digest：无天气位置偏好时按定位兜底取明日天气", async () => {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const weatherService = {
    getBrief: async (latitude: number) => {
      calledWith.push(latitude);
      return {
        source: "open-meteo" as const,
        latitude,
        longitude: 104.89,
        timezone: "Asia/Shanghai",
        locationLabel: "兴义市",
        currentTempC: 18,
        apparentTempC: 18,
        humidityPct: 70,
        windKmh: 8,
        precipitationMm: 0,
        weatherCode: 3,
        weatherText: "阴",
        todayMinC: 16,
        todayMaxC: 22,
        peakRainPct: 20,
        clothingAdvice: "",
        hourlyForecast: [],
        daily: [
          { date: dayKey(new Date()), weatherCode: 3, weatherText: "阴", minC: 16, maxC: 22, rainPct: 20 },
          { date: dayKey(tomorrow), weatherCode: 61, weatherText: "小雨", minC: 15, maxC: 19, rainPct: 80 },
        ],
        tomorrow: { weatherCode: 61, weatherText: "小雨", minC: 15, maxC: 19, rainPct: 80 },
      };
    },
  };
  const calledWith: number[] = [];
  const providerCalls: string[] = [];

  // 位置偏好空表（PUT /weather/prefs 客户端从不写）→ 兜底取最新定位
  const fallbackSvc = new EveningDigestService({
    weatherService: weatherService as never,
    weatherPrefsService: { get: () => undefined } as never,
    locationProvider: async (sessionId) => {
      providerCalls.push(sessionId);
      return { latitude: 25.09, longitude: 104.89, timezone: "Asia/Shanghai", label: "兴义市" };
    },
  });
  const fallbackDigest = await fallbackSvc.generateDigest(SESSION);
  assert.deepEqual(providerCalls, [SESSION]);
  assert.deepEqual(calledWith, [25.09]);
  assert.equal(fallbackDigest.tomorrowWeather?.text, "小雨");
  assert.equal(fallbackDigest.narrationText, "明天小雨，15~19℃。出门记得带伞。");

  // 显式位置偏好优先：有 prefs 时不打兜底口
  const prefsSvc = new EveningDigestService({
    weatherService: weatherService as never,
    weatherPrefsService: {
      get: () => ({
        sessionId: SESSION,
        latitude: 39.9,
        longitude: 116.4,
        timezone: "Asia/Shanghai",
      }),
    } as never,
    locationProvider: async () => {
      throw new Error("有显式位置偏好时不该走兜底");
    },
  });
  const prefsDigest = await prefsSvc.generateDigest(SESSION);
  assert.equal(prefsDigest.tomorrowWeather?.text, "小雨");
  assert.equal(calledWith[calledWith.length - 1], 39.9);

  // 兜底也拿不到定位 → 天气块整块省略（不许编），无素材时整格不发
  const noneSvc = new EveningDigestService({
    weatherService: weatherService as never,
    locationProvider: async () => null,
  });
  const noneDigest = await noneSvc.generateDigest(SESSION);
  assert.equal(noneDigest.tomorrowWeather, null);
  assert.equal(hasEveningDigestContent(noneDigest), false);
});
