// 更新流程动效组件测试：阶段文案/进度、等待授权无按钮、自动续装、完成动画。
import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";

import "package:nextbot/core/presentation/client_update_flow_view.dart";
import "package:nextbot/core/services/android_apk_installer.dart";
import "package:nextbot/core/services/client_update_installer.dart";
import "package:nextbot/core/theme/app_theme.dart";

void main() {
  ClientUpdateFlowController buildController() => ClientUpdateFlowController(
        downloadUrl: "https://dl.nextbot.top/NEXTBOT-0.3.0.apk",
        version: "0.3.0",
      );

  Future<void> pumpFlow(
    WidgetTester tester,
    ClientUpdateFlowController c, {
    bool showCancel = true,
    VoidCallback? onDismiss,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.of(AppThemeVariant.dark),
        home: Scaffold(
          body: Center(
            child: SizedBox(
              width: 356,
              child: ClientUpdateFlowView(
                controller: c,
                showCancel: showCancel,
                onDismiss: onDismiss,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 50));
  }

  testWidgets("空闲态：立即升级 / 暂不更新", (WidgetTester tester) async {
    final ClientUpdateFlowController c = buildController();
    addTearDown(c.dispose);
    await pumpFlow(tester, c);
    expect(find.text("立即升级"), findsOneWidget);
    expect(find.text("暂不更新"), findsOneWidget);
  });

  testWidgets("差量下载：只保留简洁进度组件（无步骤条/明细/取消）", (WidgetTester tester) async {
    final ClientUpdateFlowController c = buildController();
    addTearDown(c.dispose);
    c.debugSetState(
      phase: ClientUpdatePhase.downloading,
      delta: true,
      preparing: true,
    );
    await pumpFlow(tester, c);
    expect(find.text("正在更新…"), findsOneWidget);

    c.debugSetState(
      phase: ClientUpdatePhase.downloading,
      delta: true,
      received: 16 * 1024 * 1024,
      total: 38 * 1024 * 1024,
    );
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.text("正在更新…"), findsOneWidget);
    expect(find.text("42%"), findsOneWidget);
    expect(find.textContaining("MB"), findsNothing);
    expect(find.text("取消"), findsNothing);
    expect(find.text("下载"), findsNothing);
    expect(find.text("校验"), findsNothing);
    expect(find.text("安装"), findsNothing);
    expect(find.text("完成"), findsNothing);
  });

  testWidgets("校验阶段：仅百分比进度", (WidgetTester tester) async {
    final ClientUpdateFlowController c = buildController();
    addTearDown(c.dispose);
    c.debugSetState(
      phase: ClientUpdatePhase.applying,
      applyingProgress: 0.68,
    );
    await pumpFlow(tester, c);
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text("正在更新…"), findsOneWidget);
    expect(find.text("68%"), findsOneWidget);
    expect(find.text("取消"), findsNothing);
  });

  testWidgets("等待授权：只有一个提示与流动条，没有任何确认按钮", (WidgetTester tester) async {
    final ClientUpdateFlowController c = buildController();
    addTearDown(c.dispose);
    c.debugSetState(phase: ClientUpdatePhase.awaitingPermission);
    await pumpFlow(tester, c);
    expect(find.text("请在系统设置中开启「允许安装未知应用」"), findsOneWidget);
    // 旧版的「授权完成，继续安装」按钮必须消失：整个流程区没有任何按钮
    expect(find.textContaining("授权完成"), findsNothing);
    expect(find.text("继续安装"), findsNothing);
    expect(find.byType(FilledButton), findsNothing);
    expect(find.byType(OutlinedButton), findsNothing);
  });

  testWidgets("安装中与安装完成：不定格动画 → 打勾 + 完成按钮", (WidgetTester tester) async {
    final ClientUpdateFlowController c = buildController();
    addTearDown(c.dispose);
    c.debugSetState(phase: ClientUpdatePhase.launching);
    await pumpFlow(tester, c);
    expect(find.text("正在更新…"), findsOneWidget);

    c.debugSetState(phase: ClientUpdatePhase.completed);
    await tester.pump(const Duration(milliseconds: 900));
    expect(find.text("安装完成"), findsOneWidget);
    expect(find.text("已更新到 v0.3.0"), findsOneWidget);
    expect(find.text("完成"), findsOneWidget);
  });

  testWidgets("生命周期回到前台自动触发授权续装（无需点任何按钮）", (WidgetTester tester) async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    debugUpdateStorageDirOverride = await tester.runAsync(
      () => Directory.systemTemp.createTemp("flow_view_test"),
    );
    addTearDown(() {
      debugUpdateStorageDirOverride = null;
      debugUpdateHttpClientFactory = null;
      AndroidApkInstaller.debugInstallResult = null;
      AndroidApkInstaller.debugHasInstallPermission = null;
      AndroidApkInstaller.debugInstalledVersion = null;
    });
    final List<int> apk = List<int>.generate(16, (int i) => i);
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "https://dl.nextbot.top/NEXTBOT-0.3.0.apk",
      version: "0.3.0",
      httpClient: MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async =>
            http.StreamedResponse(
          Stream<List<int>>.value(apk),
          200,
          contentLength: apk.length,
        ),
      ),
      storageDir: debugUpdateStorageDirOverride,
    );
    addTearDown(c.dispose);

    await tester.runAsync(() async {
      await c.begin();
      AndroidApkInstaller.debugInstallResult =
          AndroidApkInstallResult.needPermission;
      await c.restartToUpdate();
    });
    await pumpFlow(tester, c);
    expect(c.phase, ClientUpdatePhase.awaitingPermission);
    expect(find.text("请在系统设置中开启「允许安装未知应用」"), findsOneWidget);
    expect(find.byType(FilledButton), findsNothing);
    expect(find.byType(OutlinedButton), findsNothing);

    // 用户去系统设置勾选授权后返回：没有点任何按钮，生命周期 resumed 自动续装
    AndroidApkInstaller.debugHasInstallPermission = true;
    AndroidApkInstaller.debugInstallResult = AndroidApkInstallResult.started;
    await tester.runAsync(() async {
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      final Stopwatch sw = Stopwatch()..start();
      while (c.phase == ClientUpdatePhase.awaitingPermission &&
          sw.elapsed < const Duration(seconds: 3)) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
    });
    expect(c.phase, ClientUpdatePhase.launching);
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text("正在更新…"), findsOneWidget);

    // 装成后返回 → 安装完成
    AndroidApkInstaller.debugInstalledVersion = "0.3.0";
    await tester.runAsync(() async {
      await c.handleAppResumed();
    });
    await tester.pump(const Duration(milliseconds: 900));
    expect(find.text("安装完成"), findsOneWidget);
    expect(find.text("已更新到 v0.3.0"), findsOneWidget);
  });
}