// 资料库「图库」分类（手机原生相册）点开大图后的全屏查看页预览（真实组件渲染 golden）：
//   flutter test test/render_library_viewer_gallery_preview_test.dart
// 输出 test/goldens/library_viewer_gallery.png。
//
// 走与相册页共用的 showAlbumViewer：纯黑全屏、顶部返回 + 「1 / 3」+ 构图 /
// 删除（进系统回收站），中间双指缩放，底部拍摄时间。
library;

import "dart:async";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/gallery/album_page.dart" show showAlbumViewer;
import "package:nextbot/features/gallery/album_sources.dart";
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

Future<void> _settle(WidgetTester tester, {int rounds = 8}) async {
  for (int i = 0; i < rounds; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 140)));
    await tester.pump(const Duration(milliseconds: 120));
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

  testWidgets("render library device album viewer",
      (WidgetTester tester) async {
    await _configure(tester);
    const String assetDir = "../../docs/design/library-ui-redesign/assets";
    final List<Uint8List> photos = <Uint8List>[
      File("$assetDir/camp6.jpg").readAsBytesSync(),
      File("$assetDir/camp1.jpg").readAsBytesSync(),
      File("$assetDir/camp2.jpg").readAsBytesSync(),
    ];
    final DateTime now = DateTime.now();
    final DateTime day = DateTime(now.year, now.month, now.day, 14, 20);
    AlbumItem item(String id, String title, DateTime t, Uint8List b) {
      return AlbumItem(
        id: id,
        title: title,
        takenAt: t,
        thumbBytes: () async => b,
        fullBytes: () async => b,
      );
    }

    final List<AlbumItem> items = <AlbumItem>[
      item("asset-1", "IMG_20261220_142001.jpg", day, photos[0]),
      item("asset-2", "IMG_20261220_142002.jpg",
          day.subtract(const Duration(minutes: 3)), photos[1]),
      item("asset-3", "IMG_20261220_142003.jpg",
          day.subtract(const Duration(minutes: 8)), photos[2]),
    ];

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

    unawaited(showAlbumViewer(
      hostCtx,
      source: const DeviceAlbumSource(),
      items: items,
      initialIndex: 0,
      onDeleted: (AlbumItem _) {},
    ));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await _settle(tester);
    expect(find.text("1 / 3"), findsOneWidget);
    // 底部工具条：构图（手动裁剪）保留；调色已整体移除。
    expect(find.text("构图"), findsOneWidget);
    expect(find.text("调色"), findsNothing);
    await _capture(tester, "gallery");
  });
}