import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";
import "package:nextbot/mobile_ui/mobile_chat_page.dart";
import "package:nextbot/mobile_ui/mobile_top_agent_name.dart";

import "helpers/temp_path_provider.dart";
import "mobile_chat_intro_pacing_test.dart" show EmptyHistoryStoreForTest;

/// 顶栏名字带框 + 顶部消息溶解淡出回归（2026-12-01 定稿）。
///
/// - 名字坐在自己的独立胶囊容器里（有框），**恒常驻**：无动画包裹，不随
///   滚动隐藏；位置居中；
/// - 消息列表挂顶部渐隐带（ShaderMask/dstIn）——与电脑端同款「隐隐」效果：
///   顶边淡出、往下平滑恢复清晰，字仍清楚，只是半隐藏。
HttpServer? wsServer;

void main() {
  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
  });

  setUpAll(() async {
    wsServer = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final WebSocket ws = await WebSocketTransformer.upgrade(req);
        ws.listen((_) {});
      } else {
        await req.response.close();
      }
    });
  });

  tearDownAll(() async {
    await wsServer?.close(force: true);
    wsServer = null;
  });

  testWidgets("名字带框常驻 + 对话列表挂顶部溶解淡出遮罩", (
    WidgetTester tester,
  ) async {
    final _Harness h = _Harness();
    await h.pump(tester);

    // 名字在树中（独立带框组件直挂 _buildTitle，无动画壳）。
    expect(find.byType(MobileTopAgentName), findsOneWidget);

    // 滚动列表（翻历史）后名字依然在树中——恒常驻，不随滚动隐藏。
    tester
        .state<ScrollableState>(find.descendant(
          of: find.byType(ListView),
          matching: find.byType(Scrollable),
        ).first)
        .position
        .jumpTo(200);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 700));
    expect(find.byType(MobileTopAgentName), findsOneWidget);

    // 顶部溶解淡出（与电脑端同款）：列表挂 ShaderMask/dstIn，顶边 alpha
    // 渐隐、往下恢复清晰——字仍看得清，只是「隐隐约约」半隐藏。
    final ShaderMask fade = tester.widget<ShaderMask>(
      find.ancestor(
        of: find.byType(ListView),
        matching: find.byType(ShaderMask),
      ),
    );
    expect(fade.blendMode, BlendMode.dstIn);

    await h.teardown(tester);
  });

  testWidgets("名字带框：半透明底色 + 描边", (WidgetTester tester) async {
    final _Harness h = _Harness();
    await h.pump(tester);

    // 名字自己的胶囊容器带 BoxDecoration：半透明底色 + 999 圆角 + 描边。
    final List<Widget> chain = <Widget>[];
    tester.element(find.text("小助")).visitAncestorElements((Element e) {
      chain.add(e.widget);
      return true;
    });
    final Container nameBox = chain
        .whereType<Container>()
        .cast<Container>()
        .firstWhere((Container w) => w.decoration is BoxDecoration);
    final BoxDecoration deco = nameBox.decoration! as BoxDecoration;
    expect(deco.border, isNotNull, reason: "名字胶囊必须有描边框");
    expect(deco.color, isNotNull, reason: "名字胶囊必须有半透明底色");

    await h.teardown(tester);
  });
}

class _Harness {
  _Harness() {
    controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${wsServer!.port}",
      historyStore: EmptyHistoryStoreForTest(),
    );
    controller.messages.add(ChatMessage(
      messageId: "m-user-0",
      sessionId: ApiConfig.effectiveActorId,
      role: "user",
      text: "出发前帮我看下天气",
      timestamp: DateTime(2026, 11, 29, 8),
    ));
    for (int i = 0; i < 8; i++) {
      controller.messages.add(ChatMessage(
        messageId: "m-$i",
        sessionId: ApiConfig.effectiveActorId,
        role: i.isEven ? "assistant" : "user",
        text: "第 $i 条历史消息的内容占位。",
        timestamp: DateTime(2026, 11, 29, 8 + i % 4, i),
      ));
    }
  }

  late final MobileChatController controller;
  bool _down = false;

  Future<void> pump(WidgetTester tester) async {
    AgentNameStore.instance.set("小助");
    await tester.pumpWidget(MaterialApp(
      home: MobileChatPage(controller: controller),
    ));
    await tester.pump();
  }

  Future<void> teardown(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    shutdown();
    AgentNameStore.instance.clear();
  }

  void shutdown() {
    if (_down) return;
    _down = true;
    controller.dispose();
  }
}
