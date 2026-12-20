/**
 * 动态结构层回归（2026-12-19）：
 *  - 原文 → 结构化 schema 的守恒校验（链接不能丢、不能编、天不能少）；
 *  - schema → 自有版式渲染（按天/时段、每个景点一张图、住宿纯文本、无交通票务）。
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  collectPlanImageNames,
  collectSourceSpots,
  neutralizeTransportText,
  redistributeSlotsByTime,
  renderStructuredTravelPlan,
  stripTransportNoun,
  validateStructuredPlan,
} = await import("../src/skills/travel-planning/travel-ai-plan-structurer.js");

const XIAMEN_MD = [
  "## 兴义 → 厦门 4天3晚行程方案",
  "",
  "### 🗺️ 行程安排（4天3晚）",
  "",
  "**Day 1｜抵达 + 中山路老城**",
  "- 下午抵厦，入住中山路/轮渡一带",
  "- 傍晚逛 **[中山路步行街](https://router.feizhu.com/ws/a1)**（全天开放，步行 1–3 小时）",
  "",
  "**Day 2｜鼓浪屿一日**",
  "- 从 **[东渡邮轮码头](https://router.feizhu.com/ws/a2)** 乘 **[鼓浪屿游船](https://router.feizhu.com/ws/a3)** 上岛（07:40–17:10）",
  "- 岛上：**[日光岩](https://router.feizhu.com/ws/a4)**（8:00–17:30）→ **[菽庄花园](https://router.feizhu.com/ws/a5)**（17:00 停止入场）",
  "",
  "### 🏨 住宿推荐",
  "- **[厦门鹭江宾馆](https://router.feizhu.com/ws/h1)**",
  "  - **亮点**：1958 年老牌地标",
  "  - **权衡**：部分房无窗",
  "",
  "### 💡 实用提醒",
  "- 鼓浪屿船票、厦门大学入校均需**实名预约**",
  "- 以上行程与价格均为基于飞猪搜索结果的参考，请理性消费",
].join("\n");

const GOOD_PLAN = {
  title: "兴义 → 厦门 4天3晚行程方案",
  days: [
    {
      label: "Day 1｜抵达 + 中山路老城",
      slots: [
        {
          time: "下午",
          items: [{ text: "抵厦，入住中山路/轮渡一带" }],
        },
        {
          time: "傍晚",
          items: [
            {
              text: "逛中山路步行街（全天开放，步行 1–3 小时）",
              spots: [{ name: "中山路步行街", url: "https://router.feizhu.com/ws/a1" }],
            },
          ],
        },
      ],
    },
    {
      label: "Day 2｜鼓浪屿一日",
      slots: [
        {
          time: "上午",
          items: [
            {
              text: "从东渡邮轮码头乘鼓浪屿游船上岛（07:40–17:10）",
              spots: [
                { name: "东渡邮轮码头", url: "https://router.feizhu.com/ws/a2" },
                { name: "鼓浪屿游船", url: "https://router.feizhu.com/ws/a3" },
              ],
            },
            {
              text: "登日光岩（8:00–17:30），再去菽庄花园（17:00 停止入场）",
              spots: [
                { name: "日光岩", url: "https://router.feizhu.com/ws/a4" },
                { name: "菽庄花园", url: "https://router.feizhu.com/ws/a5" },
              ],
            },
          ],
        },
      ],
    },
  ],
  attractions: [],
  lodging: [{ name: "厦门鹭江宾馆", note: "位置正对鼓浪屿，部分房无窗" }],
  tips: ["鼓浪屿船票、厦门大学入校均需实名预约"],
};

test("结构化渲染：按天/时段输出，每个景点一张图，住宿纯文本，交通票务不出现", () => {
  const out = renderStructuredTravelPlan(GOOD_PLAN, {
    中山路步行街: "https://img/zs.jpg",
    日光岩: "https://img/rg.jpg",
    菽庄花园: "https://img/sz.jpg",
  });
  assert.ok(out.startsWith("## 兴义 → 厦门 4天3晚行程方案"));
  assert.ok(out.includes("### 行程安排"));
  assert.ok(out.includes("#### Day 1｜抵达 + 中山路老城"));
  assert.ok(out.includes("- **下午**：抵厦，入住中山路/轮渡一带"), "时段标签在");
  assert.ok(out.includes("- **傍晚**：逛[中山路步行街](https://router.feizhu.com/ws/a1)"), "景点名变可点链接");
  assert.ok(out.includes("![中山路步行街](https://img/zs.jpg)"), "每个景点配一张图");
  assert.ok(out.includes("![日光岩](https://img/rg.jpg)"));
  assert.ok(out.includes("![菽庄花园](https://img/sz.jpg)"));
  assert.ok(out.includes("### 住宿推荐"));
  assert.ok(out.includes("- 厦门鹭江宾馆：位置正对鼓浪屿，部分房无窗"));
  assert.ok(!out.includes("厦门鹭江宾馆]("), "住宿不带链接");
  assert.ok(out.includes("### 实用提醒"));
  assert.ok(!out.includes("请理性消费"), "免责声明过滤");
  assert.ok(!out.includes("GY7352") && !out.includes("机票"), "交通票务段不出现");
  // 观光船/码头不是「景点配图」目标，但作为行程链接保留
  assert.ok(!out.includes("![鼓浪屿游船]"), "游船不配景点图");
});

test("守恒校验：链接缺一个就拒绝（不让整段景点静默消失）", () => {
  const broken = JSON.parse(JSON.stringify(GOOD_PLAN));
  broken.days[1].slots[0].items[1].spots.pop();
  broken.days[1].slots[0].items[0].spots.pop(); // 同时丢掉游船链接
  const verdict = validateStructuredPlan(broken, XIAMEN_MD);
  assert.equal(verdict.ok, false);
  assert.ok((verdict.missingUrls ?? []).length >= 1, "要报出缺失链接");
});

test("守恒校验：输出原文没有的链接直接拒绝（不许编造）", () => {
  const broken = JSON.parse(JSON.stringify(GOOD_PLAN));
  broken.days[0].slots[1].items[0].spots.push({
    name: "编造景点",
    url: "https://router.feizhu.com/ws/fake",
  });
  const verdict = validateStructuredPlan(broken, XIAMEN_MD);
  assert.equal(verdict.ok, false);
  assert.ok((verdict.reason ?? "").includes("原文没有的链接"));
});

test("守恒校验：天数不能少（4 天压成 2 天要拒绝）", () => {
  const md = [
    "## 某行程",
    "### Day 1｜A",
    "- 上午：[甲](https://router.feizhu.com/ws/1)",
    "### Day 2｜B",
    "- 下午：[乙](https://router.feizhu.com/ws/2)",
    "### Day 3｜C",
    "- 上午：[丙](https://router.feizhu.com/ws/3)",
  ].join("\n");
  const plan = {
    days: [
      { label: "Day 1｜A", slots: [{ time: "上午", items: [{ text: "甲", spots: [{ name: "甲", url: "https://router.feizhu.com/ws/1" }] }] }] },
      { label: "Day 2｜B", slots: [{ time: "下午", items: [{ text: "乙", spots: [{ name: "乙", url: "https://router.feizhu.com/ws/2" }] }] }] },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  const verdict = validateStructuredPlan(plan, md);
  assert.equal(verdict.ok, false);
  assert.ok((verdict.reason ?? "").includes("天数缺失"));
});

test("交通票务中性化：航班号/时长/票价丢掉，只留抵达与返程", () => {
  assert.equal(
    neutralizeTransportText(
      "上海浦东乘 MU5613 08:45 起飞，11:50 抵达哈尔滨太平机场，飞行 185 分钟。",
    ),
    "11:50 抵达哈尔滨太平机场。",
  );
  assert.equal(
    neutralizeTransportText(
      "乘 MU5614 17:20 从哈尔滨太平机场起飞，20:30 抵达上海浦东，飞行 190 分钟。",
    ),
    // 不猜「返程」：抵达地是出发地时写「抵达上海浦东」同样是事实，
    // 猜返程会把出发日的首段（兴义 07:30 起飞）也写成「返程」。
    "20:30 抵达上海浦东。",
  );
  // 城际转场与同句里的行程内容都要留：只掉「乘高铁」
  assert.equal(
    neutralizeTransportText("乘高铁前往亚布力，入住 Club Med。"),
    "前往亚布力。入住 Club Med。",
  );
  // 景区交通（游船/码头）不是票务，保持原样
  assert.equal(
    neutralizeTransportText("从东渡邮轮码头乘鼓浪屿游船上岛（07:40–17:10）"),
    "从东渡邮轮码头乘鼓浪屿游船上岛（07:40–17:10）",
  );
  assert.equal(neutralizeTransportText("自由活动。"), "自由活动。");
  // 赶飞机返程：不留「前往高崎机场」
  assert.equal(neutralizeTransportText("前往高崎机场，返程。"), "返程。");
});

test("交通工具名词剥离：早班机抵达→抵达，晚班机返程→返程", () => {
  assert.equal(stripTransportNoun("早班机抵达哈尔滨，落地后前往市区。"), "抵达哈尔滨，落地后前往市区。");
  assert.equal(stripTransportNoun("或晚班机返程。"), "返程。");
  assert.equal(stripTransportNoun("乘高铁前往亚布力。"), "前往亚布力。");
  // 行程语言不受影响
  assert.equal(stripTransportNoun("落地后前往市区。"), "落地后前往市区。");
});

test("时段归一：全天与其它时段同现时降级为上午，并合并相邻同时段", () => {
  const plan = {
    days: [
      {
        label: "Day 2｜冰雪",
        slots: [
          { time: "全天", items: [{ text: "白天游览太阳岛雪博会。" }] },
          { time: "晚上", items: [{ text: "前往冰雪大世界。" }] },
        ],
      },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  redistributeSlotsByTime(plan);
  assert.deepEqual(
    plan.days[0]!.slots.map((s) => s.time),
    ["上午", "晚上"],
  );
  assert.equal(plan.days[0]!.slots[0]!.items[0]!.text, "游览太阳岛雪博会。");
  assert.ok(!plan.days[0]!.slots.some((s) => s.time === "全天"));
});

test("渲染补图：正文提到名字但没链接的景点，图也要出来", () => {
  const plan = {
    title: "哈尔滨 3 天",
    days: [
      {
        label: "Day 1｜市区",
        slots: [
          {
            time: "傍晚",
            items: [{ text: "前往圣索菲亚大教堂参观，晚上逛中央大街。" }],
          },
        ],
      },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  const out = renderStructuredTravelPlan(plan, {
    圣索菲亚大教堂: "https://img.sofia.jpg",
    中央大街: "https://img.zhongyang.jpg",
  });
  assert.ok(out.includes("![圣索菲亚大教堂](https://img.sofia.jpg)"), "无链接 POI 也要配图");
  assert.ok(out.includes("![中央大街](https://img.zhongyang.jpg)"));
  const hits = out.match(/!\[圣索菲亚大教堂\]/g) ?? [];
  assert.equal(hits.length, 1, "同一景点不重复配图");
});

test("渲染去重：不同别名命中同一张图时只出一次（环岛路 / 厦门环岛路）", () => {
  const url = "https://api.nextbot.top/travel/media/huanDao.jpg";
  const plan = {
    days: [
      {
        label: "Day 3｜环岛路",
        slots: [
          {
            time: "傍晚",
            items: [
              {
                text: "在厦门环岛路骑行。",
                spots: [{ name: "厦门环岛路", url: "https://router.feizhu.com/ws/h1" }],
              },
              {
                text: "随后环岛路看日落。",
                spots: [{ name: "环岛路", url: "https://router.feizhu.com/ws/h2" }],
              },
            ],
          },
        ],
      },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  const out = renderStructuredTravelPlan(plan, { 厦门环岛路: url, 环岛路: url });
  const hits = out.match(/!\[[^\]]*\]\(https:\/\/api\.nextbot\.top\/travel\/media\/huanDao\.jpg\)/g) ?? [];
  assert.equal(hits.length, 1, "同一张图不能因为名字不同排两遍");
});

test("条目收尾补句号：悬空半句不会以没有标点结束", () => {
  const plan = {
    days: [
      {
        label: "Day 4｜返程",
        slots: [{ time: "下午", items: [{ text: "若选晚班机（17:15）" }] }],
      },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  const out = renderStructuredTravelPlan(plan, {});
  assert.ok(out.includes("- **下午**：若选晚班机（17:15）。"), `实得：${out}`);
});

test("配图目标提取：住宿/航班号/码头排除，景点链接全收（不再一天只取一个）", () => {
  const md = [
    "## 厦门",
    "**Day 1｜抵达**",
    "- 下午：[中山路步行街](https://router.feizhu.com/ws/a1)、[鹭江夜游](https://router.feizhu.com/ws/a6)",
    "**Day 2｜鼓浪屿**",
    "- 上午：从[东渡邮轮码头](https://router.feizhu.com/ws/a2) 乘[鼓浪屿游船](https://router.feizhu.com/ws/a3) 上岛，登[日光岩](https://router.feizhu.com/ws/a4)",
    "### 交通",
    "- [GY7352](https://www.fliggy.com/)",
    "### 住宿推荐",
    "- [厦门鹭江宾馆](https://router.feizhu.com/ws/h1)",
  ].join("\n");
  const names = collectPlanImageNames(md);
  assert.deepEqual(names, ["中山路步行街", "鹭江夜游", "日光岩"]);
  assert.equal(collectSourceSpots(md).length, 3, "住宿/交通/码头/游船不进 POI 集合");
});

test("生产实测三处修复：行首脏字符、中间日误标返程、路标景点不配图", () => {
  const plan = {
    days: [
      {
        label: "Day 1｜抵达",
        slots: [
          {
            time: "晚上",
            items: [
              {
                text: "夜游沙坡尾：老渔港避风坞，距厦门大学地铁站仅 0.1 公里。",
                spots: [
                  { name: "沙坡尾", url: "https://r.feizhu.com/s" },
                  { name: "厦门大学", url: "https://r.feizhu.com/u" },
                ],
              },
            ],
          },
        ],
      },
      {
        label: "Day 2｜鼓浪屿",
        slots: [{ time: "下午", items: [{ text: "/返程，回酒店取行李。" }] }],
      },
      {
        label: "Day 3｜厦大",
        slots: [
          {
            time: "上午",
            items: [
              {
                text: "游厦门大学，需实名预约。",
                spots: [{ name: "厦门大学", url: "https://r.feizhu.com/u" }],
              },
            ],
          },
        ],
      },
    ],
    attractions: [],
    lodging: [],
    tips: [],
  };
  redistributeSlotsByTime(plan);
  const out = renderStructuredTravelPlan(plan, {
    沙坡尾: "https://api.nextbot.top/img/s.webp",
    厦门大学: "https://api.nextbot.top/img/u.webp",
  });

  assert.ok(!out.includes("/返程"), "行首「/」必须剥掉");
  const day2 = out.split("#### Day 3")[0] ?? "";
  assert.ok(!day2.includes("返程"), "中间日不能出现「返程」（会误导成回出发地）");
  assert.ok(day2.includes("回酒店取行李"), "同句里的真实内容要保留");

  const day1 = out.split("#### Day 2")[0] ?? "";
  assert.ok(day1.includes("![沙坡尾]"), "真去玩的景点要配图");
  assert.ok(!day1.includes("![厦门大学]"), "只当路标的景点不该配图");
  const hits = out.match(/!\[厦门大学\]/g) ?? [];
  assert.equal(hits.length, 1, "厦大图应落在真正游览的那天，且只出现一次");
});

test("出发日的起飞不能写成「返程」，返回酒店也不算返程", () => {
  // 线上实测：兴义机场 07:30 起飞去广州，Day1 上午被写成「07:30 返程」
  assert.equal(
    neutralizeTransportText("07:30 从兴义机场起飞，前往广州。"),
    "07:30 出发。前往广州。",
  );
  assert.equal(neutralizeTransportText("08:15 兴义机场起飞。"), "08:15 出发。");
  // 「返回酒店」是行程动作，不是回出发地
  assert.equal(neutralizeTransportText("返回酒店取行李。"), "返回酒店取行李。");
  // 真正的返程仍写返程
  assert.equal(neutralizeTransportText("17:20 从哈尔滨太平机场起飞。"), "17:20 出发。");
});

test("提示性短语不进配图目标（说明/备注/贴士不是景点）", () => {
  const md = [
    "- **说明**：门票以现场为准",
    "- **备注**：旺季需预约",
    "- **鼓浪屿**：万国建筑",
  ].join("\n");
  assert.deepEqual(collectPlanImageNames(md), ["鼓浪屿"]);
});

test("守恒集合：城际路线/票务链接不是景点，不逼模型塞回行程", () => {
  const md = [
    "**[鼓浪屿](https://router.feizhu.com/ws/g1)**",
    "**[上海飞三亚](https://router.feizhu.com/ws/f1)**",
    "**[鼓浪屿船票](https://router.feizhu.com/ws/t1)**",
    "**[厦门到鼓浪屿轮渡](https://router.feizhu.com/ws/t2)**",
  ].join("\n");
  const names = collectSourceSpots(md).map((s) => s.name);
  assert.ok(names.includes("鼓浪屿"), "真景点要保留");
  assert.ok(!names.includes("上海飞三亚"), "城际路线名不算景点");
  assert.ok(!names.includes("鼓浪屿船票"), "票务商品不算景点");
  assert.ok(!names.includes("厦门到鼓浪屿轮渡"), "轮渡路线不算景点");
});

test("候选型原文（没有按天日程）也能通过校验并渲染", () => {
  const md = [
    "### 景点",
    "**[西岛](https://fliggy.example/x)**",
    "### 住宿",
    "**[亚龙湾海景酒店](https://fliggy.example/h)**",
  ].join("\n");
  const plan = {
    title: "三亚精选",
    days: [],
    attractions: [{ name: "西岛", url: "https://fliggy.example/x", summary: "渔村更安静" }],
    lodging: [{ name: "亚龙湾海景酒店", note: "出门即海滩" }],
    tips: [],
  };
  const verdict = validateStructuredPlan(plan, md);
  assert.equal(verdict.ok, true, verdict.reason);
  const out = renderStructuredTravelPlan(plan);
  assert.ok(out.includes("### 必玩景点"), "没有日程也要有景点段");
  assert.ok(out.includes("[西岛]("), "景点链接保留");
  assert.ok(out.includes("### 住宿推荐"), "住宿段保留");
});
