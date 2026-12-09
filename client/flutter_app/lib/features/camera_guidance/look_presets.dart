import "dart:math" as math;

import "film_lut.dart";
import "photo_auto_enhance.dart";

/// A film look the camera can bake into the live preview and into the saved
/// photo.
///
/// The look is expressed as [PhotoAdjustments] so the preview matrix and the
/// saved bytes are produced from exactly the same numbers: what the user sees
/// while framing is what lands in the gallery.
class FilmLook {
  const FilmLook({
    required this.id,
    required this.code,
    required this.name,
    required this.descriptor,
    this.basePreset = PhotoPreset.auto,
    this.exposureScale = 1,
    this.contrastScale = 1,
    this.saturationScale = 1,
    this.warmthShift = 0,
    this.toneCurve = 0,
    this.lutStrength = 0,
    this.grain = 0,
    this.halation = 0,
    this.vignette = 0,
  });

  /// Stable id persisted across sessions.
  final String id;

  /// Short film code printed on the card, e.g. `400H`.
  final String code;

  /// Display name, e.g. `富士 400H`.
  final String name;

  /// Second card line, e.g. `复古胶片`.
  final String descriptor;

  final PhotoPreset basePreset;
  final double exposureScale;
  final double contrastScale;
  final double saturationScale;
  final double warmthShift;

  /// Fixed filmic toe/shoulder baked into the stock's 3D LUT. Kept separate
  /// from the per-frame contrast so the two never double-apply.
  final double toneCurve;

  /// Channel crosstalk of the stock's LUT, 0..0.2.
  final double lutStrength;

  /// Film texture, all 0..1 and previewed on the viewfinder.
  final double grain;
  final double halation;
  final double vignette;

  bool get isOriginal => id == "original";

  PhotoAdjustments adjustmentsFor(PhotoAnalysis analysis) {
    if (isOriginal) {
      return const PhotoAdjustments(
        exposure: 1,
        contrast: 1,
        saturation: 1,
        warmth: 0,
      );
    }
    final PhotoAdjustments base =
        PhotoAutoEnhance.plan(analysis, preset: basePreset);
    return PhotoAdjustments(
      exposure: (base.exposure * exposureScale).clamp(0.80, 1.55),
      contrast: (base.contrast * contrastScale).clamp(0.88, 1.32),
      saturation: (base.saturation * saturationScale).clamp(0.0, 1.45),
      warmth: (base.warmth + warmthShift).clamp(-0.10, 0.10),
    );
  }
}

/// The film stock shelf. Names follow the film-roll convention instead of
/// adjectives ("清透/复古"), because a photographer picks a stock, not a mood.
abstract final class FilmLooks {
  static const FilmLook original = FilmLook(
    id: "original",
    code: "RAW",
    name: "原图",
    descriptor: "不做处理",
  );

  static const FilmLook natural = FilmLook(
    id: "natural",
    code: "NAT",
    name: "自然",
    descriptor: "轻校正",
    basePreset: PhotoPreset.natural,
  );

  static const FilmLook fuji400h = FilmLook(
    id: "fuji400h",
    code: "400H",
    name: "富士 400H",
    descriptor: "复古胶片",
    contrastScale: 0.96,
    saturationScale: 0.95,
    warmthShift: 0.035,
    toneCurve: 0.10,
    lutStrength: 0.06,
    grain: 0.35,
    halation: 0.18,
    vignette: 0.08,
  );

  static const FilmLook cc = FilmLook(
    id: "cc",
    code: "CC",
    name: "日常扫街",
    descriptor: "质感",
    contrastScale: 1.12,
    saturationScale: 1.06,
    warmthShift: -0.012,
    toneCurve: 0.06,
    lutStrength: 0.04,
    grain: 0.22,
    halation: 0.10,
    vignette: 0.06,
  );

  static const FilmLook cn = FilmLook(
    id: "cn",
    code: "CN",
    name: "电影质感",
    descriptor: "冷调",
    contrastScale: 1.06,
    saturationScale: 1.02,
    warmthShift: -0.032,
    toneCurve: 0.08,
    lutStrength: 0.05,
    grain: 0.18,
    halation: 0.12,
    vignette: 0.12,
  );

  static const FilmLook portra400 = FilmLook(
    id: "portra400",
    code: "P400",
    name: "Portra 400",
    descriptor: "肤色柔和",
    contrastScale: 0.94,
    saturationScale: 0.98,
    warmthShift: 0.025,
    toneCurve: 0.07,
    lutStrength: 0.04,
    grain: 0.16,
    halation: 0.10,
    vignette: 0.05,
  );

  static const FilmLook gold200 = FilmLook(
    id: "gold200",
    code: "G200",
    name: "Gold 200",
    descriptor: "暖金",
    contrastScale: 1.04,
    saturationScale: 1.12,
    warmthShift: 0.045,
    toneCurve: 0.08,
    lutStrength: 0.05,
    grain: 0.25,
    halation: 0.15,
    vignette: 0.08,
  );

  static const FilmLook mono = FilmLook(
    id: "mono",
    code: "BW",
    name: "黑白",
    descriptor: "高反差",
    basePreset: PhotoPreset.mono,
    contrastScale: 1.08,
    toneCurve: 0.12,
    lutStrength: 0.02,
    grain: 0.40,
    halation: 0.05,
    vignette: 0.10,
  );

  static const List<FilmLook> all = <FilmLook>[
    fuji400h,
    cc,
    cn,
    portra400,
    gold200,
    natural,
    mono,
    original,
  ];

