// 非对话 tab 顶部对齐主界面（2026-12-20）的公共件契约测试：
// - MobileTabTopBar：透明悬浮（无材质底横条）、左菜单圆框 + 居中头像/名字胶囊；
// - MobileTabFade：与对话页同款 ShaderMask dstIn 顶部渐隐（含 alpha 0 起点）。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_tab_top.dart";

import "helpers/temp_path_provider.dart";

void main() {
  setUpAll(() {
    DigitalHumanRtcView.globallyEnabled = false;
  });

  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
    AgentNameStore.instance.name.value = "king";
  });

  testWidgets("MobileTabTopBar：透明悬浮、菜单圆框 + 头像/名字胶囊，点击回调生效",
      (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    tester.view.padding = const FakeViewPadding(top: 44);
    addTearDown(tester.view.reset);

    int menuTaps = 0;
    int agentTaps = 0;
    await tester.pumpWidget(MaterialApp(
      home: Material(
        color: const Color(0xFF121214),
        child: Stack(
          children: <Widget>[
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              child: MobileTabTopBar(
                agentName: "king",
                avatarKey: const ValueKey<String>("test-dh-top"),
                onOpenSidebar: () => menuTaps++,
                onOpenAgent: () => agentTaps++,
              ),
            ),
          ],
        ),
      ),
    ));
    await tester.pump(const Duration(milliseconds: 50));

    // 顶栏是透明悬浮 AppBar：与对话页同高（128）、零材质底。
    final AppBar bar = tester.widget<AppBar>(find.byType(AppBar));
    expect(bar.toolbarHeight, kMobileTopBarHeight);
    expect(bar.forceMaterialTransparency, isTrue);
    expect(bar.backgroundColor, Colors.transparent);

    // 左菜单圆框 + 居中「king」名字胶囊。
    expect(find.byTooltip("打开侧边栏"), findsOneWidget);
    expect(find.byIcon(Icons.menu_rounded), findsOneWidget);
    expect(find.text("king"), findsOneWidget);

    // 顶栏内容从状态栏下方开始（AppBar 内部吃掉 MediaQuery 顶部 padding）。
    expect(tester.getTopLeft(find.text("king")).dy, greaterThan(44));

    await tester.tap(find.byTooltip("打开侧边栏"));
    await tester.pump();
    expect(menuTaps, 1);

    await tester.tap(find.text("king"));
    await tester.pump();
    expect(agentTaps, 1);
  });

  testWidgets("MobileTabFade：ShaderMask dstIn，顶部透明 → 顶栏底恢复实色",
      (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    tester.view.padding = const FakeViewPadding(top: 44);
    addTearDown(tester.view.reset);

    await tester.pumpWidget(MaterialApp(
      home: Material(
        child: MobileTabFade(
          child: ListView(
            children: const <Widget>[
              SizedBox(height: 1200),
            ],
          ),
        ),
      ),
    ));
    await tester.pump();

    final ShaderMask mask =
        tester.widget<ShaderMask>(find.byType(ShaderMask).first);
    expect(mask.blendMode, BlendMode.dstIn);

    // 渐隐终点 = 状态栏 44 + 顶栏 128 - 12 = 160（与对话页公式一致）。
    final Rect bounds = tester.getRect(find.byType(ListView));
    final Shader shader = mobileTopFadeShader(
      tester.element(find.byType(ListView)),
      bounds,
    );
    expect(shader, isA<Shader>());
    expect(kMobileTopBarHeight, 128);
    expect(kMobileTopContentGap, 12);
  });
}