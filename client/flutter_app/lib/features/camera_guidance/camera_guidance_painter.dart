import "package:flutter/material.dart";
import "dart:math" as math;

import "camera_guidance_state.dart";
import "pose_guidance.dart";
import "composition_templates.dart";

/// 对准成功时目标环的颜色：只换颜色，不换图形。
const Color _alignedGreen = Color(0xFF6BE39B);

/// 风景的目标地平线：虚线。天空多时在上方三分之一，否则在下方三分之一。
const Color _sceneTargetLine = Color(0xFF8FD3FF);

/// 屏幕中心固定的准星。
const Color _reticleColor = Color(0xFFF2F4F6);

/// 姿势提示要高亮的关节：暖色，和准星（白）、取景框（青蓝）都分得开。
const Color _poseHighlight = Color(0xFFFFB25E);

/// 取景框：青 → 蓝 → 桃三段渐变，**不旋转**。旋转的渐变会让人以为镜头
/// 在动；静止的渐变只是"这里是要放人的地方"。
const List<Color> _frameGradient = <Color>[
  Color(0xFF5FD8F5),
  Color(0xFF8FB8F5),
  Color(0xFFFFC1A8),
];

/// 屏幕上的一切都在这里画。规则只有一条：**每个阶段只留一种元素**。
///
/// * 取景阶段：推荐取景框 + 框外压暗。没有环、没有准星、没有白球、没有
///   文字、没有进度弧、没有模糊光晕——一屏 8 种元素正是旧版观感差的根源，
///   8px 模糊每帧重画也是卡顿来源之一。
/// * 对准阶段：屏幕中心的准星 + 人身上的目标环（或风景点选的目标环），
///   两者之间一根细线。风景还没有目标时，换成目标地平线 + 手机实时水平线。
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
    _paintMargins(canvas, size);
    if (templateAlpha > 0 && template != CompositionTemplate.auto) {
      CompositionTemplates.draw(canvas, size, template,
          alpha: 0.16 * templateAlpha.clamp(0.0, 1.0));
    }
    // 合影：准星只跟一个人，另外那个人也得看得见，否则用户会以为相机
    // 只认了一个人。两阶段都画，它是"还有谁在画面里"，不是引导元素。
    _paintOtherPeople(canvas, size);
    // 姿势提示要动的关节：只画那几段骨架，颜色用的是"要改的地方"的暖色，
    // 不画整副骨架——满屏线条比不说更吵。
    _paintPoseHighlight(canvas, size);
    final bool scenery = state.mode == SceneMode.scenery;
    final GuidePhase phase = state.phase;
    final bool ringStage = phase == GuidePhase.aligning ||
        phase == GuidePhase.locked;
    final double t = morph.clamp(0.0, 1.0);

    if (!ringStage) {
      // 取景阶段：只有框。风景没有主体可裁，永远不画框。
      if (!scenery && state.frameRect != null) {
        _paintFrame(canvas, size, state.frameRect!);
      }
      return;
    }
    final Offset? ring = state.targetRingNormalized;
    // 框收缩成环的那 220ms：同一个图形在两者之间变形，其他什么都不加。
    if (t < 1) {
      _paintMorph(canvas, size, t);
      return;
    }
    _paintReticle(canvas, size);
    if (ring != null) {
      final Offset at = _scalePoint(ring, size);
      _paintLeadLine(canvas, size, _reticleCenter(size), at);
      _paintTargetRing(canvas, size, at);
    } else if (scenery) {
      _paintSceneLines(canvas, size);
    }
  }

  /// 屏幕中心（可见区域正中）。准星画在这里，判定"进环"也是对这一个点。
  Offset _reticleCenter(Size size) => Offset(
        (state.visible.left + state.visible.width / 2) * size.width,
        (state.visible.top + state.visible.height / 2) * size.height,
      );

  /// Sizes are expressed against a 390pt-wide phone and then scaled.
  static double _unit(Size size) =>
      (math.min(size.width, size.height) / 390).clamp(0.8, 1.4);

  Offset _scalePoint(Offset normalized, Size size) =>
      Offset(normalized.dx * size.width, normalized.dy * size.height);

  Rect _scaleRect(Rect normalized, Size size) => Rect.fromLTWH(
        normalized.left * size.width,
        normalized.top * size.height,
        normalized.width * size.width,
        normalized.height * size.height,
      );

  // ---------------------------------------------------------------------
  // 取景阶段
  // ---------------------------------------------------------------------

  /// 框外整体压暗约 20%。一次半透明填充，不用模糊、不用离屏图层。
  void _paintMargins(Canvas canvas, Size size) {
    final Rect? frame = state.frameRect;
    if (frame == null || state.phase != GuidePhase.framing) return;
    final Rect outer = _scaleRect(frame, size);
    final Path dark = Path()
      ..fillType = PathFillType.evenOdd
      ..addRect(Offset.zero & size)
      ..addRRect(RRect.fromRectAndRadius(
          outer, Radius.circular(_cornerRadius(size, outer))));
    canvas.drawPath(dark, Paint()..color = const Color(0x33000000));
  }

  static double _cornerRadius(Size size, Rect rect) =>
      math.min(28.0 * _unit(size), math.min(rect.width, rect.height) * 0.18);

  /// 推荐取景框：细圆角线，青→蓝→桃的三段线性渐变，静止不转。没有文字
  /// 标签（场景名已经由顶部卡片说了），没有光晕。
  void _paintFrame(Canvas canvas, Size size, Rect normalized) {
    final Rect rect = _scaleRect(normalized, size);
    final double radius = _cornerRadius(size, rect);
    final RRect rrect =
        RRect.fromRectAndRadius(rect, Radius.circular(radius));
    final Paint line = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.8
      ..shader = LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: _frameGradient,
      ).createShader(rect);
    // 线在暗色底上更清楚：先垫一圈更宽的淡黑描边（在下面），再描渐变色。
    canvas.drawRRect(
      rrect,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.4
        ..color = Colors.black.withValues(alpha: 0.16),
    );
    canvas.drawRRect(rrect, line);
  }

  // ---------------------------------------------------------------------
  // 对准阶段
  // ---------------------------------------------------------------------

  /// 中心准星：白色四角星，尺寸固定，不随对准与否变化。
  void _paintReticle(Canvas canvas, Size size) {
    final Offset c = _reticleCenter(size);
    final double r = 9.0 * _unit(size);
    final Path star = Path();
    const int arms = 4;
    for (int i = 0; i < arms * 2; i++) {
      final double angle = -math.pi / 2 + i * math.pi / arms;
      final double radius = i.isEven ? r : r * 0.24;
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
        ..color = Colors.black.withValues(alpha: 0.35)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3
        ..strokeJoin = StrokeJoin.round,
    );
    canvas.drawPath(star, Paint()..color = _reticleColor);
    canvas.drawCircle(
      c,
      r * 1.9,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1
        ..color = Colors.white.withValues(alpha: 0.35),
    );
  }

  /// 准星与目标环之间的一条细线：告诉眼睛"往这边送"。
  void _paintLeadLine(Canvas canvas, Size size, Offset from, Offset to) {
    final double gap = 16 * _unit(size);
    final double total = (to - from).distance;
    if (total <= gap * 2) return;
    final Offset direction = (to - from) / total;
    final Offset start = from + direction * gap;
    final Offset end = to - direction * gap;
    final Paint paint = Paint()
      ..strokeWidth = 1.2
      ..strokeCap = StrokeCap.round
      ..color = Colors.white.withValues(alpha: 0.55);
    canvas.drawLine(start, end, paint);
  }

  /// 目标环：14–16px、单色、2px 线宽。对准成功时变绿并放大一下（250ms）。
  /// 发光用两层不同透明度的描边叠出来，不用模糊滤镜。
  void _paintTargetRing(Canvas canvas, Size size, Offset center) {
    final double unit = _unit(size);
    final bool aligned = state.ringAligned;
    final double pulse = lockPulse.clamp(0.0, 1.0);
    // 放大一下再回到原位：先涨后落，幅度 30%。
    final double grow = aligned ? math.sin(pulse * math.pi) * 0.30 : 0;
    final double radius = 15.0 * unit * (1 + grow);
    final Color color = aligned ? _alignedGreen : _frameGradient[0];
    final double alpha = ringAlpha.clamp(0.0, 1.0);
    // 两层描边叠出柔和的外晕：外层宽而淡，内层细而实。
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2 * unit + 4 * unit
        ..color = color.withValues(alpha: 0.16 * alpha),
    );
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2 * unit + 1.6 * unit
        ..color = color.withValues(alpha: 0.30 * alpha),
    );
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2 * unit
        ..color = color.withValues(alpha: alpha),
    );
  }

  /// 风景还没有目标：一条目标地平线（虚线）+ 一条手机实时水平线（实线）。
  /// 用户转动手机让两条线重合；重合时实时水平线变绿。
  void _paintSceneLines(Canvas canvas, Size size) {
    final Rect visible = Rect.fromLTWH(
      state.visible.left * size.width,
      state.visible.top * size.height,
      state.visible.width * size.width,
      state.visible.height * size.height,
    );
    final double unit = _unit(size);
    final double targetY = visible.top + visible.height * horizonY.clamp(0.0, 1.0);
    final double tilt = rollRadians.clamp(-math.pi / 6, math.pi / 6);
    final double dx = math.tan(tilt) * visible.width / 2;
    final double midY = visible.center.dy;
    final Offset from = Offset(visible.left + 12, midY - dx);
    final Offset to = Offset(visible.right - 12, midY + dx);

    // 目标地平线：虚线。
    final Paint target = Paint()
      ..strokeWidth = 1.4
      ..color = _sceneTargetLine.withValues(alpha: 0.85);
    const double dash = 9;
    const double gap = 7;
    final double length = visible.width - 24;
    final double angle = math.atan2(to.dy - from.dy, to.dx - from.dx);
    final Offset dir = Offset(math.cos(angle), math.sin(angle));
    for (double at = 0; at < length; at += dash + gap) {
      final double end = math.min(at + dash, length);
      canvas.drawLine(from + dir * at, from + dir * end, target);
    }
    // 高度标记：目标地平线两端的小三角，让人一眼看出它该在哪儿。
    _paintTargetTicks(canvas, visible, targetY, unit);

    // 实时水平线：实线，跟着手机转。离目标线足够近时变绿。
    final bool level = (state.alignment?.withinRing ?? false) ||
        (from.dy - targetY).abs() < visible.height * 0.012;
    final Color lineColor = level ? _alignedGreen : Colors.white;
    canvas.drawLine(
      from,
      to,
      Paint()
        ..strokeWidth = unit * 3.4
        ..strokeCap = StrokeCap.round
        ..color = Colors.black.withValues(alpha: 0.22),
    );
    canvas.drawLine(
      from,
      to,
      Paint()
        ..strokeWidth = unit * 1.5
        ..strokeCap = StrokeCap.round
        ..color = lineColor.withValues(alpha: 0.92),
    );
  }

  void _paintTargetTicks(
      Canvas canvas, Rect visible, double y, double unit) {
    final Paint paint = Paint()
      ..color = _sceneTargetLine.withValues(alpha: 0.9)
      ..style = PaintingStyle.fill;
    final double s = 5 * unit;
    for (final double x in <double>[visible.left + 10, visible.right - 10]) {
      final Path tick = Path()
        ..moveTo(x - s, y)
        ..lineTo(x + s, y)
        ..lineTo(x, y + s * 1.4)
        ..close();
      canvas.drawPath(tick, paint);
    }
  }

  // ---------------------------------------------------------------------
  // 框收缩成环
  // ---------------------------------------------------------------------

  /// 框和环之间的中间形状：圆角越来越大，尺寸从框收到环，颜色从三段渐变
  /// 选到一段。整段只有这一个图形。
  void _paintMorph(Canvas canvas, Size size, double t) {
    final Rect? frame = state.frameRect;
    final Offset? ring = state.targetRingNormalized;
    final double unit = _unit(size);
    final Offset end =
        ring != null ? _scalePoint(ring, size) : _reticleCenter(size);
    final Rect start = frame != null
        ? _scaleRect(frame, size)
        : Rect.fromCircle(center: end, radius: 15 * unit);
    final double ease = Curves.easeInOutCubic.transform(t.clamp(0.0, 1.0));
    final Offset center = Offset.lerp(start.center, end, ease)!;
    final double targetRadius = 15 * unit;
    // 框的半宽/半高收到环半径。
    final double halfW = _lerpDouble(start.width / 2, targetRadius, ease);
    final double halfH = _lerpDouble(start.height / 2, targetRadius, ease);
    final Rect shape =
        Rect.fromCenter(center: center, width: halfW * 2, height: halfH * 2);
    final double radius = _lerpDouble(
      _cornerRadius(size, start),
      targetRadius,
      Curves.easeOut.transform(ease),
    );
    final Color color = Color.lerp(
      _frameGradient[1],
      _frameGradient[0],
      ease,
    )!;
    canvas.drawRRect(
      RRect.fromRectAndRadius(shape, Radius.circular(radius)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = _lerpDouble(1.8, 2 * unit, ease)
        ..color = color.withValues(alpha: 0.9),
    );
  }

  static double _lerpDouble(double a, double b, double t) => a + (b - a) * t;

  /// 姿势提示要高亮的关节与骨架段。
  ///
  /// 只画"要动的那一段"：比如提示"肩膀有点歪"就只点亮肩线，而不是把整副
  /// 骨架铺在画面上——线条越多，用户越不知道该看哪儿。
  void _paintPoseHighlight(Canvas canvas, Size size) {
    final PoseGuidanceResult? pose = state.pose;
    final Offset? aim = state.detection?.aimPoint ??
        state.detection?.subjectRect?.center;
    if (pose == null || pose.isMatched || aim == null) return;
    final Map<String, PoseLandmark>? joints = state.detection?.pose?.landmarks;
    if (joints == null || joints.isEmpty) return;
    final double unit = _unit(size);
    // 没指明具体关节时，在主体中心点一下，至少告诉用户"看她"。
    if (pose.joints.isEmpty && pose.bones.isEmpty) {
      _paintJointDot(canvas, _scalePoint(aim, size), unit);
      return;
    }
    final Paint bone = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3.4 * unit
      ..strokeCap = StrokeCap.round
      ..color = _poseHighlight.withValues(alpha: 0.92);
    final Paint halo = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 7 * unit
      ..strokeCap = StrokeCap.round
      ..color = _poseHighlight.withValues(alpha: 0.18);
    final Set<String> drawn = <String>{};
    for (final List<String> chain in pose.bones) {
      for (int i = 0; i + 1 < chain.length; i += 1) {
        final PoseLandmark? a = joints[chain[i]];
        final PoseLandmark? b = joints[chain[i + 1]];
        if (a == null || b == null) continue;
        final Offset from = _scalePoint(a.point, size);
        final Offset to = _scalePoint(b.point, size);
        canvas.drawLine(from, to, halo);
        canvas.drawLine(from, to, bone);
        drawn.addAll(<String>[chain[i], chain[i + 1]]);
      }
    }
    for (final String joint in pose.joints) {
      final PoseLandmark? landmark = joints[joint];
      if (landmark == null || drawn.contains(joint)) continue;
      _paintJointDot(canvas, _scalePoint(landmark.point, size), unit);
    }
  }

  void _paintJointDot(Canvas canvas, Offset center, double unit) {
    canvas.drawCircle(
      center,
      9 * unit,
      Paint()..color = _poseHighlight.withValues(alpha: 0.20),
    );
    canvas.drawCircle(
      center,
      5.4 * unit,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2 * unit
        ..color = _poseHighlight,
    );
  }

  /// 其他人在画面里的位置：一个细白圈加一个小点，不用准星的颜色，不抢戏。
  void _paintOtherPeople(Canvas canvas, Size size) {    final List<Rect> others = state.detection?.otherPersonRects ?? const <Rect>[];
    if (others.isEmpty) return;
    final double unit = _unit(size);
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.2 * unit
      ..color = Colors.white.withValues(alpha: 0.35);
    final Paint fill = Paint()..color = _frameGradient[0].withValues(alpha: 0.5);
    for (final Rect rect in others) {
      final Offset center = _scalePoint(rect.center, size);
      canvas.drawCircle(center, 7 * unit, stroke);
      canvas.drawCircle(center, 2.4 * unit, fill);
    }
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.state.phase != state.phase ||
      oldDelegate.state.frameRect != state.frameRect ||
      oldDelegate.state.targetRingNormalized != state.targetRingNormalized ||
      oldDelegate.state.ringAligned != state.ringAligned ||
      oldDelegate.state.alignment?.withinRing !=
          state.alignment?.withinRing ||
      oldDelegate.state.detection?.otherPersonRects !=
          state.detection?.otherPersonRects ||
      oldDelegate.state.visible != state.visible ||
      oldDelegate.state.mode != state.mode ||
      oldDelegate.template != template ||
      oldDelegate.templateAlpha != templateAlpha ||
      oldDelegate.morph != morph ||
      oldDelegate.ringAlpha != ringAlpha ||
      oldDelegate.lockPulse != lockPulse ||
      oldDelegate.rollRadians != rollRadians ||
      oldDelegate.horizonY != horizonY ||
      oldDelegate.state.pose != state.pose;
}
