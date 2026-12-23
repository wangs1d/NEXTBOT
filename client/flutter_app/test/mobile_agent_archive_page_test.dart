// 手机端记忆中心（MobileAgentArchivePage）第四阶段单测：
// 画像三态 + 敏感折叠 + 待确认操作 / 人设核心只读与相处设置 / 记忆语义纠错入口 / revision 缓存过期判定。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
import "package:nextbot/mobile_ui/mobile_memory_import_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

const MemoryCenterData _profileData = MemoryCenterData(
  revision: "rev-1",
  learningEnabled: true,
  pendingCount: 1,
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
    ),
  ],
  recent: <MemoryCenterItem>[
    MemoryCenterItem(
      id: "line:3",
      claimId: "line-3",
      type: "line",
      text: "喜欢喝乌龙茶",
      sourceLabel: "对话里你说的",
    ),
  ],
  pending: <MemoryCenterPending>[
    MemoryCenterPending(
      id: "und-1",
      kind: "understanding",
      topic: "老婆",
      text: "用户半开玩笑说老婆是明星刘浩存",
      sourceLabel: "语境理解，待你确认",
      reason: "这条理解可能带玩笑、称呼或语气，需要你确认是否准确",
      confidenceLabel: "还需确认",
      confidenceReasons: <String>["原话用了推测措辞（可能/好像/应该）"],
      evidence: <String>["我老婆是刘浩存"],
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

Future<void> _pump(WidgetTester tester, AgentArchiveKind kind, MemoryCenterData data) async {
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
    ),
  ));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets("画像页展示我了解他的/最近新学到/等他确认/历史，敏感项默认折叠", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);

    expect(find.text("我了解他的"), findsOneWidget);
    expect(find.text("最近新学到"), findsOneWidget);
    expect(find.text("等他确认"), findsOneWidget);
    expect(find.text("历史与已遗忘"), findsOneWidget);
    expect(find.text("自动学习"), findsOneWidget);
    expect(find.text("数据管理"), findsOneWidget);

    // 已确认条目进档案格；敏感内容折叠成占位，不直接露出原文
    expect(find.textContaining("居住地：杭州"), findsOneWidget);
    expect(find.textContaining("对青霉素过敏"), findsNothing);
    expect(find.text("••••••（敏感内容，点按查看）"), findsOneWidget);

    // 最近新学到与待确认带原话 / 判断依据
    expect(find.text("喜欢喝乌龙茶"), findsOneWidget);
    expect(find.textContaining("原话：“我老婆是刘浩存”"), findsOneWidget);
    expect(find.textContaining("判断依据：还需确认"), findsOneWidget);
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

  testWidgets("人设页：SOUL 文档（我是 king。+ 说话 / 样子 / 处事）", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.soul, _personaData);

    expect(find.text("SOUL"), findsOneWidget);
    expect(find.text("我是 king。"), findsOneWidget);
    expect(find.text("说话"), findsOneWidget);
    expect(find.text("样子"), findsOneWidget);
    expect(find.text("处事"), findsOneWidget);
    expect(find.text("像打字，不像写文章。"), findsOneWidget);
    // 样子里的「对方 / 我」对话示例
    expect(find.textContaining("明天要不要带伞", findRichText: true), findsOneWidget);
    expect(find.textContaining("下午有雨，带", findRichText: true), findsOneWidget);
    // 处事条目（默契度）
    expect(find.text("默契度"), findsOneWidget);
    expect(find.text("能接住他的梗，也敢顺口损他两句"), findsOneWidget);
  });

  testWidgets("记忆页：原版记忆本 + 只留导入记忆入口", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.memory, _memoryData);

    expect(find.text("我记住的事"), findsOneWidget);
    expect(find.text("导入记忆"), findsOneWidget);
    expect(find.text("手动记一条"), findsNothing);
    // 我记得的第一次：横向里程碑（第一次见面 / 第一次逗笑他 / 第一次被夸）
    expect(find.text("我记得的第一次"), findsOneWidget);
    expect(find.text("第一次见面"), findsOneWidget);
    expect(find.text("第一次逗笑他"), findsOneWidget);
    expect(find.text("第一次被夸"), findsOneWidget);
    expect(find.text("全部第一次 ›"), findsOneWidget);
    // 长期记忆带「一直记着」标；事件与长期记忆按月收进记忆本
    expect(find.text("一直记着"), findsOneWidget);
    expect(find.textContaining("用户养的猫叫年糕", findRichText: true), findsOneWidget);
    expect(find.text("昨天去爬了宝石山"), findsOneWidget);
    // 承诺 / 待办不进记忆本
    expect(find.text("下周三面试"), findsNothing);
  });

  testWidgets("导入预览：已记过默认不勾、取消勾选后按钮数量跟随", (WidgetTester tester) async {
    const MemoryImportPreview preview = MemoryImportPreview(
      ok: true,
      skippedSensitive: 1,
      facts: <MemoryImportFact>[
        MemoryImportFact(text: "用户住在贵州兴义。"),
        MemoryImportFact(text: "用户喜欢精简直接的回答。"),
        MemoryImportFact(text: "用户养了一只叫年糕的猫。", duplicate: true),
      ],
    );
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MemoryImportReviewPage(
        preview: preview,
        api: MemoryCenterApi(),
      ),
    ));
    await tester.pumpAndSettle();
    expect(find.text("写进记忆本（2）"), findsOneWidget);
    expect(find.text("已记过"), findsOneWidget);
    await tester.tap(find.text("用户住在贵州兴义。"));
    await tester.pumpAndSettle();
    expect(find.text("写进记忆本（1）"), findsOneWidget);
  });

  testWidgets("画像页：数据管理提供导出与分类清空入口", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);
    expect(find.text("数据管理"), findsOneWidget);
    await tester.tap(find.text("数据管理"));
    await tester.pumpAndSettle();
    expect(find.text("导出画像与记忆"), findsOneWidget);
    expect(find.text("清空待确认"), findsOneWidget);
    expect(find.text("清空事件"), findsOneWidget);
    expect(find.text("清空承诺"), findsOneWidget);
    expect(find.text("清空长期记忆"), findsOneWidget);
  });

  test("可解释置信度解析：服务端 confidenceLabel 优先；待确认带依据", () {
    final MemoryCenterItem item = MemoryCenterItem.fromJson(<String, dynamic>{
      "id": "fact:1",
      "text": "居住地：杭州",
      "confidence": 0.5,
      "confidenceLabel": "还需确认",
    });
    expect(item.confidenceLabel, "还需确认");
    final MemoryCenterPending pending = MemoryCenterPending.fromJson(<String, dynamic>{
      "id": "cand_1",
      "kind": "candidate",
      "text": "喜好：可能喜欢咖啡",
      "confidenceLabel": "还需确认",
      "confidenceReasons": <String>["原话用了推测措辞（可能/好像/应该）"],
    });
    expect(pending.confidenceLabel, "还需确认");
    expect(pending.confidenceReasons, isNotEmpty);
  });

  test("缓存 revision 校验：仅双方都有值且不一致才算过期", () {
    expect(isMemoryCenterCacheStale("rev-1", "rev-1"), false);
    expect(isMemoryCenterCacheStale("rev-1", "rev-2"), true);
    expect(isMemoryCenterCacheStale(null, "rev-2"), false);
    expect(isMemoryCenterCacheStale("rev-1", ""), false);
  });
}
