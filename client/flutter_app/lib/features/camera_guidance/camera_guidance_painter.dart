import "package:flutter/material.dart";
import "dart:math" as math;

import "camera_guidance_state.dart";
import "composition_templates.dart";
import "auto_composition.dart";
import "guide_geometry.dart";

/// Draws the fixed target ring and the filtered subject dot. The ring is the
/// goal; the dot is what the user steers into it. Neither is a camera AF box.
class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter({
    required this.state,
    this.ringRect,
    this.progress,
    this.template = CompositionTemplate.thirds,
    this.ringPhase = 0,
    this.ringAlpha = 1.0,
    this.frameAlpha = 0,
  });

  final CameraGuidanceState state;

  /// Legacy ring rect. The painter reads [state.anchor] instead so the ring can
  /// never be dragged around by per-frame detection noise.
  final Rect? ringRect;
  final double? progress;
  final CompositionTemplate template;

  /// Rotation of the conic gradient, in radians. The overlay drives this so
  /// the ring's colour keeps flowing instead of sitting as one frozen sticker.
  final double ringPhase;

  /// Fade-in factor for the whole guide layer (ring + dash).
  final double ringAlpha;

  /// Visibility of the recommended framing box. It is 1 during framing and
  /// fades to 0 as the ring takes over.
  final double frameAlpha;

  @override
  void paint(Canvas canvas, Size size) {
    final bool scenery = state.sceneType == PhotoScene.landscape ||
        state.sceneType == PhotoScene.architecture;
    if (template != CompositionTemplate.auto) {
      CompositionTemplates.draw(canvas, size, template,
          alpha: scenery ? 0.16 : 0.11);
    }
    final GuideAnchor? anchor = state.anchor;
    if (anchor == null) return;
    // 透明度直接烘进每条笔画，不再用整屏 saveLayer：一个全屏离屏图层
    // 在 60fps 下是这页最贵的开销之一，而视觉差别只有重叠处的几个色阶。
    final double frame = frameAlpha.clamp(0.0, 1.0);
    if (frame > 0) _paintFrame(canvas, size, anchor, frame);
    final double ring = ringAlpha.clamp(0.0, 1.0);
    if (ring > 0) _paintRing(canvas, size, anchor, ring);
    // The subject dot is the user's own position, not part of either stage;
    // it stays visible throughout.
    _paintSubjectDot(canvas, size, anchor);
  }

  Rect _scaleRect(Rect normalized, Size size) => Rect.fromLTWH(
        normalized.left * size.width,
        normalized.top * size.height,
        normalized.width * size.width,
        normalized.height * size.height,
      );

  /// The recommended framing box: a rounded rect glowing in the scene's
  /// colours. Its centre is the anchor, so it never chases the subject box.
  void _paintFrame(Canvas canvas, Size size, GuideAnchor anchor, double alpha) {
    final Rect rect = _scaleRect(anchor.frameRect, size);
    const double radius = 32;
    final RRect rrect = RRect.fromRectAndRadius(rect, const Radius.circular(radius));
    final bool converged = state.phase == GuidePhase.aligning ||
        state.phase == GuidePhase.locked;

    // 1) outer glow
    canvas.drawRRect(
      RRect.fromRectAndRadius(
          rect.inflate(3), const Radius.circular(radius + 3)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 8
        ..color = Colors.white.withValues(alpha: 0.12 * alpha)
        ..maskFilter = const MaskFilter.blur(BlurStyle.outer, 8),
    );
    // 2) inner dark edge keeps it readable over a bright sky
    canvas.drawRRect(
      RRect.fromRectAndRadius(
          rect.deflate(0.5), const Radius.circular(radius - 0.5)),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1
        ..color = Colors.black.withValues(alpha: 0.22 * alpha),
    );
    // 3) main stroke
    if (converged) {
      canvas.drawRRect(
        rrect,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.5
          ..color = const Color(0xFF9EF2DC).withValues(alpha: alpha),
      );
      _paintFrameCorners(canvas, rect, alpha);
    } else {
      final Shader aura = SweepGradient(
        colors: _frameAura
            .map((Color c) => c.withValues(alpha: alpha))
            .toList(growable: false),
        transform: const GradientRotation(-math.pi / 2),
      ).createShader(rect);
      canvas.drawRRect(
        rrect,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.5
          ..shader = aura,
      );
    }
    _paintFrameLabel(canvas, rect, alpha);
  }

  static const List<Color> _frameAura = <Color>[
    Color(0xFF5FD8F5),
    Color(0xFF74F0C0),
    Color(0xFFF8E68A),
    Color(0xFFFFB08A),
    Color(0xFFC79AF2),
  ];

  /// Four short arcs on the corners, the "locked" accent.
  void _paintFrameCorners(Canvas canvas, Rect rect, double alpha) {
    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3
      ..strokeCap = StrokeCap.round
      ..color = Colors.white.withValues(alpha: 0.85 * alpha);
    const double r = 32;
    const double sweep = 10 / r;
    final Rect topLeft = Rect.fromCircle(
        center: Offset(rect.left + r, rect.top + r), radius: r);
    final Rect topRight = Rect.fromCircle(
        center: Offset(rect.right - r, rect.top + r), radius: r);
    final Rect bottomLeft = Rect.fromCircle(
        center: Offset(rect.left + r, rect.bottom - r), radius: r);
    final Rect bottomRight = Rect.fromCircle(
        center: Offset(rect.right - r, rect.bottom - r), radius: r);
    canvas.drawArc(topLeft, math.pi, sweep, false, paint);
    canvas.drawArc(topRight, -math.pi / 2, sweep, false, paint);
    canvas.drawArc(bottomLeft, math.pi / 2, sweep, false, paint);
    canvas.drawArc(bottomRight, 0, sweep, false, paint);
  }

  /// 文字排版是这里唯一真正“贵”的同步操作，而标签在取景阶段每帧都要画。
  /// 按文案缓存 TextPainter，帧间只做一次 paint。
  static final Map<String, TextPainter> _labelCache = <String, TextPainter>{};

  static TextPainter _labelPainter(String text) =>
      _labelCache.putIfAbsent(text, () {
        return TextPainter(
          text: TextSpan(
            text: text,
            style: const TextStyle(
              color: Colors.white,
              fontSize: 11,
              fontWeight: FontWeight.w500,
            ),
          ),
          textDirection: TextDirection.ltr,
        )..layout();
      });

  void _paintFrameLabel(Canvas canvas, Rect rect, double alpha) {
    final TextPainter painter = _labelPainter(state.sceneType.label);
    final double width = painter.width + 18;
    const double height = 22;
    final RRect chip = RRect.fromRectAndRadius(
      Rect.fromCenter(
        center: Offset(rect.center.dx, rect.top - 6 - height / 2),
        width: width,
        height: height,
      ),
      const Radius.circular(11),
    );
    canvas.drawRRect(
        chip, Paint()..color = Colors.black.withValues(alpha: 0.55 * alpha));
    // 只给这一小块做图层透明度，代价远低于整屏 saveLayer。
    canvas.saveLayer(
      chip.outerRect.inflate(1),
      Paint()..color = Colors.white.withValues(alpha: alpha),
    );
    painter.paint(
      canvas,
      Offset(chip.center.dx - painter.width / 2,
          chip.center.dy - painter.height / 2),
    );
    canvas.restore();
  }

  /// Sizes are expressed against a 390pt-wide phone and then scaled, so a
  /// 320pt screen and a 430pt screen show the same proportions instead of a
  /// reticle that is huge on one and a hairline on the other.
  static double _unit(Size size) =>
      (math.min(size.width, size.height) / 390).clamp(0.8, 1.4);

  Offset _scalePoint(Offset normalized, Size size) =>
      Offset(normalized.dx * size.width, normalized.dy * size.height);

  /// The rainbow ring, sampled from the reference app.
  static const List<Color> _ringColors = <Color>[
    Color(0xFF5FD8F5),
    Color(0xFF74F0C0),
    Color(0xFFF8E68A),
    Color(0xFFFFB08A),
    Color(0xFFC79AF2),
    Color(0xFF8FB8F5),
    Color(0xFF5FD8F5),
  ];

  static const List<double> _ringStops = <double>[
    0.0,
    0.17,
    0.36,
    0.54,
    0.72,
    0.88,
    1.0,
  ];

  /// A low-key dashed path from the subject dot to the ring: it turns "which
  /// way do I move?" into one visible line instead of a sentence.
  void _paintDashedPath(
      Canvas canvas, Offset from, Offset to, double unit, double alpha) {
    final Offset delta = to - from;
    final double total = delta.distance;
    if (total <= 0) return;
    final Offset direction = delta / total;
    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.9 * unit
      ..strokeCap = StrokeCap.round
      ..color = Colors.white.withValues(alpha: 0.55 * alpha);
    final Paint backing = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3.4 * unit
      ..strokeCap = StrokeCap.round
      ..color = Colors.black.withValues(alpha: 0.20 * alpha);
    final double dash = 7 * unit;
    final double gap = 6 * unit;
    double at = 0;
    while (at < total) {
      final double end = math.min(at + dash, total);
      final Offset start = from + direction * at;
      final Offset stop = from + direction * end;
      canvas.drawLine(start, stop, backing);
      canvas.drawLine(start, stop, paint);
      at = end + gap;
    }
  }

  void _paintRing(Canvas canvas, Size size, GuideAnchor anchor, double alpha) {
    final Offset ringCenter = _scalePoint(anchor.center, size);
    final double radius = anchor.radiusPx(size);
    final double unit = _unit(size);
    final bool found = state.targetFound;
    final Rect ringBounds = Rect.fromCircle(center: ringCenter, radius: radius);
    final Shader rainbow = SweepGradient(
      colors: _ringColors
          .map((Color c) => c.withValues(alpha: alpha))
          .toList(growable: false),
      stops: _ringStops,
      transform: GradientRotation(-math.pi / 2 + ringPhase),
    ).createShader(ringBounds);

    final Offset? dot = state.subjectPoint == null
        ? null
        : _scalePoint(state.subjectPoint!, size);
    if (!found && dot != null) {
      final double apart = (ringCenter - dot).distance;
      if (apart > radius + 12 * unit) {
        final Offset direction = (ringCenter - dot) / apart;
        _paintDashedPath(
          canvas,
          dot + direction * (6 * unit),
          ringCenter - direction * (radius + 5 * unit),
          unit,
          alpha,
        );
      }
    }

    // A cheap two-pass stroke instead of a blur: a dark backing keeps the ring
    // legible over bright skies and it costs one extra circle per frame.
    canvas.drawCircle(
      ringCenter,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 5.4 * unit
        ..color = Colors.black.withValues(alpha: 0.22 * alpha),
    );

    // The ring keeps its rainbow in every state: alignment is told by the
    // progress arc closing around it, not by swapping the ring's identity.
    canvas.drawCircle(
      ringCenter,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = (found ? 2.8 : 2.4) * unit
        ..shader = rainbow,
    );
    if (found) {
      canvas.drawArc(
        Rect.fromCircle(center: ringCenter, radius: radius + 4 * unit),
        -math.pi / 2,
        2 * math.pi * (progress ?? state.stabilityProgress).clamp(0, 1),
        false,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.4 * unit
          ..strokeCap = StrokeCap.round
          ..color = const Color(0xFF9EF2DC).withValues(alpha: alpha),
      );
    }
  }

  /// The subject dot: a soft mint glow, a dark base and a white core. Its
  /// opacity follows [state.subjectOpacity], so a lost subject dims instead of
  /// teleporting or blinking out.
  void _paintSubjectDot(Canvas canvas, Size size, GuideAnchor anchor) {
    final Offset? point = state.subjectPoint;
    final double opacity = state.subjectOpacity.clamp(0.0, 1.0);
    if (point == null || opacity <= 0) return;
    final Offset center = _scalePoint(point, size);
    final double unit = _unit(size);
    canvas.drawCircle(
      center,
      8 * unit,
      Paint()..color = _ringColors[1].withValues(alpha: 0.16 * opacity),
    );
    canvas.drawCircle(
      center,
      6.4 * unit,
      Paint()..color = Colors.black.withValues(alpha: 0.18 * opacity),
    );
    canvas.drawCircle(
      center,
      5 * unit,
      Paint()..color = Colors.white.withValues(alpha: opacity),
    );
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.ringRect != ringRect ||
      oldDelegate.progress != progress ||
      oldDelegate.template != template ||
      oldDelegate.ringPhase != ringPhase ||
      oldDelegate.ringAlpha != ringAlpha ||
      oldDelegate.frameAlpha != frameAlpha ||
      oldDelegate.state.phase != state.phase ||
      oldDelegate.state.anchor != state.anchor ||
      oldDelegate.state.subjectPoint != state.subjectPoint ||
      oldDelegate.state.subjectOpacity != state.subjectOpacity;
}
