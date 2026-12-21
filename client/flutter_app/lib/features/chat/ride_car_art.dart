import "dart:math" as math;
import "dart:ui" as ui;

import "package:flutter/material.dart";

/// 车型矢量插画（对标滴滴车型列表的车图口径，2026-12-20 重绘）。
///
/// 为什么不用位图：包里没有 flutter_svg，用位图又会在不同 DPR 下发虚。
/// 这里用与 SVG 等价的可缩放矢量路径直接绘制——同一套 path 数据在任意尺寸都
/// 清晰，且能跟着卡片主题（黑底白字 / 白底黑字）自动取色。
///
/// 体态按滴滴真实品类区分（车身比例、窗线、轮毂一眼可辨）：
///   hatch   特惠快车 / 惊喜特价 / 花小猪：两厢小车，短尾、高顶
///   sedan   快车 / 滴滴特快 / 拼车：标准三厢家轿
///   comfort 专车 / 优享 / 舒适型：长轴距三厢，窗线镀铬、涡轮轮毂
///   luxury  行政级专车 / 豪华车：最长最低趴，长机盖长后舱、密辐轮毂
///   mpv     六座商务 / 七座 / MPV：短鼻平顶，大侧窗、侧滑门轨
///   taxi    出租车：方正三厢 + 顶灯 + 侧门棋盘格条
enum RideCarStyle { hatch, sedan, comfort, luxury, mpv, taxi }

/// 车型名 → 体态。服务端下发的是滴滴真实品类名（惊喜特价/特惠快车/快车/专车…）。
RideCarStyle rideCarStyleFor(String name) {
  final String n = name.toLowerCase();
  if (n.contains("商务") ||
      n.contains("六座") ||
      n.contains("七座") ||
      n.contains("mpv")) {
    return RideCarStyle.mpv;
  }
  if (name.contains("出租")) return RideCarStyle.taxi;
  if (name.contains("豪华") || name.contains("行政")) {
    return RideCarStyle.luxury;
  }
  if (name.contains("专车") || name.contains("舒适") || name.contains("优享")) {
    return RideCarStyle.comfort;
  }
  if (name.contains("特价") ||
      name.contains("特惠") ||
      name.contains("惊喜") ||
      name.contains("经济") ||
      name.contains("拼车") ||
      name.contains("花小猪")) {
    return RideCarStyle.hatch;
  }
  return RideCarStyle.sedan;
}

/// 车型配色（可选）：不传就是原来的单色随主题取色；传了则按滴滴车型识别色
/// 给车身上色（白/银/黑/深灰，出租车暖黄），卡片 UI 仍是黑白玻璃态。
class RideCarColorway {
  const RideCarColorway({
    required this.bodyTop,
    required this.bodyMid,
    required this.bodyBottom,
    required this.stroke,
    required this.detail,
    required this.glassTop,
    required this.glassBottom,
    required this.lamp,
    required this.tailLamp,
    required this.wheel,
    required this.wheelRim,
    this.roofSign,
    this.roofSignInk,
  });

  final Color bodyTop;
  final Color bodyMid;
  final Color bodyBottom;

  /// 车身外轮廓描边
  final Color stroke;

  /// 门缝 / 把手 / 后视镜 / 腰线镀铬 / 格栅 / 出租车棋盘格
  final Color detail;
  final Color glassTop;
  final Color glassBottom;
  final Color lamp;
  final Color tailLamp;
  final Color wheel;
  final Color wheelRim;

  /// 出租车顶灯底色与灯窗字色
  final Color? roofSign;
  final Color? roofSignInk;

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        (other is RideCarColorway &&
            other.bodyTop == bodyTop &&
            other.bodyMid == bodyMid &&
            other.bodyBottom == bodyBottom &&
            other.stroke == stroke &&
            other.detail == detail &&
            other.glassTop == glassTop &&
            other.glassBottom == glassBottom &&
            other.lamp == lamp &&
            other.tailLamp == tailLamp &&
            other.wheel == wheel &&
            other.wheelRim == wheelRim &&
            other.roofSign == roofSign &&
            other.roofSignInk == roofSignInk);
  }

  @override
  int get hashCode => Object.hash(
        bodyTop,
        bodyMid,
        bodyBottom,
        stroke,
        detail,
        glassTop,
        glassBottom,
        lamp,
        tailLamp,
        wheel,
        wheelRim,
        roofSign,
        roofSignInk,
      );
}

