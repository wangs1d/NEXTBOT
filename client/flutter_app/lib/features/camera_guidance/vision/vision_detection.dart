import "package:flutter/painting.dart";

import "../horizon_guide.dart";
import "../pose_snapshot.dart";
import "../scene_guidance.dart";
import "../auto_composition.dart";

/// A normalized detection produced by the on-device vision adapter.
///
/// Coordinates use the same orientation as the camera preview and are in the
/// range 0..1. Keeping this type independent from a model SDK means the
/// overlay and alignment logic can be tested without a device or a model.
class VisionDetection {
  const VisionDetection({
    required this.subjectRect,
    this.horizonRadians = 0,
    this.hasSubject = true,
    this.pose,
    this.sceneSignals,
    this.scene = PhotoScene.unknown,
    this.label = "",
    this.confidence = 0,
    this.subjectSpan,
    this.aimPoint,
    this.peopleCount = 1,
    this.personRects = const <Rect>[],
    this.otherPersonRects = const <Rect>[],
    this.horizonNudge = HorizonNudge.none,
    this.horizonRatio,
  });

  final Rect? subjectRect;
  final double horizonRadians;
  final bool hasSubject;
  final PoseSnapshot? pose;
  final SceneSignals? sceneSignals;
  final PhotoScene scene;
  final String label;
  final double confidence;

  /// 人物大小，归一化的"鼻尖 → 髋部中点"距离。检测框会随脚踝识别闪动，
  /// 全身/半身切换时目标框还会跳 1.4 倍，所以推镜只认这条骨骼量。
  /// 物体（美食、花、宠物）没有骨架，为 null，由调用方退回检测框。
  final double? subjectSpan;

  /// 身上真正该对准的点：两眼之间（看不清眼睛时是鼻尖），都没有就是
  /// 检测框中心。准星要送到这里，而不是落在胸口或脚踝的中点。
  final Offset? aimPoint;

  /// 画面里被识别为同一种"要拍的人"的人数。合影时大于 1：主体框是所有人
  /// 的并集，占空比和构图候选都按这个数来。
  final int peopleCount;

  /// 每个人的框（合影时有多个）。单人时就是 [subjectRect]。
  final List<Rect> personRects;

  /// 除主要那个人以外其他人的框：准星和推镜只跟主要那个人，其余人只画点。
  final List<Rect> otherPersonRects;

  /// 风景的三分提示：往上/往下一点，让地平线落到三分线上。由这一帧的
  /// 逐行亮度估计，连续几帧同向才出声。
  final HorizonNudge horizonNudge;

  /// 估计出的地平线高度（0..1，屏幕从上到下）。检测不到天空/地面交界时为
  /// null。风景打分和三分提示都用它。
  final double? horizonRatio;

  bool get isGroup => peopleCount >= 2;

  VisionDetection mirrored() => VisionDetection(
        subjectRect: subjectRect == null
            ? null
            : Rect.fromLTRB(1 - subjectRect!.right, subjectRect!.top,
                1 - subjectRect!.left, subjectRect!.bottom),
        hasSubject: hasSubject,
        horizonRadians: -horizonRadians,
        sceneSignals: sceneSignals,
        scene: scene,
        label: label,
        confidence: confidence,
        subjectSpan: subjectSpan,
        aimPoint: aimPoint == null
            ? null
            : Offset(1 - aimPoint!.dx, aimPoint!.dy),
        peopleCount: peopleCount,
        personRects: personRects.map(_mirrorRect).toList(growable: false),
        otherPersonRects:
            otherPersonRects.map(_mirrorRect).toList(growable: false),
        horizonNudge: horizonNudge,
        horizonRatio: horizonRatio,
        pose: pose == null
            ? null
            : PoseSnapshot(
                faceDirection: pose!.faceDirection,
                landmarks: pose!.landmarks.map(
                    (String key, PoseLandmark value) => MapEntry(
                        key,
                        PoseLandmark(
                            point: Offset(1 - value.point.dx, value.point.dy),
                            confidence: value.confidence))),
              ),
      );

  static Rect _mirrorRect(Rect rect) =>
      Rect.fromLTRB(1 - rect.right, rect.top, 1 - rect.left, rect.bottom);

  /// The subject replaced, the body measurements left behind: they belong to
  /// the detection that produced them. People count and the per-person boxes
  /// survive: a smoothed union box is still "two people".
  VisionDetection withRect(Rect? rect) => VisionDetection(
        subjectRect: rect,
        hasSubject: rect != null,
        // 对准点（两眼中点）是人的属性，不是框的属性：一起带过去，
        // 否则控制器收到的检测会丢掉"准星该对哪儿"。
        aimPoint: aimPoint,
        subjectSpan: subjectSpan,
        pose: pose,
        horizonRadians: horizonRadians,
        sceneSignals: sceneSignals,
        scene: scene,
        label: label,
        confidence: confidence,
        peopleCount: peopleCount,
        personRects: personRects,
        otherPersonRects: otherPersonRects,
        horizonNudge: horizonNudge,
        horizonRatio: horizonRatio,
      );

  static const VisionDetection lost = VisionDetection(
    subjectRect: null,
    hasSubject: false,
  );
}
