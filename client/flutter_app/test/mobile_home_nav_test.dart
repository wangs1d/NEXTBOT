// 手机端主壳 widget 测试：4 tab 自绘导航卡、设置页菜单。
// 本地存储走临时目录。
library;

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";
import "package:nextbot/mobile_ui/mobile_home.dart";
import "package:nextbot/mobile_ui/mobile_line_icons.dart";
import "package:nextbot/mobile_ui/mobile_profile_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";

void main() {
  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
  });

  testWidgets("主壳渲染 4 个 tab 图标热区,默认落在对话页", (WidgetTester tester) async {
    await tester.pumpWidget(const MaterialApp(home: MobileHomePage()));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byType(MobileHomePage), findsOneWidget);
    // 底栏图标是自绘的 [MobileLineIcon]（CustomPaint，按参考图 1:1 画），
    // 不是 Material Icons —— 4 个 tab 恰好 4 个绘制件，选中态只换颜色不换图标。
    // 【目标页暂隐藏 2026-12-12】：原 5 格回到 4 格，目标页暂不上线。
    expect(find.byType(MobileLineIcon), findsNWidgets(4));
    // 设置不占底栏（收进左侧抽屉左下角齿轮），底栏只有 4 格；
    // 图库也已退出一级 tab（收进桌面端常用工具），底栏不该再出现。
    expect(find.byIcon(Icons.settings_outlined), findsNothing);
    expect(find.text("图库"), findsNothing);
  });

  test("tab 顺序契约：图标数 == 底栏格数，目标页暂隐藏、资料库补位", () {
    // 索引是跨文件的隐式契约（主壳 IndexedStack / WidgetNav / 底栏图标三处），
    // 任一处插错位置都会让深链和点击落到隔壁页。这里用常量把它钉死。
    // 【目标页暂隐藏 2026-12-12】：底栏取前 4 个（chat/book/pulse/library），
    // goal 泊在枚举末尾不渲染；恢复时 goal 移回 library 之前、tabGoal=3。
    expect(MobileLineIconKind.values.length, 5);
    expect(MobileLineIconKind.values.take(4), <MobileLineIconKind>[
      MobileLineIconKind.chat,
      MobileLineIconKind.book,
      MobileLineIconKind.pulse,
      MobileLineIconKind.library,
    ]);
    expect(WidgetNav.tabLibrary, 3);
    expect(WidgetNav.tabFor("goal"), isNull, reason: "目标页暂隐藏，深链只带 App 到前台");
    expect(WidgetNav.tabFor("bill"), WidgetNav.tabDynamics);
    expect(WidgetNav.tabFor("note"), isNull);
  });

  testWidgets("亮色外观主壳有不透明底色，聊天页不会透出引擎黑底", (WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: MobileTheme.light,
        home: const MobileHomePage(),
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));

    // 主壳 mainShell 与转场兜底层都必须铺 p.background（亮色 #F7F7F8）：
    // Scaffold 显式 transparent 时不绘制 scaffoldBackgroundColor，
    // 少了这两层不透明底衬，亮色下整屏就会透出引擎黑底。
    final Iterable<ColoredBox> backdrops =
        tester.widgetList<ColoredBox>(
          find.byWidgetPredicate(
            (Widget w) =>
                w is ColoredBox && w.color == MobilePalette.light.background,
          ),
        );
    expect(backdrops.length, greaterThanOrEqualTo(2));
    for (final ColoredBox backdrop in backdrops) {
      expect(backdrop.color.alpha, 0xFF, reason: "底色必须完全不透明");
    }
  });

  testWidgets("「我的」页展示功能菜单与连接状态", (WidgetTester tester) async {
    // 手机竖屏尺寸(加高到能看全菜单,避免 ListView 懒加载截断)
    tester.view.physicalSize = const Size(412, 1800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    // 「我的」已不占 tab（抽屉左下角齿轮进入），直接挂页面断言菜单；
    // onLogout 必传：null 时隐藏退出登录项（登录门禁在根组件）。
    final MobileChatController controller = MobileChatController();
    await tester.pumpWidget(
      MaterialApp(
        home: MobileProfilePage(chatController: controller, onLogout: () {}),
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));
    // 已裁撤项不再出现（每日简报/设备/审批为内测裁撤）
    expect(find.text("每日简报"), findsNothing);
    // 邮箱/消息中心入口已删除（2026-10-14）：消息统一后台扫描按价值主动推送
    expect(find.text("邮箱"), findsNothing);
    expect(find.text("消息中心"), findsNothing);
    expect(find.text("设备"), findsNothing);
    expect(find.text("审批"), findsNothing);
    expect(find.text("模型服务"), findsNothing);
    // 模型目录入口已删除（2026-11-04）：模型配置统一走服务接入页
    expect(find.text("模型目录"), findsNothing);
    expect(find.text("服务接入"), findsOneWidget);
    expect(find.text("帮助与反馈"), findsOneWidget);
    expect(find.text("退出登录"), findsOneWidget);
    // 连接状态行(测试环境 WS 连不上 → 未连接)
    expect(find.text("未连接"), findsOneWidget);
    // 收尾：先卸载页面再销毁控制器——WS 的重连计时器必须在此之前收掉，
    // 否则会留到测试框架的 pending-timer 校验之后（不是产品 bug，是收尾顺序）。
    await tester.pumpWidget(const SizedBox());
    controller.dispose();
    await tester.pump();
  });
}