/// 滴滴识别色方案：特惠快车珍珠白 / 快车冰川银 / 专车与商务曜石黑 /
/// 行政级玄夜黑 + 亮铬 / 出租车暖黄。深色主题自动提亮描边与轮辋保可读。
RideCarColorway rideCarColorwayFor(RideCarStyle style, {required bool dark}) {
  switch (style) {
    case RideCarStyle.hatch:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFFF5F6F8),
              bodyMid: Color(0xFFD9DDE3),
              bodyBottom: Color(0xFFAAB1BC),
              stroke: Color(0xFF9AA0AB),
              detail: Color(0xFF5A606C),
              glassTop: Color(0xFF0C0F14),
              glassBottom: Color(0xFF252C36),
              lamp: Color(0xFFFFF4D6),
              tailLamp: Color(0xFFFF6B5E),
              wheel: Color(0xFF7C828D),
              wheelRim: Color(0xFFF0F2F5),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFFFFFFFF),
              bodyMid: Color(0xFFE4E8ED),
              bodyBottom: Color(0xFFC3C9D1),
              stroke: Color(0xFF5A5F69),
              detail: Color(0xFF5F6570),
              glassTop: Color(0xFF1D232B),
              glassBottom: Color(0xFF4B5562),
              lamp: Color(0xFFF2C14E),
              tailLamp: Color(0xFFD94B3F),
              wheel: Color(0xFF17181B),
              wheelRim: Color(0xFFE6E9ED),
            );
    case RideCarStyle.sedan:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFFDDE3EA),
              bodyMid: Color(0xFFB9C2CD),
              bodyBottom: Color(0xFF8C98A7),
              stroke: Color(0xFF8C96A4),
              detail: Color(0xFF4E5764),
              glassTop: Color(0xFF0B0F15),
              glassBottom: Color(0xFF1F2832),
              lamp: Color(0xFFFFF4D6),
              tailLamp: Color(0xFFFF6B5E),
              wheel: Color(0xFF737A86),
              wheelRim: Color(0xFFE8ECF1),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFFF4F7FA),
              bodyMid: Color(0xFFD4DAE2),
              bodyBottom: Color(0xFFAEB7C3),
              stroke: Color(0xFF525A66),
              detail: Color(0xFF56606C),
              glassTop: Color(0xFF1B2028),
              glassBottom: Color(0xFF48525E),
              lamp: Color(0xFFF2C14E),
              tailLamp: Color(0xFFD94B3F),
              wheel: Color(0xFF17181B),
              wheelRim: Color(0xFFE9ECEF),
            );
    case RideCarStyle.comfort:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFF464A54),
              bodyMid: Color(0xFF2B2E36),
              bodyBottom: Color(0xFF14161B),
              stroke: Color(0xFF8F95A3),
              detail: Color(0xFFB9BFCC),
              glassTop: Color(0xFF0A0C10),
              glassBottom: Color(0xFF1C212A),
              lamp: Color(0xFFFFE9B0),
              tailLamp: Color(0xFFFF6B5E),
              wheel: Color(0xFF6E7480),
              wheelRim: Color(0xFFD9DEE8),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFF4B4F59),
              bodyMid: Color(0xFF292C33),
              bodyBottom: Color(0xFF121418),
              stroke: Color(0xFF17191D),
              detail: Color(0xFFB2B7C2),
              glassTop: Color(0xFF0C0E12),
              glassBottom: Color(0xFF2C323C),
              lamp: Color(0xFFF4D27A),
              tailLamp: Color(0xFFD94B3F),
              wheel: Color(0xFF111216),
              wheelRim: Color(0xFFC7CCD4),
            );
    case RideCarStyle.luxury:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFF343842),
              bodyMid: Color(0xFF1D2027),
              bodyBottom: Color(0xFF0C0D11),
              stroke: Color(0xFFA9B0BE),
              detail: Color(0xFFD0D5DF),
              glassTop: Color(0xFF07090C),
              glassBottom: Color(0xFF181D25),
              lamp: Color(0xFFFFE4A0),
              tailLamp: Color(0xFFFF6B5E),
              wheel: Color(0xFF626874),
              wheelRim: Color(0xFFF1F3F7),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFF383C46),
              bodyMid: Color(0xFF1B1E24),
              bodyBottom: Color(0xFF090A0D),
              stroke: Color(0xFF0C0D10),
              detail: Color(0xFFC7CCD6),
              glassTop: Color(0xFF07080B),
              glassBottom: Color(0xFF242933),
              lamp: Color(0xFFF5D27A),
              tailLamp: Color(0xFFD94B3F),
              wheel: Color(0xFF0E0F12),
              wheelRim: Color(0xFFD6DAE0),
            );
    case RideCarStyle.mpv:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFF4A5564),
              bodyMid: Color(0xFF313B48),
              bodyBottom: Color(0xFF1B222B),
              stroke: Color(0xFF8A95A5),
              detail: Color(0xFFBBC5D2),
              glassTop: Color(0xFF090C11),
              glassBottom: Color(0xFF1B222B),
              lamp: Color(0xFFFFE9B0),
              tailLamp: Color(0xFFFF6B5E),
              wheel: Color(0xFF666D78),
              wheelRim: Color(0xFFDCE2EA),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFF55606F),
              bodyMid: Color(0xFF36414E),
              bodyBottom: Color(0xFF202833),
              stroke: Color(0xFF1C222B),
              detail: Color(0xFFCDD4DD),
              glassTop: Color(0xFF0A0D12),
              glassBottom: Color(0xFF303944),
              lamp: Color(0xFFF4D27A),
              tailLamp: Color(0xFFD94B3F),
              wheel: Color(0xFF111317),
              wheelRim: Color(0xFFCFD5DC),
            );
    case RideCarStyle.taxi:
      return dark
          ? const RideCarColorway(
              bodyTop: Color(0xFFFFD45C),
              bodyMid: Color(0xFFF2B72E),
              bodyBottom: Color(0xFFC98C16),
              stroke: Color(0xFF6B4A0E),
              detail: Color(0xFF4A330C),
              glassTop: Color(0xFF17130A),
              glassBottom: Color(0xFF2A2415),
              lamp: Color(0xFFFFF4D6),
              tailLamp: Color(0xFFE04A3A),
              wheel: Color(0xFF6E5A2A),
              wheelRim: Color(0xFFFFE18C),
              roofSign: Color(0xFFFFF1C7),
              roofSignInk: Color(0xFF4A330C),
            )
          : const RideCarColorway(
              bodyTop: Color(0xFFFFD45C),
              bodyMid: Color(0xFFF4BC36),
              bodyBottom: Color(0xFFD2961E),
              stroke: Color(0xFF4A320A),
              detail: Color(0xFF3F2B08),
              glassTop: Color(0xFF201B10),
              glassBottom: Color(0xFF4A3D20),
              lamp: Color(0xFFFFF4D6),
              tailLamp: Color(0xFFD9453A),
              wheel: Color(0xFF1F1B12),
              wheelRim: Color(0xFFF5D583),
              roofSign: Color(0xFFFFF7DD),
              roofSignInk: Color(0xFF3F2B08),
            );
  }
}

/// 车型插画：地面投影 + 车身渐变 + 车窗高光 + 轮毂，纯矢量绘制。
class RideCarArt extends StatelessWidget {
  const RideCarArt({
    super.key,
    required this.style,
    required this.color,
    this.width = 84,
    this.active = false,
    this.colorway,
  });

  final RideCarStyle style;

  /// 主色（卡面前景色）；玻璃/阴影由它派生，深浅主题都成立。
  final Color color;
  final double width;

  /// 选中态：车身填充和描边更实，视觉重量更足。
  final bool active;

  /// 可选真实车色；不传保持单色随主题取色。
  final RideCarColorway? colorway;

  static const double _aspect = 120 / 56;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: width,
      height: width / _aspect,
      child: CustomPaint(
        painter: _RideCarArtPainter(
          style: style,
          color: color,
          active: active,
          colorway: colorway,
        ),
        isComplex: true,
        willChange: false,
      ),
    );
  }
}

/// 车型矢量图的绘制预缓存。
///
/// 车图是纯矢量路径，但每次画要构建几十条 Path/Gradient；放进聊天列表后
/// 一旦父级重建或滑动选车就会重复算。这里按「体态 + 颜色 + 选中态 + 配色」
/// 录成 `ui.Picture` 缓存，真正绘制时只剩一次 `drawPicture`（和 SVG 位图
/// 一样轻），并在 App 启动 / 卡片挂载前把当前主题的 6 种车型预热好。
abstract final class RideCarArtPrewarm {
  RideCarArtPrewarm._();

  /// 手机端深/浅两套主文字色（与 MobilePalette.textPrimary 对齐）。
  static const Color darkInk = Color(0xFFF2F2F4);
  static const Color lightInk = Color(0xFF111112);

