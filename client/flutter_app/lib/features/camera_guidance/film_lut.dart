import "dart:math" as math;
import "dart:typed_data";

import "package:image/image.dart" as img;

import "look_presets.dart";
import "photo_auto_enhance.dart";

/// Everything a film stock adds beyond exposure/contrast: a 3D colour
/// transform, grain, halation and vignette.
///
/// The settings are frozen together with the shutter so the preview and the
/// saved file are driven by the same numbers.
class FilmRenderSettings {
  const FilmRenderSettings({
    this.lutId,
    this.grain = 0,
    this.halation = 0,
    this.vignette = 0,
  });

  static const FilmRenderSettings none = FilmRenderSettings();

  /// Stock whose 3D LUT is applied. Null means no colour transform.
  final String? lutId;

  /// Grain strength 0..1 (scaled internally to a subtle amplitude).
  final double grain;

  /// Highlight bloom strength 0..1 (scaled to at most 18%).
  final double halation;

  /// Corner darkening 0..1 (scaled to at most 12%).
  final double vignette;

  bool get isIdentity =>
      lutId == null &&
      grain.abs() < 0.001 &&
      halation.abs() < 0.001 &&
      vignette.abs() < 0.001;

  /// The texture a stock ships with. Kept separate from [FilmLook]'s colour
  /// parameters so the LUT and the per-frame adjustments never double-apply.
  factory FilmRenderSettings.fromLook(FilmLook look) {
    if (look.isOriginal) return none;
    return FilmRenderSettings(
      lutId: look.id == "natural" ? null : look.id,
      grain: look.grain,
      halation: look.halation,
      vignette: look.vignette,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        if (lutId != null) "lutId": lutId,
        "grain": grain,
        "halation": halation,
        "vignette": vignette,
      };

  factory FilmRenderSettings.fromJson(Map<String, dynamic> json) {
    return FilmRenderSettings(
      lutId: json["lutId"] as String?,
      grain: (json["grain"] as num?)?.toDouble() ?? 0,
      halation: (json["halation"] as num?)?.toDouble() ?? 0,
      vignette: (json["vignette"] as num?)?.toDouble() ?? 0,
    );
  }
}

/// A 33³ RGB LUT with trilinear sampling.
///
/// LUTs are generated from the stock's fixed tone response instead of shipped
/// as assets: a 33³ table is 107,811 bytes before headers, which is already
/// larger than the 64KB budget, and generating it deterministically is both
/// smaller and impossible to corrupt. The table lives in a [Float32List]
/// (~430KB while loaded) and is cached per stock.
class FilmLut {
  FilmLut._(this.id, this.data);

  static const int size = 33;

  static final Map<String, FilmLut> _cache = <String, FilmLut>{};
  static final Map<String, List<double>> _matrixCache = <String, List<double>>{};

  final String id;
  final Float32List data;

  static FilmLut forId(String id) {
    return _cache.putIfAbsent(
      id,
      () => FilmLut._(id, _build(FilmLooks.byId(id))),
    );
  }

  static FilmLut forLook(FilmLook look) => forId(look.id);

  static bool _isMono(FilmLook look) => look.basePreset == PhotoPreset.mono;

  /// The stock's fixed response: a mild filmic toe/shoulder plus a little
  /// channel crosstalk. Deliberately independent from exposure/contrast, which
  /// stay in [PhotoAdjustments].
  static void _map(
    double r,
    double g,
    double b,
    FilmLook look,
    Float32List out,
    int offset,
  ) {
    double tone(double value) {
      final double v = value.clamp(0.0, 1.0);
      final double s = v * v * (3 - 2 * v);
      return v + (s - v) * look.toneCurve;
    }

    double nr = tone(r);
    double ng = tone(g);
    double nb = tone(b);
    final double k = look.lutStrength.clamp(0.0, 0.2);
    if (k > 0 && !_isMono(look)) {
      final double cr = nr;
      final double cg = ng;
      final double cb = nb;
      nr = cr * (1 - k) + cg * (k * 0.30) + cb * (k * 0.70);
      ng = cg * (1 - k) + cr * (k * 0.50) + cb * (k * 0.50);
      nb = cb * (1 - k) + cr * (k * 0.70) + cg * (k * 0.30);
    }
    out[offset] = nr.clamp(0.0, 1.0);
    out[offset + 1] = ng.clamp(0.0, 1.0);
    out[offset + 2] = nb.clamp(0.0, 1.0);
  }

