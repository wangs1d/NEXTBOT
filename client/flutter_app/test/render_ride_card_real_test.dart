// 真实叫车卡组件渲染（RideQuoteSurfaceCard / RideQuoteDetailPage）。
//   flutter test test/render_ride_card_real_test.dart
// 输出 test/goldens/ride_card_actual_*.png
library;

import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/ride_map_3d_view.dart";
import "package:nextbot/features/chat/ride_quote_ui.dart";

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

Future<void> _save(WidgetTester tester, String name,
    {double pixelRatio = 3.0}) async {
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

List<Map<String, dynamic>> _rawOptions() => <Map<String, dynamic>>[
      <String, dynamic>{
        "optionId": "o1",
        "name": "特惠快车",
        "price": "¥9.8",
        "description": "3 分钟接驾 · 一口价",
      },
      <String, dynamic>{
        "optionId": "o2",
        "name": "快车",
        "price": "¥12.4",
        "description": "2 分钟接驾 · 一口价",
      },
      <String, dynamic>{
        "optionId": "o3",
        "name": "专车",
        "price": "¥21.0",
        "description": "4 分钟接驾 · 一口价",
      },
      <String, dynamic>{
        "optionId": "o4",
        "name": "行政级专车",
        "price": "¥28.0",
        "description": "5 分钟接驾 · 一口价",
      },
      <String, dynamic>{
        "optionId": "o5",
        "name": "六座商务专车",
        "price": "¥32.0",
        "description": "6 分钟接驾 · 一口价",
      },
      <String, dynamic>{
        "optionId": "o6",
        "name": "出租车",
        "price": "¥14.0",
        "description": "3 分钟接驾 · 打表计价",
      },
    ];

RideQuoteCopy _copy({required bool proactive, required bool dark}) {
  return proactive
      ? RideQuoteCopy(
          eventLine: "出门提醒 · 18:30 和小林吃晚饭",
          proactive: true,
          pickupLine: "当前位置 · 中华北路",
          dropoffLine: "一坐一忘 · 云岩区",
          routeLine: "18:05 出发 · 1.8 公里 · 8 分钟",
          sourceLabel: "滴滴实时报价",
          scheduleAt: DateTime.now().add(const Duration(minutes: 36)),
        )
      : const RideQuoteCopy(
          eventLine: "帮我叫车 · 现在出发",
          proactive: false,
          pickupLine: "当前位置 · 中华北路",
          dropoffLine: "龙洞堡机场 T3",
          routeLine: "12.8 公里 · 24 分钟",
          sourceLabel: "滴滴实时报价",
        );
}

class _MockMap extends StatelessWidget {
  const _MockMap({required this.dark, this.detail = false});
  final bool dark;
  final bool detail;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _MockMapPainter(dark: dark, detail: detail),
      size: Size.infinite,
    );
  }
}

class _MockMapPainter extends CustomPainter {
  _MockMapPainter({required this.dark, required this.detail});
  final bool dark;
  final bool detail;

  @override
  void paint(Canvas canvas, Size size) {
    final Rect r = Offset.zero & size;
    final Color top = dark ? const Color(0xFF1B2430) : const Color(0xFFE9EDF2);
    final Color bottom =
        dark ? const Color(0xFF10151C) : const Color(0xFFDDE4EC);
    canvas.drawRect(
      r,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[top, bottom],
        ).createShader(r),
    );
    final Color road = dark ? const Color(0xFF323F4E) : const Color(0xFFFDFEFF);
    Paint line(double w) => Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = detail ? w * 1.5 : w
      ..strokeCap = StrokeCap.round
      ..color = road;
    canvas.drawPath(
      Path()
        ..moveTo(-10, size.height * 0.42)
        ..cubicTo(size.width * 0.25, size.height * 0.34, size.width * 0.52,
            size.height * 0.48, size.width + 10, size.height * 0.30),
      line(9),
    );
    canvas.drawPath(
      Path()
        ..moveTo(size.width * 0.28, -10)
        ..cubicTo(size.width * 0.36, size.height * 0.30, size.width * 0.30,
            size.height * 0.62, size.width * 0.46, size.height + 10),
      line(8),
    );
    canvas.drawPath(
      Path()
        ..moveTo(-10, size.height * 0.64)
        ..quadraticBezierTo(size.width * 0.44, size.height * 0.58,
            size.width + 10, size.height * 0.50),
      line(3.4),
    );
    // 路线
    final List<Offset> pts = <Offset>[
      Offset(size.width * 0.15, size.height * 0.62),
      Offset(size.width * 0.32, size.height * 0.52),
      Offset(size.width * 0.46, size.height * 0.56),
      Offset(size.width * 0.62, size.height * 0.42),
      Offset(size.width * 0.84, size.height * 0.36),
    ];
    final Path route = Path()..moveTo(pts.first.dx, pts.first.dy);
    for (int i = 1; i < pts.length - 1; i++) {
      final Offset mid = Offset(
          (pts[i].dx + pts[i + 1].dx) / 2, (pts[i].dy + pts[i + 1].dy) / 2);
      route.quadraticBezierTo(pts[i].dx, pts[i].dy, mid.dx, mid.dy);
    }
    route.lineTo(pts.last.dx, pts.last.dy);
    final Color routeColor =
        dark ? const Color(0xFFF7F8FA) : const Color(0xFF111113);
    canvas.drawPath(
      route,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = detail ? 9 : 7
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = dark ? const Color(0xCC0A0C10) : Colors.white,
    );
    canvas.drawPath(
      route,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = detail ? 4.8 : 3.6
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = routeColor,
    );
    for (final Offset c in <Offset>[pts.first, pts.last]) {
      canvas.drawCircle(c, detail ? 9 : 7.5,
          Paint()..color = dark ? Colors.white : const Color(0xFF111113));
      canvas.drawCircle(c, detail ? 3.4 : 3.0,
          Paint()..color = dark ? const Color(0xFF111113) : Colors.white);
    }
  }

  @override
  bool shouldRepaint(covariant _MockMapPainter old) =>
      old.dark != dark || old.detail != detail;
}

