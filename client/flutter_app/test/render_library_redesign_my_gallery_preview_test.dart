// 资料库「图库」筛选 chip 预览图（真实组件渲染 golden）：
//   flutter test test/render_library_redesign_my_gallery_preview_test.dart
// 输出 test/goldens/library_redesign_my_gallery.png。
//
// 断言：「图库」chip 只收用户自己拍（source=camera）/ 从相册选（source=gallery）
// 的照片（样机里 8 张图有 3 张实拍 + 早前 1 张相册 = 4 张），AI 生成的图片只在
// 「图片」分类里出现；图库沿用按日期分段 3 列网格 + 「选择」批量保存到相册。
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
    File("${dir.path}/library_redesign_my_gallery.png")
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

  testWidgets("render library redesign my gallery", (WidgetTester tester) async {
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
    // 切到「图库」chip：日期分段 3 列网格，仅含用户实拍 / 相册照片。
    await tester.tap(find.text("图库").first);
    await tester.pump(const Duration(milliseconds: 400));
    await _settle(tester);
    // 只有用户照片角标：3 张实拍 + 1 张相册；AI 生成的不在「图库」里。
    expect(find.text("实拍"), findsNWidgets(3));
    expect(find.text("相册"), findsOneWidget);
    expect(find.text("今天"), findsOneWidget);
    expect(find.text("选择"), findsOneWidget);
    // 9 个格子：今天 3 张 + 5 天前 1 张 = 4 个图片格（AI 图不进图库）。
    expect(find.text("4"), findsWidgets);
    await _capture(tester, "my_gallery");
    // 多选态：点「选择」→ 每个格子出现勾选圈，底部出现批量保存条。
    await tester.tap(find.text("选择"));
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text("保存到相册"), findsOneWidget);
    expect(find.text("已选 0 张"), findsOneWidget);
    // 退出多选 → 切「图片」：只含保存进资料库的图片（图搜转存 / AI 生成等），
    // 与「图库」互斥，不再出现实拍 / 相册角标。
    await tester.tap(find.text("完成"));
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(find.text("图片"));
    await tester.pump(const Duration(milliseconds: 400));
    await _settle(tester);
    expect(find.text("实拍"), findsNothing);
    expect(find.text("相册"), findsNothing);
    expect(find.text("选择"), findsOneWidget);
  });
}