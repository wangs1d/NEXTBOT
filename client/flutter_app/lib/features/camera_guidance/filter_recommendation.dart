import "auto_composition.dart";
import "photo_auto_enhance.dart";

/// One suggested look, with the reason it fits the frame.
class FilterRecommendation {
  const FilterRecommendation({required this.preset, required this.reason});

  final PhotoPreset preset;
  final String reason;
}

/// Suggests at most three looks for the current frame.
///
/// The user keeps the last look they chose on purpose ([PhotoPresetStore]);
/// these are only offered when nothing is deliberately set, and they appear
/// as live previews that disappear if ignored.
abstract final class FilterRecommender {
  static const int maxRecommendations = 3;

  static List<FilterRecommendation> recommend(
    PhotoScene scene, {
    double brightness = 0.5,
    bool backlit = false,
  }) {
    final bool dark = brightness < 0.3;
    final List<FilterRecommendation> picks = <FilterRecommendation>[];
    void add(PhotoPreset preset, String reason) {
      if (picks.length >= maxRecommendations) return;
      if (picks.any((FilterRecommendation p) => p.preset == preset)) return;
      picks.add(FilterRecommendation(preset: preset, reason: reason));
    }

    if (backlit) {
      add(PhotoPreset.warm, "逆光偏冷，暖调能把肤色拉回来");
      add(PhotoPreset.bright, "提亮暗部，脸不至于发黑");
      add(PhotoPreset.natural, "想要原味就选它");
    } else if (dark) {
      add(PhotoPreset.warm, "暗光下暖调更干净");
      add(PhotoPreset.bright, "整体提亮，噪点不显");
      add(PhotoPreset.natural, "保留现场氛围");
    } else {
      switch (scene) {
        case PhotoScene.portrait:
          add(PhotoPreset.natural, "人像首选，肤色最稳");
          add(PhotoPreset.bright, "皮肤更通透");
          add(PhotoPreset.warm, "傍晚或室内更暖");
        case PhotoScene.food:
          add(PhotoPreset.warm, "暖调让食物更有食欲");
          add(PhotoPreset.bright, "提亮后更清爽");
          add(PhotoPreset.natural, "保留食物本色");
        case PhotoScene.pet:
          add(PhotoPreset.natural, "毛发颜色最真实");
          add(PhotoPreset.warm, "室内更暖");
          add(PhotoPreset.bright, "整体更明亮");
        case PhotoScene.landscape:
          add(PhotoPreset.bright, "风光提亮后更通透");
          add(PhotoPreset.natural, "色彩最准");
          add(PhotoPreset.mono, "黑白风光很有力量");
        case PhotoScene.architecture:
          add(PhotoPreset.mono, "建筑线条用黑白更利落");
          add(PhotoPreset.natural, "结构最清楚");
          add(PhotoPreset.bright, "暗部更亮");
        case PhotoScene.plant:
          add(PhotoPreset.bright, "绿叶更清透");
          add(PhotoPreset.natural, "颜色最真");
          add(PhotoPreset.warm, "暖调更柔和");
        case PhotoScene.object:
          add(PhotoPreset.natural, "还原质感");
          add(PhotoPreset.bright, "画面更干净");
          add(PhotoPreset.mono, "静物黑白更耐看");
        case PhotoScene.unknown:
          add(PhotoPreset.natural, "通用");
          add(PhotoPreset.bright, "更亮");
          add(PhotoPreset.warm, "更暖");
      }
    }
    return picks;
  }
}
