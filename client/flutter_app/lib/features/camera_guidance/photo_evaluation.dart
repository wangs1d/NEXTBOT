import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;
import "package:image_picker/image_picker.dart";

class CameraPhotoEvaluation {
  const CameraPhotoEvaluation({
    required this.score,
    required this.headline,
    required this.suggestions,
    required this.nextSuggestion,
    this.averageBrightness = 0.5,
  });

  final int score;
  final String headline;
  final List<String> suggestions;
  final String nextSuggestion;
  final double averageBrightness;
}

/// Fast local quality check for the review step.
///
/// This is deliberately a lightweight gate, not a replacement for the
/// server-side visual evaluation. It gives the user immediate feedback while
/// the existing visionFrames upload remains the source for deeper analysis.
class CameraPhotoEvaluator {
  const CameraPhotoEvaluator();

  Future<CameraPhotoEvaluation> evaluate(XFile file) async {
    try {
      final Uint8List bytes = await file.readAsBytes();
      return await compute(_evaluateBytes, bytes);
    } catch (_) {
      return _unavailableEvaluation;
    }
  }
}

const CameraPhotoEvaluation _unavailableEvaluation = CameraPhotoEvaluation(
  score: 50,
  headline: "照片已保存",
  suggestions: <String>["Agent 会在发送后继续分析这张照片"],
  nextSuggestion: "可以继续使用这组照片",
);

CameraPhotoEvaluation _evaluateBytes(Uint8List bytes) {
  final img.Image? image = img.decodeImage(bytes);
  if (image == null || image.width == 0 || image.height == 0) {
    return _unavailableEvaluation;
  }

  final int stepX = (image.width / 32).ceil().clamp(1, image.width);
  final int stepY = (image.height / 32).ceil().clamp(1, image.height);
  double brightnessSum = 0;
  double brightnessSquareSum = 0;
  int sampleCount = 0;
  for (int y = 0; y < image.height; y += stepY) {
    for (int x = 0; x < image.width; x += stepX) {
      final img.Pixel pixel = image.getPixel(x, y);
      final double brightness =
          (pixel.r.toDouble() + pixel.g.toDouble() + pixel.b.toDouble()) /
              3 /
              255;
      brightnessSum += brightness;
      brightnessSquareSum += brightness * brightness;
      sampleCount += 1;
    }
  }
  final double average = sampleCount == 0 ? 0.5 : brightnessSum / sampleCount;
  final double variance = sampleCount == 0
      ? 0
      : (brightnessSquareSum / sampleCount - average * average).clamp(0.0, 1.0);
  final double exposureScore = 1 - ((average - 0.5).abs() / 0.5);
  final double contrastScore = (variance / 0.09).clamp(0.0, 1.0);
  final double ratio = image.width / image.height;
  final double compositionScore =
      1 - ((ratio - 1.5).abs() / 1.5).clamp(0.0, 0.45);
  final int score =
      (exposureScore * 45 + contrastScore * 30 + compositionScore * 25)
          .round()
          .clamp(0, 100);

  final List<String> suggestions = <String>[];
  if (average < 0.22) {
    suggestions.add("画面偏暗，下一张找亮一点的位置");
  } else if (average > 0.86) {
    suggestions.add("高光有点强，下一张避开直射光");
  }
  if (contrastScore < 0.25) {
    suggestions.add("画面层次较弱，可以换一个角度或靠近一点");
  }
  if (suggestions.isEmpty) {
    suggestions.add("主体和光线都不错，可以继续保持这个方向");
  }
  return CameraPhotoEvaluation(
    score: score,
    headline: score >= 80 ? "这张拍得很好" : "这张可以使用",
    suggestions: suggestions,
    nextSuggestion: score >= 80 ? "下一张可以换一个更近的角度" : "下一张先按上面的提示调整",
    averageBrightness: average,
  );
}
