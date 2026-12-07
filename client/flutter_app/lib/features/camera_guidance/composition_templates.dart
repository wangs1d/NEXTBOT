import "dart:math" as math;

import "package:flutter/material.dart";

import "auto_composition.dart";

/// The golden ratio constant; dart:math does not ship one.
const double phi = 1.618033988749895;

/// The framing overlays a photographer can put under the subject, drawn live
/// on the viewfinder. This is the mainstream camera pattern: the guide is the
/// interface — no menu to read, the user just lines the subject up with the
/// geometry. The camera picks one automatically per scene; a cycle button
/// steps through the alternatives (PhiFrame's pattern).
enum CompositionTemplate {
  auto,
  thirds,
  goldenRatio,
  goldenSpiral,
  diagonal,
  goldenTriangle,
  symmetry,
}

extension CompositionTemplatePresentation on CompositionTemplate {
  String get label => switch (this) {
        CompositionTemplate.auto => "自动",
        CompositionTemplate.thirds => "三分网格",
        CompositionTemplate.goldenRatio => "黄金分割",
        CompositionTemplate.goldenSpiral => "黄金螺旋",
        CompositionTemplate.diagonal => "对角线",
        CompositionTemplate.goldenTriangle => "黄金三角",
        CompositionTemplate.symmetry => "对称轴",
      };

  /// Compact name for the chips inside the framing sheet.
  String get shortLabel => switch (this) {
        CompositionTemplate.auto => "自动",
        CompositionTemplate.thirds => "三分",
        CompositionTemplate.goldenRatio => "黄金",
        CompositionTemplate.goldenSpiral => "螺旋",
        CompositionTemplate.diagonal => "对角",
        CompositionTemplate.goldenTriangle => "三角",
        CompositionTemplate.symmetry => "对称",
      };
}

abstract final class CompositionTemplates {
  /// What the camera picks on its own for a scene. Deliberately boring: the
  /// grid most scenes share, symmetry for architecture, the phi grid where a
  /// touch of rhythm helps (food, plants).
  static CompositionTemplate autoFor(PhotoScene scene) => switch (scene) {
        PhotoScene.architecture => CompositionTemplate.symmetry,
        PhotoScene.food => CompositionTemplate.goldenRatio,
        PhotoScene.plant => CompositionTemplate.goldenRatio,
        _ => CompositionTemplate.thirds,
      };

  /// The alternatives the cycle button steps through for a scene, in the
  /// order a photographer would reach for them.
  static List<CompositionTemplate> forScene(PhotoScene scene) => switch (scene) {
        PhotoScene.portrait => <CompositionTemplate>[
            CompositionTemplate.thirds,
            CompositionTemplate.goldenRatio,
            CompositionTemplate.goldenSpiral,
          ],
        PhotoScene.landscape => <CompositionTemplate>[
            CompositionTemplate.thirds,
            CompositionTemplate.goldenRatio,
            CompositionTemplate.goldenSpiral,
          ],
        PhotoScene.architecture => <CompositionTemplate>[
            CompositionTemplate.symmetry,
            CompositionTemplate.thirds,
            CompositionTemplate.goldenTriangle,
          ],
        PhotoScene.food => <CompositionTemplate>[
            CompositionTemplate.goldenRatio,
            CompositionTemplate.thirds,
            CompositionTemplate.diagonal,
          ],
        PhotoScene.pet => <CompositionTemplate>[
            CompositionTemplate.thirds,
            CompositionTemplate.goldenRatio,
          ],
        PhotoScene.plant => <CompositionTemplate>[
            CompositionTemplate.goldenRatio,
            CompositionTemplate.thirds,
          ],
        _ => <CompositionTemplate>[
            CompositionTemplate.thirds,
            CompositionTemplate.goldenRatio,
            CompositionTemplate.diagonal,
          ],
      };

  static void draw(
    Canvas canvas,
    Size size,
    CompositionTemplate template, {
    double alpha = 0.12,
  }) {
    switch (template) {
      case CompositionTemplate.thirds:
        _paintSplitGrid(canvas, size, 1 / 3, alpha);
      case CompositionTemplate.goldenRatio:
        _paintSplitGrid(canvas, size, 1 / phi, alpha);
      case CompositionTemplate.goldenSpiral:
        _paintGoldenSpiral(canvas, size, alpha + 0.10);
      case CompositionTemplate.diagonal:
        _paintDiagonals(canvas, size, alpha);
      case CompositionTemplate.goldenTriangle:
        _paintGoldenTriangle(canvas, size, alpha);
      case CompositionTemplate.symmetry:
        _paintSymmetryAxis(canvas, size, alpha + 0.18);
      case CompositionTemplate.auto:
        _paintSplitGrid(canvas, size, 1 / 3, alpha);
    }
  }

