import "dart:math" as math;

import "package:flutter/painting.dart";

import "auto_composition.dart";

/// The recommended framing box and the zoom needed to fill it.
///
/// The box is a rectangle with rounded corners, not a circle: it previews the
/// area the subject should occupy, so the user can judge "head and feet fit"
/// at a glance. The camera then walks the zoom towards it in a couple of
/// steps instead of hunting continuously.
abstract final class AutoFrame {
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
  /// [stage] 0 is the coarse pass (big steps, gets the user from "too far" to
  /// "almost"), 1 is the fine pass. Two passes keep the whole convergence under
  /// three commands, which is what makes it feel like a camera rather than a
  /// slow autofocus.
  static double? nextZoom({
    required PhotoScene scene,
    required Rect? subject,
    required double current,
    required double min,
    required double max,
    required bool coarse,
  }) {
    if (subject == null || subject.isEmpty || scene == PhotoScene.unknown) {
      return null;
    }
    final double fill = subject.height.clamp(0.01, 1.0).toDouble();
    final double target = targetFill(scene);
    if (target <= 0) return null;
    final double ratio = target / fill;
    if ((ratio - 1).abs() < 0.07) return null;
    // Never zoom in on a subject that is about to leave the frame.
    if (ratio > 1 && (subject.center - const Offset(0.5, 0.5)).distance > 0.30) {
      return null;
    }
    final double desired = (current * ratio).clamp(min, math.min(max, 3.0));
    final double maxStep = coarse ? 0.20 : 0.08;
    final double next = current + (desired - current).clamp(-maxStep, maxStep);
    if ((next - current).abs() < 0.02) return null;
    return next.clamp(min, max);
  }
}

/// Convergence bookkeeping: at most three commands, then stop for a while.
class ZoomConvergence {
  int _steps = 0;
  DateTime? _lastAt;
  bool _finished = false;

  int get steps => _steps;
  bool get finished => _finished;

  void reset() {
    _steps = 0;
    _lastAt = null;
    _finished = false;
  }

  /// Returns the maximum step size allowed right now, or null when the loop
  /// must stay quiet.
  double? stepBudget(DateTime now) {
    if (_finished) return null;
    if (_steps >= 3) {
      _finished = true;
      return null;
    }
    if (_lastAt != null && now.difference(_lastAt!) < const Duration(milliseconds: 220)) {
      return null;
    }
    return _steps == 0 ? 0.20 : 0.08;
  }

  void markCommand(DateTime now) {
    _steps += 1;
    _lastAt = now;
    if (_steps >= 3) _finished = true;
  }
}
