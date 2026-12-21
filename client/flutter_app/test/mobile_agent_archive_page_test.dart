// 手机端记忆中心（MobileAgentArchivePage）第四阶段单测：
// 画像三态 + 敏感折叠 + 待确认操作 / 人设核心只读与相处设置 / 记忆语义纠错入口 / revision 缓存过期判定。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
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
  longTerm: <MemoryCenterMemory>[
    MemoryCenterMemory(id: "mem-1", text: "用户养的猫叫年糕", sourceLabel: "对话里记下的"),
  ],
);

const MemoryCenterData _personaData = MemoryCenterData(
  revision: "rev-3",
  core: <MemoryCenterCoreSection>[
    MemoryCenterCoreSection(section: "本我", lines: <String>["你是阿岩，一个安静但有主见的陪伴者。"]),
  ],
  settings: <MapEntry<String, String>>[
    MapEntry<String, String>("称呼你", "老王"),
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
  testWidgets("画像页展示已确认/最近学到/待确认/历史，敏感项默认折叠", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);

    expect(find.text("已确认"), findsOneWidget);
    expect(find.text("最近学到"), findsOneWidget);
    expect(find.text("待确认"), findsOneWidget);
    expect(find.text("历史"), findsOneWidget);

    // 来源徽章与结构化溯源
    expect(find.textContaining("居住地：杭州"), findsOneWidget);
    expect(find.textContaining("对话里你说的 · 依据 3 次 · 很确定 · 已固定"), findsOneWidget);

    // 敏感内容默认折叠，不直接露出原文
    expect(find.text("对青霉素过敏"), findsNothing);
    expect(find.text("••••••（敏感内容，点按查看）"), findsOneWidget);

    // 最近学到与待确认操作入口
    expect(find.text("喜欢喝乌龙茶"), findsOneWidget);
    expect(find.text("确认准确"), findsOneWidget);
    expect(find.text("改成"), findsOneWidget);
    expect(find.text("不用了"), findsOneWidget);
    expect(find.textContaining("原话：“我老婆是刘浩存”"), findsOneWidget);
    expect(find.textContaining("判断依据：还需确认 · 原话用了推测措辞"), findsOneWidget);
    expect(find.text("喜欢喝咖啡  →  喜欢喝乌龙茶"), findsOneWidget);
    expect(find.textContaining("当前位置：杭州市西湖区"), findsOneWidget);
  });

  testWidgets("敏感项点按后展开原文", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.profile, _profileData);
    await tester.tap(find.text("••••••（敏感内容，点按查看）"));
    await tester.pumpAndSettle();
    expect(find.text("对青霉素过敏"), findsOneWidget);
  });

  testWidgets("人设页：核心人格只读展示，相处设置可编辑", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.soul, _personaData);
    expect(find.text("核心人格"), findsOneWidget);
    expect(find.text("相处设置"), findsOneWidget);
    expect(find.text("你是阿岩，一个安静但有主见的陪伴者。"), findsOneWidget);
    expect(find.text("老王"), findsOneWidget);
    expect(find.text("新增一条相处设置"), findsOneWidget);

    // 点相处设置的条目原地进入编辑框（核心人格行没有编辑图标）
    await tester.tap(find.text("老王"));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsOneWidget);
  });

  testWidgets("记忆页：事件/承诺/长期记忆分区，不再直接编辑 Mem0 原文", (WidgetTester tester) async {
    await _pump(tester, AgentArchiveKind.memory, _memoryData);
    expect(find.text("事件"), findsOneWidget);
    expect(find.text("承诺与跟进"), findsOneWidget);
    expect(find.text("长期记忆"), findsOneWidget);
    expect(find.text("昨天去爬了宝石山"), findsOneWidget);
    expect(find.text("下周三面试"), findsOneWidget);
    expect(find.text("用户养的猫叫年糕"), findsOneWidget);
    expect(find.textContaining("待跟进"), findsOneWidget);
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
