// 统一叫车卡（出门提醒主动叫车 / 用户主动叫车）设计稿渲染：
//   flutter test test/render_ride_card_design_test.dart
// 输出 test/goldens/ride_card_unified_{dark_proactive,dark_request,light_request}.png
//      test/goldens/ride_car_art_color_{dark,light}.png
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

TextStyle _ts(
  double size,
  FontWeight w,
  Color c, {
  double? height,
  double? letterSpacing,
}) =>
    TextStyle(
      fontFamily: "MiSans",
      fontSize: size,
      fontWeight: w,
      color: c,
      height: height,
      letterSpacing: letterSpacing,
    );

Future<void> _save(
  WidgetTester tester,
  String name, {
  double pixelRatio = 3.0,
}) async {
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

// ═══════════════════════ 配色 Token ═══════════════════════

class _Tok {
  _Tok(this.dark);
  final bool dark;

  Color get pageBg => dark ? const Color(0xFF0A0A0C) : const Color(0xFFF0F1F4);
  Color get card => dark ? const Color(0xFF161619) : Colors.white;
  Color get cardBorder =>
      dark ? Colors.white.withValues(alpha: 0.09) : const Color(0xFFE4E5EA);
  Color get fg => dark ? const Color(0xFFF5F5F7) : const Color(0xFF111113);
  Color get sub => dark ? const Color(0xFFA1A1AA) : const Color(0xFF6E6E78);
  Color get muted => dark ? const Color(0xFF74747E) : const Color(0xFF9A9AA4);
  Color get hairline =>
      dark ? Colors.white.withValues(alpha: 0.075) : const Color(0x12000000);
  Color get rowIdleBorder =>
      dark ? Colors.white.withValues(alpha: 0.08) : const Color(0xFFE8E9ED);
  Color get rowPickedBg =>
      dark ? Colors.white.withValues(alpha: 0.055) : const Color(0xFFF6F6F8);
  Color get rowPickedBorder =>
      dark ? Colors.white.withValues(alpha: 0.55) : const Color(0xFF17171A);
  Color get ctaBg => dark ? Colors.white : const Color(0xFF111113);
  Color get ctaFg => dark ? const Color(0xFF0C0C0E) : Colors.white;
  Color get glassBg => dark ? const Color(0xE017171B) : const Color(0xF2FFFFFF);
  Color get glassBorder =>
      dark ? Colors.white.withValues(alpha: 0.11) : const Color(0x14000000);
  Color get chipBg => dark ? const Color(0x99101114) : const Color(0xE6FFFFFF);
  Color get chipBorder =>
      dark ? Colors.white.withValues(alpha: 0.16) : const Color(0x1A000000);

  Color get mapBgTop =>
      dark ? const Color(0xFF1B2430) : const Color(0xFFE9EDF2);
  Color get mapBgBottom =>
      dark ? const Color(0xFF10151C) : const Color(0xFFDDE4EC);
  Color get mapWater =>
      dark ? const Color(0xFF1D374B) : const Color(0xFFC4DAE8);
  Color get mapBlockA =>
      dark ? const Color(0xFF222C38) : const Color(0xFFE2E7ED);
  Color get mapBlockB =>
      dark ? const Color(0xFF1C2530) : const Color(0xFFECEFF4);
  Color get mapRoad => dark ? const Color(0xFF323F4E) : const Color(0xFFFDFEFF);
  Color get mapRoadMinor =>
      dark ? const Color(0xFF28333F) : const Color(0xFFF4F7FA);
  Color get mapLabel =>
      dark ? const Color(0xFF8592A1) : const Color(0xFF7C8590);
  Color get mapBldSide =>
      dark ? const Color(0xFF1A222D) : const Color(0xFFD3DAE3);
  Color get mapBldTop =>
      dark ? const Color(0xFF2C3745) : const Color(0xFFF4F7FA);
  Color get route => dark ? const Color(0xFFF7F8FA) : const Color(0xFF111113);
  Color get routeCasing => dark ? const Color(0xCC0A0C10) : Colors.white;
  Color get markerFill => dark ? Colors.white : const Color(0xFF111113);
  Color get markerInk => dark ? const Color(0xFF111113) : Colors.white;
}

// ═══════════════════════ 高德 3D 地图示意 ═══════════════════════

class _AmapMock extends StatelessWidget {
  const _AmapMock({required this.tok});
  final _Tok tok;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _AmapMockPainter(tok),
      size: Size.infinite,
    );
  }
}

