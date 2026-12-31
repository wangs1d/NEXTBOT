// 更新全流程动效预览渲染（真实生产组件：showClientUpdateDialog + ClientUpdateFlowView）：
//   flutter test test/render_update_flow_preview_test.dart
// 输出 build/update_preview_frames/*.png（15fps，480x480 @2x），
// 之后由脚本编码为 MP4/GIF 供预览。仅渲染用 demo 状态驱动，不发起真实下载。
library;

import "dart:async";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/presentation/client_update_dialog.dart";
import "package:nextbot/core/services/client_update_checker.dart";
import "package:nextbot/core/services/client_update_installer.dart";
import "package:nextbot/core/theme/app_theme.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
    r"D:\Flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf",
  );
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
      Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)),
    );
    await m.load();
  }
}

/// 模拟桌面/手机主界面的暗色背景（被弹窗遮罩压暗，仅作氛围底）
class _PreviewBackdrop extends StatelessWidget {
  const _PreviewBackdrop();

  @override
  Widget build(BuildContext context) {
    Widget bar(double w, double h, Color c, {double r = 8}) => Container(
          width: w,
          height: h,
          decoration: BoxDecoration(
            color: c,
            borderRadius: BorderRadius.circular(r),
          ),
        );
    return Container(
      color: const Color(0xFF0F0F0F),
      child: Row(
        children: <Widget>[
          Container(
            width: 64,
            color: const Color(0xFF131313),
            padding: const EdgeInsets.symmetric(vertical: 28),
            child: Column(
              children: <Widget>[
                bar(26, 26, const Color(0xFF2A2A2A), r: 13),
                const SizedBox(height: 22),
                for (int i = 0; i < 4; i += 1) ...<Widget>[
                  bar(22, 22, const Color(0xFF222222), r: 6),
                  const SizedBox(height: 16),
                ],
              ],
            ),
          ),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(26, 30, 26, 20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      bar(38, 38, const Color(0xFF262626), r: 19),
                      const SizedBox(width: 12),
                      Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          bar(88, 10, const Color(0xFF2C2C2C), r: 5),
                          const SizedBox(height: 7),
                          bar(56, 8, const Color(0xFF1F1F1F), r: 4),
                        ],
                      ),
                    ],
                  ),
                  const SizedBox(height: 34),
                  Align(
                    alignment: Alignment.centerRight,
                    child: bar(210, 40, const Color(0xFF242424), r: 16),
                  ),
                  const SizedBox(height: 16),
                  bar(300, 14, const Color(0xFF1C1C1C), r: 7),
                  const SizedBox(height: 10),
                  bar(230, 14, const Color(0xFF1C1C1C), r: 7),
                  const Spacer(),
                  bar(double.infinity, 44, const Color(0xFF1A1A1A), r: 22),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("render update flow preview frames", (WidgetTester tester) async {
    const double fps = 15;
    const double durationSec = 16.6;
    final int totalFrames = (durationSec * fps).round();

    final Directory framesDir = Directory("build/update_preview_frames");
    if (framesDir.existsSync()) framesDir.deleteSync(recursive: true);
    framesDir.createSync(recursive: true);

    final Directory tempDir =
        Directory.systemTemp.createTempSync("nextbot_update_preview");
    debugForceAndroidDelta = true;
    debugUpdateStorageDirOverride = tempDir;
    disposeSharedUpdateFlow();
    addTearDown(() {
      disposeSharedUpdateFlow();
      debugForceAndroidDelta = false;
      debugUpdateStorageDirOverride = null;
      try {
        tempDir.deleteSync(recursive: true);
      } catch (_) {}
    });

    const ClientManifest manifest = ClientManifest(
      latest: "0.3.0",
      minVersion: "0.2.0",
      url: "https://dl.nextbot.top/NEXTBOT-0.3.0.apk",
      notes:
          "记忆架构统一升级，记忆整理更懂你；新增闹钟、叫车、机酒票务等贴心能力与农历工具，体验细节全面优化。",
      channel: "byok",
    );
    final ClientUpdateFlowController flow = sharedUpdateFlow(
      downloadUrl: manifest.url,
      version: manifest.latest,
      manifest: manifest,
    );
    // 进入差量准备态（避免点「立即升级」时 ensureSharedUpdateDownloading 真发请求）
    flow.debugSetState(
      phase: ClientUpdatePhase.downloading,
      delta: true,
      preparing: true,
    );

    tester.view.physicalSize = const Size(960, 960);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);

    final GlobalKey shotKey = GlobalKey();
    final GlobalKey<NavigatorState> navKey = GlobalKey<NavigatorState>();
    await tester.pumpWidget(
      RepaintBoundary(
        key: shotKey,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          navigatorKey: navKey,
          theme: AppTheme.of(AppThemeVariant.dark),
          home: const _PreviewBackdrop(),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));

    unawaited(
      showClientUpdateDialog(
        context: navKey.currentContext!,
        manifest: manifest,
        localVersion: "0.2.12",
        forced: false,
      ),
    );
    await tester.pump();

    const double totalBytes = 38.2 * 1024 * 1024;
    const double startMb = 1.2;
    const double endMb = 17.9;
    bool tappedUpgrade = false;

    Future<void> capture(int index) async {
      final RenderRepaintBoundary rb =
          shotKey.currentContext!.findRenderObject()! as RenderRepaintBoundary;
      final ui.Image image = await rb.toImage(pixelRatio: 2.0);
      final ByteData? data =
          await image.toByteData(format: ui.ImageByteFormat.png);
      File(
        "${framesDir.path}${Platform.pathSeparator}"
        "${index.toString().padLeft(4, "0")}.png",
      ).writeAsBytesSync(data!.buffer.asUint8List());
      image.dispose();
    }

    for (int f = 0; f < totalFrames; f += 1) {
      final double t = f / fps;
      if (t < 1.4) {
        // 发现新版本弹窗（入场动画 + 停留）
      } else if (!tappedUpgrade) {
        await tester.tap(find.text("立即升级"));
        tappedUpgrade = true;
      } else if (t < 2.75) {
        flow.debugSetState(
          phase: ClientUpdatePhase.downloading,
          delta: true,
          preparing: true,
        );
      } else if (t < 6.9) {
        final double p = ((t - 2.75) / (6.9 - 2.75)).clamp(0.0, 1.0);
        final double eased = Curves.easeInOut.transform(p);
        final int received =
            ((startMb + (endMb - startMb) * eased) * 1024 * 1024).round();
        flow.debugSetState(
          phase: ClientUpdatePhase.downloading,
          delta: true,
          received: received,
          total: totalBytes.round(),
        );
      } else if (t < 9.0) {
        final double p = ((t - 6.9) / (9.0 - 6.9)).clamp(0.0, 1.0);
        flow.debugSetState(
          phase: ClientUpdatePhase.applying,
          delta: true,
          applyingProgress: Curves.easeInOut.transform(p),
        );
      } else if (t < 11.3) {
        flow.debugSetState(phase: ClientUpdatePhase.awaitingPermission);
      } else if (t < 12.5) {
        final double p = ((t - 11.3) / (12.5 - 11.3)).clamp(0.0, 1.0);
        flow.debugSetState(
          phase: ClientUpdatePhase.applying,
          delta: true,
          applyingProgress: Curves.easeInOut.transform(p),
        );
      } else if (t < 14.2) {
        flow.debugSetState(phase: ClientUpdatePhase.launching, delta: true);
      } else {
        flow.debugSetState(phase: ClientUpdatePhase.completed, delta: true);
      }
      await tester.pump(const Duration(milliseconds: 66));
      await tester.runAsync(() async {
        await capture(f);
      });
    }
  });
}