// 统一叫车卡：对话界面里的「表面小卡」+ 可上下拖动的「内层卡片」。
//   flutter test test/render_ride_surface_design_test.dart
// 输出 test/goldens/ride_surface_chat_{dark_proactive,light_request}.png
//      test/goldens/ride_surface_swipe_dark.png
//      test/goldens/ride_inner_dark_{map_full,list_expanded}.png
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

  Color get chatAssistantBubble =>
      dark ? const Color(0xFF1B1B1F) : const Color(0xFFFFFFFF);
  Color get chatAssistantBorder =>
      dark ? Colors.white.withValues(alpha: 0.06) : const Color(0xFFE6E7EC);
  Color get chatUserBubble =>
      dark ? const Color(0xFF2C2C33) : const Color(0xFF111113);
  Color get chatUserText => dark ? const Color(0xFFF5F5F7) : Colors.white;
  Color get inputBg => dark ? const Color(0xFF18181C) : Colors.white;
  Color get inputBorder =>
      dark ? Colors.white.withValues(alpha: 0.08) : const Color(0xFFE2E3E8);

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

enum _RouteLayout { surface, inner }

class _AmapMock extends StatelessWidget {
  const _AmapMock({required this.tok, required this.layout});
  final _Tok tok;
  final _RouteLayout layout;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      painter: _AmapMockPainter(tok, layout),
      size: Size.infinite,
    );
  }
}

class _AmapMockPainter extends CustomPainter {
  _AmapMockPainter(this.t, this.layout);
  final _Tok t;
  final _RouteLayout layout;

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
      ..strokeWidth = layout == _RouteLayout.inner ? 14 : 9.5
      ..strokeCap = StrokeCap.round
      ..color = t.mapRoad;
    final Paint roadMinor = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = layout == _RouteLayout.inner ? 5.5 : 4.0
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

    // 3D 楼群
    final List<List<double>> blds = layout == _RouteLayout.inner
        ? <List<double>>[
            <double>[0.04, 0.515, 0.075, 0.09],
            <double>[0.16, 0.53, 0.06, 0.065],
            <double>[0.70, 0.50, 0.065, 0.075],
            <double>[0.84, 0.49, 0.07, 0.10],
            <double>[0.58, 0.52, 0.05, 0.055],
            <double>[0.30, 0.54, 0.055, 0.07],
          ]
        : <List<double>>[
            <double>[0.06, 0.86, 0.09, 0.14],
            <double>[0.74, 0.84, 0.09, 0.12],
            <double>[0.86, 0.80, 0.08, 0.15],
          ];
    for (final List<double> b in blds) {
      _building(canvas, size, b[0], b[1], b[2], b[3]);
    }

    // 地名
    if (layout == _RouteLayout.surface) {
      _label(canvas, size, "中华北路", 0.50, 0.47, angle: -0.18, size: 7.5);
      _label(canvas, size, "喷水池", 0.60, 0.60, size: 6.8);
    } else {
      _label(canvas, size, "中华北路", 0.50, 0.35, angle: -0.20, size: 9.5);
      _label(canvas, size, "延安中路", 0.21, 0.29, angle: 0.10, size: 9);
      _label(canvas, size, "云岩区", 0.80, 0.25, size: 10);
      _label(canvas, size, "喷水池", 0.62, 0.39, size: 8.5);
    }

    // 路线
    final List<List<double>> raw = layout == _RouteLayout.inner
        ? <List<double>>[
            <double>[0.14, 0.47],
            <double>[0.24, 0.43],
            <double>[0.34, 0.48],
            <double>[0.45, 0.38],
            <double>[0.56, 0.40],
            <double>[0.67, 0.29],
            <double>[0.84, 0.20],
          ]
        : <List<double>>[
            <double>[0.14, 0.56],
            <double>[0.24, 0.51],
            <double>[0.34, 0.56],
            <double>[0.45, 0.46],
            <double>[0.56, 0.48],
            <double>[0.67, 0.39],
            <double>[0.84, 0.34],
          ];
    final List<Offset> pts =
        raw.map((List<double> p) => _p(size, p[0], p[1])).toList();
    final Path routePath = Path()..moveTo(pts.first.dx, pts.first.dy);
    for (int i = 1; i < pts.length - 1; i++) {
      final Offset mid = Offset(
          (pts[i].dx + pts[i + 1].dx) / 2, (pts[i].dy + pts[i + 1].dy) / 2);
      routePath.quadraticBezierTo(pts[i].dx, pts[i].dy, mid.dx, mid.dy);
    }
    routePath.lineTo(pts.last.dx, pts.last.dy);

