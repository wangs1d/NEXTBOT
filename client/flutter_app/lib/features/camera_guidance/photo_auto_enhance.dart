import "dart:math" as math;

import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;

import "film_lut.dart";
import "portrait_retouch.dart";

/// Measured properties of a decoded frame. All values are normalized to 0..1
/// so thresholds stay readable and platform independent.
class PhotoAnalysis {
  const PhotoAnalysis({
    required this.brightness,
    required this.contrast,
    required this.saturation,
    required this.warmth,
    required this.clippedHighlights,
  });

  /// Mean luma.
  final double brightness;

  /// Luma standard deviation. Low values mean a flat, hazy frame.
  final double contrast;

  /// Mean chroma relative to the brightest channel.
  final double saturation;

  /// Red minus blue cast. Positive means warm, negative means blue.
  final double warmth;

  /// Share of pixels at or above 250 luma.
  final double clippedHighlights;
}

/// The colour transform applied before saving.
class PhotoAdjustments {
  const PhotoAdjustments({
    required this.exposure,
    required this.contrast,
    required this.saturation,
    required this.warmth,
  });

  /// Multiplicative gain on every channel (1 = unchanged).
  final double exposure;

  /// Contrast around mid grey (1 = unchanged).
  final double contrast;

  /// Chroma gain around luma (1 = unchanged, 0 = mono).
  final double saturation;

  /// Warm/cool shift added after contrast, roughly -0.1..0.1.
  final double warmth;

  bool get isIdentity =>
      (exposure - 1).abs() < 0.005 &&
      (contrast - 1).abs() < 0.005 &&
      (saturation - 1).abs() < 0.005 &&
      warmth.abs() < 0.002;

  /// Short, user-facing description of what was changed.
  String get summary {
    final List<String> parts = <String>[];
    if (exposure > 1.06) parts.add("提亮");
    if (exposure < 0.94) parts.add("压暗");
    if (contrast > 1.04) parts.add("加对比");
    if (saturation > 1.04) parts.add("加饱和");
    if (warmth > 0.015) parts.add("暖调");
    if (warmth < -0.015) parts.add("冷调");
    if (parts.isEmpty) return "已按原样保存";
    return parts.join(" · ");
  }
}

enum PhotoPreset {
  auto,
  natural,
  bright,
  warm,
  mono,
}

extension PhotoPresetLabel on PhotoPreset {
  String get label => switch (this) {
        PhotoPreset.auto => "自动",
        PhotoPreset.natural => "自然",
        PhotoPreset.bright => "清透",
        PhotoPreset.warm => "暖调",
        PhotoPreset.mono => "黑白",
      };
}

/// On-device auto grading for captured frames.
///
/// The goal is a photo that looks right in the gallery without the user
/// touching a slider: fix exposure first, then flat contrast, then a colour
/// cast, and only add saturation when the frame is genuinely dull. Presets
/// stay available so a deliberate look can be requested later.
abstract final class PhotoAutoEnhance {
  static const double _targetLuma = 0.47;
  static const double _flatContrast = 0.17;
  static const double _dullSaturation = 0.22;