  static FilmLook byId(String? id) {
    for (final FilmLook look in all) {
      if (look.id == id) return look;
    }
    return natural;
  }
}

/// The numbers frozen at the moment the shutter is pressed.
class LookSnapshot {
  const LookSnapshot({
    required this.look,
    required this.adjustments,
    required this.pivot,
    this.settings = FilmRenderSettings.none,
  });

  final FilmLook look;
  final PhotoAdjustments adjustments;

  /// Luma the contrast is expanded around; the frame's own mean in 0..1.
  final double pivot;

  /// Film texture (LUT/grain/halation/vignette) frozen at the shutter.
  final FilmRenderSettings settings;

  bool get isIdentity =>
      settings.isIdentity && (look.isOriginal || adjustments.isIdentity);

  /// The matrix the live preview uses: the stock's LUT approximation followed
  /// by the same per-frame adjustments the capture pipeline applies.
  List<double> get previewMatrix {
    if (settings.lutId == null) return matrix;
    return composeColorMatrices(
      matrix,
      FilmLut.forId(settings.lutId!).approximateMatrix(),
    );
  }

  /// 4x5 colour matrix for `ColorFilter.matrix`, in the 0..255 offset scale.
  ///
  /// Mirrors [PhotoAutoEnhance.apply] exactly:
  /// exposure -> luma-centred saturation -> contrast around [pivot] -> warmth.
  List<double> get matrix {
    final double e = adjustments.exposure;
    final double c = adjustments.contrast;
    final double s = adjustments.saturation;
    final double w = adjustments.warmth;
    const double lr = 0.299, lg = 0.587, lb = 0.114;
    final double k = 1 - s;

    // Each output channel keeps its own share of luma when desaturating:
    // the diagonal term uses that channel's weight, the off-diagonals the
    // other two. Using one row for all three was off by a couple of levels on
    // saturated colours.
    final double rr = c * e * (s + k * lr);
    final double rg = c * e * k * lg;
    final double rb = c * e * k * lb;
    final double gr = c * e * k * lr;
    final double gg = c * e * (s + k * lg);
    final double gb = c * e * k * lb;
    final double br = c * e * k * lr;
    final double bg = c * e * k * lg;
    final double bb = c * e * (s + k * lb);
    final double base = (1 - c) * pivot * 255.0;

    return <double>[
      rr, rg, rb, 0, base + w * 255.0,
      gr, gg, gb, 0, base,
      br, bg, bb, 0, base - 0.6 * w * 255.0,
      0, 0, 0, 1, 0,
    ];
  }
}

/// One recommended look plus the sentence shown in the viewfinder bubble.
class LookRecommendation {
  const LookRecommendation({required this.look, required this.reason});

  final FilmLook look;
  final String reason;
}

/// Scene-aware film pick. Deliberately a small rule table: a photographer's
/// first pick per scene is predictable, and a wrong suggestion costs more than
/// no suggestion.
abstract final class FilmRecommender {
  static LookRecommendation recommend({
    required String sceneLabel,
    required double brightness,
    required bool backlit,
  }) {
    if (backlit) {
      return LookRecommendation(
        look: FilmLooks.portra400,
        reason: "$sceneLabel，逆光偏冷，推荐 Portra 400，肤色能拉回来",
      );
    }
    if (brightness < 0.3) {
      return LookRecommendation(
        look: FilmLooks.fuji400h,
        reason: "$sceneLabel，光线偏暗，推荐 富士 400H，暗部更干净",
      );
    }
    switch (sceneLabel) {
      case "人像":
      case "动物":
        return LookRecommendation(
          look: FilmLooks.fuji400h,
          reason: "$sceneLabel，推荐使用 富士滤镜 400H，复古胶片凸显质感",
        );
      case "美食":
        return LookRecommendation(
          look: FilmLooks.gold200,
          reason: "美食，推荐 Gold 200，暖调让食物更有食欲",
        );
      case "风景":
        return LookRecommendation(
          look: FilmLooks.cc,
          reason: "风景，推荐 CC 日常扫街，通透又有层次",
        );
      case "建筑":
        return LookRecommendation(
          look: FilmLooks.cn,
          reason: "建筑，推荐 CN 电影质感，冷调更利落",
        );
      case "花草":
        return LookRecommendation(
          look: FilmLooks.gold200,
          reason: "花草，推荐 Gold 200，绿意更暖",
        );
      default:
        return LookRecommendation(
          look: FilmLooks.natural,
          reason: "推荐 自然，先保住颜色，再谈风格",
        );
    }
  }

  /// Brightness is enough to seed a preview; contrast and saturation ride on
  /// the frame stats when the vision pipeline exposes them.
  static PhotoAnalysis analysisFor({
    required double brightness,
    double contrast = 0.20,
    double saturation = 0.30,
    double warmth = 0,
  }) {
    return PhotoAnalysis(
      brightness: brightness.clamp(0.02, 0.98).toDouble(),
      contrast: contrast.clamp(0.02, 0.6).toDouble(),
      saturation: saturation.clamp(0.05, 0.9).toDouble(),
      warmth: warmth.clamp(-0.3, 0.3).toDouble(),
      clippedHighlights: 0,
    );
  }

  /// Zoom step helper shared by the frame convergence loop.
  static double convergeStep(double current, double desired, double maxStep) {
    final double delta = (desired - current).clamp(-maxStep, maxStep);
    return (current + delta).clamp(0.5, 6.0);
  }

  static double fillRatio(double subjectHeight) =>
      subjectHeight.isFinite ? math.max(subjectHeight, 0.01) : 0.01;
}