  /// 预热一套主色下的全部体态（选中 / 未选中 + 彩色车身）。
  static void warm(Color ink) {
    for (final RideCarStyle style in RideCarStyle.values) {
      for (final bool dark in <bool>[true, false]) {
        final RideCarColorway cw = rideCarColorwayFor(style, dark: dark);
        for (final bool active in <bool>[false, true]) {
          _RideCarArtPainter(
            style: style,
            color: ink,
            active: active,
            colorway: cw,
          )._cachedPicture();
        }
      }
    }
  }

  static void warmDefaultThemes() {
    warm(darkInk);
    warm(lightInk);
  }
}

class _RideCarArtPainter extends CustomPainter {
  _RideCarArtPainter({
    required this.style,
    required this.color,
    required this.active,
    this.colorway,
  });

  final RideCarStyle style;
  final Color color;
  final bool active;
  final RideCarColorway? colorway;

  static const double _w = 120;
  static const double _h = 56;
  static const double _wheelY = 40.8;

  static final Map<Object, ui.Picture> _pictures = <Object, ui.Picture>{};

  Object get _cacheKey => Object.hash(
        style,
        color.toARGB32(),
        active,
        colorway,
      );

  ui.Picture _cachedPicture() {
    final Object key = _cacheKey;
    final ui.Picture? hit = _pictures[key];
    if (hit != null) return hit;
    // 车图缓存很小（最多几十张矢量录制），超过上限直接清空重来，避免常驻膨胀。
    if (_pictures.length >= 96) {
      for (final ui.Picture p in _pictures.values) {
        p.dispose();
      }
      _pictures.clear();
    }
    final ui.PictureRecorder recorder = ui.PictureRecorder();
    final Canvas raw = Canvas(recorder, const Rect.fromLTWH(0, 0, _w, _h));
    _paintRaw(raw);
    final ui.Picture pic = recorder.endRecording();
    _pictures[key] = pic;
    return pic;
  }

  @override
  void paint(Canvas canvas, Size size) {
    final ui.Picture pic = _cachedPicture();
    canvas.save();
    canvas.scale(size.width / _w, size.height / _h);
    canvas.drawPicture(pic);
    canvas.restore();
  }

  /// 在 120×56 的固定坐标系里画整辆车（只会在录制缓存时跑一次）。
  void _paintRaw(Canvas canvas) {
    final Color ink = color;
    final bool lightInk = ink.computeLuminance() > 0.5;
    final double a = active ? 1.0 : 0.84;
    final RideCarColorway? cw = colorway;
    // 彩色模式下线条/饰件统一用 detail 色；单色模式沿用前景色 ink。
    final Color detail = cw?.detail ?? ink;

    // ── 地面投影（固定用黑色，深色卡面上不冒白光；浅色卡面上自然落地）──
    final Paint shadow = Paint()
      ..shader = RadialGradient(
        colors: <Color>[
          Colors.black.withValues(alpha: lightInk ? 0.62 : 0.18),
          Colors.black.withValues(alpha: 0),
        ],
      ).createShader(const Rect.fromLTWH(8, 41, 104, 14));
    canvas.drawOval(const Rect.fromLTWH(8, 43.6, 104, 10.5), shadow);

    // ── 轮舱底色：让轮拱里像真实车底一样压暗，轮子不再是“浮在卡面上” ──
    final Paint well = Paint()
      ..color = Colors.black.withValues(alpha: lightInk ? 0.55 : 0.08);
    for (final Offset c in <Offset>[
      Offset(_wheelFrontX, _wheelY),
      Offset(_wheelRearX, _wheelY),
    ]) {
      canvas.drawCircle(c, _archR, well);
    }

    // ── 车身 ──
    final Path body = _bodyPath();
    final Paint bodyFill = Paint()
      ..shader = LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        stops: const <double>[0, 0.42, 0.78, 1],
        colors: cw != null
            ? <Color>[
                cw.bodyTop,
                cw.bodyMid,
                cw.bodyBottom,
                Color.lerp(cw.bodyBottom, Colors.black, 0.12)!,
              ]
            : <Color>[
                ink.withValues(alpha: active ? 0.30 : 0.18),
                ink.withValues(alpha: active ? 0.17 : 0.10),
                ink.withValues(alpha: active ? 0.09 : 0.05),
                ink.withValues(alpha: active ? 0.04 : 0.015),
              ],
      ).createShader(const Rect.fromLTWH(0, 8, _w, 36));
    final Paint line = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = cw != null ? 1.2 : 1.35
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round
      ..color = cw != null
          ? cw.stroke.withValues(alpha: (active ? 1.0 : 0.92) * a)
          : ink.withValues(alpha: 0.92 * a);
    canvas.drawPath(body, bodyFill);
    canvas.drawPath(body, line);