  static PhotoAnalysis analyze(img.Image image, {int stride = 3}) {
    final int step = stride < 1 ? 1 : stride;
    final int stepX = image.width > 480 ? step : 1;
    final int stepY = image.height > 480 ? step : 1;
    double sum = 0;
    double sumSq = 0;
    double sumSat = 0;
    double sumWarmth = 0;
    int clippedHigh = 0;
    int count = 0;
    for (int y = 0; y < image.height; y += stepY) {
      for (int x = 0; x < image.width; x += stepX) {
        final img.Pixel pixel = image.getPixel(x, y);
        final double r = pixel.r.toDouble();
        final double g = pixel.g.toDouble();
        final double b = pixel.b.toDouble();
        final double luma = 0.299 * r + 0.587 * g + 0.114 * b;
        sum += luma;
        sumSq += luma * luma;
        final double maxChannel = r > g ? (r > b ? r : b) : (g > b ? g : b);
        final double minChannel = r < g ? (r < b ? r : b) : (g < b ? g : b);
        if (maxChannel > 1) sumSat += (maxChannel - minChannel) / maxChannel;
        sumWarmth += (r - b) / 255;
        if (luma >= 250) clippedHigh += 1;
        count += 1;
      }
    }
    if (count == 0) {
      return const PhotoAnalysis(
        brightness: 0.47,
        contrast: 0.2,
        saturation: 0.3,
        warmth: 0,
        clippedHighlights: 0,
      );
    }
    final double mean = sum / count;
    final double variance = (sumSq / count) - mean * mean;
    return PhotoAnalysis(
      brightness: (mean / 255).clamp(0.0, 1.0).toDouble(),
      contrast: (variance <= 0 ? 0 : math.sqrt(variance) / 255)
          .clamp(0.0, 1.0)
          .toDouble(),
      saturation: (sumSat / count).clamp(0.0, 1.0).toDouble(),
      warmth: (sumWarmth / count).clamp(-1.0, 1.0).toDouble(),
      clippedHighlights: clippedHigh / count,
    );
  }

  static PhotoAdjustments plan(
    PhotoAnalysis analysis, {
    PhotoPreset preset = PhotoPreset.auto,
  }) {
    switch (preset) {
      case PhotoPreset.natural:
        return PhotoAdjustments(
          exposure: _exposureFor(analysis, strength: 0.45),
          contrast:
              1 + (1 - analysis.contrast / _flatContrast).clamp(0.0, 0.08),
          saturation:
              1 + (1 - analysis.saturation / _dullSaturation).clamp(0.0, 0.06),
          warmth: 0,
        );
      case PhotoPreset.bright:
        return PhotoAdjustments(
          exposure:
              (_exposureFor(analysis, strength: 1) * 1.04).clamp(0.9, 1.3),
          contrast: 1 + (_flatContrast - analysis.contrast).clamp(0.0, 0.10),
          saturation: 1.06,
          warmth: 0.01,
        );
      case PhotoPreset.warm:
        return PhotoAdjustments(
          exposure: _exposureFor(analysis, strength: 0.7),
          contrast: 1 + (_flatContrast - analysis.contrast).clamp(0.0, 0.06),
          saturation: 1.05,
          warmth: 0.05,
        );
      case PhotoPreset.mono:
        return PhotoAdjustments(
          exposure: _exposureFor(analysis, strength: 0.8),
          contrast: 1 + (_flatContrast - analysis.contrast).clamp(0.0, 0.14),
          saturation: 0,
          warmth: 0,
        );
      case PhotoPreset.auto:
        return PhotoAdjustments(
          exposure: _exposureFor(analysis, strength: 1),
          contrast: 1 + (_flatContrast - analysis.contrast).clamp(0.0, 0.12),
          saturation:
              1 + (1 - analysis.saturation / _dullSaturation).clamp(0.0, 0.14),
          // Only neutralise a clear cast; half of it, so skin keeps its warmth.
          warmth: (-analysis.warmth * 0.5).clamp(-0.05, 0.05),
        );
    }
  }

  /// Pulls exposure toward the target, but never so far that clipped
  /// highlights get worse or a correct frame is dragged around.
  static double _exposureFor(PhotoAnalysis analysis,
      {required double strength}) {
    final double target = _targetLuma;
    final double current = analysis.brightness.clamp(0.02, 0.98);
    double gain = target / current;
    if (analysis.clippedHighlights > 0.04 && gain > 1) {
      gain = 1 + (gain - 1) * 0.25;
    }
    gain = 1 + (gain - 1) * strength.clamp(0.0, 1.0);
    final bool veryDark = analysis.brightness < 0.22;
    return gain.clamp(veryDark ? 0.9 : 0.95, veryDark ? 1.55 : 1.28).toDouble();
  }

