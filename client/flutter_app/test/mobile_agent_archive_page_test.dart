// 手机端记忆中心（MobileAgentArchivePage）第四阶段单测：
// 画像默认记下（无待确认板块）+ 敏感折叠 / 位置只显示地名 / 人设核心只读与相处设置 / 记忆语义纠错入口 / revision 缓存过期判定。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
import "package:nextbot/mobile_ui/mobile_memory_import_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

const MemoryCenterData _profileData = MemoryCenterData(
  revision: "rev-1",
  confirmed: <MemoryCenterItem>[
    MemoryCenterItem(
      id: "fact:1",
      claimId: "fact-1",
      type: "fact",
      text: "居住地：杭州",
      sourceType: "user_text",
      sourceLabel: "对话里你说的",
      evidenceCount: 3,
      confidence: 0.95,
      pinned: true,
      category: "居住与位置",
      slot: "profile",
    ),
    MemoryCenterItem(
      id: "line:2",
      claimId: "line-2",
      type: "line",
      text: "对青霉素过敏",
      sectionTitle: "备注",
      sourceType: "user_text",
      sourceLabel: "对话里你说的",
      sensitivity: "restricted",
      category: "备注与边界",
      slot: "profile",
    ),
    MemoryCenterItem(
      id: "line:3",
      claimId: "line-3",
      type: "line",
      text: "喜欢喝乌龙茶",
      sourceLabel: "对话里你说的",
      isNew: true,
      category: "兴趣与习惯",
      slot: "profile",
    ),
  ],
  history: <MemoryCenterHistory>[
    MemoryCenterHistory(
      id: "h-1",
      type: "understanding",
      label: "理解已更新",
      text: "喜欢喝咖啡",
      successor: "喜欢喝乌龙茶",
    ),
  ],
  observations: <MapEntry<String, String>>[
    MapEntry<String, String>("当前位置：杭州市西湖区", "跟着设备自动更新，不写进画像"),
  ],
);

const MemoryCenterData _memoryData = MemoryCenterData(
  revision: "rev-2",
  episodic: <MemoryCenterMemory>[
    MemoryCenterMemory(id: "ep-1", text: "昨天去爬了宝石山", sourceLabel: "对话事件", meta: "2026-12-18T10:00:00Z"),
  ],
  commitments: <MemoryCenterMemory>[
    MemoryCenterMemory(id: "fu-1", text: "下周三面试", sourceLabel: "承诺跟进", status: "待跟进"),
  ],
  milestones: <MemoryCenterMilestone>[
    MemoryCenterMilestone(id: "first_meet", label: "第一次见面", date: "2026-10-02T04:00:00.000Z", quote: "在吗"),
    MemoryCenterMilestone(id: "first_laugh", label: "第一次逗笑他", date: "2026-10-14T06:00:00.000Z", quote: "别贫了"),
    MemoryCenterMilestone(id: "first_praise", label: "第一次被夸", date: "2026-10-20T06:00:00.000Z", quote: "不错不错"),
  ],
  longTerm: <MemoryCenterMemory>[
    MemoryCenterMemory(id: "mem-1", text: "用户养的猫叫年糕", sourceLabel: "对话里记下的"),
  ],
);

const MemoryCenterData _personaData = MemoryCenterData(
  revision: "rev-3",
  soulDoc: true,
  core: <MemoryCenterCoreSection>[
    MemoryCenterCoreSection(section: "本我", lines: <String>["我是 king。"]),
    MemoryCenterCoreSection(section: "说话", lines: <String>["像打字，不像写文章。"]),
    MemoryCenterCoreSection(section: "样子", lines: <String>[
      "对方：明天要不要带伞",
      "我：下午有雨，带",
    ]),
  ],
  settings: <MapEntry<String, String>>[
    MapEntry<String, String>("默契度", "能接住他的梗，也敢顺口损他两句"),
  ],
);

const MemoryDocData _memoryDoc = MemoryDocData(
  text: "## 我们的约定\n- 每周日晚上，帮他把下周安排过一遍。\n\n"
      "## 一起走过的\n- 12.20 一起挑了两张壁纸。\n\n"
      "## 我记得的第一次\n- 10.02 · 第一次见面\n- 10.14 · 第一次逗笑他",
  revision: 3,
  updatedAt: "2026-12-22T10:00:00.000Z",
  itemCount: 4,
  sourceCount: 5,
);

