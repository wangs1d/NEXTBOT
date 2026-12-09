import "dart:math" as math;
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

import "package:nextbot/features/camera_guidance/film_lut.dart";
import "package:nextbot/features/camera_guidance/look_presets.dart";
import "package:nextbot/features/camera_guidance/photo_auto_enhance.dart";

void main() {
  group("film lut", () {
    test("the neutral stock is an identity transform", () {
      final FilmLut lut = FilmLut.forId("natural");
      final List<double> out = lut.sample(0.2, 0.5, 0.8);
      expect(out[0], closeTo(0.2, 0.002));
      expect(out[1], closeTo(0.5, 0.002));
      expect(out[2], closeTo(0.8, 0.002));
    });

    test("preview matrix matches the full render on a colour chart", () {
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
      final List<double> matrix = LookSnapshot(
        look: look,
        adjustments: adjustments,
        pivot: pivot,
        settings: const FilmRenderSettings(lutId: "fuji400h"),
      ).previewMatrix;

      final List<List<int>> chart = <List<int>>[
        <int>[10, 10, 12],
        <int>[120, 90, 70],
        <int>[220, 200, 190],
        <int>[40, 160, 90],
        <int>[60, 80, 200],
        <int>[250, 250, 250],
      ];
      double total = 0;
      for (final List<int> rgb in chart) {
        final img.Image image = img.Image(width: 1, height: 1);
        image.setPixelRgb(0, 0, rgb[0], rgb[1], rgb[2]);
        final img.Image rendered = PhotoAutoEnhance.apply(
          FilmRenderer.render(
            image,
            const FilmRenderSettings(lutId: "fuji400h"),
          ),
          adjustments,
          pivot: pivot,
        );
        final img.Pixel pixel = rendered.getPixel(0, 0);
        final List<double> preview = <double>[
          (rgb[0] * matrix[0] + rgb[1] * matrix[1] + rgb[2] * matrix[2] +
                  matrix[4])
              .clamp(0.0, 255.0),
          (rgb[0] * matrix[5] + rgb[1] * matrix[6] + rgb[2] * matrix[7] +
                  matrix[9])
              .clamp(0.0, 255.0),
          (rgb[0] * matrix[10] + rgb[1] * matrix[11] + rgb[2] * matrix[12] +
                  matrix[14])
              .clamp(0.0, 255.0),
        ];
        total += _deltaE2000(
          _lab(preview[0], preview[1], preview[2]),
          _lab(
            pixel.r.toDouble(),
            pixel.g.toDouble(),
            pixel.b.toDouble(),
          ),
        );
      }
      expect(total / chart.length, lessThan(3.0));
    });

    test("grain, halation and vignette stay inside their caps", () {
      final img.Image image = img.Image(width: 120, height: 120);
      img.fill(image, color: img.ColorRgb8(80, 80, 80));
      // A bright patch gives halation something to bloom.
      img.fillRect(
        image,
        x1: 45,
        y1: 45,
        x2: 75,
        y2: 75,
        color: img.ColorRgb8(255, 255, 255),
      );
      final Uint8List before = Uint8List.fromList(img.encodePng(image));
      final img.Image rendered = FilmRenderer.render(
        image,
        const FilmRenderSettings(
          lutId: "fuji400h",
          grain: 1,
          halation: 1,
          vignette: 1,
        ),
      );
      expect(img.encodePng(rendered), isNot(equals(before)));
      final img.Pixel corner = rendered.getPixel(1, 1);
      final img.Pixel centre = rendered.getPixel(60, 60);
      expect(corner.r, lessThan(centre.r));
      // Vignette is capped at 12%: a dark frame cannot be crushed further.
      expect(corner.r, greaterThan(50));
    });

    test("settings survive a json round trip", () {
      const FilmRenderSettings settings = FilmRenderSettings(
        lutId: "portra400",
        grain: 0.2,
        halation: 0.1,
        vignette: 0.05,
      );
      final FilmRenderSettings decoded =
          FilmRenderSettings.fromJson(settings.toJson());
      expect(decoded.lutId, settings.lutId);
      expect(decoded.grain, closeTo(settings.grain, 1e-9));
      expect(decoded.isIdentity, isFalse);
      expect(const FilmRenderSettings().isIdentity, isTrue);
    });
  });
}

