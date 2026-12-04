import "dart:math" as math;
import "dart:typed_data";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;
import "package:nextbot/features/camera_guidance/photo_auto_enhance.dart";

img.Image _solid(int w, int h, int r, int g, int b) {
  final image = img.Image(width: w, height: h);
  for (final p in image) { p..r = r..g = g..b = b; }
  return image;
}

double _meanLuma(img.Image image) {
  double sum = 0; int n = 0;
  for (final p in image) {
    sum += 0.299 * p.r + 0.587 * p.g + 0.114 * p.b; n++;
  }
  return sum / n;
}

void main() {
  test("a dark frame is brightened", () {
    final dark = _solid(64, 64, 24, 22, 20);
    final analysis = PhotoAutoEnhance.analyze(dark);
    expect(analysis.brightness, lessThan(0.2));
    final plan = PhotoAutoEnhance.plan(analysis);
    expect(plan.exposure, greaterThan(1.05));
    final graded = PhotoAutoEnhance.apply(dark, plan, pivot: analysis.brightness);
    expect(_meanLuma(graded), greaterThan(24));
  });

  test("a well exposed frame keeps its exposure", () {
    final ok = _solid(64, 64, 128, 128, 128);
    final plan = PhotoAutoEnhance.plan(PhotoAutoEnhance.analyze(ok));
    expect(plan.exposure, closeTo(1.0, 0.08));
  });

  test("mono preset removes colour", () {
    final color = _solid(32, 32, 200, 60, 40);
    final plan = PhotoAutoEnhance.plan(
      PhotoAutoEnhance.analyze(color), preset: PhotoPreset.mono);
    expect(plan.saturation, 0);
    final graded = PhotoAutoEnhance.apply(color, plan, pivot: 0.35);
    final p0 = graded.getPixel(0, 0);
    expect((p0.r - p0.g).abs(), lessThan(2));
    expect((p0.g - p0.b).abs(), lessThan(2));
  });

  test("gradeSync survives undecodable bytes", () {
    expect(PhotoAutoEnhance.gradeSync(Uint8List.fromList(<int>[1, 2, 3])), isNull);
  });

  test("gradeSync returns jpeg bytes and a summary", () {
    final source = img.encodeJpg(_solid(48, 48, 40, 40, 44));
    final graded = PhotoAutoEnhance.gradeSync(source);
    expect(graded, isNotNull);
    expect(graded!.bytes.length, greaterThan(100));
    expect(graded.width, 48);
    expect(graded.summary, isNotEmpty);
  });

  test("straighten removes a small clockwise tilt", () {
    final base = img.Image(width: 200, height: 120);
    img.fill(base, color: img.ColorRgb8(0, 0, 0));
    img.fillRect(base, x1: 0, y1: 60, x2: 199, y2: 62,
        color: img.ColorRgb8(255, 255, 255));
    final tilted = img.copyRotate(base, angle: 2, interpolation: img.Interpolation.linear);
    final upright = PhotoAutoEnhance.straighten(tilted, 2 * math.pi / 180);

    int barRow(img.Image image, int x) {
      int best = 0;
      num bestValue = -1;
      for (int y = 0; y < image.height; y++) {
        final p = image.getPixel(x, y);
        if (p.r > bestValue) {
          bestValue = p.r;
          best = y;
        }
      }
      return best;
    }

    final int left = barRow(upright, 40);
    final int right = barRow(upright, upright.width - 40);
    expect((left - right).abs(), lessThanOrEqualTo(2));
    final double aspect = upright.width / upright.height;
    expect(aspect, closeTo(200 / 120, 0.08));
  });

  test("straighten ignores a large tilt", () {
    final base = img.Image(width: 120, height: 120);
    img.fill(base, color: img.ColorRgb8(90, 90, 90));
    final upright = PhotoAutoEnhance.straighten(base, 20 * math.pi / 180);
    expect(upright.width, 120);
  });
}
