import "package:flutter/material.dart";
import "dart:math" as math;

import "camera_guidance_state.dart";
import "composition_templates.dart";
import "auto_composition.dart";

/// Draws subject-to-target guidance or the active composition template. A pose
/// skeleton is shown only when a plan actually requests pose coaching.
class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter(
      {required this.state,
      this.subjectRect,
      this.targetRect,
      this.progress,
      this.template = CompositionTemplate.thirds});

  final CameraGuidanceState state;
  final Rect? subjectRect;
  final Rect? targetRect;
  final double? progress;
  final CompositionTemplate template;

  @override
  void paint(Canvas canvas, Size size) {
    final bool ready = state.status == CameraGuidanceStatus.ready;
    final Color accent =
        ready ? const Color(0xFF56E39F) : const Color(0xFFFFD166);

    final bool scenery = state.sceneType == PhotoScene.landscape ||
        state.sceneType == PhotoScene.architecture;
    // No grid, no framing rectangle, no silhouette: the guide is one ring and
    // one dot. Composition lines only exist while the user is deliberately
    // choosing a template, never as decoration around the subject.
    if (template != CompositionTemplate.auto) {
      CompositionTemplates.draw(canvas, size, template,
          alpha: scenery ? 0.16 : 0.11);
    }
    if (state.showTargetGuide) {
      if (!scenery) _paintCenterGuide(canvas, size, accent);
    }
    if (scenery || state.horizonRadians.abs() > 0.055) {
      _paintLevel(canvas, size);
    }
  }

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
  /// Mint at the top, pale yellow at the bottom right, lilac at the bottom
  /// left, back to mint: a soft conic gradient rather than one flat colour.
  /// It reads as "aim here" without looking like a warning, and it never
  /// collides with the accent green used for "ready".
  static const List<Color> _ringColors = <Color>[
    Color(0xFF93EBDD),
    Color(0xFFC2F8F1),
    Color(0xFFF6E88C),
    Color(0xFFFAF0AE),
    Color(0xFFAB85E4),
    Color(0xFFC79AE2),
    Color(0xFF93EBDD),
  ];

  static const List<double> _ringStops = <double>[
    0.0,
    0.18,
    0.40,
    0.55,
    0.72,
    0.86,
    1.0,
  ];

  /// A single quiet reticle: a rainbow ring at the composition point, a solid
  /// white dot on the subject, one thin line between them, and a progress arc
  /// once the shot is aligned. Nothing crosses the picture.
  void _paintCenterGuide(Canvas canvas, Size size, Color color) {
    final Offset center =
        _scaleRect(targetRect ?? state.targetRect, size).center;
    final bool aligned = state.status == CameraGuidanceStatus.aligned ||
        state.status == CameraGuidanceStatus.ready;
    // Same number the alignment engine measures against: 7.5% of the short
    // side. "Inside the ring" now means "aligned", literally.
    final double radius = 0.075 * math.min(size.width, size.height);
    final Rect ringRect = Rect.fromCircle(center: center, radius: radius);
    final Shader rainbow = const SweepGradient(
      colors: _ringColors,
      stops: _ringStops,
      transform: GradientRotation(-math.pi / 2),
    ).createShader(ringRect);

    // A very soft halo: the ring has to stay legible over bright and dark
    // scenes without turning into a lamp.
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.2
        ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 2)
        ..colorFilter = const ColorFilter.mode(
            Color(0x59FFFFFF), BlendMode.modulate)
        ..shader = rainbow,
    );

    final Rect? normalized = subjectRect ?? state.detection?.subjectRect;
    if (normalized != null) {
      final Offset dot = _scaleRect(normalized, size).center;
      if (!aligned) {
        canvas.drawLine(
          dot,
          center,
          Paint()
            ..color = Colors.white.withValues(alpha: 0.55)
            ..strokeWidth = 1,
        );
      }
      // White halo then a solid white centre: the dot must read on any
      // background, which a coloured dot never does.
      canvas.drawCircle(
        dot,
        6.5,
        Paint()..color = _ringColors[1].withValues(alpha: 0.12),
      );
      canvas.drawCircle(
        dot,
        4,
        Paint()
          ..color = Colors.white
              .withValues(alpha: state.trackingFresh ? 1 : 0.45),
      );
    }

    // The ring keeps its rainbow in every state, exactly like the reference:
    // alignment is told by the progress arc closing around it, not by
    // swapping the ring's identity colour.
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = aligned ? 2.4 : 2.0
        ..shader = rainbow,
    );
    if (aligned) {
      canvas.drawArc(
        Rect.fromCircle(center: center, radius: radius + 4),
        -math.pi / 2,
        2 * math.pi * (progress ?? state.stabilityProgress).clamp(0, 1),
        false,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.4
          ..strokeCap = StrokeCap.round
          ..color = const Color(0xFF9EF2DC),
      );
    }
  }

  void _paintLevel(Canvas canvas, Size size) {
    final Offset center = Offset(size.width / 2, size.height * 0.48);
    final bool level = state.horizonRadians.abs() < 0.055;
    final Paint paint = Paint()
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round
      ..color = level ? const Color(0xFF56E39F) : const Color(0xFFFFD166);
    canvas.drawLine(
        center - const Offset(44, 0), center - const Offset(26, 0), paint);
    canvas.drawLine(
        center + const Offset(26, 0), center + const Offset(44, 0), paint);
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.rotate(state.horizonRadians.clamp(-0.6, 0.6));
    canvas.drawLine(const Offset(-23, 0), const Offset(23, 0), paint);
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.subjectRect != subjectRect ||
      oldDelegate.targetRect != targetRect ||
      oldDelegate.progress != progress ||
      oldDelegate.template != template;
}