class _AmapMockPainter extends CustomPainter {
  _AmapMockPainter(this.t);
  final _Tok t;

  Offset _p(Size s, double x, double y) => Offset(s.width * x, s.height * y);

  void _label(Canvas c, Size s, String text, double x, double y,
      {double angle = 0, double size = 8.5}) {
    final TextPainter tp = TextPainter(
      text: TextSpan(
        text: text,
        style: TextStyle(
          fontFamily: "MiSans",
          fontSize: size,
          fontWeight: FontWeight.w600,
          color: t.mapLabel,
          letterSpacing: 0.3,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    c.save();
    c.translate(s.width * x, s.height * y);
    c.rotate(angle);
    tp.paint(c, Offset(-tp.width / 2, -tp.height / 2));
    c.restore();
  }

  void _building(Canvas c, Size s, double x, double y, double w, double h) {
    // 俯视 45° 的简化楼体：顶面 + 正侧面
    final double dx = w * 0.30;
    final Offset top = _p(s, x + dx * 0.35, y - h);
    final Offset baseL = _p(s, x, y);
    final Offset baseR = _p(s, x + w, y);
    final Offset topL = _p(s, x + dx * 0.15, y - h);
    final Offset topR = _p(s, x + w + dx * 0.15, y - h * 0.94);
    final Offset topBack = _p(s, x + dx * 0.95, y - h * 0.72);
    c.drawPath(
      Path()
        ..moveTo(baseL.dx, baseL.dy)
        ..lineTo(baseR.dx, baseR.dy)
        ..lineTo(topR.dx, topR.dy)
        ..lineTo(topL.dx, topL.dy)
        ..close(),
      Paint()..color = t.mapBldSide,
    );
    c.drawPath(
      Path()
        ..moveTo(topL.dx, topL.dy)
        ..lineTo(topR.dx, topR.dy)
        ..lineTo(topBack.dx, topBack.dy)
        ..lineTo(top.dx, top.dy)
        ..close(),
      Paint()..color = t.mapBldTop,
    );
  }

  @override
  void paint(Canvas canvas, Size size) {
    final Rect r = Offset.zero & size;
    canvas.drawRect(
      r,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[t.mapBgTop, t.mapBgBottom],
        ).createShader(r),
    );

    // 水系
    final Path river = Path()
      ..moveTo(size.width * 0.05, size.height * 0.82)
      ..cubicTo(size.width * 0.20, size.height * 0.64, size.width * 0.26,
          size.height * 0.52, size.width * 0.42, size.height * 0.44)
      ..cubicTo(size.width * 0.58, size.height * 0.36, size.width * 0.72,
          size.height * 0.26, size.width * 0.92, size.height * 0.10)
      ..lineTo(size.width * 1.02, size.height * 0.18)
      ..cubicTo(size.width * 0.82, size.height * 0.34, size.width * 0.66,
          size.height * 0.44, size.width * 0.50, size.height * 0.52)
      ..cubicTo(size.width * 0.34, size.height * 0.60, size.width * 0.28,
          size.height * 0.74, size.width * 0.16, size.height * 0.90)
      ..close();
    canvas.drawPath(river, Paint()..color = t.mapWater);

    // 街区
    final List<List<double>> blocks = <List<double>>[
      <double>[0.02, 0.32, 0.22, 0.16, -0.16],
      <double>[0.25, 0.26, 0.20, 0.13, 0.10],
      <double>[0.50, 0.25, 0.18, 0.12, -0.08],
      <double>[0.72, 0.20, 0.23, 0.15, 0.08],
      <double>[0.04, 0.55, 0.17, 0.12, 0.05],
      <double>[0.55, 0.55, 0.24, 0.10, -0.06],
      <double>[0.32, 0.60, 0.16, 0.10, 0.12],
    ];
    for (int i = 0; i < blocks.length; i++) {
      final List<double> b = blocks[i];
      canvas.save();
      canvas.translate(size.width * b[0], size.height * b[1]);
      canvas.rotate(b[4]);
      final RRect rr = RRect.fromRectAndRadius(
        Rect.fromLTWH(0, 0, size.width * b[2], size.height * b[3]),
        const Radius.circular(3),
      );
      canvas.drawRRect(
          rr, Paint()..color = i.isEven ? t.mapBlockA : t.mapBlockB);
      canvas.restore();
    }

    // 道路
    final Paint road = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 9.5
      ..strokeCap = StrokeCap.round
      ..color = t.mapRoad;
    final Paint roadMinor = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4.0
      ..strokeCap = StrokeCap.round
      ..color = t.mapRoadMinor;
    final Path mainRoad1 = Path()
      ..moveTo(-10, size.height * 0.40)
      ..cubicTo(size.width * 0.22, size.height * 0.34, size.width * 0.50,
          size.height * 0.46, size.width + 10, size.height * 0.30);
    final Path mainRoad2 = Path()
      ..moveTo(size.width * 0.26, -10)
      ..cubicTo(size.width * 0.34, size.height * 0.30, size.width * 0.30,
          size.height * 0.62, size.width * 0.44, size.height + 10);
    final Path minor1 = Path()
      ..moveTo(-10, size.height * 0.56)
      ..quadraticBezierTo(size.width * 0.44, size.height * 0.50,
          size.width + 10, size.height * 0.44);
    final Path minor2 = Path()
      ..moveTo(size.width * 0.68, -10)
      ..quadraticBezierTo(size.width * 0.62, size.height * 0.34,
          size.width * 0.74, size.height + 10);
    canvas.drawPath(minor1, roadMinor);
    canvas.drawPath(minor2, roadMinor);
    canvas.drawPath(mainRoad1, road);
    canvas.drawPath(mainRoad2, road);

    // 3D 楼群（底部和右侧）
    for (final List<double> b in <List<double>>[
      <double>[0.06, 0.96, 0.09, 0.18],
      <double>[0.19, 0.99, 0.08, 0.12],
      <double>[0.74, 0.94, 0.09, 0.16],
      <double>[0.86, 0.90, 0.08, 0.20],
      <double>[0.60, 0.98, 0.07, 0.10],
      <double>[0.92, 0.74, 0.06, 0.13],
      <double>[0.02, 0.78, 0.06, 0.12],
    ]) {
      _building(canvas, size, b[0], b[1], b[2], b[3]);
    }

    // 地名
    _label(canvas, size, "中华北路", 0.52, 0.35, angle: -0.20);
    _label(canvas, size, "延安中路", 0.22, 0.30, angle: 0.10, size: 8);
    _label(canvas, size, "云岩区", 0.82, 0.19, size: 9);
    _label(canvas, size, "喷水池", 0.62, 0.47, size: 7.5);

    // 路线
    final List<Offset> pts = <Offset>[
      _p(size, 0.14, 0.54),
      _p(size, 0.24, 0.49),
      _p(size, 0.34, 0.55),
      _p(size, 0.45, 0.43),
      _p(size, 0.56, 0.46),
      _p(size, 0.67, 0.32),
      _p(size, 0.84, 0.25),
    ];
    Path routePath = Path()..moveTo(pts.first.dx, pts.first.dy);
    for (int i = 1; i < pts.length - 1; i++) {
      final Offset mid = Offset(
          (pts[i].dx + pts[i + 1].dx) / 2, (pts[i].dy + pts[i + 1].dy) / 2);
      routePath.quadraticBezierTo(pts[i].dx, pts[i].dy, mid.dx, mid.dy);
    }
    routePath.lineTo(pts.last.dx, pts.last.dy);

    // 路线发光 / 描边 / 主线
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 11
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.route.withValues(alpha: t.dark ? 0.14 : 0.10)
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 4),
    );
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 7.2
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.routeCasing,
    );
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 4.2
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.route,
    );

    // 起点 / 终点标记
    _marker(canvas, pts.first, origin: true);
    _marker(canvas, pts.last, origin: false);
  }

  void _marker(Canvas canvas, Offset c, {required bool origin}) {
    // 光圈
    canvas.drawCircle(
      c,
      11.5,
      Paint()..color = t.route.withValues(alpha: t.dark ? 0.16 : 0.10),
    );
    canvas.drawCircle(
      c,
      8.6,
      Paint()..color = t.markerFill,
    );
    if (origin) {
      canvas.drawCircle(c, 3.4, Paint()..color = t.markerInk);
    } else {
      // 终点：圆 + 下方小尖角（定位针）
      canvas.drawPath(
        Path()
          ..moveTo(c.dx - 4.2, c.dy + 5.6)
          ..lineTo(c.dx, c.dy + 12.5)
          ..lineTo(c.dx + 4.2, c.dy + 5.6)
          ..close(),
        Paint()..color = t.markerFill,
      );
      canvas.drawCircle(c, 3.0, Paint()..color = t.markerInk);
    }
  }

  @override
  bool shouldRepaint(covariant _AmapMockPainter old) => old.t.dark != t.dark;
}