  static Float32List _build(FilmLook look) {
    final Float32List table = Float32List(size * size * size * 3);
    int index = 0;
    for (int ri = 0; ri < size; ri += 1) {
      final double r = ri / (size - 1);
      for (int gi = 0; gi < size; gi += 1) {
        final double g = gi / (size - 1);
        for (int bi = 0; bi < size; bi += 1) {
          final double b = bi / (size - 1);
          _map(r, g, b, look, table, index);
          index += 3;
        }
      }
    }
    return table;
  }

  double _at(int ri, int gi, int bi, int channel) =>
      data[((ri * size + gi) * size + bi) * 3 + channel];

  /// Trilinear sample. Input and output are normalized 0..1.
  List<double> sample(double r, double g, double b) {
    final double fr = r.clamp(0.0, 1.0) * (size - 1);
    final double fg = g.clamp(0.0, 1.0) * (size - 1);
    final double fb = b.clamp(0.0, 1.0) * (size - 1);
    final int r0 = fr.floor();
    final int g0 = fg.floor();
    final int b0 = fb.floor();
    final int r1 = math.min(r0 + 1, size - 1);
    final int g1 = math.min(g0 + 1, size - 1);
    final int b1 = math.min(b0 + 1, size - 1);
    final double dr = fr - r0;
    final double dg = fg - g0;
    final double db = fb - b0;
    final List<double> out = <double>[0, 0, 0];
    for (int c = 0; c < 3; c += 1) {
      final double c00 = _at(r0, g0, b0, c) * (1 - db) + _at(r0, g0, b1, c) * db;
      final double c01 = _at(r0, g1, b0, c) * (1 - db) + _at(r0, g1, b1, c) * db;
      final double c10 = _at(r1, g0, b0, c) * (1 - db) + _at(r1, g0, b1, c) * db;
      final double c11 = _at(r1, g1, b0, c) * (1 - db) + _at(r1, g1, b1, c) * db;
      final double c0 = c00 * (1 - dg) + c01 * dg;
      final double c1 = c10 * (1 - dg) + c11 * dg;
      out[c] = c0 * (1 - dr) + c1 * dr;
    }
    return out;
  }

  /// Least-squares 4×5 matrix approximation of this LUT, in the 0..255 offset
  /// scale `ColorFilter.matrix` expects. Used by the live preview so the
  /// viewfinder and the saved file share one colour transform.
  List<double> approximateMatrix() {
    return _matrixCache.putIfAbsent(id, () => _fitMatrix(this));
  }

  static List<double> _fitMatrix(FilmLut lut) {
    final List<List<double>> ata =
        List<List<double>>.generate(4, (_) => List<double>.filled(4, 0));
    final List<List<double>> atb =
        List<List<double>>.generate(3, (_) => List<double>.filled(4, 0));
    const List<double> samples = <double>[0, 0.25, 0.5, 0.75, 1];
    for (final double r in samples) {
      for (final double g in samples) {
        for (final double b in samples) {
          final List<double> x = <double>[r, g, b, 1];
          final List<double> y = lut.sample(r, g, b);
          for (int i = 0; i < 4; i += 1) {
            for (int j = 0; j < 4; j += 1) {
              ata[i][j] += x[i] * x[j];
            }
            for (int c = 0; c < 3; c += 1) {
              atb[c][i] += x[i] * y[c];
            }
          }
        }
      }
    }
    final List<double> matrix = List<double>.filled(20, 0);
    for (int c = 0; c < 3; c += 1) {
      final List<double> solution = _solve(
        ata.map((List<double> row) => List<double>.of(row)).toList(),
        List<double>.of(atb[c]),
      );
      matrix[c * 5] = solution[0];
      matrix[c * 5 + 1] = solution[1];
      matrix[c * 5 + 2] = solution[2];
      matrix[c * 5 + 3] = 0;
      matrix[c * 5 + 4] = solution[3] * 255.0;
    }
    matrix[15] = 0;
    matrix[16] = 0;
    matrix[17] = 0;
    matrix[18] = 1;
    matrix[19] = 0;
    return matrix;
  }

