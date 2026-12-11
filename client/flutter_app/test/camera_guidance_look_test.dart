import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";
import "package:nextbot/features/camera_guidance/look_presets.dart";
import "package:nextbot/features/camera_guidance/photo_auto_enhance.dart";

void main() {
  group("film look matrix", () {
    test("matches the pixel grader on a fixed colour chart", () {
      const PhotoAnalysis analysis = PhotoAnalysis(
        brightness: 0.42,
        contrast: 0.18,
        saturation: 0.26,
        warmth: 0.03,
        clippedHighlights: 0,
      );
      final FilmLook look = FilmLooks.fuji400h;
      final PhotoAdjustments adjustments = look.adjustmentsFor(analysis);
      const double pivot = 0.42;
      final List<double> matrix =
          LookSnapshot(look: look, adjustments: adjustments, pivot: pivot)
              .matrix;

      final List<List<int>> chart = <List<int>>[
        <int>[10, 10, 12],
        <int>[120, 90, 70],
        <int>[220, 200, 190],
        <int>[40, 160, 90],
        <int>[250, 250, 250],
      ];
      for (final List<int> rgb in chart) {
        final img.Image image = img.Image(width: 1, height: 1);
        image.setPixelRgb(0, 0, rgb[0], rgb[1], rgb[2]);
        final img.Image graded =
            PhotoAutoEnhance.apply(image, adjustments, pivot: pivot);
        final img.Pixel pixel = graded.getPixel(0, 0);

        double applyRow(int row) {
          final double r = rgb[0] * matrix[row * 5];
          final double g = rgb[1] * matrix[row * 5 + 1];
          final double b = rgb[2] * matrix[row * 5 + 2];
          return (r + g + b + matrix[row * 5 + 4]).clamp(0.0, 255.0);
        }

        expect(applyRow(0), closeTo(pixel.r.toDouble(), 1.5));
        expect(applyRow(1), closeTo(pixel.g.toDouble(), 1.5));
        expect(applyRow(2), closeTo(pixel.b.toDouble(), 1.5));
      }
    });

    test("the original stock is identity", () {
      const PhotoAnalysis analysis = PhotoAnalysis(
        brightness: 0.5,
        contrast: 0.2,
        saturation: 0.3,
        warmth: 0,
        clippedHighlights: 0,
      );
      final LookSnapshot snapshot = LookSnapshot(
        look: FilmLooks.original,
        adjustments: FilmLooks.original.adjustmentsFor(analysis),
        pivot: 0.5,
      );
      expect(snapshot.isIdentity, isTrue);
    });

    test("mono drops saturation to zero", () {
      const PhotoAnalysis analysis = PhotoAnalysis(
        brightness: 0.5,
        contrast: 0.2,
        saturation: 0.3,
        warmth: 0,
        clippedHighlights: 0,
      );
      final PhotoAdjustments mono =
          FilmLooks.mono.adjustmentsFor(analysis);
      expect(mono.saturation, 0);
    });
  });

  group("auto frame", () {
    test("leaves headroom and stays inside the viewfinder", () {
      final Rect subject = const Rect.fromLTWH(0.40, 0.30, 0.20, 0.42);
      final Rect frame = AutoFrame.rectFor(PhotoScene.portrait, subject)!;
      expect(frame.top, lessThan(subject.top));
      expect(frame.bottom, greaterThan(subject.bottom));
      expect(frame.left, greaterThanOrEqualTo(0.04));
      expect(frame.right, lessThanOrEqualTo(0.96));
      expect(frame.height, greaterThan(subject.height));
    });

    test("no subject means no frame", () {
      expect(AutoFrame.rectFor(PhotoScene.portrait, null), isNull);
    });

    test("zoom walks in proportion until the frame is actually filled", () {
      const Rect frame = Rect.fromLTWH(0.23, 0.308, 0.54, 0.62);
      const Offset anchor = Offset(0.5, 0.618);
      Rect subject = const Rect.fromLTWH(0.42, 0.40, 0.16, 0.20);
      double zoom = 1;
      final ZoomConvergence convergence = ZoomConvergence();
      DateTime now = DateTime(2026);
      int commands = 0;
      for (int i = 0; i < 40; i++) {
        now = now.add(const Duration(milliseconds: 80));
        final double? ratio = AutoFrame.fillRatio(subject, frame);
        convergence.observe(ratio, now);
        if (convergence.converged) break;
        if (!convergence.ready(now)) continue;
        final double? next = AutoFrame.nextZoom(
          scene: PhotoScene.portrait,
          subject: subject,
          frame: frame,
          anchor: anchor,
          current: zoom,
          min: 1,
          max: 6,
        );
        if (next == null) continue;
        // 真实镜头一动，画面里的主体立刻等比变化。
        final double scale = next / zoom;
        subject = Rect.fromCenter(
          center: subject.center,
          width: subject.width * scale,
          height: subject.height * scale,
        );
        zoom = next;
        convergence.markCommand(now);
        commands += 1;
      }
      expect(convergence.converged, isTrue);
      expect(commands, lessThanOrEqualTo(3));
      expect(AutoFrame.fillRatio(subject, frame)!, closeTo(1.0, 0.05));
      expect(zoom, lessThanOrEqualTo(AutoFrame.maxAutoZoom));
    });

    test("already filling the frame asks for no zoom", () {
      const Rect subject = Rect.fromLTWH(0.23, 0.308, 0.54, 0.62);
      expect(
        AutoFrame.nextZoom(
          scene: PhotoScene.portrait,
          subject: subject,
          frame: subject,
          anchor: const Offset(0.5, 0.618),
          current: 1,
          min: 1,
          max: 6,
        ),
        isNull,
      );
    });
  });
}
