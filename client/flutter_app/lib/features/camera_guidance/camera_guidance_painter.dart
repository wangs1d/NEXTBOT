import "dart:ui" show PathMetric;

import "package:flutter/material.dart";
import "dart:math" as math;

import "alignment_engine.dart";
import "camera_guidance_state.dart";
import "composition_templates.dart";
import "pose_snapshot.dart";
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
    final Rect? normalizedSubject = subjectRect ?? state.detection?.subjectRect;
    final Rect? subject =
        normalizedSubject == null ? null : _scaleRect(normalizedSubject, size);
    final bool ready = state.status == CameraGuidanceStatus.ready;
    final Color accent =
        ready ? const Color(0xFF56E39F) : const Color(0xFFFFD166);

    final bool scenery = state.sceneType == PhotoScene.landscape ||
        state.sceneType == PhotoScene.architecture;
    // The template layer is what the photographer composes against: thirds
    // grid, golden spiral, whatever is active. Scenery gets a touch brighter
    // because horizons are judged against the lines.
    CompositionTemplates.draw(canvas, size, template,
        alpha: scenery ? 0.16 : 0.11);
    if (subject != null) {
      _paintCorners(
        canvas,
        subject,
        state.trackingFresh ? accent : accent.withValues(alpha: 0.35),
      );
    }
    if (state.showTargetGuide) {
      _paintTargetFrame(canvas, size, accent);
      if (!scenery) _paintCenterGuide(canvas, size, accent);
    }
    if (scenery || state.horizonRadians.abs() > 0.055) {
      _paintLevel(canvas, size);
    }
    if (state.pose != null) _paintPose(canvas, size);
  }

  Rect _scaleRect(Rect normalized, Size size) {
    return Rect.fromLTWH(
      normalized.left * size.width,
      normalized.top * size.height,
      normalized.width * size.width,
      normalized.height * size.height,
    );
  }

  void _paintCorners(Canvas canvas, Rect rect, Color color) {
    final Paint paint = Paint()
      ..color = color
      ..strokeWidth = 2.2
      ..strokeCap = StrokeCap.round
      ..style = PaintingStyle.stroke;
    const double length = 14;
    canvas
      ..drawLine(rect.topLeft, rect.topLeft + const Offset(length, 0), paint)
      ..drawLine(rect.topLeft, rect.topLeft + const Offset(0, length), paint)
      ..drawLine(rect.topRight, rect.topRight + const Offset(-length, 0), paint)
      ..drawLine(rect.topRight, rect.topRight + const Offset(0, length), paint)
      ..drawLine(
          rect.bottomLeft, rect.bottomLeft + const Offset(length, 0), paint)
      ..drawLine(
          rect.bottomLeft, rect.bottomLeft + const Offset(0, -length), paint)
      ..drawLine(
          rect.bottomRight, rect.bottomRight + const Offset(-length, 0), paint)
      ..drawLine(
          rect.bottomRight, rect.bottomRight + const Offset(0, -length), paint);
  }

  /// The composition frame itself, drawn as a quiet dashed outline. This is
  /// what makes a composition concrete: the subject goes *into this box*.
  /// Without it the only guide is a 40px ring, and nothing on screen says
  /// what shape or size the picture is supposed to take.
  void _paintTargetFrame(Canvas canvas, Size size, Color accent) {
    final Rect rect = _scaleRect(targetRect ?? state.targetRect, size);
    final bool aligned = state.status == CameraGuidanceStatus.aligned ||
        state.status == CameraGuidanceStatus.ready;
    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.4
      ..color = aligned
          ? accent.withValues(alpha: 0.85)
          : Colors.white.withValues(alpha: 0.40);
    final Path path = Path()
      ..addRRect(RRect.fromRectAndRadius(rect, const Radius.circular(12)));
    const double dash = 5;
    const double gap = 6;
    final Path dashed = Path();
    for (final PathMetric metric in path.computeMetrics()) {
      double distance = 0;
      while (distance < metric.length) {
        dashed.addPath(
          metric.extractPath(distance, math.min(distance + dash, metric.length)),
          Offset.zero,
        );
        distance += dash + gap;
      }
    }
    canvas.drawPath(dashed, paint);
  }

  /// A single quiet reticle: a thin ring at the composition point, a soft dot
  /// on the subject, one arrow when the frame needs a nudge, and a progress
  /// arc once the shot is aligned. Nothing crosses the picture.
  void _paintCenterGuide(Canvas canvas, Size size, Color color) {
    final Offset center =
        _scaleRect(targetRect ?? state.targetRect, size).center;
    final bool aligned = state.status == CameraGuidanceStatus.aligned ||
        state.status == CameraGuidanceStatus.ready;
    const double radius = 20;

    canvas.drawCircle(
      center,
      radius + 6,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 0.8
        ..color = Colors.white.withValues(alpha: aligned ? 0.16 : 0.10),
    );

    final Rect? normalized = subjectRect ?? state.detection?.subjectRect;
    if (normalized != null) {
      final Offset dot = _scaleRect(normalized, size).center;
      if (!aligned) {
        canvas.drawLine(
          dot,
          center,
          Paint()
            ..color = color.withValues(alpha: 0.28)
            ..strokeWidth = 1,
        );
      }
      canvas.drawCircle(
        dot,
        3.5,
        Paint()
          ..color = color.withValues(alpha: state.trackingFresh ? 1 : 0.35),
      );
    }

    canvas.drawCircle(
      center,
      radius,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.6
        ..color = aligned
            ? color.withValues(alpha: 0.95)
            : Colors.white.withValues(alpha: 0.42),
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
          ..color = color,
      );
    }

    final Offset unit = switch (state.alignment?.direction) {
      GuidanceDirection.left => const Offset(-1, 0),
      GuidanceDirection.right => const Offset(1, 0),
      GuidanceDirection.up => const Offset(0, -1),
      GuidanceDirection.down => const Offset(0, 1),
      GuidanceDirection.closer => const Offset(0, -1),
      GuidanceDirection.farther => const Offset(0, 1),
      _ => Offset.zero,
    };
    if (unit == Offset.zero) return;
    final Offset tip = center + unit * (radius + 16);
    final Offset base = center + unit * (radius + 8);
    final Offset side = Offset(unit.dy, unit.dx) * 5.5;
    final Path arrow = Path()
      ..moveTo(tip.dx, tip.dy)
      ..lineTo(base.dx + side.dx, base.dy + side.dy)
      ..lineTo(base.dx - side.dx, base.dy - side.dy)
      ..close();
    canvas.drawPath(
      arrow,
      Paint()..color = color.withValues(alpha: 0.92),
    );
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

  void _paintPose(Canvas canvas, Size size) {
    final PoseSnapshot? pose = state.detection?.pose;
    if (pose == null || pose.landmarks.isEmpty) return;
    final Paint pointPaint = Paint()
      ..color = const Color(0xFFB8F4E6)
      ..style = PaintingStyle.fill;
    final Paint linePaint = Paint()
      ..color = const Color(0x99B8F4E6)
      ..strokeWidth = 1.2
      ..style = PaintingStyle.stroke;
    const List<List<String>> bones = <List<String>>[
      <String>["leftShoulder", "rightShoulder"],
      <String>["leftShoulder", "leftHip"],
      <String>["rightShoulder", "rightHip"],
      <String>["leftHip", "rightHip"],
      <String>["leftHip", "leftKnee"],
      <String>["rightHip", "rightKnee"],
      <String>["leftKnee", "leftAnkle"],
      <String>["rightKnee", "rightAnkle"],
    ];
    Offset toCanvas(Offset point) =>
        Offset(point.dx * size.width, point.dy * size.height);
    for (final List<String> bone in bones) {
      final PoseLandmark? first = pose[bone[0]];
      final PoseLandmark? second = pose[bone[1]];
      if (first == null || second == null) continue;
      canvas.drawLine(toCanvas(first.point), toCanvas(second.point), linePaint);
    }
    for (final PoseLandmark landmark in pose.landmarks.values) {
      canvas.drawCircle(toCanvas(landmark.point), 3.5, pointPaint);
    }
  }

  @override
  bool shouldRepaint(covariant CameraGuidancePainter oldDelegate) =>
      oldDelegate.state != state ||
      oldDelegate.subjectRect != subjectRect ||
      oldDelegate.targetRect != targetRect ||
      oldDelegate.progress != progress ||
      oldDelegate.template != template;
}
