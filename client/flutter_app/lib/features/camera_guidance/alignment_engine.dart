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
    required this.withinRing,
  });

  /// Full framing opinion: position, size and horizon all fit. Used for advice
  /// and scoring, never as a shutter gate.
  final bool isAligned;

  /// The subject dot sits inside the target ring. This is the one geometric
  /// condition the assisted-photo flow waits for: the ring is the trigger.
  final bool withinRing;
  final GuidanceDirection direction;
  final String message;
  final double progress;

  /// Same verdict with a smoothed direction. The controller uses this so the
  /// coaching arrow cannot flip left/right on every noisy frame.
  AlignmentResult withDirection(GuidanceDirection next, {String? message}) =>
      AlignmentResult(
        isAligned: isAligned,
        withinRing: withinRing,
        direction: next,
        message: message ?? this.message,
        progress: progress,
      );
}

/// Converts a model box into one simple instruction for the user.
class AlignmentEngine {
  const AlignmentEngine({
    this.centerTolerance = 0.06,
    this.minScale = 0.72,
    this.maxScale = 1.35,
    this.horizonToleranceRadians = 0.055,
  });

  final double centerTolerance;
  final double minScale;
  final double maxScale;
  final double horizonToleranceRadians;

  /// Radius, in logical pixels, of the target ring on a viewport. The painter
  /// and the alignment test both call this, so the circle the user sees and
  /// the circle that decides "inside" are literally the same circle.
  ///
  /// The ring is ~12% of the short side, matching the reference app (about
  /// 47px across on a 390pt-wide phone). The lower bound keeps it aimable on
  /// small screens.
  static double ringRadiusFor(Size viewport, {double tolerance = 0.06}) =>
      math.max(20.0, tolerance * math.min(viewport.width, viewport.height));

  AlignmentResult evaluate({
    required Rect target,
    required Rect? subject,
    double horizonRadians = 0,
    bool requireSubject = true,
    String subjectMissingMessage = "把人物放进画面",
    String sceneAlignedMessage = "画面很稳，可以拍",
    Size? viewport,
    bool wasAligned = false,
  }) {
    if (subject == null) {
      // Portrait coaching waits for a person. Scenery, food and objects have
      // no detector at all, so they are judged on posture instead of presence.
      if (requireSubject) {
        return AlignmentResult(
          isAligned: false,
          withinRing: false,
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
    final bool sizeOk = scale >= minScale && scale <= maxScale;

    // Pixel space, so the on-screen ring radius and the "aligned" test are the
    // same number. Normalised tolerances are anisotropic on a tall screen
    // (0.075 of width is 29px, of height is 63px), which is why users could
    // never learn where the edge was.
    final double radius = viewport == null
        ? 0
        : AlignmentEngine.ringRadiusFor(viewport, tolerance: centerTolerance);
    final double dxPx = viewport == null ? 0 : dx * viewport.width;
    final double dyPx = viewport == null ? 0 : dy * viewport.height;
    final double distance =
        viewport == null ? 0 : math.sqrt(dxPx * dxPx + dyPx * dyPx);
    final bool centered = viewport == null
        ? dx.abs() <= centerTolerance && dy.abs() <= centerTolerance
        // Hysteresis: entering needs the inner band, leaving needs a slightly
        // wider one, so a trembling hand cannot flicker the state. The band is
        // kept narrow because "inside the ring" is now the shutter trigger —
        // a dot parked visibly outside must not count as aligned.
        : wasAligned
            // Leaving is forgiving so a trembling hand does not lose the lock.
            ? distance <= radius * 0.95
            // Entering leaves room for the whole ball inside the ring, not
            // just its centre: a ball straddling the stroke does not read as
            // "found it".
            : distance <= radius * 0.65;

    final bool level = horizonRadians.abs() <= horizonToleranceRadians;
    if (centered && sizeOk && level) {
      return AlignmentResult(
        isAligned: true,
        withinRing: true,
        direction: GuidanceDirection.none,
        message: "保持稳定",
        progress: 1,
      );
    }

    final GuidanceDirection direction;
    final String message;
    final double tolerance = viewport == null ? centerTolerance : radius;
    if (!centered) {
      final bool horizontal =
          viewport == null ? dx.abs() >= dy.abs() : dxPx.abs() >= dyPx.abs();
      final bool negative = horizontal ? dx < 0 : dy < 0;
      final double magnitude = horizontal
          ? (viewport == null ? dx.abs() : dxPx.abs())
          : (viewport == null ? dy.abs() : dyPx.abs());
      if (magnitude > tolerance * 0.5) {
        if (horizontal) {
          direction =
              negative ? GuidanceDirection.left : GuidanceDirection.right;
          message = negative ? "镜头向左转一点" : "镜头向右转一点";
        } else {
          direction = negative ? GuidanceDirection.up : GuidanceDirection.down;
          message = negative ? "镜头抬高一点" : "镜头放低一点";
        }
      } else if (!sizeOk) {
        // Dead centre but the subject is the wrong size: the remaining error is
        // distance, not direction.
        direction = scale < minScale
            ? GuidanceDirection.closer
            : GuidanceDirection.farther;
        message = scale < minScale ? "再靠近一点" : "稍微退后一点";
      } else {
        direction = GuidanceDirection.none;
        message = "保持稳定";
      }
    } else if (!sizeOk) {
      direction = scale < minScale
          ? GuidanceDirection.closer
          : GuidanceDirection.farther;
      message = scale < minScale ? "再靠近一点" : "稍微退后一点";
    } else {
      direction = horizonRadians < 0
          ? GuidanceDirection.tiltRight
          : GuidanceDirection.tiltLeft;
      message = "端平手机，让地平线放平";
    }
    final double centerProgress = viewport == null
        ? 1 - ((dx.abs() + dy.abs()) / (centerTolerance * 4)).clamp(0.0, 1.0)
        : 1 - (distance / (radius * 2)).clamp(0.0, 1.0);
    final double scaleProgress = scale < minScale
        ? (scale / minScale).clamp(0.0, 1.0)
        : scale > maxScale
            ? (maxScale / scale).clamp(0.0, 1.0)
            : 1;
    return AlignmentResult(
      isAligned: false,
      withinRing: centered,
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
        withinRing: true,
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
      withinRing: false,
      direction: direction,
      message: message,
      progress: progress,
    );
  }
}