    // ── 车窗 ──
    for (final Path w in _windowPaths()) {
      final Rect b = w.getBounds();
      final Paint glass = Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: cw != null
              ? <Color>[
                  cw.glassTop,
                  cw.glassBottom,
                ]
              : <Color>[
                  ink.withValues(alpha: active ? 0.50 : 0.40),
                  ink.withValues(alpha: active ? 0.22 : 0.16),
                ],
        ).createShader(b);
      canvas.drawPath(w, glass);
      // 玻璃斜向高光条
      canvas.save();
      canvas.clipPath(w);
      final Paint glare = Paint()
        ..color = Colors.white.withValues(
            alpha: cw != null
                ? (lightInk ? 0.30 : 0.42)
                : (lightInk ? 0.16 : 0.5));
      final double gw = b.width;
      canvas.drawPath(
        Path()
          ..moveTo(b.left + gw * 0.26, b.top - 1)
          ..lineTo(b.left + gw * 0.44, b.top - 1)
          ..lineTo(b.left + gw * 0.26, b.bottom + 1)
          ..lineTo(b.left + gw * 0.08, b.bottom + 1)
          ..close(),
        glare,
      );
      canvas.restore();
      canvas.drawPath(
        w,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 0.95
          ..strokeJoin = StrokeJoin.round
          ..color = detail.withValues(alpha: 0.62 * a),
      );
    }

    // ── 腰线 / 镀铬饰条 ──
    _paintChrome(canvas, detail, a);

    // ── 门缝 + 门把手 ──
    final Paint seam = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 0.9
      ..strokeCap = StrokeCap.round
      ..color = detail.withValues(alpha: (cw != null ? 0.52 : 0.42) * a);
    for (final List<double> s in _seams) {
      canvas.drawPath(
        Path()
          ..moveTo(s[0], s[1])
          ..quadraticBezierTo(s[2], (s[1] + s[3]) / 2, s[4], s[3]),
        seam,
      );
    }
    final Paint handle = Paint()..color = detail.withValues(alpha: 0.78 * a);
    for (final List<double> h in _handles) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromLTWH(h[0], h[1], 6.4, 1.8),
          const Radius.circular(0.95),
        ),
        handle,
      );
    }

    // ── 后视镜（前门窗角外侧的小凸起）──
    final Offset mirror = _mirrorPos;
    canvas.drawPath(
      Path()
        ..moveTo(mirror.dx + 3.6, mirror.dy - 0.2)
        ..lineTo(mirror.dx - 1.2, mirror.dy - 1.6)
        ..quadraticBezierTo(
            mirror.dx - 2.6, mirror.dy - 1.6, mirror.dx - 2.2, mirror.dy - 0.2)
        ..lineTo(mirror.dx + 2.8, mirror.dy + 1.4)
        ..close(),
      Paint()..color = detail.withValues(alpha: 0.8 * a),
    );

    // ── 车灯 ──
    final Paint lamp = Paint()
      ..color = cw != null ? cw.lamp : ink.withValues(alpha: 0.94 * a);
    if (style == RideCarStyle.taxi || style == RideCarStyle.mpv) {
      // 方正车灯
      canvas.drawPath(
        Path()
          ..moveTo(_headlight.left, _headlight.top)
          ..lineTo(_headlight.right - 1.6, _headlight.top + 0.5)
          ..lineTo(_headlight.right, _headlight.bottom - 1.2)
          ..lineTo(_headlight.left + 0.8, _headlight.bottom)
          ..close(),
        lamp,
      );
    } else {
      // 狭长灯组
      canvas.drawPath(
        Path()
          ..moveTo(_headlight.left, _headlight.top + 0.3)
          ..quadraticBezierTo((_headlight.left + _headlight.right) / 2,
              _headlight.top - 0.6, _headlight.right, _headlight.top + 1.4)
          ..lineTo(_headlight.right - 1.6, _headlight.bottom)
          ..quadraticBezierTo(
              (_headlight.left + _headlight.right) / 2,
              _headlight.bottom - 0.4,
              _headlight.left + 0.5,
              _headlight.bottom - 0.6)
          ..close(),
        lamp,
      );
    }
    canvas.drawPath(
      Path()
        ..moveTo(_taillight.left, _taillight.top + 0.6)
        ..lineTo(_taillight.right, _taillight.top + 1.8)
        ..lineTo(_taillight.right - 0.3, _taillight.bottom)
        ..lineTo(_taillight.left, _taillight.bottom - 0.8)
        ..close(),
      Paint()
        ..color = cw != null ? cw.tailLamp : ink.withValues(alpha: 0.86 * a),
    );

    // ── 车型专属细节 ──
    if (style == RideCarStyle.taxi) _paintTaxiExtras(canvas, detail, a, cw);
    if (style == RideCarStyle.mpv) _paintMpvExtras(canvas, detail, a);
    if (style == RideCarStyle.luxury) _paintLuxuryExtras(canvas, detail, a);
    if (style == RideCarStyle.comfort) _paintComfortExtras(canvas, detail, a);

    // 车顶高光线
    final Paint roofHi = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.0
      ..strokeCap = StrokeCap.round
      ..color = cw != null
          ? Colors.white.withValues(alpha: lightInk ? 0.62 : 0.42)
          : (lightInk ? Colors.white : ink).withValues(alpha: 0.5 * a);
    canvas.drawPath(_roofHighlight, roofHi);

    // 裙边高光线
    canvas.drawLine(
      Offset(_sill.left, _sill.top),
      Offset(_sill.right, _sill.bottom),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.0
        ..strokeCap = StrokeCap.round
        ..color = detail.withValues(alpha: 0.26 * a),
    );

    // ── 轮子 ──
    _paintWheel(canvas, Offset(_wheelFrontX, _wheelY), detail, a, cw);
    _paintWheel(canvas, Offset(_wheelRearX, _wheelY), detail, a, cw);
  }

  // ───────────────────────── 各车型几何参数 ─────────────────────────

  double get _archR {
    switch (style) {
      case RideCarStyle.luxury:
        return 9.5;
      case RideCarStyle.comfort:
        return 9.2;
      case RideCarStyle.taxi:
        return 9.0;
      case RideCarStyle.mpv:
        return 9.2;
      case RideCarStyle.hatch:
        return 9.0;
      case RideCarStyle.sedan:
        return 9.0;
    }
  }

  double get _wheelFrontX {
    switch (style) {
      case RideCarStyle.hatch:
        return 33.0;
      case RideCarStyle.sedan:
        return 32.6;
      case RideCarStyle.comfort:
        return 33.4;
      case RideCarStyle.luxury:
        return 34.4;
      case RideCarStyle.mpv:
        return 31.8;
      case RideCarStyle.taxi:
        return 33.0;
    }
  }

  double get _wheelRearX {
    switch (style) {
      case RideCarStyle.hatch:
        return 89.5;
      case RideCarStyle.sedan:
        return 94.4;
      case RideCarStyle.comfort:
        return 96.6;
      case RideCarStyle.luxury:
        return 97.6;
      case RideCarStyle.mpv:
        return 93.6;
      case RideCarStyle.taxi:
        return 92.6;
    }
  }

  int get _spokes {
    switch (style) {
      case RideCarStyle.luxury:
        return 10;
      case RideCarStyle.comfort:
        return 7;
      case RideCarStyle.hatch:
        return 5;
      case RideCarStyle.sedan:
        return 5;
      case RideCarStyle.mpv:
        return 6;
      case RideCarStyle.taxi:
        return 5;
    }
  }

  bool get _hasInnerRim => style == RideCarStyle.luxury;

  Path _bodyPath() {
    final double r = _archR;
    final Path p = Path();
    switch (style) {
      case RideCarStyle.hatch:
        p.moveTo(11.2, _wheelY);
        p.cubicTo(8.6, _wheelY - 0.5, 8.2, 36.2, 9.4, 32.8);
        p.cubicTo(10.2, 30.4, 12.4, 29.2, 16.2, 28.6);
        p.cubicTo(21.5, 27.9, 27.5, 27.2, 33.8, 26.4);
        p.cubicTo(37.6, 21.8, 42.8, 16.2, 49.2, 14.2);
        p.cubicTo(55.5, 12.9, 64.0, 12.8, 72.6, 13.3);
        p.cubicTo(80.2, 13.8, 86.6, 15.8, 92.4, 19.4);
        p.cubicTo(97.4, 22.4, 102.6, 26.2, 104.2, 30.4);
        p.cubicTo(105.2, 33.6, 104.8, 38.6, 102.6, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(11.2, _wheelY);
        p.close();
        break;
      case RideCarStyle.sedan:
        p.moveTo(9.6, _wheelY);
        p.cubicTo(7.2, _wheelY - 0.6, 6.8, 36.2, 8.0, 32.9);
        p.cubicTo(8.8, 30.6, 10.8, 29.6, 14.8, 29.0);
        p.cubicTo(21.0, 28.0, 28.5, 27.0, 36.2, 26.2);
        p.cubicTo(40.2, 21.5, 45.5, 16.2, 52.0, 14.2);
        p.cubicTo(58.5, 12.8, 68.5, 12.7, 77.5, 13.2);
        p.cubicTo(83.5, 13.6, 88.5, 15.2, 92.8, 18.6);
        p.cubicTo(97.0, 21.8, 101.8, 25.2, 108.0, 26.6);
        p.cubicTo(110.0, 27.4, 111.0, 30.0, 110.8, 32.6);
        p.cubicTo(110.8, 36.2, 110.6, 39.8, 108.8, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(9.6, _wheelY);
        p.close();
        break;
      case RideCarStyle.comfort:
        p.moveTo(8.0, _wheelY);
        p.cubicTo(5.4, _wheelY - 0.6, 5.0, 36.0, 6.2, 32.6);
        p.cubicTo(7.0, 30.2, 9.2, 29.2, 13.2, 28.6);
        p.cubicTo(20.5, 27.6, 29.0, 26.8, 37.2, 25.9);
        p.cubicTo(41.5, 21.3, 47.2, 15.8, 54.2, 13.7);
        p.cubicTo(61.0, 12.3, 71.5, 12.3, 80.5, 12.8);
        p.cubicTo(86.2, 13.2, 91.0, 14.8, 95.2, 18.1);
        p.cubicTo(99.6, 21.4, 104.9, 24.8, 111.2, 26.0);
        p.cubicTo(113.2, 26.8, 114.2, 29.6, 114.0, 32.2);
        p.cubicTo(114.0, 36.0, 113.6, 39.7, 111.8, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(8.0, _wheelY);
        p.close();
        break;
      case RideCarStyle.luxury:
        p.moveTo(7.6, _wheelY);
        p.cubicTo(5.0, _wheelY - 0.6, 4.6, 35.8, 5.8, 32.2);
        p.cubicTo(6.6, 29.8, 8.8, 28.8, 13.0, 28.2);
        p.cubicTo(21.0, 27.1, 30.0, 26.4, 39.0, 25.5);
        p.cubicTo(43.4, 20.8, 49.2, 15.4, 56.2, 13.4);
        p.cubicTo(63.0, 12.0, 73.8, 12.0, 82.8, 12.5);
        p.cubicTo(88.4, 12.9, 93.0, 14.5, 97.0, 17.8);
        p.cubicTo(101.2, 21.0, 106.2, 24.4, 111.6, 25.6);
        p.cubicTo(113.8, 26.4, 114.8, 29.2, 114.6, 31.8);
        p.cubicTo(114.6, 35.8, 114.2, 39.6, 112.4, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(7.6, _wheelY);
        p.close();
        break;
      case RideCarStyle.mpv:
        p.moveTo(10.6, _wheelY);
        p.cubicTo(8.0, _wheelY - 0.6, 7.4, 36.0, 8.4, 32.0);
        p.cubicTo(9.0, 29.4, 11.0, 27.8, 15.0, 26.9);
        p.cubicTo(19.5, 25.9, 23.6, 24.4, 26.8, 21.2);
        p.cubicTo(30.0, 17.2, 33.6, 12.6, 39.0, 11.2);
        p.cubicTo(47.0, 9.4, 62.0, 9.2, 78.0, 9.5);
        p.cubicTo(89.5, 9.7, 98.5, 10.3, 103.2, 13.0);
        p.cubicTo(106.4, 15.0, 108.1, 19.6, 108.6, 25.0);
        p.cubicTo(109.2, 29.5, 109.0, 38.0, 106.4, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(10.6, _wheelY);
        p.close();
        break;
      case RideCarStyle.taxi:
        p.moveTo(10.0, _wheelY);
        p.cubicTo(7.4, _wheelY - 0.6, 7.0, 36.0, 8.2, 32.4);
        p.cubicTo(9.0, 30.0, 11.0, 29.0, 15.0, 28.4);
        p.cubicTo(21.5, 27.4, 28.8, 26.6, 36.0, 25.8);
        p.cubicTo(40.2, 20.8, 45.6, 15.0, 51.8, 13.0);
        p.cubicTo(58.5, 11.8, 69.0, 11.8, 78.0, 12.2);
        p.cubicTo(84.2, 12.6, 89.6, 14.2, 94.0, 17.6);
        p.cubicTo(98.4, 20.8, 103.2, 24.0, 107.6, 25.4);
        p.cubicTo(109.8, 26.2, 110.8, 29.0, 110.6, 31.8);
        p.cubicTo(110.6, 35.8, 110.2, 39.6, 108.2, _wheelY);
        p.lineTo(_wheelRearX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelRearX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(_wheelFrontX + r, _wheelY);
        p.arcTo(
            Rect.fromCircle(center: Offset(_wheelFrontX, _wheelY), radius: r),
            0,
            -math.pi,
            false);
        p.lineTo(10.0, _wheelY);
        p.close();
        break;
    }
    return p;
  }

  List<Path> _windowPaths() {
    switch (style) {
      case RideCarStyle.hatch:
        return <Path>[
          Path()
            ..moveTo(36.2, 26.0)
            ..cubicTo(38.2, 23.2, 41.0, 20.4, 43.6, 18.0)
            ..cubicTo(45.4, 16.4, 47.2, 15.4, 49.4, 15.0)
            ..quadraticBezierTo(56.0, 14.2, 63.0, 14.4)
            ..lineTo(63.0, 25.7)
            ..close(),
          Path()
            ..moveTo(65.4, 25.7)
            ..lineTo(65.4, 14.5)
            ..quadraticBezierTo(73.5, 14.4, 79.8, 15.8)
            ..cubicTo(84.8, 17.0, 89.2, 20.2, 92.8, 24.6)
            ..lineTo(92.8, 25.3)
            ..close(),
        ];
      case RideCarStyle.sedan:
        return <Path>[
          Path()
            ..moveTo(38.4, 25.8)
            ..cubicTo(40.4, 23.0, 43.4, 20.2, 46.2, 17.8)
            ..cubicTo(48.2, 16.2, 50.4, 15.4, 52.8, 15.0)
            ..quadraticBezierTo(60.0, 14.1, 67.4, 14.3)
            ..lineTo(67.4, 25.4)
            ..close(),
          Path()
            ..moveTo(70.0, 25.4)
            ..lineTo(70.0, 14.4)
            ..quadraticBezierTo(77.4, 14.4, 83.0, 15.7)
            ..cubicTo(88.4, 17.0, 92.6, 20.0, 96.2, 24.7)
            ..lineTo(96.2, 25.1)
            ..close(),
        ];
      case RideCarStyle.comfort:
        return <Path>[
          Path()
            ..moveTo(39.4, 25.4)
            ..cubicTo(41.5, 22.8, 44.8, 19.8, 47.8, 17.4)
            ..cubicTo(50.0, 15.8, 52.4, 15.0, 54.8, 14.6)
            ..quadraticBezierTo(62.4, 13.6, 70.4, 13.8)
            ..lineTo(70.4, 25.0)
            ..close(),
          Path()
            ..moveTo(73.2, 25.0)
            ..lineTo(73.2, 13.9)
            ..quadraticBezierTo(80.8, 13.9, 86.4, 15.2)
            ..cubicTo(92.0, 16.6, 96.8, 20.0, 100.6, 24.4)
            ..lineTo(100.6, 24.8)
            ..close(),
        ];
      case RideCarStyle.luxury:
        return <Path>[
          Path()
            ..moveTo(41.0, 25.0)
            ..cubicTo(43.2, 22.4, 46.4, 19.6, 49.6, 17.2)
            ..cubicTo(51.8, 15.6, 54.4, 14.8, 56.8, 14.4)
            ..quadraticBezierTo(64.4, 13.4, 72.0, 13.5)
            ..lineTo(72.0, 24.6)
            ..close(),
          Path()
            ..moveTo(74.8, 24.6)
            ..lineTo(74.8, 13.6)
            ..quadraticBezierTo(82.4, 13.6, 88.0, 14.8)
            ..cubicTo(93.6, 16.2, 98.6, 19.6, 102.4, 24.0)
            ..lineTo(102.4, 24.4)
            ..close(),
        ];
      case RideCarStyle.mpv:
        return <Path>[
          Path()
            ..moveTo(28.0, 24.8)
            ..cubicTo(30.4, 21.2, 33.4, 17.2, 36.4, 14.8)
            ..cubicTo(38.4, 13.4, 41.2, 12.8, 44.0, 12.6)
            ..quadraticBezierTo(49.0, 12.2, 53.2, 12.3)
            ..lineTo(53.2, 24.4)
            ..close(),
          Path()
            ..moveTo(55.8, 24.4)
            ..lineTo(55.8, 12.3)
            ..quadraticBezierTo(64.0, 12.1, 74.0, 12.4)
            ..lineTo(74.0, 24.1)
            ..close(),
          Path()
            ..moveTo(76.6, 24.1)
            ..lineTo(76.6, 12.5)
            ..quadraticBezierTo(85.0, 12.5, 91.0, 13.5)
            ..cubicTo(96.0, 14.4, 100.6, 17.4, 103.8, 21.6)
            ..quadraticBezierTo(105.2, 23.4, 105.6, 24.1)
            ..close(),
        ];
      case RideCarStyle.taxi:
        return <Path>[
          Path()
            ..moveTo(38.2, 25.4)
            ..cubicTo(40.2, 22.8, 43.4, 20.0, 46.4, 17.6)
            ..cubicTo(48.4, 16.0, 50.6, 15.2, 53.2, 14.8)
            ..quadraticBezierTo(60.6, 14.0, 68.2, 14.2)
            ..lineTo(68.2, 25.0)
            ..close(),
          Path()
            ..moveTo(71.0, 25.0)
            ..lineTo(71.0, 14.3)
            ..quadraticBezierTo(78.4, 14.3, 84.0, 15.6)
            ..cubicTo(89.2, 16.9, 93.8, 20.0, 98.8, 24.6)
            ..lineTo(98.8, 24.8)
            ..close(),
        ];
    }
  }

  // ───────────────────────── 细节参数 ─────────────────────────

  Rect get _headlight {
    switch (style) {
      case RideCarStyle.hatch:
        return const Rect.fromLTRB(10.8, 29.8, 17.8, 32.8);
      case RideCarStyle.sedan:
        return const Rect.fromLTRB(9.6, 29.8, 17.8, 32.8);
      case RideCarStyle.comfort:
        return const Rect.fromLTRB(7.8, 29.4, 17.2, 32.4);
      case RideCarStyle.luxury:
        return const Rect.fromLTRB(7.0, 29.0, 17.4, 32.0);
      case RideCarStyle.mpv:
        return const Rect.fromLTRB(9.8, 28.6, 18.4, 32.2);
      case RideCarStyle.taxi:
        return const Rect.fromLTRB(9.6, 29.2, 17.6, 32.4);
    }
  }

  Rect get _taillight {
    switch (style) {
      case RideCarStyle.hatch:
        return const Rect.fromLTRB(100.6, 27.2, 104.4, 32.6);
      case RideCarStyle.sedan:
        return const Rect.fromLTRB(104.8, 26.8, 110.8, 31.8);
      case RideCarStyle.comfort:
        return const Rect.fromLTRB(107.8, 25.9, 113.8, 31.3);
      case RideCarStyle.luxury:
        return const Rect.fromLTRB(108.8, 25.6, 114.4, 30.8);
      case RideCarStyle.mpv:
        return const Rect.fromLTRB(105.8, 23.6, 108.8, 32.0);
      case RideCarStyle.taxi:
        return const Rect.fromLTRB(102.6, 25.6, 110.4, 31.2);
    }
  }

  Offset get _mirrorPos {
    switch (style) {
      case RideCarStyle.hatch:
        return const Offset(39.6, 25.8);
      case RideCarStyle.sedan:
        return const Offset(42.0, 25.6);
      case RideCarStyle.comfort:
        return const Offset(43.0, 25.2);
      case RideCarStyle.luxury:
        return const Offset(44.6, 24.8);
      case RideCarStyle.mpv:
        return const Offset(30.6, 24.8);
      case RideCarStyle.taxi:
        return const Offset(41.8, 25.4);
    }
  }

  Rect get _sill {
    switch (style) {
      case RideCarStyle.hatch:
        return const Rect.fromLTRB(42.5, 39.3, 80.5, 39.3);
      case RideCarStyle.sedan:
        return const Rect.fromLTRB(42.0, 39.3, 85.0, 39.3);
      case RideCarStyle.comfort:
        return const Rect.fromLTRB(43.0, 39.3, 87.0, 39.3);
      case RideCarStyle.luxury:
        return const Rect.fromLTRB(44.5, 39.3, 88.0, 39.3);
      case RideCarStyle.mpv:
        return const Rect.fromLTRB(41.4, 39.2, 84.0, 39.2);
      case RideCarStyle.taxi:
        return const Rect.fromLTRB(42.4, 39.3, 83.2, 39.3);
    }
  }

  List<List<double>> get _seams {
    switch (style) {
      case RideCarStyle.hatch:
        return const <List<double>>[
          <double>[39.2, 26.2, 40.8, 39.8, 42.6, 39.8],
          <double>[64.2, 25.8, 63.8, 39.8, 64.2, 39.8],
          <double>[85.6, 25.4, 84.8, 30.4, 85.2, 30.4],
        ];
      case RideCarStyle.sedan:
        return const <List<double>>[
          <double>[40.2, 26.0, 41.5, 39.8, 42.4, 39.8],
          <double>[68.8, 25.6, 68.4, 39.8, 68.8, 39.8],
          <double>[90.4, 25.2, 90.0, 30.5, 90.4, 30.5],
        ];
      case RideCarStyle.comfort:
        return const <List<double>>[
          <double>[41.6, 25.8, 42.9, 39.8, 43.4, 39.8],
          <double>[71.8, 25.2, 71.4, 39.8, 71.8, 39.8],
          <double>[93.8, 24.8, 93.4, 30.2, 93.8, 30.2],
        ];
      case RideCarStyle.luxury:
        return const <List<double>>[
          <double>[43.2, 25.4, 44.5, 39.8, 45.0, 39.8],
          <double>[73.6, 24.8, 73.2, 39.8, 73.6, 39.8],
          <double>[95.4, 24.4, 95.0, 29.9, 95.4, 29.9],
        ];
      case RideCarStyle.mpv:
        return const <List<double>>[
          <double>[31.0, 25.2, 44.0, 39.8, 42.2, 39.8],
          <double>[54.5, 24.6, 54.2, 39.8, 54.5, 39.8],
          <double>[75.4, 24.3, 75.0, 39.8, 75.4, 39.8],
          <double>[97.6, 24.2, 97.2, 30.0, 97.6, 30.0],
        ];
      case RideCarStyle.taxi:
        return const <List<double>>[
          <double>[40.0, 25.8, 41.4, 39.8, 42.6, 39.8],
          <double>[69.6, 25.2, 69.2, 39.8, 69.6, 39.8],
          <double>[90.6, 24.8, 90.2, 30.4, 90.6, 30.4],
        ];
    }
  }

  List<List<double>> get _handles {
    switch (style) {
      case RideCarStyle.hatch:
        return const <List<double>>[
          <double>[54.8, 29.4],
          <double>[77.6, 28.9],
        ];
      case RideCarStyle.sedan:
        return const <List<double>>[
          <double>[59.2, 29.1],
          <double>[82.0, 28.7],
        ];
      case RideCarStyle.comfort:
        return const <List<double>>[
          <double>[61.4, 28.8],
          <double>[84.8, 28.4],
        ];
      case RideCarStyle.luxury:
        return const <List<double>>[
          <double>[63.2, 28.5],
          <double>[86.6, 28.1],
        ];
      case RideCarStyle.mpv:
        return const <List<double>>[
          <double>[62.8, 28.6],
          <double>[85.6, 28.3],
        ];
      case RideCarStyle.taxi:
        return const <List<double>>[
          <double>[59.6, 28.9],
          <double>[82.4, 28.5],
        ];
    }
  }

  Path get _roofHighlight {
    switch (style) {
      case RideCarStyle.hatch:
        return Path()
          ..moveTo(49.4, 15.1)
          ..cubicTo(56.0, 13.8, 64.0, 13.7, 72.4, 14.2);
      case RideCarStyle.sedan:
        return Path()
          ..moveTo(52.2, 15.1)
          ..cubicTo(59.0, 13.8, 68.0, 13.7, 77.2, 14.2);
      case RideCarStyle.comfort:
        return Path()
          ..moveTo(54.4, 14.6)
          ..cubicTo(61.5, 13.3, 71.0, 13.3, 80.2, 13.8);
      case RideCarStyle.luxury:
        return Path()
          ..moveTo(56.4, 14.3)
          ..cubicTo(63.5, 13.0, 73.3, 13.0, 82.6, 13.5);
      case RideCarStyle.mpv:
        return Path()
          ..moveTo(40.0, 12.1)
          ..cubicTo(52.0, 10.4, 68.0, 10.3, 84.0, 10.7);
      case RideCarStyle.taxi:
        return Path()
          ..moveTo(52.0, 13.9)
          ..cubicTo(59.0, 12.7, 68.5, 12.7, 77.8, 13.2);
    }
  }

  // ───────────────────────── 专属饰件 ─────────────────────────

  void _paintChrome(Canvas canvas, Color ink, double a) {
    final Paint chrome = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.0
      ..strokeCap = StrokeCap.round
      ..color = ink.withValues(alpha: 0.46 * a);
    final Path p = Path();
    switch (style) {
      case RideCarStyle.hatch:
        p.moveTo(36.9, 26.4);
        p.quadraticBezierTo(64.0, 25.8, 93.6, 25.2);
        chrome.strokeWidth = 0.9;
        break;
      case RideCarStyle.sedan:
        p.moveTo(39.0, 26.2);
        p.quadraticBezierTo(68.0, 25.5, 98.4, 24.8);
        chrome.strokeWidth = 0.9;
        break;
      case RideCarStyle.comfort:
        p.moveTo(39.8, 25.9);
        p.quadraticBezierTo(70.0, 25.2, 103.6, 24.4);
        chrome.strokeWidth = 1.3;
        chrome.color = ink.withValues(alpha: 0.62 * a);
        break;
      case RideCarStyle.luxury:
        p.moveTo(41.4, 25.5);
        p.quadraticBezierTo(72.0, 24.8, 105.4, 24.0);
        chrome.strokeWidth = 1.5;
        chrome.color = ink.withValues(alpha: 0.68 * a);
        break;
      case RideCarStyle.mpv:
        p.moveTo(27.6, 25.3);
        p.quadraticBezierTo(66.0, 24.6, 107.2, 24.2);
        chrome.strokeWidth = 0.9;
        break;
      case RideCarStyle.taxi:
        p.moveTo(38.8, 25.9);
        p.quadraticBezierTo(68.0, 25.2, 100.4, 24.6);
        chrome.strokeWidth = 0.9;
        break;
    }
    canvas.drawPath(p, chrome);
  }

  void _paintComfortExtras(Canvas canvas, Color ink, double a) {
    // 侧裙镀铬条
    canvas.drawLine(
      const Offset(44.2, 38.6),
      const Offset(86.4, 38.6),
      Paint()
        ..strokeWidth = 1.0
        ..strokeCap = StrokeCap.round
        ..color = ink.withValues(alpha: 0.5 * a),
    );
    // 前下格栅（收在车头内部的短横条，不越出车体轮廓）
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(9.8, 34.6, 5.0, 1.6),
        const Radius.circular(0.8),
      ),
      Paint()..color = ink.withValues(alpha: 0.38 * a),
    );
  }

  void _paintLuxuryExtras(Canvas canvas, Color ink, double a) {
    canvas.drawLine(
      const Offset(45.4, 38.6),
      const Offset(88.2, 38.6),
      Paint()
        ..strokeWidth = 1.2
        ..strokeCap = StrokeCap.round
        ..color = ink.withValues(alpha: 0.58 * a),
    );
    // 前下格栅（更长的一道，行政感）
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(8.8, 34.4, 7.0, 1.8),
        const Radius.circular(0.9),
      ),
      Paint()..color = ink.withValues(alpha: 0.42 * a),
    );
    // 窗框下沿多一道细亮线，强化行政感
    canvas.drawPath(
      Path()
        ..moveTo(41.8, 25.9)
        ..quadraticBezierTo(72.0, 25.2, 105.8, 24.4),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 0.8
        ..color = ink.withValues(alpha: 0.32 * a),
    );
  }

  void _paintMpvExtras(Canvas canvas, Color ink, double a) {
    // 侧滑门导轨
    canvas.drawPath(
      Path()
        ..moveTo(81.8, 29.2)
        ..quadraticBezierTo(94.0, 29.0, 106.2, 28.8),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.15
        ..strokeCap = StrokeCap.round
        ..color = ink.withValues(alpha: 0.42 * a),
    );
    // 车顶行李架
    canvas.drawLine(
      const Offset(45.0, 8.9),
      const Offset(90.0, 9.0),
      Paint()
        ..strokeWidth = 1.1
        ..strokeCap = StrokeCap.round
        ..color = ink.withValues(alpha: 0.55 * a),
    );
    // 后排隐私玻璃的深色横带（强化商务感）
    canvas.drawLine(
      const Offset(55.8, 18.2),
      const Offset(74.0, 18.2),
      Paint()
        ..strokeWidth = 0.8
        ..color = ink.withValues(alpha: 0.22 * a),
    );
  }

  void _paintTaxiExtras(
    Canvas canvas,
    Color ink,
    double a,
    RideCarColorway? cw,
  ) {
    // 顶灯：单色模式在孤立图层里挖空灯窗；彩色模式直接奶油底 + 深色灯窗。
    final RRect sign = RRect.fromRectAndRadius(
      const Rect.fromLTWH(51.0, 4.2, 23.0, 7.0),
      const Radius.circular(2.2),
    );
    if (cw != null && cw.roofSign != null) {
      canvas.drawRRect(sign, Paint()..color = cw.roofSign!);
      final Paint mark = Paint()..color = cw.roofSignInk ?? ink;
      for (final double x in <double>[54.2, 58.0, 61.8, 65.6, 69.4]) {
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromLTWH(x, 6.2, 2.6, 3.0),
            const Radius.circular(0.7),
          ),
          mark,
        );
      }
      canvas.drawRRect(
        sign,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 0.9
          ..color = (cw.roofSignInk ?? ink).withValues(alpha: 0.7),
      );
    } else {
      canvas.saveLayer(const Rect.fromLTWH(48, 1, 30, 13), Paint());
      canvas.drawRRect(sign, Paint()..color = ink.withValues(alpha: 0.92 * a));
      final Paint cut = Paint()..blendMode = BlendMode.clear;
      for (final double x in <double>[54.2, 58.0, 61.8, 65.6, 69.4]) {
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromLTWH(x, 6.2, 2.6, 3.0),
            const Radius.circular(0.7),
          ),
          cut,
        );
      }
      canvas.restore();
    }
    // 顶灯底座
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(59.0, 11.0, 8.0, 2.2),
        const Radius.circular(0.8),
      ),
      Paint()..color = ink.withValues(alpha: 0.8 * a),
    );
    // 前门棋盘格腰条
    const double startX = 45.0;
    const double cell = 3.6;
    for (int row = 0; row < 2; row++) {
      for (int col = 0; col < 6; col++) {
        if ((row + col).isOdd) continue;
        canvas.drawRect(
          Rect.fromLTWH(startX + col * cell, 33.0 + row * 2.6, cell, 2.6),
          Paint()..color = ink.withValues(alpha: 0.72 * a),
        );
      }
    }
  }

  // ───────────────────────── 轮毂 ─────────────────────────

  void _paintWheel(
    Canvas canvas,
    Offset c,
    Color ink,
    double a,
    RideCarColorway? cw,
  ) {
    final double outer = style == RideCarStyle.luxury
        ? 8.3
        : (style == RideCarStyle.comfort ? 8.1 : 7.9);
    final Color tire = cw?.wheel ?? ink;
    final Color rim = cw?.wheelRim ?? ink;
    // 轮胎：圆环描边（空心处透出已经压暗的轮舱）
    canvas.drawCircle(
      c,
      (outer + outer * 0.66) / 2,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = outer * 0.34
        ..color = tire.withValues(alpha: 0.94 * a),
    );
    // 轮辋
    final double rimR = outer * 0.66;
    canvas.drawCircle(
      c,
      rimR,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.15
        ..color = rim.withValues(alpha: 0.88 * a),
    );
    if (_hasInnerRim) {
      canvas.drawCircle(
        c,
        rimR * 0.62,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 0.8
          ..color = rim.withValues(alpha: 0.6 * a),
      );
    }
    // 辐条
    final Paint spoke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = style == RideCarStyle.luxury ? 1.05 : 1.2
      ..strokeCap = StrokeCap.round
      ..color = rim.withValues(alpha: 0.9 * a);
    final int n = _spokes;
    final double inner = rimR * 0.26;
    final double outerSpoke = rimR * 0.94;
    for (int i = 0; i < n; i++) {
      final double ang = -math.pi / 2 + i * 2 * math.pi / n;
      final Offset p1 = c + Offset(math.cos(ang), math.sin(ang)) * inner;
      final Offset p2 = c + Offset(math.cos(ang), math.sin(ang)) * outerSpoke;
      canvas.drawLine(p1, p2, spoke);
    }
    // 轮毂中心
    canvas.drawCircle(c, style == RideCarStyle.luxury ? 1.8 : 1.6,
        Paint()..color = rim.withValues(alpha: 0.95 * a));
  }

  @override
  bool shouldRepaint(covariant _RideCarArtPainter old) =>
      old.style != style ||
      old.color != color ||
      old.active != active ||
      old.colorway != colorway;
}
