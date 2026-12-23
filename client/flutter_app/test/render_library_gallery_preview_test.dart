// 图库大类总览 / 分类详情 / 手动构图编辑器 效果图（真实组件渲染 golden）：
//   flutter test test/render_library_gallery_preview_test.dart
// 输出 test/goldens/library_gallery_categories.png、
//      test/goldens/library_gallery_video.png、test/goldens/crop_editor.png。
library;

import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/features/gallery/album_sources.dart";
import "package:nextbot/features/gallery/recrop_sheet.dart";
import "package:nextbot/mobile_ui/mobile_library_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "helpers/temp_path_provider.dart";

class _EmptyLibraryHttp extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(<String, dynamic>{
        "ok": true,
        "groups": <dynamic>[],
      }))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
      request: request,
    );
  }
}

class _FakeDeviceSource extends AlbumSource {
  _FakeDeviceSource(this.items);

  final List<AlbumItem> items;

  @override
  String get id => "device";

  @override
  String get label => "手机相册";

  @override
  IconData get icon => Icons.smartphone_outlined;

  @override
  bool get canDelete => true;

  @override
  Future<AlbumSourcePage> load({String? pageToken}) async =>
      AlbumSourcePage(items: items);

  @override
  Future<List<AlbumItem>> loadAll() async => items;

  @override
  void invalidateCache() {}
}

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

Future<void> _settle(WidgetTester tester, {int rounds = 5}) async {
  await tester.pump(const Duration(milliseconds: 200));
  for (int i = 0; i < rounds; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 100)));
    await tester.pump(const Duration(milliseconds: 120));
  }
}

Future<void> _capture(WidgetTester tester, String shotKeyName, String name) async {
  final Key shotKey = ValueKey<String>(shotKeyName);
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$name")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

List<AlbumItem> _sampleItems() {
  const String assetDir = "../../docs/design/library-ui-redesign/assets";
  Uint8List read(String name) =>
      File("$assetDir/$name").readAsBytesSync();
  final DateTime now = DateTime.now();
  final DateTime today = DateTime(now.year, now.month, now.day, 15, 20);
  final DateTime yesterday = today.subtract(const Duration(days: 1));
  final DateTime earlier = today.subtract(const Duration(days: 4));

  AlbumItem photo(String id, String name, String file, DateTime t,
      {bool screenshot = false}) {
    final Uint8List bytes = read(file);
    return AlbumItem(
      id: id,
      title: name,
      takenAt: t,
      isScreenshot: screenshot,
      thumbBytes: () async => bytes,
      fullBytes: () async => bytes,
    );
  }

  AlbumItem video(String id, String name, String thumb, DateTime t, int sec) {
    final Uint8List bytes = read(thumb);
    return AlbumItem(
      id: id,
      title: name,
      takenAt: t,
      isVideo: true,
      duration: Duration(seconds: sec),
      thumbBytes: () async => bytes,
      fullBytes: () async => bytes,
    );
  }

  return <AlbumItem>[
    photo("p1", "IMG_20261221_151001.jpg", "camp1.jpg",
        today.subtract(const Duration(minutes: 6))),
    photo("p2", "IMG_20261221_150203.jpg", "camp2.jpg",
        today.subtract(const Duration(minutes: 18))),
    video("v1", "VID_20261221_145530.mp4", "camp3.jpg",
        today.subtract(const Duration(minutes: 25)), 32),
    photo("s1", "Screenshot_20261221-144001.png", "camp4.jpg",
        today.subtract(const Duration(minutes: 40)), screenshot: true),
    photo("p3", "IMG_20261220_183000.jpg", "camp5.jpg",
        yesterday.subtract(const Duration(hours: 1))),
    video("v2", "VID_20261220_175501.mp4", "camp6.jpg",
        yesterday.subtract(const Duration(hours: 2)), 125),
    photo("s2", "Screenshot_20261217-092015.png", "camp7.jpg",
        earlier.subtract(const Duration(hours: 3)), screenshot: true),
    photo("p4", "IMG_20261217_081500.jpg", "camp8.jpg",
        earlier.subtract(const Duration(hours: 5))),
  ];
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  tearDown(() {
    debugAlbumSourcesOverride = null;
  });

  testWidgets("render gallery categories and category detail",
      (WidgetTester tester) async {
    await _configure(tester);
    debugAlbumSourcesOverride = <AlbumSource>[
      _FakeDeviceSource(_sampleItems()),
    ];
    const Key shotKey = ValueKey<String>("gallery_preview_shot");
    await tester.pumpWidget(RepaintBoundary(
      key: shotKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: MobileTheme.light,
        home: MobileLibraryPage(
          client: _EmptyLibraryHttp(),
          onGoToChat: (_) {},
          onEditImage: (_, __) async {},
        ),
      ),
    ));
    await _settle(tester);
    await tester.tap(find.text("图库").first);
    await _settle(tester);

    // 大类总览：全部 / 图片 / 视频 / 截图 四张卡片 + 数量。
    expect(find.text("全部"), findsWidgets);
    expect(find.text("图片"), findsWidgets);
    expect(find.text("视频"), findsOneWidget);
    expect(find.text("截图"), findsOneWidget);
    expect(find.text("8 项"), findsOneWidget);
    expect(find.text("4 张"), findsOneWidget);
    expect(find.text("2 个视频"), findsOneWidget);
    await _capture(tester, "gallery_preview_shot", "library_gallery_categories.png");

    // 点进「视频」分类：返回图库 + 分类名 + 日期分段网格（带时长角标）。
    await tester.tap(find.text("视频"));
    await _settle(tester);
    expect(find.text("2 个视频"), findsOneWidget);
    expect(find.text("0:32"), findsOneWidget);
    expect(find.text("2:05"), findsOneWidget);
    await _capture(tester, "gallery_preview_shot", "library_gallery_video.png");
  });

  testWidgets("render manual crop editor", (WidgetTester tester) async {
    await _configure(tester);
    const String assetDir = "../../docs/design/library-ui-redesign/assets";
    final Uint8List bytes = File("$assetDir/camp1.jpg").readAsBytesSync();
    const Key shotKey = ValueKey<String>("crop_editor_shot");
    await tester.pumpWidget(RepaintBoundary(
      key: shotKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: MobileTheme.dark,
        home: RecropSheet(bytes: bytes),
      ),
    ));
    await _settle(tester, rounds: 8);
    expect(find.text("构图"), findsOneWidget);
    expect(find.text("自由"), findsOneWidget);
    expect(find.text("1:1"), findsOneWidget);
    expect(find.text("旋转"), findsOneWidget);
    expect(find.text("镜像"), findsOneWidget);
    expect(find.text("还原"), findsOneWidget);
    expect(find.text("调色"), findsNothing);
    // 选 1:1 显示居中裁剪框（框外压暗 + 四角手柄 + 三分线）。
    await tester.tap(find.text("1:1"));
    await _settle(tester, rounds: 3);
    await _capture(tester, "crop_editor_shot", "crop_editor.png");
  });
}