  static List<double> _solve(List<List<double>> a, List<double> b) {
    const int n = 4;
    for (int column = 0; column < n; column += 1) {
      int pivot = column;
      for (int row = column + 1; row < n; row += 1) {
        if (a[row][column].abs() > a[pivot][column].abs()) pivot = row;
      }
      if (a[pivot][column].abs() < 1e-12) continue;
      if (pivot != column) {
        final List<double> swapRow = a[pivot];
        a[pivot] = a[column];
        a[column] = swapRow;
        final double swapValue = b[pivot];
        b[pivot] = b[column];
        b[column] = swapValue;
      }
      final double divisor = a[column][column];
      for (int j = column; j < n; j += 1) {
        a[column][j] /= divisor;
      }
      b[column] /= divisor;
      for (int row = 0; row < n; row += 1) {
        if (row == column) continue;
        final double factor = a[row][column];
        if (factor.abs() < 1e-12) continue;
        for (int j = column; j < n; j += 1) {
          a[row][j] -= factor * a[column][j];
        }
        b[row] -= factor * b[column];
      }
    }
    return b;
  }
}

/// Compose two 4×5 colour matrices: [outer] is applied after [inner].
List<double> composeColorMatrices(List<double> outer, List<double> inner) {
  final List<double> result = List<double>.filled(20, 0);
  for (int row = 0; row < 3; row += 1) {
    for (int column = 0; column < 4; column += 1) {
      double value = 0;
      for (int k = 0; k < 4; k += 1) {
        value += outer[row * 5 + k] * inner[k * 5 + column];
      }
      result[row * 5 + column] = value;
    }
    // Offsets are in 0..255 for both matrices, so they simply add.
    result[row * 5 + 4] =
        outer[row * 5 + 4] + inner[row * 5 + 4];
  }
  result[18] = 1;
  return result;
}

/// Applies the full film pipeline to decoded pixels.
///
/// Decode → LUT → (the caller's exposure/contrast) → grain → halation →
/// vignette → encode. The order is the pipeline contract; do not reorder it.
abstract final class FilmRenderer {
  static img.Image render(
    img.Image source,
    FilmRenderSettings settings, {
    int seed = 7,
  }) {
    if (settings.isIdentity) return source;
    final FilmLut? lut =
        settings.lutId == null ? null : FilmLut.forId(settings.lutId!);
    final int width = source.width;
    final int height = source.height;
    for (final img.Pixel pixel in source) {
      double r = pixel.r / 255.0;
      double g = pixel.g / 255.0;
      double b = pixel.b / 255.0;
      if (lut != null) {
        final List<double> mapped = lut.sample(r, g, b);
        r = mapped[0];
        g = mapped[1];
        b = mapped[2];
      }
      if (settings.grain > 0) {
        final double luma = 0.299 * r + 0.587 * g + 0.114 * b;
        // Grain lives in the midtones; clipped areas stay clean.
        final double weight = 0.35 + 0.65 * (1 - (luma * 2 - 1).abs());
        final double noise =
            _noise(pixel.x, pixel.y, seed) * settings.grain * 0.055 * weight;
        final double chroma =
            _noise(pixel.x, pixel.y, seed + 17) * settings.grain * 0.012;
        r += noise + chroma;
        g += noise;
        b += noise - chroma;
      }
      if (settings.vignette > 0) {
        final double dx = width <= 1 ? 0 : pixel.x / (width - 1) * 2 - 1;
        final double dy = height <= 1 ? 0 : pixel.y / (height - 1) * 2 - 1;
        final double distance = math.sqrt(dx * dx + dy * dy);
        final double falloff = (distance / math.sqrt2).clamp(0.0, 1.0);
        final double factor = 1 - settings.vignette * 0.12 * falloff * falloff;
        r *= factor;
        g *= factor;
        b *= factor;
      }
      pixel
        ..r = (r * 255).round().clamp(0, 255)
        ..g = (g * 255).round().clamp(0, 255)
        ..b = (b * 255).round().clamp(0, 255);
    }
    if (settings.halation > 0) {
      _halation(source, settings.halation);
    }
    return source;
  }