  /// [pivot] is the normalized luma that contrast expands around. Grading
  /// passes the frame's own mean: pivoting at mid grey would darken a dark
  /// frame further, which is the opposite of what the user asked for.
  static img.Image apply(
    img.Image source,
    PhotoAdjustments adjustments, {
    double pivot = 0.5,
  }) {
    if (adjustments.isIdentity) return source;
    final double saturation = adjustments.saturation;
    final double contrast = adjustments.contrast;
    final double warmth = adjustments.warmth * 255;
    final double pivotLuma = (pivot * 255).clamp(0.0, 255.0);
    for (final img.Pixel pixel in source) {
      double r = pixel.r.toDouble() * adjustments.exposure;
      double g = pixel.g.toDouble() * adjustments.exposure;
      double b = pixel.b.toDouble() * adjustments.exposure;
      final double luma = 0.299 * r + 0.587 * g + 0.114 * b;
      r = luma + (r - luma) * saturation;
      g = luma + (g - luma) * saturation;
      b = luma + (b - luma) * saturation;
      r = (r - pivotLuma) * contrast + pivotLuma + warmth;
      g = (g - pivotLuma) * contrast + pivotLuma;
      b = (b - pivotLuma) * contrast + pivotLuma - warmth * 0.6;
      pixel
        ..r = r.clamp(0, 255)
        ..g = g.clamp(0, 255)
        ..b = b.clamp(0, 255);
    }
    return source;
  }

  /// Rotates the frame back to level and keeps the original aspect ratio by
  /// cropping the corners the rotation exposes. Small angles only: the crop
  /// cost grows quickly, so anything above [maxStraighten] is left alone and
  /// the level guide is expected to have prevented it.
  static img.Image straighten(img.Image source, double radians) {
    // A frame tilted beyond the limit was aimed that way on purpose, or the
    // correction would eat too much of the picture. Leave it alone.
    if (radians.abs() > maxStraighten) return source;
    final double angle = radians;
    if (angle.abs() < 0.008) return source;
    // Positive radians mean the frame is tilted clockwise on screen, so the
    // correction rotates the image counter-clockwise.
    final img.Image rotated = img.copyRotate(
      source,
      angle: -angle * 180 / math.pi,
      interpolation: img.Interpolation.linear,
    );
    final double c = math.cos(angle).abs();
    final double s = math.sin(angle).abs();
    final double w = source.width.toDouble();
    final double h = source.height.toDouble();
    final double fitW = w * c - h * s;
    final double fitH = h * c - w * s;
    final double scale = math.min(fitW / w, fitH / h);
    if (scale <= 0.85) return source;
    final int cropW = (w * scale).round();
    final int cropH = (h * scale).round();
    if (cropW <= 0 || cropH <= 0) return source;
    return img.copyCrop(
      rotated,
      x: (rotated.width - cropW) ~/ 2,
      y: (rotated.height - cropH) ~/ 2,
      width: cropW,
      height: cropH,
    );
  }

  /// Largest tilt the grader will correct. Beyond this the crop becomes
  /// visible and the user clearly aimed for a tilted frame.
  static const double maxStraighten = 3 * math.pi / 180;

  /// Decode → analyse → grade → re-encode. Returns null when the bytes are
  /// not a decodable image, so the caller can keep the untouched original.
  static GradedPhoto? gradeSync(
    Uint8List bytes, {
    PhotoPreset preset = PhotoPreset.auto,
    double straightenRadians = 0,
    int jpegQuality = 92,
  }) {
    final img.Image? decoded = img.decodeImage(bytes);
    if (decoded == null) return null;
    final PhotoAnalysis analysis = analyze(decoded);
    final PhotoAdjustments adjustments = plan(analysis, preset: preset);
    final img.Image graded = apply(
      decoded,
      adjustments,
      pivot: analysis.brightness,
    );
    final img.Image upright = straighten(graded, straightenRadians);
    final Uint8List encoded = img.encodeJpg(upright, quality: jpegQuality);
    return GradedPhoto(
      bytes: encoded,
      analysis: analysis,
      adjustments: adjustments,
      width: upright.width,
      height: upright.height,
      straightenedRadians:
          upright.width == graded.width ? 0 : straightenRadians,
    );
  }
}