    final double rw = layout == _RouteLayout.inner ? 4.8 : 3.6;
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = rw * 2.6
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.route.withValues(alpha: t.dark ? 0.14 : 0.10)
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 4),
    );
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = rw + 3.0
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.routeCasing,
    );
    canvas.drawPath(
      routePath,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = rw
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = t.route,
    );

    final double mr = layout == _RouteLayout.inner ? 1.15 : 1.0;
    _marker(canvas, pts.first, origin: true, r: mr);
    _marker(canvas, pts.last, origin: false, r: mr);
  }

  void _marker(Canvas canvas, Offset c, {required bool origin, double r = 1}) {
    canvas.drawCircle(
      c,
      11.5 * r,
      Paint()..color = t.route.withValues(alpha: t.dark ? 0.16 : 0.10),
    );
    canvas.drawCircle(c, 8.6 * r, Paint()..color = t.markerFill);
    if (origin) {
      canvas.drawCircle(c, 3.4 * r, Paint()..color = t.markerInk);
    } else {
      canvas.drawPath(
        Path()
          ..moveTo(c.dx - 4.2 * r, c.dy + 5.6 * r)
          ..lineTo(c.dx, c.dy + 12.5 * r)
          ..lineTo(c.dx + 4.2 * r, c.dy + 5.6 * r)
          ..close(),
        Paint()..color = t.markerFill,
      );
      canvas.drawCircle(c, 3.0 * r, Paint()..color = t.markerInk);
    }
  }

  @override
  bool shouldRepaint(covariant _AmapMockPainter old) =>
      old.t.dark != t.dark || old.layout != layout;
}

// ═══════════════════════ 车型数据 ═══════════════════════

class _RideOption {
  const _RideOption(this.name, this.sub, this.price, this.style);
  final String name;
  final String sub;
  final String price;
  final RideCarStyle style;
}

const List<_RideOption> _dinnerOptions = <_RideOption>[
  _RideOption("特惠快车", "3 分钟接驾 · 一口价", "¥9.8", RideCarStyle.hatch),
  _RideOption("快车", "2 分钟接驾 · 一口价", "¥12.4", RideCarStyle.sedan),
  _RideOption("专车", "4 分钟接驾 · 一口价", "¥21.0", RideCarStyle.comfort),
  _RideOption("行政级专车", "5 分钟接驾 · 一口价", "¥28.0", RideCarStyle.luxury),
  _RideOption("六座商务专车", "6 分钟接驾 · 一口价", "¥32.0", RideCarStyle.mpv),
  _RideOption("出租车", "3 分钟接驾 · 打表计价", "¥14.0", RideCarStyle.taxi),
];

const List<_RideOption> _airportOptions = <_RideOption>[
  _RideOption("特惠快车", "3 分钟接驾 · 一口价", "¥18.6", RideCarStyle.hatch),
  _RideOption("快车", "2 分钟接驾 · 一口价", "¥21.4", RideCarStyle.sedan),
  _RideOption("专车", "4 分钟接驾 · 一口价", "¥32.8", RideCarStyle.comfort),
  _RideOption("行政级专车", "5 分钟接驾 · 一口价", "¥45.0", RideCarStyle.luxury),
  _RideOption("六座商务专车", "6 分钟接驾 · 一口价", "¥58.0", RideCarStyle.mpv),
  _RideOption("出租车", "3 分钟接驾 · 打表计价", "¥24.0", RideCarStyle.taxi),
];

// ═══════════════════════ 表面小卡（对话入口） ═══════════════════════