Future<void> _pump(WidgetTester tester, AgentArchiveKind kind, MemoryCenterData data,
    {MemoryDocData? doc}) async {
  // 页面分区较多：放大测试视口让全部区块一次性布局（避免懒加载列表只构建首屏）。
  tester.view.physicalSize = const Size(1000, 3200);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    theme: MobileTheme.light,
    home: MobileAgentArchivePage(
      kind: kind,
      agentName: "阿岩",
      previewData: data,
      previewMemoryDoc: doc,
    ),
  ));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets("画像页展示我了解他的/历史，不再单列最近新学到，也不再有望他确认，敏感项默认折叠", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);

    expect(find.text("我了解他的"), findsOneWidget);
    expect(find.text("最近新学到"), findsNothing);
    expect(find.text("等他确认"), findsNothing);
    expect(find.text("历史与已遗忘"), findsOneWidget);
    // 画像能力默认开启：没有自动学习开关，也没有数据管理（导出/清空）入口
    expect(find.text("自动学习"), findsNothing);
    expect(find.text("数据管理"), findsNothing);

    // 已确认条目进档案格；敏感内容折叠成占位，不直接露出原文
    expect(find.textContaining("居住地：杭州"), findsOneWidget);
    expect(find.textContaining("对青霉素过敏"), findsNothing);
    expect(find.text("••••••（敏感内容，点按查看）"), findsOneWidget);

    // 近 7 天新学到的条目也直接按语义进档案格（兴趣与习惯），不再另起「最近新学到」区块
    expect(find.text("喜欢喝乌龙茶"), findsOneWidget);
    expect(find.text("兴趣与习惯"), findsOneWidget);
    expect(find.textContaining("我老婆是刘浩存"), findsNothing);
    expect(find.textContaining("待确认"), findsNothing);
  });

  testWidgets("画像页：旧服务端下发的 slot=sprout 兼容回落档案格，不丢条目", (WidgetTester tester) async {
    const MemoryCenterData legacy = MemoryCenterData(
      revision: "rev-legacy-sprout",
      confirmed: <MemoryCenterItem>[
        MemoryCenterItem(
          id: "line:legacy",
          claimId: "line-legacy",
          type: "line",
          text: "喜欢喝乌龙茶",
          sourceLabel: "对话里你说的",
          isNew: true,
          category: "兴趣与习惯",
          slot: "sprout",
        ),
      ],
    );
    await _pump(tester, AgentArchiveKind.profile, legacy);
    expect(find.text("最近新学到"), findsNothing);
    expect(find.text("喜欢喝乌龙茶"), findsOneWidget);
  });

  testWidgets("画像页：当前位置只显示真实地名，经纬度坐标串整行不显示", (WidgetTester tester) async {
    const MemoryCenterData data = MemoryCenterData(
      revision: "rev-loc-1",
      observations: <MapEntry<String, String>>[
        MapEntry<String, String>(
            "当前位置：25.087623, 104.901234", "跟着设备自动更新，不写进画像"),
      ],
    );
    await _pump(tester, AgentArchiveKind.profile, data);
    expect(find.textContaining("25.087623"), findsNothing);
    expect(find.text("此刻"), findsNothing);
  });

  testWidgets("画像页：此刻的地名与备注上下排，不再横向挤压", (WidgetTester tester) async {
    const MemoryCenterData data = MemoryCenterData(
      revision: "rev-loc-2",
      observations: <MapEntry<String, String>>[
        MapEntry<String, String>(
            "当前位置：杭州市西湖区", "跟着设备自动更新，不写进画像"),
      ],
    );
    await _pump(tester, AgentArchiveKind.profile, data);
    expect(find.text("杭州市西湖区"), findsOneWidget);
    expect(find.textContaining("当前位置："), findsNothing);
    final Rect place = tester.getRect(find.text("杭州市西湖区"));
    final Rect note = tester.getRect(find.text("跟着设备自动更新，不写进画像"));
    expect(note.top, greaterThanOrEqualTo(place.bottom),
        reason: "备注在地名下方，不侵占地名横向空间");
  });

  testWidgets("敏感项点开格子后再点按展开原文", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);
    await tester.tap(find.text("备注与边界"));
    await tester.pumpAndSettle();
    expect(find.text("对青霉素过敏"), findsNothing);
    final Finder inSheet = find.descendant(
      of: find.byType(BottomSheet),
      matching: find.text("••••••（敏感内容，点按查看）"),
    );
    await tester.tap(inSheet.first);
    await tester.pumpAndSettle();
    expect(find.text("对青霉素过敏"), findsOneWidget);
  });

  testWidgets("人设页：SOUL 文档（本我 / 说话 / 处事，样子 few-shot 不展示）", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.soul, _personaData);

    expect(find.text("SOUL"), findsOneWidget);
    expect(find.text("本我"), findsOneWidget);
    expect(find.text("我是 king。"), findsOneWidget);
    expect(find.text("说话"), findsOneWidget);
    expect(find.text("样子"), findsNothing);
    expect(find.text("处事"), findsOneWidget);
    expect(find.text("像打字，不像写文章。"), findsOneWidget);
    // 样子是只给系统提示词的 few-shot，前端不渲染
    expect(find.textContaining("明天要不要带伞", findRichText: true), findsNothing);
    expect(find.textContaining("下午有雨，带", findRichText: true), findsNothing);
    // 处事条目（默契度）
    expect(find.text("默契度"), findsOneWidget);
    expect(find.text("能接住他的梗，也敢顺口损他两句"), findsOneWidget);
  });

  testWidgets("记忆页 v7：Muse 式记忆卡 + 朴素清单，不出现筛选器 / 徽标 / Markdown 符号", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.memory, _memoryData, doc: _memoryDoc);

    // 顶栏：最左返回 + 记忆 + 铅笔 + ⋯；页面里另有卡片标题「记忆」
    expect(find.byTooltip("返回"), findsOneWidget);
    expect(find.text("记忆"), findsNWidgets(2));
    expect(find.text("MEMORY"), findsOneWidget);
    expect(find.byTooltip("编辑记忆"), findsOneWidget);
    expect(find.byTooltip("更多"), findsOneWidget);
    // 清单：一句 + 日期，不再是 ## / - 文档
    expect(find.text("每周日晚上，帮他把下周安排过一遍。"), findsOneWidget);
    expect(find.text("一起挑了两张壁纸。"), findsOneWidget);
    expect(find.text("第一次见面"), findsOneWidget);
    expect(find.text("10·02"), findsOneWidget);
    expect(find.text("我们的约定"), findsNothing);
    expect(find.text("一起走过的"), findsNothing);
    expect(find.textContaining("##", findRichText: true), findsNothing);
    expect(find.textContaining("About this file", findRichText: true), findsNothing);
    // 无筛选器、无徽标、无多余说明文案、无页底画像跳转卡
    expect(find.text("全部"), findsNothing);
    expect(find.text("一直生效"), findsNothing);
    expect(find.text("他是谁、他的偏好"), findsNothing);
    // 不再把 episodic 原话 / 承诺 / 长期记忆原文平铺上屏
    expect(find.text("昨天去爬了宝石山"), findsNothing);
    expect(find.text("下周三面试"), findsNothing);
    expect(find.text("用户养的猫叫年糕"), findsNothing);

    // 点一条记忆 → 底部浮层：那句话 + 日期 + 来源一句 + 改一改 / 忘掉
    await tester.tap(find.text("第一次见面"));
    await tester.pumpAndSettle();
    expect(find.text("改一改"), findsOneWidget);
    expect(find.text("忘掉"), findsOneWidget);
    expect(find.text("记在 10·02 那天的聊天里"), findsOneWidget);

    // 返回键在最左侧（x < 40），不会跑到屏幕中间
    final Rect back = tester.getRect(find.byTooltip("返回"));
    expect(back.left, lessThan(40));
  });

  testWidgets("导入记忆页：Muse 版式 —— 提示词 / 粘贴框 / 添加记忆", (WidgetTester tester) async {
    tester.view.physicalSize = const Size(1000, 3200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MemoryImportPage(api: MemoryCenterApi()),
    ));
    await tester.pumpAndSettle();
    expect(find.text("导入记忆"), findsOneWidget);
    expect(find.text("提示词"), findsOneWidget);
    expect(find.text("把回复粘贴到这里"), findsOneWidget);
    expect(find.text("添加记忆"), findsOneWidget);
    expect(find.textContaining("## 我们的约定"), findsOneWidget);
  });

  testWidgets("画像页：分格只认服务端语义 category，不做前端关键词猜测", (WidgetTester tester) async {
    const MemoryCenterData data = MemoryCenterData(
      revision: "rev-cat",
      confirmed: <MemoryCenterItem>[
        MemoryCenterItem(
          id: "line:abstract",
          claimId: "abstract-1",
          type: "line",
          text: "钱要花在刀刃上",
          category: "备注与边界",
          slot: "profile",
        ),
        // 字面含「家」，但服务端语义归类为兴趣与习惯 → 不得被关键词误分到居住与位置
        MemoryCenterItem(
          id: "line:cook",
          claimId: "cook-1",
          type: "line",
          text: "喜欢在家做饭",
          category: "兴趣与习惯",
          slot: "profile",
        ),
      ],
    );
    await _pump(tester, AgentArchiveKind.profile, data);
    // 两个格子标题都在
    expect(find.text("居住与位置"), findsNothing, reason: "没有条目归到居住与位置，不出现空格子");
    expect(find.text("备注与边界"), findsOneWidget);
    expect(find.text("兴趣与习惯"), findsOneWidget);
    // 点开「备注与边界」能看到抽象说法的那条
    await tester.tap(find.text("备注与边界"));
    await tester.pumpAndSettle();
    expect(
      find.descendant(
          of: find.byType(BottomSheet), matching: find.text("钱要花在刀刃上")),
      findsOneWidget,
    );
    expect(
      find.descendant(
          of: find.byType(BottomSheet), matching: find.text("喜欢在家做饭")),
      findsNothing,
    );
    Navigator.of(tester.element(find.byType(BottomSheet))).pop();
    await tester.pumpAndSettle();
    await tester.tap(find.text("兴趣与习惯"));
    await tester.pumpAndSettle();
    expect(
      find.descendant(
          of: find.byType(BottomSheet), matching: find.text("喜欢在家做饭")),
      findsOneWidget,
    );
  });

  test("可解释置信度解析：服务端 confidenceLabel 优先", () {
    final MemoryCenterItem item = MemoryCenterItem.fromJson(<String, dynamic>{
      "id": "fact:1",
      "text": "居住地：杭州",
      "confidence": 0.5,
      "confidenceLabel": "还需确认",
    });
    expect(item.confidenceLabel, "还需确认");
  });

  testWidgets("画像页：较早记录由服务端 slot=archived 驱动，收进折叠并显示过期提示", (WidgetTester tester) async {
    final String oldIso =
        DateTime.now().subtract(const Duration(days: 200)).toIso8601String();
    final MemoryCenterData data = MemoryCenterData(
      revision: "rev-old",
      confirmed: <MemoryCenterItem>[
        MemoryCenterItem(
          id: "line:old",
          claimId: "old-1",
          type: "line",
          text: "喜欢摄影",
          sectionTitle: "兴趣与习惯",
          lastConfirmedAt: oldIso,
          freshness: "archive",
          category: "兴趣与习惯",
          slot: "archived",
        ),
      ],
    );
    await _pump(tester, AgentArchiveKind.profile, data);
    expect(find.text("较早记录"), findsOneWidget);
    expect(find.textContaining("较久没再提到"), findsOneWidget);
    // 未展开前不进入主档案格
    expect(find.text("喜欢摄影"), findsNothing);
    await tester.tap(find.text("较早记录"));
    await tester.pumpAndSettle();
    expect(find.text("喜欢摄影"), findsOneWidget);
    expect(find.textContaining("久未确认可能已失效"), findsOneWidget);
  });

  test("缓存 revision 校验：仅双方都有值且不一致才算过期", () {
    expect(isMemoryCenterCacheStale("rev-1", "rev-1"), false);
    expect(isMemoryCenterCacheStale("rev-1", "rev-2"), true);
    expect(isMemoryCenterCacheStale(null, "rev-2"), false);
    expect(isMemoryCenterCacheStale("rev-1", ""), false);
  });
}
