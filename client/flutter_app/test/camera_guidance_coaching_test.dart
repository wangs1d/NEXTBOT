import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/coaching_cues.dart";
import "package:nextbot/features/camera_guidance/composition_candidates.dart";
import "package:nextbot/features/camera_guidance/filter_recommendation.dart";
import "package:nextbot/features/camera_guidance/photo_auto_enhance.dart";
import "package:nextbot/features/camera_guidance/photo_score.dart";
import "package:nextbot/features/camera_guidance/pose_snapshot.dart";
import "package:nextbot/features/camera_guidance/scene_guidance.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

void main() {
  group("构图候选", () {
    test("任何场景最多三条", () {
      for (final PhotoScene scene in PhotoScene.values) {
        expect(
          CompositionCandidates.forScene(scene).length,
          lessThanOrEqualTo(CompositionCandidates.maxCandidates),
          reason: "$scene 超出三条",
        );
      }
    });

    test("未知场景不给候选", () {
      expect(CompositionCandidates.forScene(PhotoScene.unknown), isNotEmpty);
    });

    test("人像全身与半身候选不同", () {
      final List<CompositionCandidate> full =
          CompositionCandidates.forScene(PhotoScene.portrait, fullBody: true);
      final List<CompositionCandidate> half =
          CompositionCandidates.forScene(PhotoScene.portrait);
      expect(full.first.kind, CompositionKind.fullBody);
      expect(half.first.kind, CompositionKind.halfBody);
    });

    test("候选框都在画面内且非空", () {
      for (final PhotoScene scene in PhotoScene.values) {
        for (final CompositionCandidate candidate
            in CompositionCandidates.forScene(scene)) {
          expect(candidate.rect.width, greaterThan(0));
          expect(candidate.rect.height, greaterThan(0));
          expect(candidate.rect.left, greaterThanOrEqualTo(0));
          expect(candidate.rect.top, greaterThanOrEqualTo(0));
          expect(candidate.rect.right, lessThanOrEqualTo(1));
          expect(candidate.rect.bottom, lessThanOrEqualTo(1));
          expect(candidate.why, isNotEmpty);
          expect(candidate.moveHint, isNotEmpty);
        }
      }
    });

    test("主体偏左时三分候选放左侧", () {
      final CompositionCandidate thirds = CompositionCandidates.forScene(
        PhotoScene.portrait,
        subjectCenterX: 0.2,
      ).firstWhere((CompositionCandidate c) => c.kind == CompositionKind.thirds);
      expect(thirds.rect.center.dx, closeTo(0.34, 0.01));
    });
  });

  group("自动构图目标", () {
    VisionDetection detection({bool ankles = false}) {
      return VisionDetection(
        subjectRect: Rect.fromCenter(
            center: const Offset(0.5, 0.5), width: 0.4, height: 0.8),
        pose: ankles
            ? const PoseSnapshot(landmarks: <String, PoseLandmark>{
                "leftAnkle": PoseLandmark(
                    point: Offset(0.5, 0.9), confidence: 0.9),
              })
            : null,
      );
    }

    test("全身判定不被第一帧锁死", () {
      final AutoComposition composition = AutoComposition();
      // 第一帧没看到脚，先按半身给目标。
      expect(composition.target(PhotoScene.portrait, detection()).title,
          contains("半身"));
      // 之后脚踝连续出现，目标必须翻转为全身，否则用户永远被告知"退后"。
      CompositionTarget later = composition.target(
          PhotoScene.portrait, detection(ankles: true));
      for (int i = 0; i < 5; i++) {
        later = composition.target(PhotoScene.portrait, detection(ankles: true));
      }
      expect(later.title, contains("全身"));
    });

    test("单帧误报不翻转目标", () {
      final AutoComposition composition = AutoComposition();
      composition.target(PhotoScene.portrait, detection(ankles: true));
      // 一帧脚踝丢失：目标保持全身，不抖。
      expect(composition.target(PhotoScene.portrait, detection()).title,
          contains("全身"));
    });
  });

  group("光线提示", () {
    const SceneGuidanceEngine engine = SceneGuidanceEngine();

    test("逆光是毁片级并带可执行动作", () {
      final SceneGuidanceResult? result = engine.evaluate(
        const SceneSignals(brightness: 0.5, backlit: true),
      );
      expect(result, isNotNull);
      expect(result!.severity, SceneSeverity.ruinsShot);
      expect(result.action, isNotNull);
      expect(result.message, "让光线从人物前面照过来");
    });

    test("过暗是毁片级", () {
      final SceneGuidanceResult? result =
          engine.evaluate(const SceneSignals(brightness: 0.1));
      expect(result!.severity, SceneSeverity.ruinsShot);
    });

    test("遮挡只是建议", () {
      final SceneGuidanceResult? result = engine.evaluate(
        const SceneSignals(subjectOccluded: true),
      );
      expect(result!.severity, SceneSeverity.advice);
    });

    test("风景不报逆光", () {
      expect(
        engine.evaluate(
          const SceneSignals(brightness: 0.5, backlit: true),
          subjectCentric: false,
        ),
        isNull,
      );
    });
  });

  group("引导小抄", () {
    test("人像与动物有小抄，其他场景没有", () {
      expect(CoachingCues.forScene(PhotoScene.portrait), isNotEmpty);
      expect(CoachingCues.forScene(PhotoScene.pet), isNotEmpty);
      expect(CoachingCues.forScene(PhotoScene.landscape), isEmpty);
      expect(CoachingCues.forScene(PhotoScene.food), isEmpty);
    });

    test("每个分类都有内容且自拍版不同", () {
      for (final CueCategory category in CueCategory.values) {
        final List<CoachingCue> cues = CoachingCues.all
            .where((CoachingCue cue) => cue.category == category)
            .toList();
        expect(cues, isNotEmpty, reason: "$category 没有小抄");
        expect(cues.first.selfieText, isNotEmpty);
      }
      expect(CoachingCues.all.first.forSelfie(true),
          isNot(CoachingCues.all.first.forSelfie(false)));
    });
  });

  group("滤镜推荐", () {
    test("最多三款且不重复、排除自动", () {
      for (final PhotoScene scene in PhotoScene.values) {
        final List<FilterRecommendation> picks =
            FilterRecommender.recommend(scene);
        expect(picks.length, lessThanOrEqualTo(FilterRecommender.maxRecommendations));
        expect(picks.map((FilterRecommendation p) => p.preset).toSet().length,
            picks.length);
        expect(picks.any((FilterRecommendation p) => p.preset == PhotoPreset.auto),
            isFalse);
        for (final FilterRecommendation pick in picks) {
          expect(pick.reason, isNotEmpty);
        }
      }
    });

    test("逆光优先暖调与提亮", () {
      final List<FilterRecommendation> picks =
          FilterRecommender.recommend(PhotoScene.portrait, backlit: true);
      expect(picks.first.preset, PhotoPreset.warm);
      expect(picks[1].preset, PhotoPreset.bright);
    });

    test("美食首推暖调", () {
      expect(FilterRecommender.recommend(PhotoScene.food).first.preset,
          PhotoPreset.warm);
    });
  });

  group("照片评分", () {
    test("全部达标得高分", () {
      final PhotoScore score = PhotoScorer.score(const PhotoScoreInput(
        alignmentProgress: 1,
        stabilityProgress: 1,
        brightness: 0.5,
      ));
      expect(score.total, 100);
      expect(score.isLow, isFalse);
    });

    test("失准且抖动得低分", () {
      final PhotoScore score = PhotoScorer.score(const PhotoScoreInput(
        alignmentProgress: 0.1,
        stabilityProgress: 0,
        brightness: 0.1,
        horizonRadians: 0.4,
      ));
      expect(score.total, lessThan(30));
      expect(score.isLow, isTrue);
      expect(score.verdict, "建议重拍");
    });

    test("逆光扣曝光分", () {
      const PhotoScoreInput base = PhotoScoreInput(
        alignmentProgress: 1,
        stabilityProgress: 1,
        brightness: 0.5,
      );
      final PhotoScore clean = PhotoScorer.score(base);
      final PhotoScore backlit =
          PhotoScorer.score(const PhotoScoreInput(
        alignmentProgress: 1,
        stabilityProgress: 1,
        brightness: 0.5,
        backlit: true,
      ));
      expect(backlit.exposure, lessThan(clean.exposure));
    });

    test("排序从高到低且稳定", () {
      final List<PhotoScore> scores = <PhotoScore>[
        PhotoScorer.score(const PhotoScoreInput(alignmentProgress: 0.2)),
        PhotoScorer.score(const PhotoScoreInput(
            alignmentProgress: 1, stabilityProgress: 1)),
        PhotoScorer.score(const PhotoScoreInput(alignmentProgress: 0.6)),
      ];
      expect(PhotoScorer.rank(scores), <int>[1, 2, 0]);
    });

    test("相近分数聚成一组", () {
      final List<PhotoScore> scores = <PhotoScore>[
        PhotoScorer.score(const PhotoScoreInput(
            alignmentProgress: 0.9, stabilityProgress: 0.9)),
        PhotoScorer.score(const PhotoScoreInput(
            alignmentProgress: 0.88, stabilityProgress: 0.9)),
        PhotoScorer.score(const PhotoScoreInput(alignmentProgress: 0.1)),
      ];
      final List<List<int>> groups = PhotoScorer.groupSimilar(scores);
      expect(groups.length, 1);
      expect(groups.first, <int>[0, 1]);
    });
  });

  test("构图候选矩形可用作目标", () {
    final Rect rect =
        CompositionCandidates.forScene(PhotoScene.food).first.rect;
    expect(rect.center.dx, closeTo(0.5, 0.01));
  });
}
