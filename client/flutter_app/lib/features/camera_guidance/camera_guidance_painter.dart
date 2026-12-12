import "dart:math" as math;

import "package:flutter/material.dart";

import "camera_guidance_state.dart";
import "composition_templates.dart";

/// 对准成功时目标环的颜色：只换颜色，不换图形。
const Color guideAlignedGreen = Color(0xFF6BE39B);

/// 风景的目标地平线：虚线。天空多时在上方三分之一，否则在下方三分之一。
const Color guideSceneTargetLine = Color(0xFF8FD3FF);

/// 屏幕中心固定的准星。
const Color guideReticleColor = Color(0xFFF2F4F6);

/// 取景框与目标环的主色：青 → 蓝 → 桃三段渐变，**不旋转**。旋转的渐变会
/// 让人以为镜头在动；静止的渐变只是"这里是要放人的地方"。
const List<Color> guideFrameGradient = <Color>[
  Color(0xFF5FD8F5),
  Color(0xFF8FB8F5),
  Color(0xFFFFC1A8),
];

/// 屏幕上的一切都在这里画。规则只有一条：**每个阶段只留一种元素**。
///
/// * 取景阶段：推荐取景框 + 框外压暗。没有环、没有准星、没有白球、没有
///   文字、没有进度弧、没有模糊光晕——一屏 8 种元素正是旧版观感差的根源，
///   8px 模糊每帧重画也是卡顿来源之一。
/// * 对准阶段：屏幕中心的准星 + 目标环（人身上的两眼中点，或风景里点选
///   的目标），两者之间一根细线。风景还没有目标时，换成目标地平线（虚线）
///   + 手机实时水平线（实线）。
/// * 阶段之间：同一个图形从框收缩成环（[morph] 0→1，220ms），不是一淡出
///   一淡入。
class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter({
    required this.state,
    this.template = CompositionTemplate.thirds,
    this.templateAlpha = 1,
    this.morph = 0,
    this.ringAlpha = 1,
    this.lockPulse = 0,
    this.rollRadians = 0,
    this.horizonY = 2 / 3,
  });

  final CameraGuidanceState state;
  final CompositionTemplate template;

  /// 构图参考线（三分网格等）的可见度。默认只在长按时显示。
  final double templateAlpha;

  /// 框 → 环的收缩进度，0..1。
  final double morph;

  /// 目标环出现时的一次淡入。
  final double ringAlpha;

  /// 对准成功时的放大一下，0..1。
  final double lockPulse;

  /// 手机滚转（弧度）：风景的实时水平线靠它倾斜。
  final double rollRadians;

  /// 风景目标地平线的高度（0..1）。
  final double horizonY;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final bool scenery = state.mode == SceneMode.scenery;
    final GuidePhase phase = state.phase;
    final bool ringStage =
        phase == GuidePhase.aligning || phase == GuidePhase.locked;
    final double t = morph.clamp(0.0, 1.0);
    final Offset? ring = state.targetRingNormalized;

    // 风景：没有"裁进框里的人"，也没有"对准谁"。画面中心固定是准星，
    // 屏幕上是目标地平线（虚线）和手机实时水平线（实线），两条重合就是
    // 端平；点选目标之后才出现目标环。这一屏从认出风景的第一帧起就在，
    // 不随阶段闪烁。
    if (scenery) {
      if (templateAlpha > 0 && template != CompositionTemplate.auto) {
        CompositionTemplates.draw(canvas, size, template,
            alpha: 0.16 * templateAlpha.clamp(0.0, 1.0));
      }
      _paintReticle(canvas, size);
      if (ring != null) {
        final Offset at = _scalePoint(ring, size);
        _paintSceneLines(canvas, size, faded: false);
        _paintLeadLine(canvas, size, _reticleCenter(size), at);
        _paintTargetRing(canvas, size, at);
      } else {
        _paintSceneLines(canvas, size);
      }
      return;
    }

    if (!ringStage) {
      // 取景阶段：只有框。没有被认出主体之前什么都不画。
      if (phase == GuidePhase.framing && state.frameRect != null) {
        final Rect frame = state.frameRect!;
        _paintMargins(canvas, size, frame);
        _paintFrame(canvas, size, frame);
      }
      if (templateAlpha > 0 && template != CompositionTemplate.auto) {
        CompositionTemplates.draw(canvas, size, template,
            alpha: 0.16 * templateAlpha.clamp(0.0, 1.0));
      }
      return;
    }
    // 框收缩成环的那 220ms：同一个图形在两者之间变形，其他什么都不加。
    if (t < 1) {
      _paintMorph(canvas, size, t);
      return;
    }
    if (templateAlpha > 0 && template != CompositionTemplate.auto) {
      CompositionTemplates.draw(canvas, size, template,
          alpha: 0.16 * templateAlpha.clamp(0.0, 1.0));
    }
    _paintReticle(canvas, size);
    if (ring != null) {
      final Offset at = _scalePoint(ring, size);
      // 环已经进准星：线消失，屏幕上只剩一个环。
      if (!state.ringAligned) {
        _paintLeadLine(canvas, size, _reticleCenter(size), at);
      }
      _paintTargetRing(canvas, size, at);
    }
  }

  // ---------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------

  /// Sizes are expressed against a 390pt-wide phone and then scaled.
  static double _unit(Size size) =>
      (math.min(size.width, size.height) / 390).clamp(0.8, 1.4);

  /// 屏幕中心（可见区域正中）。准星画在这里，判定"进环"也是对这一个点。
  Offset _reticleCenter(Size size) => Offset(
        state.crosshair.dx * size.width,
        state.crosshair.dy * size.height,
      );

  Offset _scalePoint(Offset normalized, Size size) =>
      Offset(normalized.dx * size.width, normalized.dy * size.height);

  Rect _scaleRect(Rect normalized, Size size) => Rect.fromLTWH(
        normalized.left * size.width,
        normalized.top * size.height,
        normalized.width * size.width,
        normalized.height * size.height,
      );

  Rect _visibleRect(Size size) => Rect.fromLTWH(
        state.visible.left * size.width,
        state.visible.top * size.height,
        state.visible.width * size.width,
        state.visible.height * size.height,
      );

  static double _lerpDouble(double a, double b, double t) => a + (b - a) * t;

  static double _cornerRadius(Size size, Rect rect) =>
      math.min(28.0 * _unit(size), math.min(rect.width, rect.height) * 0.18);

  /// 目标环的半径（像素）。14–16px 量级，随屏幕缩放。
  static double _ringRadius(Size size) => 16.0 * _unit(size);

  // ---------------------------------------------------------------------
  // 取景阶段
  // ---------------------------------------------------------------------

  /// 框外整体压暗约 20%。一次半透明填充，不用模糊、不用离屏图层。
  void _paintMargins(Canvas canvas, Size size, Rect normalized) {
    final Rect outer = _scaleRect(normalized, size);
    final Path dark = Path()
      ..fillType = PathFillType.evenOdd
      ..addRect(Offset.zero & size)
      ..addRRect(RRect.fromRectAndRadius(
          outer, Radius.circular(_cornerRadius(size, outer))));
    canvas.drawPath(dark, Paint()..color = const Color(0x33000000));
  }

  /// 推荐取景框：细圆角线，青→蓝→桃的三段线性渐变，静止不转。没有文字
  /// 标签（场景名已经由顶部卡片说了），没有光晕。
  void _paintFrame(Canvas canvas, Size size, Rect normalized) {
    final Rect rect = _scaleRect(normalized, size);
    final RRect rrect = RRect.fromRectAndRadius(
        rect, Radius.circular(_cornerRadius(size, rect)));
    // 线在亮天空上要读得出来：先垫一圈更宽的淡黑描边，再描渐变色。
    canvas.drawRRect(
      rrect,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.4
        ..color = Colors.black.withValues(alpha: 0.16),
    );
    canvas.drawRRect(
      rrect,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.8
        ..shader = LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: guideFrameGradient,
        ).createShader(rect),
    );
  }

  // ---------------------------------------------------------------------
  // 对准阶段
  // ---------------------------------------------------------------------

  /// 中心准星：白色四角星，尺寸固定，不随对准与否变化。
  ///
  /// 它只是"屏幕中心在哪"的标记，不是视觉主体：缩小到 7px、去掉外圈，
  /// 让眼睛先看到人身上的目标环，而不是两个挤在一起的同心圆。
  void _paintReticle(Canvas canvas, Size size) {
    final Offset c = _reticleCenter(size);
    final double r = 7.0 * _unit(size);
    final Path star = Path();
    const int arms = 4;
    for (int i = 0; i < arms * 2; i++) {
      final double angle = -math.pi / 2 + i * math.pi / arms;
      final double radius = i.isEven ? r : r * 0.22;
      final Offset p = c + Offset(math.cos(angle), math.sin(angle)) * radius;
      if (i == 0) {
        star.moveTo(p.dx, p.dy);
      } else {
        star.lineTo(p.dx, p.dy);
      }
    }
    star.close();
    canvas.drawPath(
      star,
      Paint()
        ..color = Colors.black.withValues(alpha: 0.38)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.6
        ..strokeJoin = StrokeJoin.round,
    );
    canvas.drawPath(star, Paint()..color = guideReticleColor);
  }

  /// 准星 → 目标环：一条带箭头的细线，告诉眼睛"把准星送过去"。
  ///
  /// 环已经进准星时线自己消失——屏幕上只剩一个环，这就是"到了"。
  void _paintLeadLine(Canvas canvas, Size size, Offset from, Offset to) {
    final double unit = _unit(size);
    final double gap = 14 * unit;
    final double total = (to - from).distance;
    if (total <= gap + 8 * unit) return;
    final Offset direction = (to - from) / total;
    final Offset start = from + direction * gap;
    final Offset tip = to - direction * (gap + 2 * unit);
    final Paint line = Paint()
      ..strokeWidth = 1.3 * unit
      ..strokeCap = StrokeCap.round
      ..color = Colors.white.withValues(alpha: 0.62);
    // 线的起点在准星边缘留一点空，避免和星形糊在一起。
    canvas.drawLine(start, tip, line);
    // 箭头：两条短线从尖端往回撇，指向环。
    final Offset back = tip - direction * (7 * unit);
    final Offset side = Offset(-direction.dy, direction.dx) * (4 * unit);
    final Path head = Path()
      ..moveTo(back.dx + side.dx, back.dy + side.dy)
      ..lineTo(tip.dx, tip.dy)
      ..lineTo(back.dx - side.dx, back.dy - side.dy);
    canvas.drawPath(
      head,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.3 * unit
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..color = Colors.white.withValues(alpha: 0.7),
    );
  }

  /// 目标环：单色、2px 线宽。对准成功时变绿并放大一下（250ms）。
  /// 发光用两层不同透明度的描边叠出来，不用模糊滤镜。
  void _paintTargetRing(Canvas canvas, Size size, Offset center) {
    final double unit = _unit(size);
    final bool aligned = state.ringAligned;
    final double pulse = lockPulse.clamp(0.0, 1.0);
    // 放大一下再回到原位：先涨后落，幅度 35%。
    final double grow = aligned ? math.sin(pulse * math.pi) * 0.35 : 0;
    final double radius = _ringRadius(size) * (1 + grow);
    final Color color = aligned ? guideAlignedGreen : guideFrameGradient[0];
    final double alpha = ringAlpha.clamp(0.0, 1.0);
    // 两层描边叠出柔和的外晕：外层宽而淡，内层细而实。
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 5.6 * unit
        ..color = color.withValues(alpha: 0.14 * alpha),
    );
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2 * unit
        ..color = color.withValues(alpha: alpha),
    );
    // 对准成功：环心一个短暂的热点，让"到了"在一米外也看得见。
    if (aligned && pulse > 0 && pulse < 1) {
      canvas.drawCircle(
        center,
        radius * (0.35 + 0.65 * pulse),
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1.6 * unit
          ..color = guideAlignedGreen.withValues(alpha: 0.55 * (1 - pulse)),
      );
    }
  }

  /// 风景的两条线：目标地平线（虚线）+ 手机实时水平线（实线）。用户转动
  /// 手机让两条线重合；重合时实时水平线变绿、两端小三角也跟着亮。
  ///
  /// [faded] 用于已经点选目标的情况：目标环才是主角，两条线退成背景。
  void _paintSceneLines(Canvas canvas, Size size, {bool faded = false}) {
    final Rect visible = _visibleRect(size);
    if (visible.isEmpty) return;
    final double unit = _unit(size);
    final double alpha = faded ? 0.35 : 1.0;
    // 目标地平线就是准星所在的那条线：水平时准星正好压在地平线上。
    final double targetY = state.crosshair.dy * size.height;
    final double tilt = rollRadians.clamp(-math.pi / 6, math.pi / 6);
    final double dx = math.tan(tilt) * visible.width / 2;
    final Offset from = Offset(visible.left + 12, targetY - dx);
    final Offset to = Offset(visible.right - 12, targetY + dx);

    // 先画手机实时水平线（实线），再把目标地平线（虚线）压在上面：
    // 两条线重合时用户看到的是虚线断在实线上，不会以为只有一条线。
    final bool level = (from.dy - targetY).abs() < visible.height * 0.012 &&
        rollRadians.abs() < 0.03;
    final Color liveColor =
        level ? guideAlignedGreen : Colors.white;
    canvas.drawLine(
      from,
      to,
      Paint()
        ..strokeWidth = unit * 3.4
        ..strokeCap = StrokeCap.round
        ..color = Colors.black.withValues(alpha: 0.22 * alpha),
    );
    canvas.drawLine(
      from,
      to,
      Paint()
        ..strokeWidth = unit * 1.2
        ..strokeCap = StrokeCap.round
        ..color = liveColor.withValues(alpha: 0.80 * alpha),
    );
    // 目标地平线：虚线。
    final Paint target = Paint()
      ..strokeWidth = 2.4
      ..color = guideSceneTargetLine.withValues(alpha: alpha);
    const double dash = 9;
    const double gap = 7;
    final double length = visible.width - 24;
    final double angle = math.atan2(to.dy - from.dy, to.dx - from.dx);
    final Offset dir = Offset(math.cos(angle), math.sin(angle));
    for (double at = 0; at < length; at += dash + gap) {
      canvas.drawLine(from + dir * at,
          from + dir * math.min(at + dash, length), target);
    }
    // 高度标记：目标地平线两端各一个小三角，让人一眼看出它该在哪儿。
    final Paint tickPaint = Paint()
      ..color = (level ? guideAlignedGreen : guideSceneTargetLine)
          .withValues(alpha: 0.9 * alpha)
      ..style = PaintingStyle.fill;
    final double s = 5 * unit;
    for (final double x in <double>[visible.left + 10, visible.right - 10]) {
      canvas.drawPath(
        Path()
          ..moveTo(x - s, targetY)
          ..lineTo(x + s, targetY)
          ..lineTo(x, targetY + s * 1.4)
          ..close(),
        tickPaint,
      );
    }
  }

  // ---------------------------------------------------------------------
  // 框收缩成环
  // ---------------------------------------------------------------------

  /// 框和环之间的中间形状：圆角越来越大，尺寸从框收到环，颜色从蓝选到
  /// 青。整段只有这一个图形。
  void _paintMorph(Canvas canvas, Size size, double t) {
    final double unit = _unit(size);
    final Offset end = state.targetRingNormalized != null
        ? _scalePoint(state.targetRingNormalized!, size)
        : _reticleCenter(size);
    final Rect start = state.frameRect != null
        ? _scaleRect(state.frameRect!, size)
        : Rect.fromCircle(center: end, radius: _ringRadius(size));
    final double ease = Curves.easeInOutCubic.transform(t.clamp(0.0, 1.0));
    final Offset center = Offset.lerp(start.center, end, ease)!;
    final double targetRadius = _ringRadius(size);
    final double halfW = _lerpDouble(start.width / 2, targetRadius, ease);
    final double halfH = _lerpDouble(start.height / 2, targetRadius, ease);
    final Rect shape =
        Rect.fromCenter(center: center, width: halfW * 2, height: halfH * 2);
    final double radius = _lerpDouble(_cornerRadius(size, start), targetRadius,
        Curves.easeOut.transform(ease));
    final Color color =
        Color.lerp(guideFrameGradient[1], guideFrameGradient[0], ease)!;
    canvas.drawRRect(
      RRect.fromRectAndRadius(shape, Radius.circular(radius)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = _lerpDouble(1.8, 2 * unit, ease)
        ..color = color.withValues(alpha: 0.9),
    );
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.state.phase != state.phase ||
      oldDelegate.state.frameRect != state.frameRect ||
      oldDelegate.state.targetRingNormalized != state.targetRingNormalized ||
      oldDelegate.state.ringAligned != state.ringAligned ||
      oldDelegate.state.visible != state.visible ||
      oldDelegate.state.mode != state.mode ||
      oldDelegate.template != template ||
      oldDelegate.templateAlpha != templateAlpha ||
      oldDelegate.morph != morph ||
      oldDelegate.ringAlpha != ringAlpha ||
      oldDelegate.lockPulse != lockPulse ||
      oldDelegate.rollRadians != rollRadians ||
      oldDelegate.horizonY != horizonY;
}