List<double> _lab(double r, double g, double b) {
  double linear(double value) {
    final double c = value / 255.0;
    return c <= 0.04045
        ? c / 12.92
        : math.pow((c + 0.055) / 1.055, 2.4).toDouble();
  }

  final double lr = linear(r);
  final double lg = linear(g);
  final double lb = linear(b);
  final double x = (0.4124 * lr + 0.3576 * lg + 0.1805 * lb) / 0.95047;
  final double y = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
  final double z = (0.0193 * lr + 0.1192 * lg + 0.9505 * lb) / 1.08883;
  double f(double value) =>
      value > 0.008856 ? math.pow(value, 1 / 3).toDouble() : 7.787 * value + 16 / 116;
  final double fx = f(x);
  final double fy = f(y);
  final double fz = f(z);
  return <double>[116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

double _deltaE2000(List<double> lab1, List<double> lab2) {
  final double l1 = lab1[0], a1 = lab1[1], b1 = lab1[2];
  final double l2 = lab2[0], a2 = lab2[1], b2 = lab2[2];
  final double c1 = math.sqrt(a1 * a1 + b1 * b1);
  final double c2 = math.sqrt(a2 * a2 + b2 * b2);
  final double cBar = (c1 + c2) / 2;
  final double cBar7 = math.pow(cBar, 7).toDouble();
  final double g = 0.5 * (1 - math.sqrt(cBar7 / (cBar7 + 6103515625)));
  final double a1p = (1 + g) * a1;
  final double a2p = (1 + g) * a2;
  final double c1p = math.sqrt(a1p * a1p + b1 * b1);
  final double c2p = math.sqrt(a2p * a2p + b2 * b2);
  double hue(double b, double ap) {
    if (b.abs() < 1e-9 && ap.abs() < 1e-9) return 0;
    final double angle = math.atan2(b, ap) * 180 / math.pi;
    return angle < 0 ? angle + 360 : angle;
  }

  final double h1p = hue(b1, a1p);
  final double h2p = hue(b2, a2p);
  final double dLp = l2 - l1;
  final double dCp = c2p - c1p;
  double dhp = 0;
  if (c1p * c2p > 1e-9) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    if (dhp < -180) dhp += 360;
  }
  final double dHp = 2 * math.sqrt(c1p * c2p) * math.sin(dhp * math.pi / 360);
  final double lBar = (l1 + l2) / 2;
  final double cBarp = (c1p + c2p) / 2;
  double hBarP = h1p + h2p;
  if (c1p * c2p > 1e-9) {
    if ((h1p - h2p).abs() > 180) {
      hBarP += hBarP < 360 ? 360 : -360;
    }
    hBarP /= 2;
  }
  final double rad = hBarP * math.pi / 180;
  final double t = 1 -
      0.17 * math.cos(rad - math.pi / 6) +
      0.24 * math.cos(2 * rad) +
      0.32 * math.cos(3 * rad + math.pi / 30) -
      0.20 * math.cos(4 * rad - 21 * math.pi / 30);
  final double dTheta = 30 * math.exp(-math.pow((hBarP - 275) / 25, 2).toDouble());
  final double cBarP7 = math.pow(cBarp, 7).toDouble();
  final double rc = 2 * math.sqrt(cBarP7 / (cBarP7 + 6103515625));
  final double l50 = lBar - 50;
  final double sl = 1 + 0.015 * l50 * l50 / math.sqrt(20 + l50 * l50);
  final double sc = 1 + 0.045 * cBarp;
  final double sh = 1 + 0.015 * cBarp * t;
  final double rt = -math.sin(2 * dTheta * math.pi / 180) * rc;
  final double lTerm = dLp / sl;
  final double cTerm = dCp / sc;
  final double hTerm = dHp / sh;
  return math.sqrt(lTerm * lTerm +
      cTerm * cTerm +
      hTerm * hTerm +
      rt * cTerm * hTerm);
}
