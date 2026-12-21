// 车型矢量插画预览渲染：
//   flutter test test/render_ride_car_art_test.dart
// 输出 test/goldens/ride_car_art_{dark,light}.png（图标大图）
//      test/goldens/ride_car_art_card_{dark,light}.png（放进叫车报价列表后的实际效果）
library;

import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/ride_car_art.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
      r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
        Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

const List<MapEntry<RideCarStyle, String>> _kinds =
    <MapEntry<RideCarStyle, String>>[
  MapEntry<RideCarStyle, String>(RideCarStyle.hatch, "特惠快车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.sedan, "快车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.comfort, "专车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.luxury, "行政级专车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.mpv, "六座商务专车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.taxi, "出租车"),
];

TextStyle _ts(double size, FontWeight w, Color c) =>
    TextStyle(fontFamily: "MiSans", fontSize: size, fontWeight: w, color: c);

Future<void> _save(WidgetTester tester, String name, double pixelRatio) async {
  await tester.pumpAndSettle();
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(const ValueKey<String>("shot")),
    );
    final ui.Image image = await rb.toImage(pixelRatio: pixelRatio);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$name").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

Future<void> _shootSheet(WidgetTester tester, {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 2300);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);

  final Color bg = dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8);
  final Color fg = dark ? const Color(0xFFF2F2F4) : const Color(0xFF111112);
  final Color muted = dark ? const Color(0xFF9A9AA2) : const Color(0xFF70707A);

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: bg,
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text("车型图标 · 大图预览", style: _ts(18, FontWeight.w700, fg)),
              const SizedBox(height: 16),
              Expanded(
                child: GridView.count(
                  crossAxisCount: 2,
                  crossAxisSpacing: 12,
                  mainAxisSpacing: 12,
                  childAspectRatio: 1.25,
                  physics: const NeverScrollableScrollPhysics(),
                  children: <Widget>[
                    for (final MapEntry<RideCarStyle, String> k in _kinds)
                      Container(
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: dark ? const Color(0xFF1F1F23) : Colors.white,
                          borderRadius: BorderRadius.circular(16),
                          border: Border.all(
                            color: dark
                                ? Colors.white.withValues(alpha: 0.08)
                                : const Color(0xFFE6E6EB),
                          ),
                        ),
                        child: Column(
                          children: <Widget>[
                            Expanded(
                              child: Center(
                                child: RideCarArt(
                                  style: k.key,
                                  color: fg,
                                  width: 160,
                                ),
                              ),
                            ),
                            Text(k.value,
                                style: _ts(12, FontWeight.w600, muted)),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text("列表小尺寸（选中态）", style: _ts(13, FontWeight.w600, muted)),
              const SizedBox(height: 6),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: <Widget>[
                  for (final MapEntry<RideCarStyle, String> k in _kinds)
                    RideCarArt(
                        style: k.key, color: fg, width: 56, active: true),
                ],
              ),
            ],
          ),
        ),
      ),
    ),
  ));
  await _save(tester, "ride_car_art_${dark ? "dark" : "light"}.png", 3.0);
}

Future<void> _shootCard(WidgetTester tester, {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);

  final Color bg = dark ? const Color(0xFF0C0C0E) : const Color(0xFFF1F1F4);
  final Color card = dark ? const Color(0xFF18181B) : Colors.white;
  final Color fg = dark ? const Color(0xFFF2F2F4) : const Color(0xFF111112);
  final Color sub = dark ? const Color(0xFF9A9AA2) : const Color(0xFF70707A);
  final Color border = dark
      ? Colors.white.withValues(alpha: 0.09)
      : const Color(0xFF111112).withValues(alpha: 0.10);

  const List<List<String>> rows = <List<String>>[
    <String>["特惠快车", "¥18.6", "3 分钟接驾"],
    <String>["快车", "¥21.4", "2 分钟接驾"],
    <String>["专车", "¥32.8", "4 分钟接驾"],
    <String>["行政级专车", "¥45.0", "5 分钟接驾"],
    <String>["六座商务专车", "¥58.0", "6 分钟接驾"],
    <String>["出租车", "打表计价", "3 分钟接驾"],
  ];
  const int picked = 1;

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: bg,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 26, 14, 18),
          child: Align(
            alignment: Alignment.topCenter,
            child: Container(
              decoration: BoxDecoration(
                color: card,
                borderRadius: BorderRadius.circular(22),
                border: Border.all(color: border),
              ),
              padding: const EdgeInsets.fromLTRB(4, 14, 4, 12),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text("选车型", style: _ts(16, FontWeight.w700, fg)),
                        const SizedBox(height: 3),
                        Text("一坐一忘 · 云岩区 → 贵阳龙洞堡机场",
                            style: _ts(11, FontWeight.w600, sub)),
                        const SizedBox(height: 8),
                        Row(
                          children: <Widget>[
                            Icon(Icons.route_outlined, size: 12, color: sub),
                            const SizedBox(width: 5),
                            Text("12.8 公里 · 约 24 分钟",
                                style: _ts(10.5, FontWeight.w600, sub)),
                          ],
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 10),
                  for (int i = 0; i < rows.length; i++)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 7, 8, 0),
                      child: Container(
                        padding: const EdgeInsets.fromLTRB(9, 8, 12, 8),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(12),
                          color: i == picked
                              ? fg.withValues(alpha: 0.05)
                              : Colors.transparent,
                          border: Border.all(
                            color: i == picked ? fg : border,
                            width: i == picked ? 1.4 : 1,
                          ),
                        ),
                        child: Row(
                          children: <Widget>[
                            RideCarArt(
                              style: rideCarStyleFor(rows[i][0]),
                              color: fg,
                              width: 74,
                              active: i == picked,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: <Widget>[
                                  Text(rows[i][0],
                                      style: _ts(13, FontWeight.w600, fg)),
                                  const SizedBox(height: 2),
                                  Text(rows[i][2],
                                      style: _ts(10, FontWeight.w500, sub)),
                                ],
                              ),
                            ),
                            const SizedBox(width: 6),
                            Text(rows[i][1],
                                style: _ts(16.5, FontWeight.w700, fg)),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    ),
  ));
  await _save(tester, "ride_car_art_card_${dark ? "dark" : "light"}.png", 3.0);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("render ride car art sheet dark", (WidgetTester tester) async {
    await _shootSheet(tester, dark: true);
  });
  testWidgets("render ride car art sheet light", (WidgetTester tester) async {
    await _shootSheet(tester, dark: false);
  });
  testWidgets("render ride car art card dark", (WidgetTester tester) async {
    await _shootCard(tester, dark: true);
  });
  testWidgets("render ride car art card light", (WidgetTester tester) async {
    await _shootCard(tester, dark: false);
  });
}
