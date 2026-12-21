// 资料库改版空态预览图（真实组件渲染 golden）：
//   flutter test test/render_library_redesign_empty_preview_test.dart
// 输出 test/goldens/library_redesign_empty.png。
//
// 单独成文件：页面缓存 / 本地归档跨用例共享，空态必须在不被其它用例写入
// 清单兜底的环境里跑。
library;

import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/mobile_ui/mobile_library_page.dart";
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

class _MockJsonHttp extends http.BaseClient {
  _MockJsonHttp(this.body);

  final Map<String, dynamic> body;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(body))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
      request: request,
    );
  }
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump(const Duration(seconds: 3));
  for (int i = 0; i < 4; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump(const Duration(milliseconds: 300));
  }
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  testWidgets("render library redesign empty", (WidgetTester tester) async {
    const Size physical = Size(1170, 2532);
    const double dpr = 3.0;
    tester.view.physicalSize = physical;
    tester.view.devicePixelRatio = dpr;
    tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
    addTearDown(tester.view.reset);

    const Key shotKey = ValueKey<String>("library_redesign_shot");
    await tester.pumpWidget(RepaintBoundary(
      key: shotKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: MobileTheme.light,
        home: Builder(
          builder: (BuildContext context) => Material(
            color: MobileTheme.of(context).background,
            child: MobileLibraryPage(
              client: _MockJsonHttp(
                  <String, dynamic>{"ok": true, "groups": <dynamic>[]}),
              onGoToChat: (_) {},
            ),
          ),
        ),
      ),
    ));
    await _settle(tester);
    expect(find.text("这里会收好你的每一份产出"), findsOneWidget);
    expect(find.text("试试这样对它说"), findsOneWidget);
    expect(find.text("去对话，让它帮你做点什么"), findsOneWidget);

    await tester.runAsync(() async {
      final RenderRepaintBoundary rb =
          tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
      final ui.Image image = await rb.toImage(pixelRatio: 3.0);
      final ByteData? bytes =
          await image.toByteData(format: ui.ImageByteFormat.png);
      final Directory dir = Directory("test/goldens");
      if (!dir.existsSync()) dir.createSync(recursive: true);
      File("${dir.path}/library_redesign_empty.png")
          .writeAsBytesSync(bytes!.buffer.asUint8List());
      image.dispose();
    });
  });
}