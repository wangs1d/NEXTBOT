import "dart:math" as math;

/// What the scorer knows about one frame. Everything here is already computed
/// during guidance, so scoring a shot costs nothing extra.
class PhotoScoreInput {
  const PhotoScoreInput({
    this.alignmentProgress = 0,
    this.stabilityProgress = 0,
    this.horizonRadians = 0,
    this.brightness = 0.5,
    this.backlit = false,
  });

  /// 0–1, how close the subject is to the coached framing.
  final double alignmentProgress;

  /// 0–1, how long the frame held steady before the shutter.
  final double stabilityProgress;

  final double horizonRadians;
  final double brightness;
  final bool backlit;
}

/// A 0–100 score split into the parts the user can actually improve.
class PhotoScore {
  const PhotoScore({
    required this.total,
    required this.composition,
    required this.stability,
    required this.exposure,
    required this.level,
    required this.verdict,
  });

  final int total;
  final int composition;
  final int stability;
  final int exposure;
  final int level;

  /// One short line for the gallery badge.
  final String verdict;

  bool get isLow => total < 60;
}

/// Scores a shot from the signals guidance already has.
///
/// This is a framing-and-condition score, not an aesthetic judgement: it says
/// whether the frame was steady, level, exposed and composed as coached. It
/// never claims a photo is beautiful.
abstract final class PhotoScorer {
  static const int _compositionWeight = 45;
  static const int _stabilityWeight = 25;
  static const int _exposureWeight = 20;
  static const int _levelWeight = 10;

  static PhotoScore score(PhotoScoreInput input) {
    final int composition =
        (input.alignmentProgress.clamp(0.0, 1.0) * _compositionWeight).round();
    final int stability =
        (input.stabilityProgress.clamp(0.0, 1.0) * _stabilityWeight).round();

    // Exposure: a mid frame is best, darkness and blowout both cost points.
    final double deviation = (input.brightness.clamp(0.0, 1.0) - 0.5).abs();
    double exposureRatio = (1 - deviation * 1.6).clamp(0.0, 1.0);
    if (input.backlit) exposureRatio *= 0.6;
    final int exposure = (exposureRatio * _exposureWeight).round();

    // Level: within about 3.5 degrees is free, then it falls off quickly.
    final double tilt = input.horizonRadians.abs();
    final double levelRatio = tilt < 0.061
        ? 1
        : (1 - (tilt - 0.061) / 0.35).clamp(0.0, 1.0);
    final int level = (levelRatio * _levelWeight).round();

    final int total = (composition + stability + exposure + level)
        .clamp(0, 100)
        .toInt();
    final String verdict = switch (total) {
      >= 85 => "稳、准，可以直接发",
      >= 70 => "不错，下次再稳一点",
      >= 60 => "能看，构图还能更好",
      _ => "建议重拍",
    };
    return PhotoScore(
      total: total,
      composition: composition,
      stability: stability,
      exposure: exposure,
      level: level,
      verdict: verdict,
    );
  }

  /// Scores a batch and returns indices from best to worst. Ties keep the
  /// original order so a burst stays readable.
  static List<int> rank(List<PhotoScore> scores) {
    final List<int> order = List<int>.generate(scores.length, (int i) => i);
    order.sort((int a, int b) {
      final int byScore = scores[b].total.compareTo(scores[a].total);
      return byScore != 0 ? byScore : a.compareTo(b);
    });
    return order;
  }

  /// Groups shots that are near-identical, so a burst can be reviewed once.
  /// [distance] is the mean absolute difference between two 0–100 scores.
  static List<List<int>> groupSimilar(
    List<PhotoScore> scores, {
    double threshold = 4,
  }) {
    final List<List<int>> groups = <List<int>>[];
    for (int i = 0; i < scores.length; i++) {
      bool placed = false;
      for (final List<int> group in groups) {
        final PhotoScore head = scores[group.first];
        final double distance = (math.max(head.total, scores[i].total) -
                math.min(head.total, scores[i].total))
            .toDouble();
        if (distance <= threshold) {
          group.add(i);
          placed = true;
          break;
        }
      }
      if (!placed) groups.add(<int>[i]);
    }
    return groups.where((List<int> g) => g.length > 1).toList(growable: false);
  }
}
