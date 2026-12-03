import "package:flutter/painting.dart";

enum GuidanceDirection {
  none,
  findSubject,
  left,
  right,
  up,
  down,
  closer,
  farther,
  tiltLeft,
  tiltRight,
}

class AlignmentResult {
  const AlignmentResult({
    required this.isAligned,
    required this.direction,
    required this.message,
    required this.progress,
  });

  final bool isAligned;
  final GuidanceDirection direction;
  final String message;
  final double progress;
}

/// Converts a model box into one simple instruction for the user.
class AlignmentEngine {
  const AlignmentEngine({
    this.centerTolerance = 0.075,
    this.minScale = 0.72,
    this.maxScale = 1.35,
    this.horizonToleranceRadians = 0.055,
  });

  final double centerTolerance;
  final double minScale;
  final double maxScale;
  final double horizonToleranceRadians;

  AlignmentResult evaluate({
    required Rect target,
    required Rect? subject,
    double horizonRadians = 0,
  }) {
    if (subject == null) {
      return const AlignmentResult(
        isAligned: false,
        direction: GuidanceDirection.findSubject,
        message: "把人物放进画面",
        progress: 0,
      );
    }

    final double dx = subject.center.dx - target.center.dx;
    final double dy = subject.center.dy - target.center.dy;
    final double scale = subject.width / target.width;

    final GuidanceDirection direction;
    final String message;
    if (dx < -centerTolerance) {
      direction = GuidanceDirection.right;
      message = "向右移动一点";
    } else if (dx > centerTolerance) {
      direction = GuidanceDirection.left;
      message = "向左移动一点";
    } else if (dy < -centerTolerance) {
      direction = GuidanceDirection.down;
      message = "镜头抬高一点";
    } else if (dy > centerTolerance) {
      direction = GuidanceDirection.up;
      message = "镜头放低一点";
    } else if (scale < minScale) {
      direction = GuidanceDirection.closer;
      message = "再靠近一点";
    } else if (scale > maxScale) {
      direction = GuidanceDirection.farther;
      message = "稍微退后一点";
    } else if (horizonRadians < -horizonToleranceRadians) {
      direction = GuidanceDirection.tiltRight;
      message = "手机向右转一点";
    } else if (horizonRadians > horizonToleranceRadians) {
      direction = GuidanceDirection.tiltLeft;
      message = "手机向左转一点";
    } else {
      return AlignmentResult(
        isAligned: true,
        direction: GuidanceDirection.none,
        message: "保持稳定",
        progress: 1,
      );
    }

    final double centerProgress =
        1 - ((dx.abs() + dy.abs()) / (centerTolerance * 4)).clamp(0.0, 1.0);
    final double scaleProgress = scale < minScale
        ? (scale / minScale).clamp(0.0, 1.0)
        : scale > maxScale
            ? (maxScale / scale).clamp(0.0, 1.0)
            : 1;
    return AlignmentResult(
      isAligned: false,
      direction: direction,
      message: message,
      progress: (centerProgress * 0.65 + scaleProgress * 0.35).clamp(0.0, 0.96),
    );
  }
}
