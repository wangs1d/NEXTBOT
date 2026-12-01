// 画像卡页（MobileAgentArchivePage）主流对齐单测（2026-12-02）：
// 分区计数、来源徽章、溯源小字、空分区引导与「新增一行」入口。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/agent_archive_api.dart";
import "package:nextbot/mobile_ui/mobile_agent_archive_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

void main() {
  final List<AgentArchiveGroup> groups = <AgentArchiveGroup>[
    AgentArchiveGroup(
      title: "基本信息",
      sectionKey: "basic",
      hint: "它对你的理解。改了下一次就这么认，删了就不再提。",
      entries: const <AgentArchiveEntry>[
        AgentArchiveEntry(
          id: "称呼：大哥",
          text: "称呼：大哥",
          section: "basic",
          sourceBadge: "你补充的",
        ),
      ],
    ),
    AgentArchiveGroup(
      title: "兴趣与习惯",
      sectionKey: "interest",
      entries: const <AgentArchiveEntry>[
        AgentArchiveEntry(
          id: "喜欢GTA6，关注主机版上线进度",
          text: "喜欢GTA6，关注主机版上线进度",
          section: "interest",
          sourceBadge: "对话里记下",
          traceNote: "聊到过 3 次 · 最后确认 2 天前",
        ),
        AgentArchiveEntry(
          id: "关注A股行情与救市、融资保证金比例等政策动向",
          text: "关注A股行情与救市、融资保证金比例等政策动向",
          section: "interest",
          sourceBadge: "对话里记下",
        ),
      ],
    ),
    // 空分区：服务端现在恒返回 5 个分区，客户端要给引导 + 新增入口。
    AgentArchiveGroup(
      title: "备注",
      sectionKey: "note",
      hint: "还没有内容。聊天里聊到会自己长出来；也可以直接写一条。",
      entries: const <AgentArchiveEntry>[],
    ),
  ];

  Future<void> pump(WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MobileAgentArchivePage(
        kind: AgentArchiveKind.profile,
        agentName: "阿岩",
        previewGroups: groups,
      ),
    ));
    await tester.pumpAndSettle();
  }

  testWidgets("分区标题带计数，来源徽章与溯源小字可见", (WidgetTester tester) async {
    await pump(tester);
    expect(find.text("1 条"), findsOneWidget);
    expect(find.text("2 条"), findsOneWidget);
    // 有溯源的行渲染为「来源 · 溯源」一行小字；没有的行只有来源徽章。
    expect(find.text("对话里记下 · 聊到过 3 次 · 最后确认 2 天前"), findsOneWidget);
    expect(find.text("对话里记下"), findsOneWidget);
    expect(find.text("你补充的"), findsOneWidget);
  });

  testWidgets("空分区给引导文案和「新增一行」，非空分区也有新增入口", (WidgetTester tester) async {
    await pump(tester);
    expect(find.text("还没有内容。聊天里聊到会自己长出来；也可以直接写一条。"), findsOneWidget);
    expect(find.text("新增一行"), findsNWidgets(3));
  });

  testWidgets("空分区点新增 → 原地输入框出现（此前空分区永远加不进去）", (WidgetTester tester) async {
    await pump(tester);
    // 备注组是最后一个「新增一行」，取它的 tap 目标。
    final Finder addRows = find.text("新增一行");
    await tester.tap(addRows.at(2));
    await tester.pumpAndSettle();
    expect(find.byType(TextField), findsOneWidget);
  });
}
