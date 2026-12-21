// 资料库「图片」分类点开大图后的全屏查看页预览（真实组件渲染 golden）：
//   flutter test test/render_library_viewer_saved_preview_test.dart
// 输出 test/goldens/library_viewer_saved.png。
//
// 走资料库实际使用的 showImagePreviewFullScreenFromUrls：顶部来源标题 + 「1 / 3」，
// 中间跟手分页大图，底部渐变动作条：来源说明小字 + 「保存到相册」+ 圆形「分享」/「改图」。
// 图片字节经 MediaDiskCache.debugFetch 注入本地素材（与线上同一条落盘/展示链路）。
library;

import "dart:async";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/features/chat/image_preview_panel.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
      r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

Future<void> _configure(WidgetTester tester) async {
  const Size physical = Size(1170, 2532);
  const double dpr = 3.0;
  tester.view.physicalSize = physical;
  tester.view.devicePixelRatio = dpr;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);
}

Future<void> _settle(WidgetTester tester, {int rounds = 10}) async {
  for (int i = 0; i < rounds; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 160)));
    await tester.pump(const Duration(milliseconds: 140));
  }
}

Future<void> _capture(WidgetTester tester, String name) async {
  const Key shotKey = ValueKey<String>("library_viewer_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/library_viewer_$name.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  testWidgets("render library saved image viewer",
      (WidgetTester tester) async {
    await _configure(tester);
    const String assetDir = "../../docs/design/library-ui-redesign/assets";
    final Map<String, Uint8List> bytesByPath = <String, Uint8List>{
      "camp6.jpg": File("$assetDir/camp6.jpg").readAsBytesSync(),
      "camp1.jpg": File("$assetDir/camp1.jpg").readAsBytesSync(),
      "camp2.jpg": File("$assetDir/camp2.jpg").readAsBytesSync(),
    };
    // 与线上同一条链路：CachedMediaImage → MediaDiskCache 落盘 → Image.file。
    MediaDiskCache.debugFetch =
        (Uri uri, Map<String, String>? headers) async {
      final String name = uri.pathSegments.isEmpty
          ? ""
          : uri.pathSegments.last;
      final Uint8List data =
          bytesByPath[name] ?? bytesByPath["camp6.jpg"]!;
      return http.Response.bytes(
        data,
        200,
        headers: const <String, String>{"content-type": "image/jpeg"},
      );
    };
    addTearDown(() => MediaDiskCache.debugFetch = null);

    // 先把三张素材走真实落盘链路写进磁盘缓存（runAsync 内才能完成真实 I/O），
    // CachedMediaImage 挂载时 peekFile 同步命中 → 首帧直接出图。
    const List<String> urls = <String>[
      "https://preview.local/camp6.jpg",
      "https://preview.local/camp1.jpg",
      "https://preview.local/camp2.jpg",
    ];
    await tester.runAsync(() async {
      for (final String u in urls) {
        await MediaDiskCache.instance.fileFor(u);
      }
    });

    const Key shotKey = ValueKey<String>("library_viewer_shot");
    late BuildContext hostCtx;
    await tester.pumpWidget(RepaintBoundary(
      key: shotKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: MobileTheme.dark,
        home: Builder(builder: (BuildContext c) {
          hostCtx = c;
          return const Scaffold(backgroundColor: Colors.black);
        }),
      ),
    ));
    await tester.pump();

    unawaited(showImagePreviewFullScreenFromUrls(
      hostCtx,
      urls: const <String>[
        "https://preview.local/camp6.jpg",
        "https://preview.local/camp1.jpg",
        "https://preview.local/camp2.jpg",
      ],
      index: 0,
      source: "周末露营计划",
      captions: const <String>[
        "AI 生成 · 来自 周末露营计划 · 12-20 14:20",
        "AI 生成 · 来自 周末露营计划 · 12-20 14:21",
        "AI 生成 · 来自 周末露营计划 · 12-20 14:22",
      ],
      onEdit: (int i, String url) async {},
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await _settle(tester);
    expect(find.text("周末露营计划"), findsOneWidget);
    expect(find.text("1 / 3"), findsOneWidget);
    expect(find.text("保存到相册"), findsOneWidget);
    expect(find.text("分享"), findsOneWidget);
    expect(find.text("改图"), findsOneWidget);
    await _capture(tester, "saved");
  });
}