import "dart:math" as math;

import "package:flutter/painting.dart";

import "auto_composition.dart";

/// The recommended framing box and the zoom needed to fill it.
///
/// The box is a rectangle with rounded corners, not a circle: it previews the
/// area the subject should occupy, so the user can judge "head and feet fit"
/// at a glance. The camera then walks the zoom towards it in a couple of
/// steps instead of hunting continuously.
/// 目标占空比：宽、高都相对取景面归一化。
class FrameOccupancy {
  const FrameOccupancy(this.width, this.height);

  final double width;
  final double height;
}

abstract final class AutoFrame {
  /// 各场景的目标占空比。全身与合影是例外，不跟随场景默认值。
  static FrameOccupancy occupancyFor(
    PhotoScene scene, {
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    final FrameOccupancy raw;
    if (groupCount >= 2) {
      raw = const FrameOccupancy(0.78, 0.62);
    } else {
      raw = switch (scene) {
        PhotoScene.portrait => fullBody
            ? const FrameOccupancy(0.38, 0.74)
            : const FrameOccupancy(0.54, 0.62),
        PhotoScene.pet => const FrameOccupancy(0.60, 0.56),
        PhotoScene.food => const FrameOccupancy(0.66, 0.50),
        PhotoScene.plant => const FrameOccupancy(0.56, 0.56),
        PhotoScene.object => const FrameOccupancy(0.56, 0.56),
        PhotoScene.architecture => const FrameOccupancy(0.80, 0.72),
        PhotoScene.landscape => const FrameOccupancy(0.88, 0.72),
        PhotoScene.unknown => const FrameOccupancy(0.56, 0.56),
      };
    }
    if ((heightScale - 1).abs() < 0.001) return raw;
    return FrameOccupancy(
      raw.width,
      (raw.height * heightScale).clamp(0.10, 0.95).toDouble(),
    );
  }

  /// 固定在锚点的目标框，不随主体位置移动。
  static Rect targetRectFor({
    required PhotoScene scene,
    required Offset anchor,
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    final FrameOccupancy o = occupancyFor(
      scene,
      fullBody: fullBody,
      groupCount: groupCount,
      heightScale: heightScale,
    );
    // 安全区约束：不贴边、不坍缩，同时保持框心严格等于锚点——贴着边缘时
    // 收缩尺寸而不是平移框，否则"框心=锚点"就不成立。
    const double edge = 0.04;
    final double maxWidth =
        2 * math.min(anchor.dx - edge, 1 - edge - anchor.dx);
    final double maxHeight =
        2 * math.min(anchor.dy - edge, 1 - edge - anchor.dy);
    final double width = o.width.clamp(0.10, maxWidth).toDouble();
    final double height = o.height.clamp(0.10, maxHeight).toDouble();
    return Rect.fromCenter(center: anchor, width: width, height: height);
  }

  /// Subject margins per scene, as fractions of the subject box.
  static Rect? rectFor(PhotoScene scene, Rect? subject) {
    if (subject == null || subject.isEmpty) return null;
    final (double sides, double top, double bottom) = switch (scene) {
      PhotoScene.portrait => (0.10, 0.20, 0.08),
      PhotoScene.pet => (0.12, 0.14, 0.10),
      PhotoScene.food => (0.10, 0.12, 0.10),
      PhotoScene.plant => (0.12, 0.14, 0.12),
      PhotoScene.object => (0.12, 0.14, 0.12),
      _ => (0.08, 0.10, 0.08),
    };
    final double dx = subject.width * sides;
    final double topExtra = subject.height * top;
    final double bottomExtra = subject.height * bottom;
    double left = subject.left - dx;
    double right = subject.right + dx;
    double upper = subject.top - topExtra;
    double lower = subject.bottom + bottomExtra;
    // Keep the box inside the viewfinder and never let it collapse.
    const double edge = 0.045;
    left = left.clamp(edge, 1 - edge - 0.12).toDouble();
    right = right.clamp(left + 0.12, 1 - edge).toDouble();
    upper = upper.clamp(edge, 1 - edge - 0.12).toDouble();
    lower = lower.clamp(upper + 0.12, 1 - edge).toDouble();
    return Rect.fromLTRB(left, upper, right, lower);
  }

  /// How tall the subject should be in the final frame, per scene.
  static double targetFill(PhotoScene scene) => switch (scene) {
        PhotoScene.portrait => 0.62,
        PhotoScene.pet => 0.56,
        PhotoScene.food => 0.60,
        PhotoScene.plant => 0.56,
        PhotoScene.object => 0.56,
        PhotoScene.landscape => 0.60,
        PhotoScene.architecture => 0.60,
        PhotoScene.unknown => 0,
      };

  /// The next zoom level, or null when the frame is close enough.
  ///
  /// Two dimensions are judged, not just height: a wide subject that already
  /// touches the frame's sides must not be pushed further in just because it
  /// is short. `ratio` is the worse of the two fills, so the subject fills the
  /// target without ever crossing either edge.
  static double? nextZoom({
    required PhotoScene scene,
    required Rect? subject,
    required Rect frame,
    required Offset anchor,
    required double current,
    required double min,
    required double max,
    required bool coarse,
  }) {
    if (subject == null || subject.isEmpty || scene == PhotoScene.unknown) {
      return null;
    }
    if (frame.isEmpty || frame.height <= 0 || frame.width <= 0) return null;
    final double fillH = subject.height / frame.height;
    final double fillW = subject.width / frame.width;
    final double ratio = math.max(fillH, fillW);
    if ((ratio - 1).abs() < 0.07) return null;
    // Do not chase a subject that is drifting out of the frame: the user is
    // already moving the phone, and a zoom step on top reads as the camera
    // fighting them.
    if ((subject.center - anchor).distance > 0.30) return null;
    // Never magnify past 3x digitally.
    final double desired = (current / ratio).clamp(min, math.min(max, 3.0));
    if ((desired - current).abs() < 0.02) return null;
    final double maxStep = coarse ? 0.20 : 0.08;
    final double next = current + (desired - current).clamp(-maxStep, maxStep);
    return next.clamp(min, max);
  }
}

/// Convergence bookkeeping: at most three commands per round, and at most two
/// rounds per framing. A dropped-in "walk closer / step back" re-arms it so the
/// lens follows instead of freezing after the first three steps forever.
class ZoomConvergence {
  static const int maxStepsPerRound = 3;
  static const int maxRounds = 2;
  static const Duration restartCooldown = Duration(seconds: 3);
  static const Duration driftHold = Duration(milliseconds: 1200);

  int _steps = 0;

  /// 初始那一轮算第 1 轮，因此最多只允许再重启一次（第 2 轮）。
  int _rounds = 1;
  DateTime? _lastAt;
  DateTime? _driftSince;
  bool _finished = false;

  int get steps => _steps;
  int get rounds => _rounds;
  bool get finished => _finished;

  /// 本轮第一步用粗调（步长 0.20），之后用细调（0.08）。
  bool get isFirstStep => _steps == 0;

  void reset() {
    _steps = 0;
    _rounds = 1;
    _lastAt = null;
    _driftSince = null;
    _finished = false;
  }

  /// Returns the maximum step size allowed right now, or null when the loop
  /// must stay quiet.
  double? stepBudget(DateTime now) {
    if (_finished || _steps >= maxStepsPerRound) {
      _finished = true;
      return null;
    }
    if (_lastAt != null &&
        now.difference(_lastAt!) < const Duration(milliseconds: 220)) {
      return null;
    }
    return _steps == 0 ? 0.20 : 0.08;
  }

  void markCommand(DateTime now) {
    _steps += 1;
    _lastAt = now;
    if (_steps >= maxStepsPerRound) _finished = true;
  }

  /// 距离漂移是否值得再收敛一轮：误差 ≥12% 且持续 [driftHold]。
  bool shouldRestart({required double fill, required DateTime now}) {
    if (_rounds >= maxRounds) return false;
    if (_lastAt != null && now.difference(_lastAt!) < restartCooldown) {
      return false;
    }
    if ((fill - 1).abs() < 0.12) {
      _driftSince = null;
      return false;
    }
    _driftSince ??= now;
    if (now.difference(_driftSince!) < driftHold) return false;
    _steps = 0;
    _rounds += 1;
    _finished = false;
    _driftSince = null;
    return true;
  }
}
