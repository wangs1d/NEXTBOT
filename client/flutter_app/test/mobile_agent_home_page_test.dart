// Agent 专属页结构单测：名字胶囊复用、指纹筛选器、三张档案卡、点名字返回。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/mobile_ui/mobile_agent_home_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";
import "package:nextbot/mobile_ui/mobile_top_agent_name.dart";

const AgentArchiveCounts _counts =
    AgentArchiveCounts(soul: 3, memory: 38, profile: 5);

void main() {
  setUp(() => AgentNameStore.instance.set("阿岩"));
  tearDown(() => AgentNameStore.instance.clear());

  testWidgets("渲染名字胶囊 / 指纹筛选器 / 三张档案卡", (WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: const MobileAgentHomePage(agentName: "阿岩", previewCounts: _counts),
    ));
    await tester.pumpAndSettle();

    // 顶部只有名字胶囊，没有头像、没有名字大字、没有「已连接」。
    expect(find.byType(MobileTopAgentName), findsOneWidget);
    expect(find.text("阿岩"), findsOneWidget);
    expect(find.text("已连接"), findsNothing);

    // 筛选器只有一格（指纹），其余四格用户明确不要。
    expect(find.byIcon(Icons.fingerprint), findsOneWidget);
    expect(find.byIcon(Icons.format_list_bulleted_rounded), findsNothing);
    expect(find.byIcon(Icons.shield_outlined), findsNothing);

    // 三张档案卡，条数是注入的真实结构（3 项 / 38 条 / 5 行）。
    expect(find.text("人设"), findsOneWidget);
    expect(find.text("记忆"), findsOneWidget);
    expect(find.text("画像"), findsOneWidget);
    expect(find.text("3"), findsOneWidget);
    expect(find.text("38"), findsOneWidget);
    expect(find.text("5"), findsOneWidget);
  });

  testWidgets("点名字胶囊回上一页", (WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: Builder(
        builder: (BuildContext ctx) => Scaffold(
          body: Center(
            child: TextButton(
              onPressed: () => Navigator.of(ctx).push(
                MaterialPageRoute<void>(
                  builder: (_) => const MobileAgentHomePage(
                    agentName: "阿岩",
                    previewCounts: _counts,
                  ),
                ),
              ),
              child: const Text("进入"),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text("进入"));
    await tester.pumpAndSettle();
    expect(find.byType(MobileAgentHomePage), findsOneWidget);

    await tester.tap(find.byType(MobileTopAgentName));
    await tester.pumpAndSettle();
    expect(find.byType(MobileAgentHomePage), findsNothing);
  });

  testWidgets("头像右下角有铅笔角标；点头像本体仍回上一页", (WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: Builder(
        builder: (BuildContext ctx) => Scaffold(
          body: Center(
            child: TextButton(
              onPressed: () => Navigator.of(ctx).push(
                MaterialPageRoute<void>(
                  builder: (_) => const MobileAgentHomePage(
                    agentName: "阿岩",
                    previewCounts: _counts,
                  ),
                ),
              ),
              child: const Text("进入"),
            ),
          ),
        ),
      ),
    ));
    await tester.tap(find.text("进入"));
    await tester.pumpAndSettle();

    // 换头像入口（2026-12-04）：头像右下角铅笔角标 + 无障碍提示。
    expect(find.byIcon(Icons.edit_rounded), findsOneWidget);
    expect(find.byTooltip("修改数字人形象"), findsOneWidget);

    // 角标不能吃掉头像本体的手势：点头像中心（避开右下角角标）仍 = 回对话。
    await tester.tap(
      find.byKey(const ValueKey<String>("mobile-dh-agent-home")),
      warnIfMissed: false,
    );
    await tester.pumpAndSettle();
    expect(find.byType(MobileAgentHomePage), findsNothing);
  });
}
