import "dart:math" as math;
import "dart:typed_data";

import "package:flutter/painting.dart" show Rect;
import "package:image/image.dart" as img;

/// Strength knobs for the optional local portrait retouch.
class RetouchSettings {
  const RetouchSettings({
    this.smoothing = 0.55,
    this.brighten = 0.08,
    this.backgroundBlur = 0.35,
  });

  /// Skin smoothing, 0..1. Edge-preserving: eyes, lips and hairlines survive.
  final double smoothing;

  /// Face lift, 0..1 (0.08 = the documented +8%).
  final double brighten;

  /// Background defocus, 0..1 (0.35 target).
  final double backgroundBlur;
}

/// Local portrait retouch: skin smoothing, a mild face lift and a background
/// defocus. No landmark model is required — the skin mask is a YCrCb threshold
/// constrained to a face ellipse, and the smoothing is a guided filter, which
/// is edge preserving by construction.
///
/// This is deliberately conservative: it never changes face geometry, never
/// swaps a face and never resizes features. Any failure means the caller keeps
/// the untouched original.
abstract final class PortraitRetouch {
  /// Working resolution. Retouching a 12MP frame directly would allocate
  /// hundreds of MB of float buffers; the mask and the smoothed layers are
  /// computed here and bilinearly sampled back onto the full frame.
  static const int workingSide = 960;

  static img.Image? apply(
    img.Image source, {
    RetouchSettings settings = const RetouchSettings(),
    Rect? faceRect,
  }) {
    try {
      if (source.width < 8 || source.height < 8) return null;
      if (settings.smoothing <= 0 &&
          settings.brighten <= 0 &&
          settings.backgroundBlur <= 0) {
        return source;
      }
      // Work on a copy: a failure halfway through must leave the caller's
      // decoded pixels untouched so the original still reaches the library.
      final img.Image target = source.clone();
      final int width = target.width;
      final int height = target.height;
      final int lw = math.max(8, math.min(width, workingSide));
      final int lh = math.max(8, (height * lw / width).round());
      final img.Image low = img.copyResize(
        target,
        width: lw,
        height: lh,
        interpolation: img.Interpolation.average,
      );

      final int count = lw * lh;
      final List<Float32List> channels = _readChannels(low);
      final Float32List luma = Float32List(count);
      for (int i = 0; i < count; i += 1) {
        luma[i] = 0.299 * channels[0][i] +
            0.587 * channels[1][i] +
            0.114 * channels[2][i];
      }
      final Float32List mask = _skinMask(low, faceRect, lw, lh);
      final int radius = math.max(4, (8 * lw / 400).round());

      final List<Float32List> smooth = <Float32List>[
        for (int c = 0; c < 3; c += 1)
          _guidedFilter(luma, channels[c], lw, lh, radius, 1e-3),
      ];
      final List<Float32List> blurred = <Float32List>[
        for (int c = 0; c < 3; c += 1) _softBlur(channels[c], lw, lh, 6),
      ];

      for (final img.Pixel pixel in target) {
        final double nx = (pixel.x + 0.5) * lw / width - 0.5;
        final ny = (pixel.y + 0.5) * lh / height - 0.5;
        final double m = _bilinear(mask, lw, lh, nx, ny).clamp(0.0, 1.0);
        final double baseR = pixel.r / 255.0;
        final double baseG = pixel.g / 255.0;
        final double baseB = pixel.b / 255.0;
        final double sr = baseR +
            (_bilinear(smooth[0], lw, lh, nx, ny) - baseR) *
                settings.smoothing *
                m;
        final double sg = baseG +
            (_bilinear(smooth[1], lw, lh, nx, ny) - baseG) *
                settings.smoothing *
                m;
        final double sb = baseB +
            (_bilinear(smooth[2], lw, lh, nx, ny) - baseB) *
                settings.smoothing *
                m;
        final double lift = 1 + settings.brighten * m;
        // Background: blend toward a defocused copy only where the face mask
        // is absent; the feathered edge keeps hair and shoulders soft, not
        // cut out.
        final double bg = settings.backgroundBlur * (1 - m);
        final double br = _bilinear(blurred[0], lw, lh, nx, ny);
        final double bgG = _bilinear(blurred[1], lw, lh, nx, ny);
        final double bb = _bilinear(blurred[2], lw, lh, nx, ny);
        final double outR = (sr * lift) * (1 - bg) + br * bg;
        final double outG = (sg * lift) * (1 - bg) + bgG * bg;
        final double outB = (sb * lift) * (1 - bg) + bb * bg;
        pixel
          ..r = (outR * 255).round().clamp(0, 255)
          ..g = (outG * 255).round().clamp(0, 255)
          ..b = (outB * 255).round().clamp(0, 255);
      }
      return target;
    } catch (_) {
      // Any failure falls back to the original photo; the caller keeps bytes.
      return null;
    }
  }

  static List<Float32List> _readChannels(img.Image image) {
    final int count = image.width * image.height;
    final Float32List r = Float32List(count);
    final Float32List g = Float32List(count);
    final Float32List b = Float32List(count);
    int index = 0;
    for (final img.Pixel pixel in image) {
      r[index] = pixel.r / 255.0;
      g[index] = pixel.g / 255.0;
      b[index] = pixel.b / 255.0;
      index += 1;
    }
    return <Float32List>[r, g, b];
  }

