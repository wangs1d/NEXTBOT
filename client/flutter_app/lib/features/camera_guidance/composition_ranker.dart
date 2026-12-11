import "dart:math" as math;

import "package:flutter/painting.dart";

import "aesthetic_score.dart";
import "composition_candidates.dart";
import "vision/vision_detection.dart";

/// 用四维打分器给候选构图排序、给连拍择优。
///
/// 以前候选的顺序是写死的（或者按人设的偏好排），占空比是手填常数；现在
/// 每一条候选都先按"如果按这个框构图，四维分是多少"打一遍，再按分数排。
/// 人设的偏好仍然生效，但它是在分数接近时决定先后，而不是无条件压过分数。
abstract final class CompositionRanker {
  /// 分数相差多少以内算"一样好"：这时才让人设的偏好决定先后。
  static const double tieWindow = 6;

  /// 给每条候选打分。没有主体（风景）时只按地平线和画面亮度打。
  static Map<CompositionKind, AestheticScore> score(
    List<CompositionCandidate> candidates, {
    required VisionDetection? detection,
    double brightness = 0.5,
    double contrast = 0.2,
    double saturation = 0.3,
    double horizonRadians = 0,
    double? horizonRatio,
    double skyRatio = 0.5,
  }) {
    final Rect? subject = detection?.subjectRect;
    final bool subjectScene = detection != null && detection.hasSubject;
    return <CompositionKind, AestheticScore>{
      for (final CompositionCandidate candidate in candidates)
        candidate.kind: AestheticScorer.score(FrameAestheticInput(
          subjectRect: subject,
          frameRect: candidate.rect,
          subjectScene: subjectScene,
          peopleCount: detection?.peopleCount ?? 1,
          headCut: subject != null && subject.top < 0.04,
          feetCut: subject != null && subject.bottom > 0.97,
          horizonRatio: horizonRatio,
          skyRatio: skyRatio,
          brightness: brightness,
          contrast: contrast,
          saturation: saturation,
          horizonRadians: horizonRadians,
        )),
    };
  }

  /// 先按分数、再按偏好排。偏好只决定同分候选的先后，排序稳定。
  ///
  /// [preferenceOrder] 是人设的 `compositionBias`；不在里面的候选排后面。
  static List<CompositionCandidate> rank(
    List<CompositionCandidate> candidates,
    Map<CompositionKind, AestheticScore> scores, {
    List<CompositionKind> preferenceOrder = const <CompositionKind>[],
  }) {
    if (candidates.length < 2) return candidates;
    final Map<CompositionKind, int> original = <CompositionKind, int>{
      for (int i = 0; i < candidates.length; i += 1) candidates[i].kind: i,
    };
    int rankOf(CompositionKind kind) {
      final int index = preferenceOrder.indexOf(kind);
      return index < 0 ? preferenceOrder.length : index;
    }

    final List<CompositionCandidate> ranked =
        List<CompositionCandidate>.of(candidates);
    ranked.sort((CompositionCandidate a, CompositionCandidate b) {
      final double sa = scores[a.kind]?.total ?? 0;
      final double sb = scores[b.kind]?.total ?? 0;
      if ((sa - sb).abs() > tieWindow) return sb.compareTo(sa);
      final int byRank = rankOf(a.kind).compareTo(rankOf(b.kind));
      if (byRank != 0) return byRank;
      return (original[a.kind] ?? 0).compareTo(original[b.kind] ?? 0);
    });
    return ranked;
  }

  /// 一条候选在"当前画面"下的真实得分：把主体框挪到候选框的位置、按主体
  /// 与框的比例估计大小，再打分。连拍择优里，主体已经拍下来的框和引导时
  /// 的框不必一致，所以直接拿照片里实际的主体框去评每条候选的"该放哪儿"。
  static AestheticScore forShot(
    CompositionCandidate candidate, {
    required Rect subject,
    required double brightness,
    double contrast = 0.2,
    double saturation = 0.3,
    double horizonRadians = 0,
    bool backlit = false,
    int peopleCount = 1,
  }) {
    final Rect frame = candidate.rect;
    // 按候选框的大小缩放主体，挪到候选框中心：这就是"如果这样构图"的样子。
    final double scale = (frame.width / math.max(subject.width, 0.01))
        .clamp(0.5, 2.0)
        .toDouble();
    final Rect placed = Rect.fromCenter(
      center: frame.center,
      width: math.min(1.0, subject.width * math.sqrt(scale)),
      height: math.min(1.0, subject.height * scale),
    );
    return AestheticScorer.score(FrameAestheticInput(
      subjectRect: placed,
      frameRect: frame,
      peopleCount: peopleCount,
      brightness: brightness,
      contrast: contrast,
      saturation: saturation,
      horizonRadians: horizonRadians,
      backlit: backlit,
    ));
  }

  /// 连拍择优：分数最高的那一张的下标。分数相同取先拍的那张。
  static int bestIndex(List<AestheticScore> scores) {
    if (scores.isEmpty) return -1;
    int best = 0;
    for (int i = 1; i < scores.length; i += 1) {
      if (scores[i].total > scores[best].total) best = i;
    }
    return best;
  }
}