  /// Bloom around highlights: threshold 0.85, blur, then screen-blend a warm
  /// halo. Done at quarter resolution because a halo is low frequency by
  /// definition; that keeps a 12MP photo affordable.
  static void _halation(img.Image image, double strength) {
    final int width = image.width;
    final int height = image.height;
    final int sw = math.max(1, width ~/ 4);
    final int sh = math.max(1, height ~/ 4);
    Float32List mask = Float32List(sw * sh);
    for (int y = 0; y < sh; y += 1) {
      final int sy = (y * height ~/ sh).clamp(0, height - 1);
      for (int x = 0; x < sw; x += 1) {
        final int sx = (x * width ~/ sw).clamp(0, width - 1);
        final img.Pixel pixel = image.getPixel(sx, sy);
        final double luma = (0.299 * pixel.r + 0.587 * pixel.g + 0.114 * pixel.b) /
            255.0;
        mask[y * sw + x] = luma > 0.85 ? (luma - 0.85) / 0.15 : 0;
      }
    }
    mask = _blur(mask, sw, sh, 3);
    mask = _blur(mask, sw, sh, 3);
    final double gain = strength.clamp(0.0, 1.0) * 0.18;
    for (int y = 0; y < height; y += 1) {
      final int my = (y * sh ~/ height).clamp(0, sh - 1);
      for (int x = 0; x < width; x += 1) {
        final int mx = (x * sw ~/ width).clamp(0, sw - 1);
        final double halo = mask[my * sw + mx] * gain;
        if (halo <= 0.001) continue;
        final img.Pixel pixel = image.getPixel(x, y);
        final double r = pixel.r / 255.0;
        final double g = pixel.g / 255.0;
        final double b = pixel.b / 255.0;
        final double nr = 1 - (1 - r) * (1 - halo);
        final double ng = 1 - (1 - g) * (1 - halo * 0.55);
        final double nb = 1 - (1 - b) * (1 - halo * 0.35);
        pixel
          ..r = (nr * 255).round().clamp(0, 255)
          ..g = (ng * 255).round().clamp(0, 255)
          ..b = (nb * 255).round().clamp(0, 255);
      }
    }
  }

  /// Separable box blur, repeated twice to approximate a Gaussian.
  static Float32List _blur(Float32List source, int width, int height, int radius) {
    final Float32List horizontal = Float32List(source.length);
    final Float32List output = Float32List(source.length);
    for (int y = 0; y < height; y += 1) {
      for (int x = 0; x < width; x += 1) {
        double sum = 0;
        int count = 0;
        for (int k = -radius; k <= radius; k += 1) {
          final int sx = x + k;
          if (sx < 0 || sx >= width) continue;
          sum += source[y * width + sx];
          count += 1;
        }
        horizontal[y * width + x] = count == 0 ? 0 : sum / count;
      }
    }
    for (int y = 0; y < height; y += 1) {
      for (int x = 0; x < width; x += 1) {
        double sum = 0;
        int count = 0;
        for (int k = -radius; k <= radius; k += 1) {
          final int sy = y + k;
          if (sy < 0 || sy >= height) continue;
          sum += horizontal[sy * width + x];
          count += 1;
        }
        output[y * width + x] = count == 0 ? 0 : sum / count;
      }
    }
    return output;
  }

  /// Deterministic per-pixel noise in -1..1. A fixed hash keeps grain stable
  /// across the preview refresh instead of shimmering.
  static double _noise(int x, int y, int seed) {
    int hash = (x * 73856093) ^ (y * 19349663) ^ (seed * 83492791);
    hash = (hash << 13) ^ hash;
    final int value = (hash * (hash * hash * 15731 + 789221) + 1376312589) &
        0x7fffffff;
    return value / 0x3fffffff - 1;
  }
}