  /// Ellipse-constrained skin detection in YCrCb, feathered so the smoothing
  /// does not end at a visible cut line.
  static Float32List _skinMask(img.Image image, Rect? faceRect, int w, int h) {
    final Float32List mask = Float32List(w * h);
    final double cx = (faceRect?.center.dx ?? 0.5) * w;
    final double cy = (faceRect?.center.dy ?? 0.43) * h;
    final double rx = math.max(1, (faceRect?.width ?? 0.56) * w / 2);
    final double ry = math.max(1, (faceRect?.height ?? 0.66) * h / 2);
    for (int y = 0; y < h; y += 1) {
      for (int x = 0; x < w; x += 1) {
        final img.Pixel pixel = image.getPixel(x, y);
        final double r = pixel.r.toDouble();
        final double g = pixel.g.toDouble();
        final double b = pixel.b.toDouble();
        final double cr = 128 + 0.5 * r - 0.4187 * g - 0.0813 * b;
        final double cb = 128 - 0.1687 * r - 0.3313 * g + 0.5 * b;
        final double yLuma = 0.299 * r + 0.587 * g + 0.114 * b;
        final double skin = _band(cr, 133, 173) * _band(cb, 77, 127);
        if (skin <= 0 || yLuma < 35) continue;
        final double dx = (x - cx) / rx;
        final double dy = (y - cy) / ry;
        final double distance = math.sqrt(dx * dx + dy * dy);
        final double ellipse = 1 - _smoothStep(0.82, 1.18, distance);
        mask[y * w + x] = (skin * ellipse).clamp(0.0, 1.0);
      }
    }
    // One soft pass so the mask edge lands between pixels instead of on them.
    return _softBlur(mask, w, h, math.max(4, w ~/ 48));
  }

  static double _band(double value, double low, double high) {
    return _smoothStep(low - 6, low + 6, value) *
        (1 - _smoothStep(high - 6, high + 6, value));
  }

  static double _smoothStep(double edge0, double edge1, double x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    final double t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    return t * t * (3 - 2 * t);
  }

  /// Guided filter (He et al.) with [guidance] as the edge signal. Linear time:
  /// only box blurs are used.
  static Float32List _guidedFilter(
    Float32List guidance,
    Float32List input,
    int width,
    int height,
    int radius,
    double eps,
  ) {
    final Float32List meanI = _boxBlur(guidance, width, height, radius);
    final Float32List meanP = _boxBlur(input, width, height, radius);
    final Float32List corrI = Float32List(input.length);
    final Float32List corrIp = Float32List(input.length);
    for (int i = 0; i < input.length; i += 1) {
      corrI[i] = guidance[i] * guidance[i];
      corrIp[i] = guidance[i] * input[i];
    }
    final Float32List meanII = _boxBlur(corrI, width, height, radius);
    final Float32List meanIp = _boxBlur(corrIp, width, height, radius);
    final Float32List a = Float32List(input.length);
    final Float32List b = Float32List(input.length);
    for (int i = 0; i < input.length; i += 1) {
      final double varI = meanII[i] - meanI[i] * meanI[i];
      final double covIp = meanIp[i] - meanI[i] * meanP[i];
      final double ai = covIp / (varI + eps);
      a[i] = ai;
      b[i] = meanP[i] - ai * meanI[i];
    }
    final Float32List meanA = _boxBlur(a, width, height, radius);
    final Float32List meanB = _boxBlur(b, width, height, radius);
    final Float32List output = Float32List(input.length);
    for (int i = 0; i < input.length; i += 1) {
      output[i] = meanA[i] * guidance[i] + meanB[i];
    }
    return output;
  }

  /// Three box-blur passes approximate a Gaussian.
  static Float32List _softBlur(
    Float32List source,
    int width,
    int height,
    int radius,
  ) {
    Float32List current = _boxBlur(source, width, height, radius);
    current = _boxBlur(current, width, height, radius);
    return _boxBlur(current, width, height, radius);
  }

  static Float32List _boxBlur(
    Float32List source,
    int width,
    int height,
    int radius,
  ) {
    final Float32List horizontal = Float32List(source.length);
    final Float32List output = Float32List(source.length);
    final int span = radius * 2 + 1;
    for (int y = 0; y < height; y += 1) {
      final int row = y * width;
      double sum = 0;
      for (int x = -radius; x <= radius; x += 1) {
        sum += source[row + x.clamp(0, width - 1)];
      }
      for (int x = 0; x < width; x += 1) {
        horizontal[row + x] = sum / span;
        final int remove = (x - radius).clamp(0, width - 1);
        final int add = (x + radius + 1).clamp(0, width - 1);
        sum += source[row + add] - source[row + remove];
      }
    }
    for (int x = 0; x < width; x += 1) {
      double sum = 0;
      for (int y = -radius; y <= radius; y += 1) {
        sum += horizontal[y.clamp(0, height - 1) * width + x];
      }
      for (int y = 0; y < height; y += 1) {
        output[y * width + x] = sum / span;
        final int remove = (y - radius).clamp(0, height - 1);
        final int add = (y + radius + 1).clamp(0, height - 1);
        sum += horizontal[add * width + x] - horizontal[remove * width + x];
      }
    }
    return output;
  }

  static double _bilinear(
    Float32List data,
    int width,
    int height,
    double x,
    double y,
  ) {
    final double cx = x.clamp(0.0, width - 1.0);
    final double cy = y.clamp(0.0, height - 1.0);
    final int x0 = cx.floor();
    final int y0 = cy.floor();
    final int x1 = math.min(x0 + 1, width - 1);
    final int y1 = math.min(y0 + 1, height - 1);
    final double fx = cx - x0;
    final double fy = cy - y0;
    final double top = data[y0 * width + x0] * (1 - fx) +
        data[y0 * width + x1] * fx;
    final double bottom = data[y1 * width + x0] * (1 - fx) +
        data[y1 * width + x1] * fx;
    return top * (1 - fy) + bottom * fy;
  }
}
