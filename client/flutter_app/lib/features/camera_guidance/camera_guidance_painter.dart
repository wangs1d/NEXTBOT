import "package:flutter/material.dart";
import "dart:math" as math;

import "alignment_engine.dart";
import "camera_guidance_state.dart";
import "pose_snapshot.dart";
import "auto_composition.dart";

/// Draws subject-to-target guidance or a scene grid and device level. A pose
/// skeleton is shown only when a plan actually requests pose coaching.
class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter(
      {required this.state, this.subjectRect, this.targetRect, this.progress});

  final CameraGuidanceState state;
  final Rect? subjectRect;
  final Rect? targetRect;
  final double? progress;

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
    if (scenery) {
      final Paint grid = Paint()
        ..color = Colors.white.withValues(alpha: 0.2)
        ..strokeWidth = 0.8;
      for (int i = 1; i <= 2; i++) {
        canvas.drawLine(Offset(size.width * i / 3, 0),
            Offset(size.width * i / 3, size.height), grid);
        canvas.drawLine(Offset(0, size.height * i / 3),
            Offset(size.width, size.height * i / 3), grid);
      }
    }
    if (state.showTargetGuide && !scenery) {
      _paintDashedRect(
        canvas,
        _scaleRect(targetRect ?? state.targetRect, size),
        Colors.white.withValues(alpha: 0.42),
      );
    }
    if (subject != null) {
      _paintCorners(
        canvas,
        subject,
        state.trackingFresh ? accent : accent.withValues(alpha: 0.3),
      );
    }
    if (state.showTargetGuide && !scenery) {
      _paintCenterGuide(canvas, size, accent);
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

  void _paintDashedRect(Canvas canvas, Rect rect, Color color) {
    final Paint paint = Paint()
      ..color = color
      ..strokeWidth = 1.5
      ..style = PaintingStyle.stroke;
    const double dash = 8;
    const double gap = 6;
    _dashLine(canvas, paint, rect.topLeft, rect.topRight, dash, gap);
    _dashLine(canvas, paint, rect.bottomLeft, rect.bottomRight, dash, gap);
    _dashLine(canvas, paint, rect.topLeft, rect.bottomLeft, dash, gap);
    _dashLine(canvas, paint, rect.topRight, rect.bottomRight, dash, gap);
  }

  void _dashLine(Canvas canvas, Paint paint, Offset start, Offset end,
      double dash, double gap) {
    final Offset vector = end - start;
    final double length = vector.distance;
    if (length <= 0) return;
    final Offset unit = vector / length;
    for (double offset = 0; offset < length; offset += dash + gap) {
      final double endOffset = (offset + dash).clamp(0.0, length);
      canvas.drawLine(start + unit * offset, start + unit * endOffset, paint);
    }
  }

  void _paintCorners(Canvas canvas, Rect rect, Color color) {
    final Paint paint = Paint()
      ..color = color
      ..strokeWidth = 3
      ..strokeCap = StrokeCap.round
      ..style = PaintingStyle.stroke;
    const double length = 16;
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

  /// One centre reticle: the dot the user lines the subject up with. When the
  /// frame needs a nudge, a single arrow points the way; once the frame is
  /// aligned the reticle turns green. No line ever crosses the picture.
  void _paintCenterGuide(Canvas canvas, Size size, Color color) {
    final Offset center =
        _scaleRect(targetRect ?? state.targetRect, size).center;
    final Rect? normalized = subjectRect ?? state.detection?.subjectRect;
    if (normalized != null) {
      final Offset dot = _scaleRect(normalized, size).center;
      canvas.drawLine(
          dot,
          center,
          Paint()
            ..color = color.withValues(alpha: 0.45)
            ..strokeWidth = 1);
      canvas.drawCircle(
          dot,
          4,
          Paint()
            ..color = color.withValues(alpha: state.trackingFresh ? 1 : 0.3));
    }
    final bool aligned = state.status == CameraGuidanceStatus.aligned ||
        state.status == CameraGuidanceStatus.ready;
    canvas.drawCircle(
      center,
      13,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.4
        ..color = aligned
            ? color.withValues(alpha: 0.95)
            : Colors.white.withValues(alpha: 0.38),
    );
    if (aligned) {
      canvas.drawArc(
          Rect.fromCircle(center: center, radius: 17),
          -math.pi / 2,
          2 * math.pi * (progress ?? state.stabilityProgress).clamp(0, 1),
          false,
          Paint()
            ..style = PaintingStyle.stroke
            ..strokeWidth = 2.5
            ..strokeCap = StrokeCap.round
            ..color = color);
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
    final Offset tip = center + unit * 31;
    final Offset base = center + unit * 20;
    final Offset side = Offset(unit.dy, unit.dx) * 6;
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
      oldDelegate.progress != progress;
}