class _SurfaceCard extends StatelessWidget {
  const _SurfaceCard({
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
    final int n = options.length;
    final int idx = selected.clamp(0, n - 1);
    final _RideOption picked = options[idx];
    final _RideOption? prev = idx > 0 ? options[idx - 1] : null;
    final _RideOption? next = idx < n - 1 ? options[idx + 1] : null;

    return Container(
      width: 328,
      decoration: BoxDecoration(
        color: t.card,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: t.cardBorder),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? 0.5 : 0.12),
            blurRadius: 22,
            offset: const Offset(0, 10),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          // ── 地图 ──
          SizedBox(
            height: 146,
            child: Stack(
              children: <Widget>[
                Positioned.fill(
                  child: _AmapMock(tok: t, layout: _RouteLayout.surface),
                ),
                Positioned(
                  left: 0,
                  right: 0,
                  top: 0,
                  height: 52,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: <Color>[
                          Colors.black.withValues(alpha: dark ? 0.32 : 0.12),
                          Colors.transparent,
                        ],
                      ),
                    ),
                  ),
                ),
                Positioned(
                  left: 10,
                  top: 10,
                  child: _pill(
                    t,
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Icon(
                          proactive
                              ? Icons.notifications_active_rounded
                              : Icons.local_taxi_rounded,
                          size: 11.5,
                          color: proactive && dark
                              ? const Color(0xFFFFD45C)
                              : (dark ? Colors.white : const Color(0xFF111113)),
                        ),
                        const SizedBox(width: 4),
                        Text(
                          eventLine,
                          style: _ts(
                            10.2,
                            FontWeight.w600,
                            dark ? Colors.white : const Color(0xFF111113),
                            height: 1.2,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                Positioned(
                  right: 10,
                  top: 10,
                  child: _pill(
                    t,
                    child: Text(
                      countdown,
                      style: _ts(
                        9.8,
                        FontWeight.w600,
                        dark ? Colors.white : const Color(0xFF111113),
                        height: 1.2,
                      ),
                    ),
                  ),
                ),
                // 底部玻璃路线条
                Positioned(
                  left: 8,
                  right: 8,
                  bottom: 8,
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(9, 7, 8, 7),
                    decoration: BoxDecoration(
                      color: t.glassBg,
                      borderRadius: BorderRadius.circular(13),
                      border: Border.all(color: t.glassBorder),
                      boxShadow: <BoxShadow>[
                        BoxShadow(
                          color: Colors.black
                              .withValues(alpha: dark ? 0.32 : 0.10),
                          blurRadius: 10,
                          offset: const Offset(0, 4),
                        ),
                      ],
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Container(
                              width: 7.5,
                              height: 7.5,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                border: Border.all(color: t.fg, width: 1.8),
                              ),
                            ),
                            const SizedBox(width: 5),
                            Flexible(
                              child: Text(
                                pickup,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(10.2, FontWeight.w600, t.fg,
                                    height: 1.2),
                              ),
                            ),
                            Padding(
                              padding:
                                  const EdgeInsets.symmetric(horizontal: 3),
                              child: Icon(Icons.arrow_forward_rounded,
                                  size: 10, color: t.muted),
                            ),
                            Icon(Icons.location_on_rounded,
                                size: 11, color: t.fg),
                            const SizedBox(width: 2),
                            Expanded(
                              child: Text(
                                dropoff,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(10.2, FontWeight.w700, t.fg,
                                    height: 1.2),
                              ),
                            ),
                            const SizedBox(width: 4),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 6, vertical: 2.5),
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(999),
                                border: Border.all(color: t.rowIdleBorder),
                              ),
                              child: Text(
                                "改",
                                style: _ts(9.2, FontWeight.w600, t.sub,
                                    height: 1.05),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 4),
                        Row(
                          children: <Widget>[
                            Icon(Icons.route_outlined,
                                size: 10.5, color: t.sub),
                            const SizedBox(width: 4),
                            Expanded(
                              child: Text(
                                routeLine,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(9.6, FontWeight.w600, t.sub,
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
          // ── 选车型（上下滑动） ──
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Text("选车型", style: _ts(13.5, FontWeight.w700, t.fg)),
                    const SizedBox(width: 6),
                    Text("滴滴实时报价", style: _ts(9.8, FontWeight.w500, t.muted)),
                    const Spacer(),
                    Icon(Icons.unfold_more_rounded, size: 13, color: t.sub),
                    const SizedBox(width: 2),
                    Text("上下滑动换车", style: _ts(9.8, FontWeight.w600, t.sub)),
                  ],
                ),
                const SizedBox(height: 6),
                SizedBox(
                  height: 124,
                  child: Stack(
                    clipBehavior: Clip.hardEdge,
                    children: <Widget>[
                      if (prev != null)
                        Positioned(
                          left: 4,
                          right: 4,
                          top: -20,
                          height: 54,
                          child: Opacity(
                            opacity: 0.40,
                            child: _fadedRow(t, prev),
                          ),
                        ),
                      if (next != null)
                        Positioned(
                          left: 4,
                          right: 4,
                          top: 86,
                          height: 54,
                          child: Opacity(
                            opacity: 0.40,
                            child: _fadedRow(t, next),
                          ),
                        ),
                      Positioned(
                        left: 0,
                        right: 0,
                        top: 14,
                        height: 68,
                        child: _pickedRow(t, picked),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 8),
                Container(
                  height: 42,
                  decoration: BoxDecoration(
                    color: t.ctaBg,
                    borderRadius: BorderRadius.circular(21),
                  ),
                  alignment: Alignment.center,
                  child: Text(
                    "确认呼叫 · ${picked.name} ${picked.price}",
                    style:
                        _ts(13.5, FontWeight.w700, t.ctaFg, letterSpacing: 0.1),
                  ),
                ),
                const SizedBox(height: 5),
                Text(
                  "确认后才会发单 · 价格以滴滴实时为准",
                  textAlign: TextAlign.center,
                  style: _ts(9.0, FontWeight.w500, t.muted, height: 1.15),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _pill(_Tok t, {required Widget child}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5.5),
      decoration: BoxDecoration(
        color: t.chipBg,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: t.chipBorder),
      ),
      child: child,
    );
  }

  Widget _fadedRow(_Tok t, _RideOption o) {
    return Row(
      children: <Widget>[
        const SizedBox(width: 10),
        SizedBox(
          width: 58,
          child: Center(
            child: RideCarArt(
              style: o.style,
              color: t.fg,
              width: 54,
              colorway: rideCarColorwayFor(o.style, dark: dark),
            ),
          ),
        ),
        const SizedBox(width: 8),
        Text(
          o.name,
          style: _ts(12.2, FontWeight.w600, t.fg, height: 1.2),
        ),
        const Spacer(),
        Text(
          o.price,
          style: _ts(13.2, FontWeight.w700, t.fg, letterSpacing: -0.2),
        ),
        const SizedBox(width: 10),
      ],
    );
  }

  Widget _pickedRow(_Tok t, _RideOption o) {
    return Container(
      padding: const EdgeInsets.fromLTRB(9, 7, 9, 7),
      decoration: BoxDecoration(
        color: t.rowPickedBg,
        borderRadius: BorderRadius.circular(15),
        border: Border.all(color: t.rowPickedBorder, width: 1.25),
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
                active: true,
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
                  style: _ts(13.2, FontWeight.w700, t.fg, height: 1.2),
                ),
                const SizedBox(height: 3),
                Text(
                  o.sub,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(9.8, FontWeight.w500, t.sub, height: 1.2),
                ),
              ],
            ),
          ),
          const SizedBox(width: 4),
          Text(
            o.price,
            style: _ts(15.5, FontWeight.w700, t.fg, letterSpacing: -0.3),
          ),
          const SizedBox(width: 6),
          Container(
            width: 17,
            height: 17,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: t.ctaBg,
            ),
            child: Icon(Icons.check_rounded, size: 12, color: t.ctaFg),
          ),
        ],
      ),
    );
  }
}

// ═══════════════════════ 对话界面 ═══════════════════════

class _ChatScreen extends StatelessWidget {
  const _ChatScreen({
    required this.dark,
    required this.proactive,
    required this.userText,
    required this.assistantText,
    required this.eventLine,
    required this.countdown,
    required this.dropoff,
    required this.routeLine,
    required this.options,
    required this.selected,
  });

  final bool dark;
  final bool proactive;
  final String userText;
  final String assistantText;
  final String eventLine;
  final String countdown;
  final String dropoff;
  final String routeLine;
  final List<_RideOption> options;
  final int selected;

  @override
  Widget build(BuildContext context) {
    final _Tok t = _Tok(dark);
    return Container(
      width: 390,
      height: 844,
      color: t.pageBg,
      child: Column(
        children: <Widget>[
          const SizedBox(height: 14),
          // 状态栏
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 20),
            child: Row(
              children: <Widget>[
                Text("17:54", style: _ts(12.5, FontWeight.w700, t.fg)),
                const Spacer(),
                Icon(Icons.signal_cellular_alt_rounded, size: 13, color: t.fg),
                const SizedBox(width: 5),
                Icon(Icons.wifi_rounded, size: 13, color: t.fg),
                const SizedBox(width: 5),
                Icon(Icons.battery_full_rounded, size: 14, color: t.fg),
              ],
            ),
          ),
          const SizedBox(height: 8),
          // 顶栏
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            child: Row(
              children: <Widget>[
                Icon(Icons.arrow_back_ios_new_rounded, size: 17, color: t.fg),
                const SizedBox(width: 8),
                _avatar(t, 30),
                const SizedBox(width: 8),
                Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text("king",
                        style: _ts(14.5, FontWeight.w700, t.fg, height: 1.1)),
                    const SizedBox(height: 2),
                    Text("你的私人管家",
                        style: _ts(9.5, FontWeight.w500, t.muted, height: 1.1)),
                  ],
                ),
                const Spacer(),
                Icon(Icons.more_horiz_rounded, size: 20, color: t.fg),
                const SizedBox(width: 6),
              ],
            ),
          ),
          const SizedBox(height: 4),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  const SizedBox(height: 8),
                  Center(
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 8, vertical: 3),
                      decoration: BoxDecoration(
                        color: dark
                            ? Colors.white.withValues(alpha: 0.055)
                            : Colors.black.withValues(alpha: 0.045),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text("今天 17:54",
                          style:
                              _ts(9.2, FontWeight.w500, t.muted, height: 1.1)),
                    ),
                  ),
                  const SizedBox(height: 12),
                  // 用户消息
                  Align(
                    alignment: Alignment.centerRight,
                    child: Container(
                      constraints: const BoxConstraints(maxWidth: 248),
                      padding: const EdgeInsets.symmetric(
                          horizontal: 12, vertical: 9),
                      decoration: BoxDecoration(
                        color: t.chatUserBubble,
                        borderRadius: const BorderRadius.only(
                          topLeft: Radius.circular(16),
                          topRight: Radius.circular(16),
                          bottomLeft: Radius.circular(16),
                          bottomRight: Radius.circular(5),
                        ),
                      ),
                      child: Text(
                        userText,
                        style: _ts(12.6, FontWeight.w500, t.chatUserText,
                            height: 1.45),
                      ),
                    ),
                  ),
                  const SizedBox(height: 10),
                  // 管家消息
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _avatar(t, 24),
                      const SizedBox(width: 7),
                      Flexible(
                        child: Container(
                          constraints: const BoxConstraints(maxWidth: 290),
                          padding: const EdgeInsets.symmetric(
                              horizontal: 12, vertical: 9),
                          decoration: BoxDecoration(
                            color: t.chatAssistantBubble,
                            borderRadius: const BorderRadius.only(
                              topLeft: Radius.circular(5),
                              topRight: Radius.circular(16),
                              bottomLeft: Radius.circular(16),
                              bottomRight: Radius.circular(16),
                            ),
                            border: Border.all(color: t.chatAssistantBorder),
                          ),
                          child: Text(
                            assistantText,
                            style:
                                _ts(12.6, FontWeight.w500, t.fg, height: 1.45),
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  // 叫车卡片入口（表面小卡）
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _avatar(t, 24),
                      const SizedBox(width: 7),
                      _SurfaceCard(
                        dark: dark,
                        proactive: proactive,
                        eventLine: eventLine,
                        countdown: countdown,
                        pickup: "当前位置 · 中华北路",
                        dropoff: dropoff,
                        routeLine: routeLine,
                        options: options,
                        selected: selected,
                      ),
                    ],
                  ),
                  const Spacer(),
                ],
              ),
            ),
          ),
          // 输入栏
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 6, 14, 12),
            child: Container(
              height: 40,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              decoration: BoxDecoration(
                color: t.inputBg,
                borderRadius: BorderRadius.circular(20),
                border: Border.all(color: t.inputBorder),
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.add_circle_outline_rounded,
                      size: 19, color: t.sub),
                  const SizedBox(width: 8),
                  Text("发消息…", style: _ts(12, FontWeight.w500, t.muted)),
                  const Spacer(),
                  Icon(Icons.mic_none_rounded, size: 18, color: t.sub),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _avatar(_Tok t, double size) {
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: dark
              ? <Color>[const Color(0xFF44444D), const Color(0xFF1A1A1F)]
              : <Color>[const Color(0xFFF7F7FA), const Color(0xFFD9DAE1)],
        ),
        border: Border.all(
          color: dark
              ? Colors.white.withValues(alpha: 0.22)
              : Colors.black.withValues(alpha: 0.10),
        ),
      ),
      child: Text(
        "K",
        style: _ts(
          size * 0.44,
          FontWeight.w700,
          dark ? Colors.white : const Color(0xFF111113),
          height: 1.0,
        ),
      ),
    );
  }
}

