import "dart:math" as math;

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
    bool requireSubject = true,
    String subjectMissingMessage = "把人物放进画面",
    String sceneAlignedMessage = "画面很稳，可以拍",
  }) {
    if (subject == null) {
      // Portrait coaching waits for a person. Scenery, food and objects have
      // no detector at all, so they are judged on posture instead of presence.
      if (requireSubject) {
        return AlignmentResult(
          isAligned: false,
          direction: GuidanceDirection.findSubject,
          message: subjectMissingMessage,
          progress: 0,
        );
      }
      return _evaluateWithoutSubject(
        horizonRadians: horizonRadians,
        alignedMessage: sceneAlignedMessage,
      );
    }

    final double dx = subject.center.dx - target.center.dx;
    final double dy = subject.center.dy - target.center.dy;
    // Size is judged by area, not by the widest axis: a wide table under a
    // tall portrait box would otherwise be asked to back up (too wide) and
    // step closer (too short) forever — no distance ever satisfies both.
    final double scale = math.sqrt(
        (subject.width * subject.height) / (target.width * target.height));

    final GuidanceDirection direction;
    final String message;
    if (dx < -centerTolerance) {
      direction = GuidanceDirection.left;
      message = "镜头向左转一点";
    } else if (dx > centerTolerance) {
      direction = GuidanceDirection.right;
      message = "镜头向右转一点";
    } else if (dy < -centerTolerance) {
      direction = GuidanceDirection.up;
      message = "镜头抬高一点";
    } else if (dy > centerTolerance) {
      direction = GuidanceDirection.down;
      message = "镜头放低一点";
    } else if (scale < minScale) {
      direction = GuidanceDirection.closer;
      message = "再靠近一点";
    } else if (scale > maxScale) {
      direction = GuidanceDirection.farther;
      message = "稍微退后一点";
    } else if (horizonRadians < -horizonToleranceRadians) {
      direction = GuidanceDirection.tiltRight;
      message = "端平手机，让地平线放平";
    } else if (horizonRadians > horizonToleranceRadians) {
      direction = GuidanceDirection.tiltLeft;
      message = "端平手机，让地平线放平";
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

  /// Scene mode: without a detected subject the only framing error worth
  /// reporting is a tilted horizon.
  AlignmentResult _evaluateWithoutSubject({
    required double horizonRadians,
    required String alignedMessage,
  }) {
    final GuidanceDirection direction;
    final String message;
    if (horizonRadians < -horizonToleranceRadians) {
      direction = GuidanceDirection.tiltRight;
      message = "端平手机，让地平线放平";
    } else if (horizonRadians > horizonToleranceRadians) {
      direction = GuidanceDirection.tiltLeft;
      message = "端平手机，让地平线放平";
    } else {
      return AlignmentResult(
        isAligned: true,
        direction: GuidanceDirection.none,
        message: alignedMessage,
        progress: 1,
      );
    }

    final double progress =
        (1 - horizonRadians.abs() / (horizonToleranceRadians * 4))
            .clamp(0.0, 0.96)
            .toDouble();
    return AlignmentResult(
      isAligned: false,
      direction: direction,
      message: message,
      progress: progress,
    );
  }
}
