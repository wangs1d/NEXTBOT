// 车型矢量插画预览渲染：
//   flutter test test/render_ride_car_art_test.dart
// 输出 test/goldens/ride_car_art_{dark,light}.png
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
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

const List<MapEntry<RideCarStyle, String>> _kinds =
    <MapEntry<RideCarStyle, String>>[
  MapEntry<RideCarStyle, String>(RideCarStyle.hatch, "特惠快车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.sedan, "快车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.comfort, "专车"),
  MapEntry<RideCarStyle, String>(RideCarStyle.mpv, "六座商务"),
  MapEntry<RideCarStyle, String>(RideCarStyle.taxi, "出租车"),
];

Future<void> _shoot(WidgetTester tester, {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 1900);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);

  final Color bg = dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8);
  final Color fg = dark ? const Color(0xFFF2F2F4) : const Color(0xFF111112);
  final Color muted = dark ? const Color(0xFF9A9AA2) : const Color(0xFF70707A);

  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
    ),
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: ColoredBox(
        color: bg,
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text("车型图标 · 大图预览",
                  style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700, color: fg)),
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
                                style: TextStyle(
                                    fontSize: 12,
                                    fontWeight: FontWeight.w600,
                                    color: muted)),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text("列表小尺寸（74px，选中态）",
                  style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: muted)),
              const SizedBox(height: 6),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: <Widget>[
                  for (final MapEntry<RideCarStyle, String> k in _kinds)
                    RideCarArt(style: k.key, color: fg, width: 56, active: true),
                ],
              ),
            ],
          ),
        ),
      ),
    ),
  ));
  await tester.pumpAndSettle();

  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(const ValueKey<String>("shot")),
    );
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/ride_car_art_${dark ? "dark" : "light"}.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("render ride car art dark", (WidgetTester tester) async {
    await _shoot(tester, dark: true);
  });
  testWidgets("render ride car art light", (WidgetTester tester) async {
    await _shoot(tester, dark: false);
  });
}