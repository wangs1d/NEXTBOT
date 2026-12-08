import "package:flutter/material.dart";
import "dart:math" as math;

import "alignment_engine.dart";
import "camera_guidance_state.dart";
import "composition_templates.dart";
import "auto_composition.dart";

/// Draws subject-to-target guidance or the active composition template. A pose
/// skeleton is shown only when a plan actually requests pose coaching.
class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter({
    required this.state,
    this.ringRect,
    this.progress,
    this.template = CompositionTemplate.thirds,
    this.ringPhase = 0,
  });

  final CameraGuidanceState state;

  /// Where the rainbow ring currently is. It is anchored to the subject and
  /// therefore slides as the phone moves. This is the point the fixed centre
  /// ball has to reach.
  final Rect? ringRect;
  final double? progress;
  final CompositionTemplate template;

  /// Rotation of the conic gradient, in radians. The overlay drives this so
  /// the ring's colour keeps flowing instead of sitting as one frozen sticker.
  final double ringPhase;

  @override
  void paint(Canvas canvas, Size size) {
    final bool scenery = state.sceneType == PhotoScene.landscape ||
        state.sceneType == PhotoScene.architecture;
    // No grid, no framing rectangle, no silhouette: the guide is one ring and
    // one dot. Composition lines only exist while the user is deliberately
    // choosing a template, never as decoration around the subject.
    if (template != CompositionTemplate.auto) {
      CompositionTemplates.draw(canvas, size, template,
          alpha: scenery ? 0.16 : 0.11);
    }
    // The centre ball is the one fixed point in the picture, so it is always
    // visible: the user steers it onto the ring. The ring itself only appears
    // once there is a subject or scene to anchor it to.
    _paintCenterBall(canvas, size);
    if (state.showTargetGuide) {
      _paintCenterGuide(canvas, size);
    }
  }

  /// Dark halo, soft mint glow, then a solid white core. Deliberately larger
  /// than a camera's AF point so it reads at arm's length and can be steered
  /// into the ring without squinting.
  void _paintCenterBall(Canvas canvas, Size size) {
    // Not the geometric centre: the reference app puts the aim point on the
    // vertical midline at the golden-ratio height, which is where a phone
    // portrait looks balanced.
    final Offset ballCenter =
        _scaleRect(CameraGuidanceState.aimRect, size).center;
    final double unit = _unit(size);
    final bool live = state.trackingFresh || state.targetFound;
    canvas.drawCircle(
      ballCenter,
      13 * unit,
      Paint()..color = Colors.black.withValues(alpha: 0.18),
    );
    canvas.drawCircle(
      ballCenter,
      11 * unit,
      Paint()..color = _ringColors[1].withValues(alpha: live ? 0.16 : 0.10),
    );
    canvas.drawCircle(
      ballCenter,
      7.5 * unit,
      Paint()..color = Colors.white.withValues(alpha: live ? 1 : 0.72),
    );
  }

  /// A low-key dashed path from the ball to the ring, like the reference app:
  /// it turns "which way do I turn?" into one visible line instead of a
  /// sentence. Drawn only while the two are apart.
  void _paintDashedPath(Canvas canvas, Offset from, Offset to, double unit) {
    final Offset delta = to - from;
    final double total = delta.distance;
    if (total <= 0) return;
    final Offset direction = delta / total;
    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.9 * unit
      ..strokeCap = StrokeCap.round
      ..color = Colors.white.withValues(alpha: 0.55);
    // A wider dark backing keeps the dashes visible over a bright subject
    // without turning the path into a hard line.
    final Paint backing = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3.4 * unit
      ..strokeCap = StrokeCap.round
      ..color = Colors.black.withValues(alpha: 0.20);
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

  /// Sizes are expressed against a 390pt-wide phone and then scaled, so a
  /// 320pt screen and a 430pt screen show the same proportions instead of a
  /// reticle that is huge on one and a hairline on the other.
  static double _unit(Size size) =>
      (math.min(size.width, size.height) / 390).clamp(0.8, 1.4);

  Rect _scaleRect(Rect normalized, Size size) {
    return Rect.fromLTWH(
      normalized.left * size.width,
      normalized.top * size.height,
      normalized.width * size.width,
      normalized.height * size.height,
    );
  }

  /// The rainbow ring, sampled from the reference app.
  ///
  /// A flowing conic gradient: cyan, mint, warm yellow, coral and orchid. It
  /// reads as "aim here" without looking like a warning, and it never
  /// collides with the accent green used for "ready".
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

  /// A single quiet reticle: a fixed white ball on the vertical midline and a
  /// rainbow ring anchored to the subject somewhere in the picture. The user
  /// pans the phone until the ball sits inside the ring; that is the moment
  /// the target is found and the reference frame is revealed.
  void _paintCenterGuide(Canvas canvas, Size size) {
    final Rect ring =
        _scaleRect(ringRect ?? state.ringRect ?? state.targetRect, size);
    final Offset ringCenter = ring.center;
    final Offset ballCenter =
        _scaleRect(CameraGuidanceState.aimRect, size).center;
    final bool found = state.targetFound;
    final double unit = _unit(size);
    // Same number the alignment engine measures against, so "inside the ring"
    // and "aligned" are literally the same circle.
    final double radius = AlignmentEngine.ringRadiusFor(size);
    final Rect ringBounds = Rect.fromCircle(center: ringCenter, radius: radius);
    final Shader rainbow = SweepGradient(
      colors: _ringColors,
      stops: _ringStops,
      transform: GradientRotation(-math.pi / 2 + ringPhase),
    ).createShader(ringBounds);

    if (!found) {
      final double apart = (ringCenter - ballCenter).distance;
      if (apart > radius + 14 * unit) {
        final Offset direction = (ringCenter - ballCenter) / apart;
        _paintDashedPath(
          canvas,
          ballCenter + direction * (14 * unit),
          ringCenter - direction * (radius + 5 * unit),
          unit,
        );
      }
    }

    // A cheap two-pass stroke instead of a blur: a dark backing keeps the ring
    // legible over bright skies and it costs one extra circle per frame, which
    // matters because this layer repaints while the gradient flows.
    canvas.drawCircle(
      ringCenter,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 5.4 * unit
        ..color = Colors.black.withValues(alpha: 0.22),
    );

    // The ring keeps its rainbow in every state, exactly like the reference:
    // alignment is told by the progress arc closing around it, not by
    // swapping the ring's identity colour.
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
          ..color = const Color(0xFF9EF2DC),
      );
    }
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.ringRect != ringRect ||
      oldDelegate.progress != progress ||
      oldDelegate.template != template ||
      oldDelegate.ringPhase != ringPhase;
}