class GradedPhoto {
  const GradedPhoto({
    required this.bytes,
    required this.analysis,
    required this.adjustments,
    required this.width,
    required this.height,
    this.straightenedRadians = 0,
  });

  final Uint8List bytes;
  final PhotoAnalysis analysis;
  final PhotoAdjustments adjustments;
  final int width;
  final int height;
  final double straightenedRadians;

  String get summary {
    final String graded = adjustments.summary;
    if (straightenedRadians == 0) return graded;
    return graded == "已按原样保存" ? "已校正水平" : "$graded · 校正水平";
  }
}

class _GradeRequest {
  const _GradeRequest(this.bytes, this.preset, this.straighten);

  final Uint8List bytes;
  final PhotoPreset preset;
  final double straighten;
}

GradedPhoto? _gradeTask(_GradeRequest request) => PhotoAutoEnhance.gradeSync(
      request.bytes,
      preset: request.preset,
      straightenRadians: request.straighten,
    );

/// Runs the grading off the UI thread. Falls back to the original bytes when
/// decoding fails, so a capture is never lost to the filter.
Future<GradedPhoto?> gradePhotoBytes(
  Uint8List bytes, {
  PhotoPreset preset = PhotoPreset.auto,
  double straightenRadians = 0,
}) {
  if (bytes.isEmpty) return Future<GradedPhoto?>.value();
  return compute(_gradeTask, _GradeRequest(bytes, preset, straightenRadians));
}

class _LookGradeRequest {
  const _LookGradeRequest(this.bytes, this.adjustments, this.pivot,
      this.straighten, this.quality, this.film, this.retouch);

  final Uint8List bytes;
  final PhotoAdjustments adjustments;
  final double pivot;
  final double straighten;
  final int quality;
  final FilmRenderSettings? film;
  final bool retouch;
}

GradedPhoto? _gradeLookTask(_LookGradeRequest request) {
  final img.Image? decoded = img.decodeImage(request.bytes);
  if (decoded == null) return null;
  final FilmRenderSettings? film = request.film;
  final img.Image withFilm = film == null || film.isIdentity
      ? decoded
      : FilmRenderer.render(decoded, film);
  img.Image finished =
      PhotoAutoEnhance.apply(withFilm, request.adjustments, pivot: request.pivot);
  if (request.retouch) {
    // Optional local retouch. A null result means "keep what we have"; the
    // shot is never lost because the retouch could not run.
    final img.Image? retouched = PortraitRetouch.apply(finished);
    if (retouched != null) finished = retouched;
  }
  final img.Image graded = finished;
  final img.Image upright =
      PhotoAutoEnhance.straighten(graded, request.straighten);
  final Uint8List encoded = img.encodeJpg(upright, quality: request.quality);
  return GradedPhoto(
    bytes: encoded,
    analysis: PhotoAnalysis(
      brightness: request.pivot,
      contrast: 0.2,
      saturation: 0.3,
      warmth: 0,
      clippedHighlights: 0,
    ),
    adjustments: request.adjustments,
    width: upright.width,
    height: upright.height,
    straightenedRadians:
        upright.width == graded.width ? 0 : request.straighten,
  );
}

/// Applies the exact adjustments frozen at the shutter. This is the only path
/// used by the capture pipeline: analysing the photo again would produce a
/// different look from the one the user saw while framing.
Future<GradedPhoto?> gradePhotoWithLook(
  Uint8List bytes, {
  required PhotoAdjustments adjustments,
  required double pivot,
  double straightenRadians = 0,
  int jpegQuality = 90,
  FilmRenderSettings? film,
  bool retouch = false,
}) {
  if (bytes.isEmpty) return Future<GradedPhoto?>.value();
  return compute(
    _gradeLookTask,
    _LookGradeRequest(bytes, adjustments, pivot, straightenRadians, jpegQuality,
        film, retouch),
  );
}
