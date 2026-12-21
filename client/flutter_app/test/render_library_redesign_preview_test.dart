// 资料库改版预览图（真实组件渲染 golden）：
//   flutter test test/render_library_redesign_preview_test.dart
// 输出 test/goldens/library_redesign_{light,dark,gallery}.png；空态单独在
// render_library_redesign_empty_preview_test.dart（页面缓存跨用例共享）。
//
// 同时作为改版的布局冒烟测试：四类卡片（行程大卡 / 相册卡 / 文件行卡 /
// 笔记卡）同屏不溢出，图片分类进入按日期分段图库，点「选择」出现批量保存条。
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

String _iso(DateTime t) => t.toUtc().toIso8601String();

Map<String, dynamic> _richLibraryBody() {
  final DateTime now = DateTime.now();
  final DateTime today = DateTime(now.year, now.month, now.day, 14, 20);
  final DateTime earlier = today.subtract(const Duration(days: 5));
  Map<String, dynamic> img(String name, DateTime at, String source) =>
      <String, dynamic>{
        "name": name,
        "url": "/agent/images/u/$name",
        "updatedAt": _iso(at),
        "size": 182000,
        "source": source,
      };
  return <String, dynamic>{
    "ok": true,
    "groups": <Map<String, dynamic>>[
      <String, dynamic>{
        "sessionId": "s-camp",
        "title": "周末露营计划",
        "updatedAt": _iso(today),
        "items": <String, dynamic>{
          "files": <Map<String, dynamic>>[
            <String, dynamic>{
              "name": "露营装备清单.pdf",
              "size": 1258291,
              "updatedAt": _iso(today.subtract(const Duration(minutes: 5))),
            },
          ],
          "images": <Map<String, dynamic>>[
            for (int i = 1; i <= 8; i++)
              img(
                "1-aaaaaaaa$i.png",
                today.subtract(Duration(minutes: 30 - i)),
                i <= 3 ? "camera" : "generated",
              ),
          ],
          "notes": <Map<String, dynamic>>[
            <String, dynamic>{
              "id": "n-camp",
              "title": "露营采购清单",
              "category": "笔记",
              "updatedAt": _iso(today.subtract(const Duration(minutes: 15))),
              "preview": "帐篷防潮垫 ×1、卡式炉气罐 ×4、驱蚊液、垃圾袋…",
            },
          ],
        },
      },
      <String, dynamic>{
        "sessionId": "s-trip",
        "title": "黔西南行程",
        "updatedAt": _iso(today.subtract(const Duration(hours: 2))),
        "items": <String, dynamic>{
          "travelPlans": <Map<String, dynamic>>[
            <String, dynamic>{
              "planId": "p-wfl",
              "title": "黔西南 · 5 天 4 晚",
              "destination": "黔西南",
              "dayCount": 5,
              "stopCount": 4,
              "startDate": "12.24",
              "endDate": "12.28",
              "createdAt":
                  today.subtract(const Duration(hours: 2)).millisecondsSinceEpoch,
            },
          ],
        },
      },
      <String, dynamic>{
        "sessionId": "s-old",
        "title": "",
        "updatedAt": _iso(earlier),
        "items": <String, dynamic>{
          "images": <Map<String, dynamic>>[
            img("2-bbbbbbbb1.png", earlier, "generated"),
            img("2-bbbbbbbb2.png", earlier, "gallery"),
          ],
          "notes": <Map<String, dynamic>>[
            <String, dynamic>{
              "id": "n-old",
              "title": "旅行摄影要点",
              "category": "笔记",
              "updatedAt": _iso(earlier),
              "preview": "清晨和傍晚光线最柔和，拍峰林记得带长焦。",
            },
          ],
        },
      },
    ],
  };
}

class _PhoneShot extends StatelessWidget {
  const _PhoneShot({
    required this.child,
    required this.dark,
    required this.shotKey,
  });

  final Widget child;
  final bool dark;
  final Key shotKey;

  @override
  Widget build(BuildContext context) {
    return RepaintBoundary(
      key: shotKey,
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: dark ? MobileTheme.dark : MobileTheme.light,
        home: Material(
          color: MobileTheme.of(context).background,
          child: child,
        ),
      ),
    );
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

/// 让真实文件 I/O（归档 / 页面缓存）与 mock 回包在 fake 时钟外跑完，再推进帧。
Future<void> _settle(WidgetTester tester) async {
  await tester.pump(const Duration(seconds: 3));
  for (int i = 0; i < 4; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 120)));
    await tester.pump(const Duration(milliseconds: 300));
  }
}

Future<void> _capture(WidgetTester tester, String name) async {
  const Key shotKey = ValueKey<String>("library_redesign_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/library_redesign_$name.png")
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

  testWidgets("render library redesign light", (WidgetTester tester) async {
    await _configure(tester);
    const Key shotKey = ValueKey<String>("library_redesign_shot");
    await tester.pumpWidget(_PhoneShot(
      dark: false,
      shotKey: shotKey,
      child: MobileLibraryPage(
        client: _MockJsonHttp(_richLibraryBody()),
        onGoToChat: (_) {},
        onEditImage: (_, __) async {},
      ),
    ));
    await _settle(tester);
    expect(find.text("资料库"), findsOneWidget);
    expect(find.text("周末露营计划"), findsWidgets);
    expect(find.text("8 张图片"), findsOneWidget);
    expect(find.text("露营装备清单.pdf"), findsOneWidget);
    expect(find.text("看行程"), findsOneWidget);
    await _capture(tester, "light");

    // 图片分类 → 按日期分段图库（「今天」+「选择」）。
    await tester.tap(find.text("图片").first);
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text("选择"), findsOneWidget);
    expect(find.text("今天"), findsOneWidget);
    await _capture(tester, "gallery");
    // 进多选 → 底部批量保存条。
    await tester.tap(find.text("选择"));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.drag(find.text("今天"), const Offset(0, -1200));
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text("保存到相册"), findsOneWidget);
    expect(find.text("已选 0 张"), findsOneWidget);
  });
}
