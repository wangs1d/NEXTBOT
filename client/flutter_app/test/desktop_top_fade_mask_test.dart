import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/features/chat/chat_page.dart";
import "package:nextbot/features/chat/desktop_digital_human_header.dart";
import "package:nextbot/features/chat/digital_human_live_view.dart";

/// 桌面端顶部数字人浮层常驻 + 列表顶部常驻渐隐带回归（2026-11-29 定稿）。
///
/// - 浮层头像恒常驻：无任何动画包裹（旧"滚动隐藏浮层"已撤销）；
/// - 消息列表挂了顶部渐变遮罩（ShaderMask/dstIn）——内容升入浮层所在
///   区域即溶解淡出，纯静态、与滚动状态无关。
Widget _host(List<ChatMessage> messages) {
  return MaterialApp(
    home: Scaffold(
      body: ChatPage(
        messages: messages,
        controller: TextEditingController(),
        onSend: () {},
        agentName: "Muse",
        onOpenDigitalHuman: () {},
      ),
    ),
  );
}

void main() {
  setUp(() {
    AgentNameStore.instance.clear();
    // 测试环境不连本地推流（8765 可能真的在跑），只用静态兜底图。
    DigitalHumanLiveView.globallyEnabled = false;
  });
  tearDown(() => AgentNameStore.instance.clear());

  testWidgets("桌面浮层常驻 + 消息列表挂顶部渐隐遮罩", (WidgetTester tester) async {
    final List<ChatMessage> messages = <ChatMessage>[
      for (int i = 0; i < 12; i++)
        ChatMessage(
          messageId: "m-$i",
          sessionId: "demo",
          role: i.isEven ? "assistant" : "user",
          text: "第 $i 条历史消息的内容占位，写长一点让它能撑起滚动距离。",
          timestamp: DateTime(2026, 11, 29, 9, i),
        ),
    ];
    await tester.pumpWidget(_host(messages));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    // 浮层在树中，且没有任何动画隐藏组件包裹。
    expect(find.byType(DesktopDigitalHumanHeader), findsOneWidget);
    expect(
      find.ancestor(
        of: find.byType(DesktopDigitalHumanHeader),
        matching: find.byType(AnimatedSlide),
      ),
      findsNothing,
    );
    expect(
      find.ancestor(
        of: find.byType(DesktopDigitalHumanHeader),
        matching: find.byType(AnimatedOpacity),
      ),
      findsNothing,
    );

    // 主消息列表挂了顶部渐隐遮罩。
    expect(
      find.ancestor(
        of: find.byType(ListView),
        matching: find.byType(ShaderMask),
      ),
      findsOneWidget,
    );
  });
}