// ═══════════════════════ 统一叫车卡 ═══════════════════════

class _RideOption {
  const _RideOption(this.name, this.price, this.sub, this.style);
  final String name;
  final String price;
  final String sub;
  final RideCarStyle style;
}

class _UnifiedCard extends StatelessWidget {
  const _UnifiedCard({
    required this.dark,
    required this.proactive,
    required this.eventLine,
    required this.countdown,
    required this.pickup,
    required this.dropoff,
    required this.routeLine,
    required this.options,
    required this.selected,
  });

  final bool dark;
  final bool proactive;
  final String eventLine;
  final String countdown;
  final String pickup;
  final String dropoff;
  final String routeLine;
  final List<_RideOption> options;
  final int selected;

  @override
  Widget build(BuildContext context) {
    final _Tok t = _Tok(dark);
    final _RideOption pickedOpt = options[selected];
    return Container(
      width: 362,
      decoration: BoxDecoration(
        color: t.card,
        borderRadius: BorderRadius.circular(26),
        border: Border.all(color: t.cardBorder),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? 0.55 : 0.14),
            blurRadius: 28,
            offset: const Offset(0, 14),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          // ── 顶部：高德 3D 路线图 ──
          SizedBox(
            height: 252,
            child: Stack(
              children: <Widget>[
                Positioned.fill(child: _AmapMock(tok: t)),
                // 顶部压暗，保证胶囊可读
                Positioned(
                  left: 0,
                  right: 0,
                  top: 0,
                  height: 64,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: <Color>[
                          Colors.black.withValues(alpha: dark ? 0.34 : 0.14),
                          Colors.transparent,
                        ],
                      ),
                    ),
                  ),
                ),
                // 左上：场景胶囊
                Positioned(
                  left: 12,
                  top: 12,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                        horizontal: 10, vertical: 6.5),
                    decoration: BoxDecoration(
                      color: t.chipBg,
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(color: t.chipBorder),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Icon(
                          proactive
                              ? Icons.notifications_active_rounded
                              : Icons.local_taxi_rounded,
                          size: 12.5,
                          color: proactive && dark
                              ? const Color(0xFFFFD45C)
                              : (dark ? Colors.white : const Color(0xFF111113)),
                        ),
                        const SizedBox(width: 5),
                        Text(
                          eventLine,
                          style: _ts(
                            11.5,
                            FontWeight.w600,
                            dark ? Colors.white : const Color(0xFF111113),
                            height: 1.2,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                // 右上：出发倒计时 / 状态
                if (countdown.isNotEmpty)
                  Positioned(
                    right: 12,
                    top: 12,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 9, vertical: 6.5),
                      decoration: BoxDecoration(
                        color: t.chipBg,
                        borderRadius: BorderRadius.circular(999),
                        border: Border.all(color: t.chipBorder),
                      ),
                      child: Text(
                        countdown,
                        style: _ts(
                          10.5,
                          FontWeight.w600,
                          dark ? Colors.white : const Color(0xFF111113),
                          height: 1.2,
                        ),
                      ),
                    ),
                  ),
                // 底部：玻璃路线信息板
                Positioned(
                  left: 10,
                  right: 10,
                  bottom: 10,
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(12, 10, 10, 10),
                    decoration: BoxDecoration(
                      color: t.glassBg,
                      borderRadius: BorderRadius.circular(17),
                      border: Border.all(color: t.glassBorder),
                      boxShadow: <BoxShadow>[
                        BoxShadow(
                          color: Colors.black
                              .withValues(alpha: dark ? 0.35 : 0.12),
                          blurRadius: 14,
                          offset: const Offset(0, 6),
                        ),
                      ],
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            _routeDot(t, origin: true),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                pickup,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(11.5, FontWeight.w600, t.fg,
                                    height: 1.25),
                              ),
                            ),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 7, vertical: 3),
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(999),
                                border: Border.all(color: t.rowIdleBorder),
                              ),
                              child: Text(
                                "改",
                                style: _ts(10, FontWeight.w600, t.sub,
                                    height: 1.1),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 5),
                        Row(
                          children: <Widget>[
                            _routeDot(t, origin: false),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                dropoff,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(11.5, FontWeight.w600, t.fg,
                                    height: 1.25),
                              ),
                            ),
                          ],
                        ),
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 7),
                          child: Container(height: 1, color: t.hairline),
                        ),
                        Row(
                          children: <Widget>[
                            Icon(Icons.route_outlined, size: 12, color: t.sub),
                            const SizedBox(width: 5),
                            Expanded(
                              child: Text(
                                routeLine,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(10.5, FontWeight.w600, t.sub,
                                    height: 1.2),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          // ── 底部：选车型 ──
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Text("选车型", style: _ts(15, FontWeight.w700, t.fg)),
                    const SizedBox(width: 7),
                    Text("滴滴实时报价", style: _ts(10.5, FontWeight.w500, t.muted)),
                    const Spacer(),
                    Text("价格明细", style: _ts(10.5, FontWeight.w500, t.sub)),
                    Icon(Icons.chevron_right_rounded, size: 14, color: t.sub),
                  ],
                ),
                const SizedBox(height: 8),
                for (int i = 0; i < options.length; i++) ...<Widget>[
                  _optionRow(t, options[i], i == selected),
                  if (i != options.length - 1) const SizedBox(height: 6),
                ],
                const SizedBox(height: 11),
                Container(
                  height: 48,
                  decoration: BoxDecoration(
                    color: t.ctaBg,
                    borderRadius: BorderRadius.circular(24),
                  ),
                  alignment: Alignment.center,
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: <Widget>[
                      Text(
                        "确认呼叫 · ${pickedOpt.name}",
                        style: _ts(14.5, FontWeight.w700, t.ctaFg,
                            letterSpacing: 0.2),
                      ),
                      const SizedBox(width: 5),
                      Text(
                        pickedOpt.price,
                        style: _ts(14.5, FontWeight.w700, t.ctaFg,
                            letterSpacing: -0.2),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 7),
                Text(
                  "确认后才会发单 · 价格以滴滴实时计费为准",
                  textAlign: TextAlign.center,
                  style: _ts(9.8, FontWeight.w500, t.muted, height: 1.2),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _routeDot(_Tok t, {required bool origin}) {
    if (origin) {
      return Container(
        width: 9,
        height: 9,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(color: t.fg, width: 2.2),
        ),
      );
    }
    return Icon(Icons.location_on_rounded, size: 12, color: t.fg);
  }

  Widget _optionRow(_Tok t, _RideOption o, bool picked) {
    return Container(
      height: 58,
      padding: const EdgeInsets.fromLTRB(8, 7, 8, 7),
      decoration: BoxDecoration(
        color: picked ? t.rowPickedBg : Colors.transparent,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: picked ? t.rowPickedBorder : t.rowIdleBorder,
          width: picked ? 1.25 : 0.9,
        ),
      ),
      child: Row(
        children: <Widget>[
          SizedBox(
            width: 70,
            child: Center(
              child: RideCarArt(
                style: o.style,
                color: t.fg,
                width: 68,
                active: picked,
                colorway: rideCarColorwayFor(o.style, dark: dark),
              ),
            ),
          ),
          const SizedBox(width: 7),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  o.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(
                    13.2,
                    picked ? FontWeight.w700 : FontWeight.w600,
                    t.fg,
                    height: 1.2,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  o.sub,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(10.2, FontWeight.w500, t.sub, height: 1.2),
                ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          Text(
            o.price,
            style: _ts(16, FontWeight.w700, t.fg, letterSpacing: -0.3),
          ),
          const SizedBox(width: 7),
          Container(
            width: 18,
            height: 18,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: picked ? t.ctaBg : Colors.transparent,
              border: Border.all(
                color: picked ? t.ctaBg : t.sub.withValues(alpha: 0.55),
                width: 1.4,
              ),
            ),
            child: picked
                ? Icon(Icons.check_rounded, size: 12.5, color: t.ctaFg)
                : null,
          ),
        ],
      ),
    );
  }
}

// ═══════════════════════ 页面装配 ═══════════════════════

const List<_RideOption> _airportOptions = <_RideOption>[
  _RideOption("特惠快车", "¥18.6", "3 分钟接驾 · 一口价", RideCarStyle.hatch),
  _RideOption("快车", "¥21.4", "2 分钟接驾 · 一口价", RideCarStyle.sedan),
  _RideOption("专车", "¥32.8", "4 分钟接驾 · 一口价", RideCarStyle.comfort),
  _RideOption("行政级专车", "¥45.0", "5 分钟接驾 · 一口价", RideCarStyle.luxury),
  _RideOption("六座商务专车", "¥58.0", "6 分钟接驾 · 一口价", RideCarStyle.mpv),
  _RideOption("出租车", "¥24.0", "3 分钟接驾 · 打表计价", RideCarStyle.taxi),
];

const List<_RideOption> _dinnerOptions = <_RideOption>[
  _RideOption("特惠快车", "¥9.8", "3 分钟接驾 · 一口价", RideCarStyle.hatch),
  _RideOption("快车", "¥12.4", "2 分钟接驾 · 一口价", RideCarStyle.sedan),
  _RideOption("专车", "¥21.0", "4 分钟接驾 · 一口价", RideCarStyle.comfort),
  _RideOption("行政级专车", "¥28.0", "5 分钟接驾 · 一口价", RideCarStyle.luxury),
  _RideOption("六座商务专车", "¥32.0", "6 分钟接驾 · 一口价", RideCarStyle.mpv),
  _RideOption("出租车", "¥14.0", "3 分钟接驾 · 打表计价", RideCarStyle.taxi),
];

Future<void> _shootCard(
  WidgetTester tester, {
  required bool dark,
  required bool proactive,
  required String file,
}) async {
  tester.view.physicalSize = const Size(1170, 2700);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);

  final _Tok t = _Tok(dark);
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: t.pageBg,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 22, 14, 24),
          child: Align(
            alignment: Alignment.topCenter,
            child: _UnifiedCard(
              dark: dark,
              proactive: proactive,
              eventLine: proactive ? "出门提醒 · 18:30 和小林吃晚饭" : "帮我叫车 · 现在出发",
              countdown: proactive ? "还有 36 分钟" : "实时报价",
              pickup: proactive ? "当前位置 · 中华北路" : "当前位置 · 中华北路",
              dropoff: proactive ? "一坐一忘 · 云岩区" : "龙洞堡机场 T3",
              routeLine: proactive
                  ? "18:05 出发 · 1.8 公里 · 约 8 分钟"
                  : "12.8 公里 · 约 24 分钟 · 约 2 分钟接驾",
              options: proactive ? _dinnerOptions : _airportOptions,
              selected: 1,
            ),
          ),
        ),
      ),
    ),
  ));
  await _save(tester, file);
}