ThemeData _theme(bool dark) => ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor:
          dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8),
      colorScheme: dark
          ? const ColorScheme.dark(
              surface: Color(0xFF1B1B1E),
              onSurface: Color(0xFFF2F2F4),
              onSurfaceVariant: Color(0xFF9A9AA2),
              outline: Color(0xFF26262B),
            )
          : const ColorScheme.light(
              surface: Color(0xFFFFFFFF),
              onSurface: Color(0xFF111112),
              onSurfaceVariant: Color(0xFF70707A),
              outline: Color(0xFFEDEDEF),
            ),
    );

Future<void> _shootSurface(
  WidgetTester tester, {
  required bool dark,
  required bool proactive,
  required int selected,
  required String file,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  final List<RideQuoteOptionView> options =
      _rawOptions().map(RideQuoteOptionView.fromRaw).toList();
  final ColorScheme cs = _theme(dark).colorScheme;
  await tester.pumpWidget(
    RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: _theme(dark),
        home: Material(
          color: dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8),
          child: Column(
            children: <Widget>[
              const SizedBox(height: 110),
              Center(
                child: SizedBox(
                  width: 328,
                  child: RideQuoteSurfaceCard(
                    cs: cs,
                    copy: _copy(proactive: proactive, dark: dark),
                    options: options,
                    selectedIndex: selected,
                    onSelected: (_) {},
                    onConfirm: (_) {},
                    onOpenDetail: () {},
                    map: _MockMap(dark: dark),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    ),
  );
  await _save(tester, file);
}

Future<void> _shootDetail(
  WidgetTester tester, {
  required bool expanded,
  required String file,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  final List<RideQuoteOptionView> options =
      _rawOptions().map(RideQuoteOptionView.fromRaw).toList();
  final ThemeData theme = _theme(true);
  await tester.pumpWidget(
    RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: theme,
        home: RideQuoteDetailPage(
          cs: theme.colorScheme,
          copy: _copy(proactive: true, dark: true),
          options: options,
          initialSelected: 1,
          initialUse3d: false,
          onSelected: (_) {},
          onConfirm: (_) => true,
          map3dBuilder: (
            RideMap3dController controller,
            List<double> avoid,
            VoidCallback onFailed,
          ) =>
              const _MockMap(dark: true, detail: true),
          map2dBuilder: () => const _MockMap(dark: true, detail: true),
          onFit2d: (_) {},
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  if (expanded) {
    await tester.drag(find.text("上拉看全部 6 种"), const Offset(0, -360));
    await tester.pumpAndSettle();
  }
  await _save(tester, file);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("actual surface dark proactive", (WidgetTester tester) async {
    await _shootSurface(tester,
        dark: true,
        proactive: true,
        selected: 1,
        file: "ride_card_actual_surface_dark.png");
  });

  testWidgets("actual surface light request", (WidgetTester tester) async {
    await _shootSurface(tester,
        dark: false,
        proactive: false,
        selected: 1,
        file: "ride_card_actual_surface_light.png");
  });

  testWidgets("actual detail collapsed", (WidgetTester tester) async {
    await _shootDetail(tester,
        expanded: false, file: "ride_card_actual_detail_dark.png");
  });

  testWidgets("actual detail expanded", (WidgetTester tester) async {
    await _shootDetail(tester,
        expanded: true, file: "ride_card_actual_detail_expanded.png");
  });
}
