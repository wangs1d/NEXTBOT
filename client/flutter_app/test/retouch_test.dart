import "dart:math" as math;

import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

import "package:nextbot/features/camera_guidance/portrait_retouch.dart";

void main() {
  group("portrait retouch", () {
    test("brightens and smooths the face without changing geometry", () {
      final img.Image source = _portraitFixture(180, 220);
      final double beforeFace = _faceMean(source);
      final double beforeBackground = _backgroundDeviation(source);

      final img.Image? result = PortraitRetouch.apply(
        source,
        faceRect: const Rect.fromLTWH(0.24, 0.16, 0.52, 0.58),
      );
      expect(result, isNotNull);
      expect(result!.width, source.width);
      expect(result.height, source.height);
      expect(_faceMean(result), greaterThan(beforeFace + 2));
      // The striped background loses contrast once it is defocused.
      expect(_backgroundDeviation(result), lessThan(beforeBackground));
    });

    test("a failed or pointless retouch leaves the original usable", () {
      final img.Image tiny = img.Image(width: 4, height: 4);
      expect(PortraitRetouch.apply(tiny), isNull);

      final img.Image source = _portraitFixture(64, 64);
      final img.Image copy = source.clone();
      final img.Image? unchanged = PortraitRetouch.apply(
        source,
        settings: const RetouchSettings(
          smoothing: 0,
          brighten: 0,
          backgroundBlur: 0,
        ),
      );
      expect(unchanged, isNotNull);
      // Identity settings return the same pixels; geometry is never touched.
      expect(img.encodePng(unchanged!), equals(img.encodePng(copy)));
    });
  });
}

img.Image _portraitFixture(int width, int height) {
  final img.Image image = img.Image(width: width, height: height);
  img.fill(image, color: img.ColorRgb8(96, 96, 96));
  // Background stripes give the blur something measurable to smooth.
  for (int y = 0; y < height; y += 1) {
    for (int x = 0; x < width; x += 1) {
      if (x > width * 0.22 && x < width * 0.78 &&
          y > height * 0.14 && y < height * 0.76) {
        continue;
      }
      final bool stripe = ((x + y) ~/ 6).isEven;
      image.setPixelRgb(x, y, stripe ? 40 : 160, stripe ? 40 : 160,
          stripe ? 40 : 160);
    }
  }
  final int left = (width * 0.24).round();
  final int right = (width * 0.76).round();
  final int top = (height * 0.16).round();
  final int bottom = (height * 0.74).round();
  for (int y = top; y < bottom; y += 1) {
    for (int x = left; x < right; x += 1) {
      // Slight texture so smoothing has something to do.
      final int jitter = ((x * 7 + y * 13) % 9) - 4;
      image.setPixelRgb(
        x,
        y,
        200 + jitter,
        150 + jitter,
        120 + jitter,
      );
    }
  }
  return image;
}

double _faceMean(img.Image image) {
  double sum = 0;
  int count = 0;
  final int left = (image.width * 0.40).round();
  final int right = (image.width * 0.60).round();
  final int top = (image.height * 0.32).round();
  final int bottom = (image.height * 0.56).round();
  for (int y = top; y < bottom; y += 1) {
    for (int x = left; x < right; x += 1) {
      final img.Pixel pixel = image.getPixel(x, y);
      sum += 0.299 * pixel.r + 0.587 * pixel.g + 0.114 * pixel.b;
      count += 1;
    }
  }
  return count == 0 ? 0 : sum / count;
}

double _backgroundDeviation(img.Image image) {
  final List<double> values = <double>[];
  for (int y = 4; y < image.height * 0.10; y += 1) {
    for (int x = 4; x < image.width - 4; x += 1) {
      final img.Pixel pixel = image.getPixel(x, y);
      values.add(0.299 * pixel.r + 0.587 * pixel.g + 0.114 * pixel.b);
    }
  }
  if (values.isEmpty) return 0;
  final double mean = values.reduce((double a, double b) => a + b) / values.length;
  final double variance =
      values.map((double v) => (v - mean) * (v - mean)).reduce((a, b) => a + b) /
          values.length;
  return math.sqrt(variance);
}