// ═══════════════════════ 彩色车图预览 ═══════════════════════

const List<MapEntry<RideCarStyle, String>> _kinds =
    <MapEntry<RideCarStyle, String>>[
  MapEntry<RideCarStyle, String>(RideCarStyle.hatch, "特惠快车 · 珍珠白"),
  MapEntry<RideCarStyle, String>(RideCarStyle.sedan, "快车 · 冰川银"),
  MapEntry<RideCarStyle, String>(RideCarStyle.comfort, "专车 · 曜石黑"),
  MapEntry<RideCarStyle, String>(RideCarStyle.luxury, "行政级 · 玄夜黑"),
  MapEntry<RideCarStyle, String>(RideCarStyle.mpv, "六座商务 · 深空灰"),
  MapEntry<RideCarStyle, String>(RideCarStyle.taxi, "出租车 · 暖黄"),
];

Future<void> _shootColorSheet(WidgetTester tester, {required bool dark}) async {
  tester.view.physicalSize = const Size(1170, 2300);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  final _Tok t = _Tok(dark);
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: t.pageBg,
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text("车型配色方案 · 滴滴识别色", style: _ts(18, FontWeight.w700, t.fg)),
              const SizedBox(height: 4),
              Text("白 / 银 / 黑 / 深灰为主，出租车保留暖黄；卡片 UI 仍为黑白玻璃态",
                  style: _ts(11, FontWeight.w500, t.sub)),
              const SizedBox(height: 14),
              Expanded(
                child: GridView.count(
                  crossAxisCount: 2,
                  crossAxisSpacing: 12,
                  mainAxisSpacing: 12,
                  childAspectRatio: 1.24,
                  physics: const NeverScrollableScrollPhysics(),
                  children: <Widget>[
                    for (final MapEntry<RideCarStyle, String> k in _kinds)
                      Container(
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: t.card,
                          borderRadius: BorderRadius.circular(16),
                          border: Border.all(color: t.cardBorder),
                        ),
                        child: Column(
                          children: <Widget>[
                            Expanded(
                              child: Center(
                                child: RideCarArt(
                                  style: k.key,
                                  color: t.fg,
                                  width: 160,
                                  colorway:
                                      rideCarColorwayFor(k.key, dark: dark),
                                ),
                              ),
                            ),
                            Text(k.value,
                                style: _ts(11.5, FontWeight.w600, t.sub)),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Text("列表小尺寸（68px，选中态）", style: _ts(12, FontWeight.w600, t.sub)),
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: <Widget>[
                  for (final MapEntry<RideCarStyle, String> k in _kinds)
                    RideCarArt(
                      style: k.key,
                      color: t.fg,
                      width: 56,
                      active: true,
                      colorway: rideCarColorwayFor(k.key, dark: dark),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    ),
  ));
  await _save(tester, "ride_car_art_color_${dark ? "dark" : "light"}.png");
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("unified card dark proactive", (WidgetTester tester) async {
    await _shootCard(tester,
        dark: true,
        proactive: true,
        file: "ride_card_unified_dark_proactive.png");
  });

  testWidgets("unified card dark request", (WidgetTester tester) async {
    await _shootCard(tester,
        dark: true,
        proactive: false,
        file: "ride_card_unified_dark_request.png");
  });

  testWidgets("unified card light request", (WidgetTester tester) async {
    await _shootCard(tester,
        dark: false,
        proactive: false,
        file: "ride_card_unified_light_request.png");
  });

  testWidgets("colored car sheet dark", (WidgetTester tester) async {
    await _shootColorSheet(tester, dark: true);
  });

  testWidgets("colored car sheet light", (WidgetTester tester) async {
    await _shootColorSheet(tester, dark: false);
  });
}