  static Paint _stroke(double alpha, {double width = 0.9}) => Paint()
    ..style = PaintingStyle.stroke
    ..strokeWidth = width
    ..color = Colors.white.withValues(alpha: alpha);

  /// Thirds and phi grids: two vertical and two horizontal lines, cut at
  /// [fraction] (1/3 for thirds, 0.382/0.618 for the golden ratio).
  static void _paintSplitGrid(
      Canvas canvas, Size size, double fraction, double alpha) {
    final Paint paint = _stroke(alpha);
    final double a = fraction, b = 1 - fraction;
    for (final double x in <double>[a, b]) {
      canvas.drawLine(
          Offset(size.width * x, 0), Offset(size.width * x, size.height), paint);
    }
    for (final double y in <double>[a, b]) {
      canvas.drawLine(
          Offset(0, size.height * y), Offset(size.width, size.height * y), paint);
    }
  }

  /// The logarithmic spiral of the golden ratio, curling into a phi-grid
  /// intersection. Polylines along r = r0 * phi^(θ/(π/2)): mathematically the
  /// golden spiral, immune to hand-derived rectangle bookkeeping.
  static void _paintGoldenSpiral(Canvas canvas, Size size, double alpha) {
    final Offset focus =
        Offset(size.width * (1 / phi), size.height * (1 - 1 / phi));
    const double quarterTurn = math.pi / 2;
    final double reach = math.max(size.width, size.height) * 0.85;
    const double totalTheta = quarterTurn * 9; // ~2.25 turns, exits the frame
    final double inner = reach / math.pow(phi, totalTheta / quarterTurn);

    final Paint paint = _stroke(alpha, width: 1.3);
    final Path path = Path();
    const int steps = 160;
    for (int i = 0; i <= steps; i++) {
      final double theta = totalTheta * i / steps;
      final double r = inner * math.pow(phi, theta / quarterTurn);
      // Curling clockwise into the focus from the lower right.
      final double angle = math.pi / 4 + theta;
      final Offset point = focus + Offset(r * math.cos(angle), r * math.sin(angle));
      if (i == 0) {
        path.moveTo(point.dx, point.dy);
      } else {
        path.lineTo(point.dx, point.dy);
      }
    }
    canvas.drawPath(path, paint);
    canvas.drawCircle(focus, 6, _stroke(alpha + 0.15, width: 1.3));
  }

  static void _paintDiagonals(Canvas canvas, Size size, double alpha) {
    final Paint paint = _stroke(alpha);
    canvas.drawLine(Offset.zero, Offset(size.width, size.height), paint);
    canvas.drawLine(
        Offset(size.width, 0), Offset(0, size.height), paint);
  }

  /// Main diagonal plus the perpendiculars from the other two corners — the
  /// two golden triangles the frame splits into.
  static void _paintGoldenTriangle(Canvas canvas, Size size, double alpha) {
    final Paint paint = _stroke(alpha);
    final Offset a = Offset(0, size.height); // bottom-left
    final Offset b = Offset(size.width, 0); // top-right
    canvas.drawLine(a, b, paint);
    // Foot of the perpendicular from each remaining corner onto the diagonal.
    final Offset d = b - a;
    final double length2 = d.dx * d.dx + d.dy * d.dy;
    double foot(Offset p) {
      return ((p - a).dx * d.dx + (p - a).dy * d.dy) / length2;
    }

    for (final Offset corner in <Offset>[Offset.zero, Offset(size.width, size.height)]) {
      final double t = foot(corner).clamp(0.0, 1.0);
      canvas.drawLine(corner, a + d * t, paint);
    }
  }

  static void _paintSymmetryAxis(Canvas canvas, Size size, double alpha) {
    final Paint paint = _stroke(alpha + 0.06, width: 1);
    final double x = size.width / 2;
    // Dashed by hand: dash-gap segments down the middle of the frame.
    const double dash = 6;
    const double gap = 5;
    for (double y = size.height * 0.06;
        y < size.height * 0.94;
        y += dash + gap) {
      canvas.drawLine(Offset(x, y),
          Offset(x, math.min(y + dash, size.height * 0.94)), paint);
    }
  }
}