// ═══════════════════════ 内层卡片（可拖动分栏） ═══════════════════════

class _InnerRidePage extends StatelessWidget {
  const _InnerRidePage({
    required this.dark,
    required this.expanded,
    required this.proactive,
    required this.eventLine,
    required this.countdown,
    required this.dropoff,
    required this.routeLine,
    required this.options,
    required this.selected,
  });

  final bool dark;
  final bool expanded;
  final bool proactive;
  final String eventLine;
  final String countdown;
  final String dropoff;
  final String routeLine;
  final List<_RideOption> options;
  final int selected;

  @override
  Widget build(BuildContext context) {
    final _Tok t = _Tok(dark);
    final _RideOption picked = options[selected];
    final double rowH = expanded ? 68 : 56;
    final double gap = expanded ? 8 : 7;

    return Container(
      width: 390,
      height: 844,
      color: t.pageBg,
      child: Stack(
        children: <Widget>[
          // 地图铺满，底部被 sheet 盖住；下拉 sheet 露出完整地图
          Positioned.fill(
            child: _AmapMock(tok: t, layout: _RouteLayout.inner),
          ),
          Positioned(
            left: 0,
            right: 0,
            top: 0,
            height: 86,
            child: DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: <Color>[
                    Colors.black.withValues(alpha: dark ? 0.38 : 0.16),
                    Colors.transparent,
                  ],
                ),
              ),
            ),
          ),
          // 顶部胶囊行
          Positioned(
            left: 12,
            right: 12,
            top: 12,
            child: Row(
              children: <Widget>[
                Container(
                  width: 32,
                  height: 32,
                  decoration: BoxDecoration(
                    color: t.chipBg,
                    shape: BoxShape.circle,
                    border: Border.all(color: t.chipBorder),
                  ),
                  child: Icon(Icons.keyboard_arrow_down_rounded,
                      size: 20,
                      color: dark ? Colors.white : const Color(0xFF111113)),
                ),
                const SizedBox(width: 8),
                Flexible(
                  child: Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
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
                        Flexible(
                          child: Text(
                            eventLine,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: _ts(
                              11.2,
                              FontWeight.w600,
                              dark ? Colors.white : const Color(0xFF111113),
                              height: 1.2,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 9, vertical: 7),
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
              ],
            ),
          ),
          // 可拖动 sheet
          Positioned(
            left: 0,
            right: 0,
            top: expanded ? 86 : 430,
            bottom: 0,
            child: Container(
              decoration: BoxDecoration(
                color: t.card,
                borderRadius:
                    const BorderRadius.vertical(top: Radius.circular(28)),
                border: Border.all(color: t.cardBorder),
                boxShadow: <BoxShadow>[
                  BoxShadow(
                    color: Colors.black.withValues(alpha: dark ? 0.45 : 0.16),
                    blurRadius: 24,
                    offset: const Offset(0, -8),
                  ),
                ],
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  const SizedBox(height: 8),
                  Center(
                    child: Container(
                      width: 38,
                      height: 4.5,
                      decoration: BoxDecoration(
                        color: t.fg.withValues(alpha: 0.24),
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  // 路线信息
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Row(
                          children: <Widget>[
                            Container(
                              width: 8.5,
                              height: 8.5,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                border: Border.all(color: t.sub, width: 2),
                              ),
                            ),
                            const SizedBox(width: 7),
                            Expanded(
                              child: Text(
                                "当前位置 · 中华北路",
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(11.8, FontWeight.w600, t.sub,
                                    height: 1.2),
                              ),
                            ),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 8, vertical: 3.5),
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(999),
                                border: Border.all(color: t.rowIdleBorder),
                              ),
                              child: Text(
                                "改",
                                style: _ts(10.2, FontWeight.w600, t.sub,
                                    height: 1.05),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 4),
                        Row(
                          children: <Widget>[
                            Icon(Icons.location_on_rounded,
                                size: 14, color: t.fg),
                            const SizedBox(width: 5),
                            Expanded(
                              child: Text(
                                dropoff,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: _ts(14.5, FontWeight.w700, t.fg,
                                    height: 1.2),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 5),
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
                  const SizedBox(height: 8),
                  Container(height: 1, color: t.hairline),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 2),
                    child: Row(
                      children: <Widget>[
                        Text("选车型", style: _ts(15, FontWeight.w700, t.fg)),
                        const SizedBox(width: 7),
                        Text("滴滴实时报价",
                            style: _ts(10.5, FontWeight.w500, t.muted)),
                        const Spacer(),
                        Icon(
                          expanded
                              ? Icons.keyboard_arrow_down_rounded
                              : Icons.keyboard_arrow_up_rounded,
                          size: 15,
                          color: t.sub,
                        ),
                        const SizedBox(width: 2),
                        Text(
                          expanded ? "下拉看全地图" : "上拉看全部 6 种",
                          style: _ts(10.2, FontWeight.w600, t.sub),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 2),
                  // 车型列表（在 sheet 内滚动/拖动展示更多）
                  Expanded(
                    child: Stack(
                      children: <Widget>[
                        ListView.separated(
                          padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
                          physics: const NeverScrollableScrollPhysics(),
                          itemCount: options.length + 1,
                          separatorBuilder: (_, __) => SizedBox(height: gap),
                          itemBuilder: (BuildContext context, int i) {
                            if (i == options.length) {
                              return Padding(
                                padding: const EdgeInsets.only(top: 4),
                                child: Center(
                                  child: Text(
                                    "共 6 种车型 · 价格与接驾时间以滴滴实时为准",
                                    style: _ts(9.6, FontWeight.w500, t.muted,
                                        height: 1.2),
                                  ),
                                ),
                              );
                            }
                            return _innerRow(
                              t,
                              options[i],
                              i == selected,
                              rowH,
                            );
                          },
                        ),
                        if (!expanded)
                          Positioned(
                            left: 0,
                            right: 0,
                            bottom: 0,
                            height: 20,
                            child: IgnorePointer(
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  gradient: LinearGradient(
                                    begin: Alignment.topCenter,
                                    end: Alignment.bottomCenter,
                                    colors: <Color>[
                                      t.card.withValues(alpha: 0),
                                      t.card,
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  // 底部确认
                  Padding(
                    padding: const EdgeInsets.fromLTRB(14, 8, 14, 12),
                    child: Column(
                      children: <Widget>[
                        Container(
                          height: 46,
                          decoration: BoxDecoration(
                            color: t.ctaBg,
                            borderRadius: BorderRadius.circular(23),
                          ),
                          alignment: Alignment.center,
                          child: Text(
                            "确认呼叫 · ${picked.name} ${picked.price}",
                            style: _ts(14.2, FontWeight.w700, t.ctaFg,
                                letterSpacing: 0.1),
                          ),
                        ),
                        const SizedBox(height: 5),
                        Text(
                          "确认后才会发单 · 价格以滴滴实时为准",
                          textAlign: TextAlign.center,
                          style:
                              _ts(9.6, FontWeight.w500, t.muted, height: 1.15),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _innerRow(_Tok t, _RideOption o, bool picked, double height) {
    final double carW = height >= 64 ? 82 : 68;
    final double titleSize = height >= 64 ? 14.2 : 13.2;
    final double subSize = height >= 64 ? 10.6 : 9.8;
    final double priceSize = height >= 64 ? 17.0 : 15.5;
    return Container(
      height: height,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        color: picked ? t.rowPickedBg : Colors.transparent,
        borderRadius: BorderRadius.circular(15),
        border: Border.all(
          color: picked ? t.rowPickedBorder : t.rowIdleBorder,
          width: picked ? 1.25 : 0.9,
        ),
      ),
      child: Row(
        children: <Widget>[
          SizedBox(
            width: carW + 2,
            child: Center(
              child: RideCarArt(
                style: o.style,
                color: t.fg,
                width: carW,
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
                    titleSize,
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
                  style: _ts(subSize, FontWeight.w500, t.sub, height: 1.2),
                ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          Text(
            o.price,
            style: _ts(priceSize, FontWeight.w700, t.fg, letterSpacing: -0.3),
          ),
          const SizedBox(width: 8),
          Container(
            width: 19,
            height: 19,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: picked ? t.ctaBg : Colors.transparent,
              border: Border.all(
                color: picked ? t.ctaBg : t.sub.withValues(alpha: 0.55),
                width: 1.4,
              ),
            ),
            child: picked
                ? Icon(Icons.check_rounded, size: 13, color: t.ctaFg)
                : null,
          ),
        ],
      ),
    );
  }
}

// ═══════════════════════ 渲染入口 ═══════════════════════

Future<void> _shootChat(WidgetTester tester,
    {required bool dark, required bool proactive, required String file}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  final bool isProactive = proactive;
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: _Tok(dark).pageBg,
        child: _ChatScreen(
          dark: dark,
          proactive: proactive,
          userText: isProactive ? "晚上我和小林去吃饭" : "帮我叫个车去龙洞堡机场 T3",
          assistantText: isProactive
              ? "记下了，18:30 一坐一忘。出门前我会提醒你，要不要提前叫个车？"
              : "好，已经按你现在的位置算好路线，上下滑一下选个车型就行。",
          eventLine: isProactive ? "出门提醒 · 18:30 和小林吃晚饭" : "帮我叫车 · 现在出发",
          countdown: isProactive ? "还有 36 分钟" : "实时报价",
          dropoff: isProactive ? "一坐一忘 · 云岩区" : "龙洞堡机场 T3",
          routeLine: isProactive
              ? "18:05 出发 · 1.8 公里 · 约 8 分钟"
              : "现在出发 · 12.8 公里 · 约 24 分钟",
          options: isProactive ? _dinnerOptions : _airportOptions,
          selected: 1,
        ),
      ),
    ),
  ));
  await _save(tester, file);
}

Future<void> _shootSwipeBoard(WidgetTester tester) async {
  tester.view.physicalSize = const Size(2400, 1950);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  final _Tok t = _Tok(true);
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: t.pageBg,
        child: Container(
          width: 800,
          height: 650,
          color: t.pageBg,
          padding: const EdgeInsets.fromLTRB(24, 22, 24, 20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text("对话卡片入口 · 底部上下滑动换车型", style: _ts(18, FontWeight.w700, t.fg)),
              const SizedBox(height: 4),
              Text("表面小卡直接选车：上滑切到下一车型，下滑切回上一车型，价格与确认按钮实时联动",
                  style: _ts(11, FontWeight.w500, t.sub)),
              const SizedBox(height: 16),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  _stateCol(
                    t,
                    label: "默认 · 快车",
                    hint: "上方露出 特惠快车 · 下方露出 专车",
                    selected: 1,
                  ),
                  const SizedBox(width: 28),
                  _stateCol(
                    t,
                    label: "向上滑一次 · 专车",
                    hint: "上方回到 快车 · 下方露出 行政级专车",
                    selected: 2,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    ),
  ));
  await _save(tester, "ride_surface_swipe_dark.png");
}

Widget _stateCol(_Tok t,
    {required String label, required String hint, required int selected}) {
  return Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: <Widget>[
      Row(
        children: <Widget>[
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5.5),
            decoration: BoxDecoration(
              color: Colors.white.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(999),
              border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Icon(Icons.swap_vert_rounded, size: 13, color: t.fg),
                const SizedBox(width: 4),
                Text(label,
                    style: _ts(11.5, FontWeight.w600, t.fg, height: 1.2)),
              ],
            ),
          ),
        ],
      ),
      const SizedBox(height: 4),
      Text(hint, style: _ts(9.8, FontWeight.w500, t.muted)),
      const SizedBox(height: 10),
      _SurfaceCard(
        dark: true,
        proactive: true,
        eventLine: "出门提醒 · 18:30 和小林吃晚饭",
        countdown: "还有 36 分钟",
        pickup: "当前位置 · 中华北路",
        dropoff: "一坐一忘 · 云岩区",
        routeLine: "18:05 出发 · 1.8 公里 · 约 8 分钟",
        options: _dinnerOptions,
        selected: selected,
      ),
    ],
  );
}

Future<void> _shootInner(WidgetTester tester,
    {required bool expanded, required String file}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    home: RepaintBoundary(
      key: const ValueKey<String>("shot"),
      child: Material(
        color: const Color(0xFF0A0A0C),
        child: _InnerRidePage(
          dark: true,
          expanded: expanded,
          proactive: true,
          eventLine: "出门提醒 · 18:30 和小林吃晚饭",
          countdown: "还有 36 分钟",
          dropoff: "一坐一忘 · 云岩区",
          routeLine: "18:05 出发 · 1.8 公里 · 约 8 分钟",
          options: _dinnerOptions,
          selected: 1,
        ),
      ),
    ),
  ));
  await _save(tester, file);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("chat dark proactive surface card", (WidgetTester tester) async {
    await _shootChat(tester,
        dark: true,
        proactive: true,
        file: "ride_surface_chat_dark_proactive.png");
  });

  testWidgets("chat light request surface card", (WidgetTester tester) async {
    await _shootChat(tester,
        dark: false,
        proactive: false,
        file: "ride_surface_chat_light_request.png");
  });

  testWidgets("surface swipe board", (WidgetTester tester) async {
    await _shootSwipeBoard(tester);
  });

  testWidgets("inner page map full", (WidgetTester tester) async {
    await _shootInner(tester,
        expanded: false, file: "ride_inner_dark_map_full.png");
  });

  testWidgets("inner page list expanded", (WidgetTester tester) async {
    await _shootInner(tester,
        expanded: true, file: "ride_inner_dark_list_expanded.png");
  });
}
