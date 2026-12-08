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
    this.subjectRect,
    this.targetRect,
    this.progress,
    this.template = CompositionTemplate.thirds,
    this.ringPhase = 0,
  });

  final CameraGuidanceState state;
  final Rect? subjectRect;
  final Rect? targetRect;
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
    // The aim ring is the assisted camera's only aiming cue, so it is drawn in
    // every scene. Scenery has no subject box, which just means no dot moves
    // towards it — a missing ring made the whole feature look absent.
    if (state.showTargetGuide) {
      _paintCenterGuide(canvas, size);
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

  /// A single quiet reticle: a rainbow ring at the composition point, a solid
  /// white dot on the subject, one thin line between them, and a progress arc
  /// once the shot is aligned. Nothing crosses the picture.
  void _paintCenterGuide(Canvas canvas, Size size) {
    final Offset center =
        _scaleRect(targetRect ?? state.targetRect, size).center;
    final bool aligned = state.status == CameraGuidanceStatus.aligned ||
        state.status == CameraGuidanceStatus.ready;
    final double unit = _unit(size);
    // Same number the alignment engine measures against, so "inside the ring"
    // and "aligned" are literally the same circle.
    final double radius = AlignmentEngine.ringRadiusFor(size);
    final Rect ringRect = Rect.fromCircle(center: center, radius: radius);
    final Shader rainbow = SweepGradient(
      colors: _ringColors,
      stops: _ringStops,
      transform: GradientRotation(-math.pi / 2 + ringPhase),
    ).createShader(ringRect);

    // A cheap two-pass stroke instead of a blur: a dark backing keeps the ring
    // legible over bright skies and it costs one extra circle per frame, which
    // matters because this layer repaints while the gradient flows.
    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 5.4 * unit
        ..color = Colors.black.withValues(alpha: 0.22),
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
        6.5 * unit,
        Paint()..color = _ringColors[1].withValues(alpha: 0.12),
      );
      canvas.drawCircle(
        dot,
        4 * unit,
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
        ..strokeWidth = (aligned ? 2.6 : 2.2) * unit
        ..shader = rainbow,
    );
    if (aligned) {
      canvas.drawArc(
        Rect.fromCircle(center: center, radius: radius + 4 * unit),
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
      oldDelegate.subjectRect != subjectRect ||
      oldDelegate.targetRect != targetRect ||
      oldDelegate.progress != progress ||
      oldDelegate.template != template ||
      oldDelegate.ringPhase != ringPhase;
}
