import "package:flutter/material.dart";

import "alignment_engine.dart";
import "camera_guidance_state.dart";
import "pose_guidance.dart";

class CameraGuidancePainter extends CustomPainter {
  const CameraGuidancePainter({required this.state});

  final CameraGuidanceState state;

  @override
  void paint(Canvas canvas, Size size) {
    final Rect target = _scaleRect(state.targetRect, size);
    final Rect? current = state.detection?.subjectRect == null
        ? null
        : _scaleRect(state.detection!.subjectRect!, size);
    final bool ready = state.status == CameraGuidanceStatus.ready;
    final Color accent =
        ready ? const Color(0xFF56E39F) : const Color(0xFFFFD166);

    _paintDashedRect(canvas, target, accent.withValues(alpha: 0.85));
    if (current != null) {
      _paintCorners(
        canvas,
        current,
        state.status == CameraGuidanceStatus.recognizing
            ? const Color(0xFF65D9E8)
            : accent,
      );
    }
    _paintDirection(canvas, size, accent);
    _paintHorizon(canvas, size);
    _paintPose(canvas, size);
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

  void _paintDirection(Canvas canvas, Size size, Color color) {
    final GuidanceDirection? direction = state.alignment?.direction;
    if (direction == null || direction == GuidanceDirection.none) return;
    final Rect target = _scaleRect(state.targetRect, size);
    final Offset center = target.center;
    final Paint line = Paint()
      ..color = color.withValues(alpha: 0.72)
      ..strokeWidth = 2
      ..style = PaintingStyle.stroke;
    final Offset delta = switch (direction) {
      GuidanceDirection.left => const Offset(-42, 0),
      GuidanceDirection.right => const Offset(42, 0),
      GuidanceDirection.up => const Offset(0, -42),
      GuidanceDirection.down => const Offset(0, 42),
      GuidanceDirection.closer => const Offset(0, -35),
      GuidanceDirection.farther => const Offset(0, 35),
      GuidanceDirection.tiltLeft => const Offset(-36, 0),
      GuidanceDirection.tiltRight => const Offset(36, 0),
      GuidanceDirection.findSubject || GuidanceDirection.none => Offset.zero,
    };
    if (delta == Offset.zero) return;
    final Offset start = center - delta;
    final Offset end = center + delta;
    canvas.drawLine(start, end, line);
    for (int i = 1; i <= 3; i++) {
      final double t = i / 4;
      final Offset point = Offset.lerp(start, end, t)!;
      final Paint dot = Paint()..color = color.withValues(alpha: 1 - i * .15);
      canvas.drawCircle(point, i == 3 ? 4 : 2.5, dot);
    }
  }

  void _paintHorizon(Canvas canvas, Size size) {
    final double radians = state.detection?.horizonRadians ?? 0;
    final Paint paint = Paint()
      ..color = Colors.white.withValues(alpha: 0.30)
      ..strokeWidth = 1;
    final Offset center = Offset(size.width / 2, size.height / 2);
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.rotate(radians);
    canvas.drawLine(
        Offset(-size.width * .18, 0), Offset(size.width * .18, 0), paint);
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
      oldDelegate.state != state;
}
