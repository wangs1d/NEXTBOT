import "dart:math" as math;

import "package:flutter/painting.dart";
import "package:mediapipe_vision/mediapipe_vision.dart" show NormalizedLandmark;

import "../pose_snapshot.dart";
import "../scene_guidance.dart";
import "../auto_composition.dart";
import "vision_detection.dart";

/// Converts MediaPipe's 33 normalized pose landmarks into the small,
/// SDK-free [VisionDetection] the guidance layer understands.
///
/// Kept separate from the model adapter so bbox/pose mapping can be unit
/// tested without loading native libraries or a camera.
abstract final class MediaPipeLandmarkMapper {
  static const Map<int, String> jointIndices = <int, String>{
    11: "leftShoulder",
    12: "rightShoulder",
    13: "leftElbow",
    14: "rightElbow",
    23: "leftHip",
    24: "rightHip",
    15: "leftWrist",
    16: "rightWrist",
    25: "leftKnee",
    26: "rightKnee",
    27: "leftAnkle",
    28: "rightAnkle",
  };

  /// 头部的几个点：分别保留，侧身/回头的姿势要靠它们判断脸朝哪。
  static const Map<int, String> headIndices = <int, String>{
    0: "nose",
    2: "leftEye",
    5: "rightEye",
    7: "leftEar",
    8: "rightEar",
  };

  static VisionDetection toDetection(
    List<NormalizedLandmark> landmarks, {
    required double brightness,
  }) {
    if (landmarks.isEmpty) return VisionDetection.lost;

    final Map<String, PoseLandmark> pose = <String, PoseLandmark>{};
    for (final MapEntry<int, String> entry
        in <int, String>{...jointIndices, ...headIndices}.entries) {
      if (entry.key >= landmarks.length) continue;
      final NormalizedLandmark landmark = landmarks[entry.key];
      final double? visibility = landmark.visibility;
      if (visibility != null && visibility < 0.35) continue;
      if (!landmark.x.isFinite || !landmark.y.isFinite) continue;
      pose[entry.value] = PoseLandmark(
        point: Offset(
          landmark.x.clamp(0.0, 1.0).toDouble(),
          landmark.y.clamp(0.0, 1.0).toDouble(),
        ),
        confidence: visibility ?? 1,
      );
    }

    final Rect? subject = subjectRect(landmarks);
    return VisionDetection(
      subjectRect: subject,
      hasSubject: subject != null,
      pose: pose.isEmpty
          ? null
          : PoseSnapshot(
              landmarks: pose,
              faceDirection: faceDirection(landmarks),
            ),
      sceneSignals: SceneSignals(brightness: brightness),
      scene: PhotoScene.portrait,
      label: "person",
      confidence: 0.8,
      subjectSpan: subjectSpan(landmarks),
      aimPoint: aimPoint(landmarks),
      peopleCount: 1,
      personRects: <Rect>[if (subject != null) subject],
    );
  }

  /// 合影：把一帧里的每个人各自映射一遍，再合成一个"所有人"的检测。
  ///
  /// * 主体框取所有人的并集：两人同框时只框其中一人，另一个人会一直被切掉。
  /// * [peopleCount] 是真实人数，传给目标占空比（[AutoFrame.occupancyFor]
  ///   的 groupCount）和构图候选（"并排""对称"）。
  /// * 骨骼、大小和准星仍取"主要那个人"（面积最大者）：推镜和准星只跟一个
  ///   人才稳定，多人时用 [VisionDetection.otherPersonRects] 告诉画家其他人
  ///   在哪。
  ///
  /// 只有 [primary] 时直接返回它（单人的路径与以前完全一样）。
  static VisionDetection toGroupDetection(
    List<List<NormalizedLandmark>> people, {
    required double brightness,
  }) {
    if (people.isEmpty) return VisionDetection.lost;
    final List<VisionDetection> persons = <VisionDetection>[
      for (final List<NormalizedLandmark> landmarks in people)
        if (landmarks.isNotEmpty) toDetection(landmarks, brightness: brightness),
    ].where((VisionDetection d) => d.subjectRect != null).toList();
    if (persons.isEmpty) return VisionDetection.lost;
    if (persons.length == 1) return persons.first;

    Rect union = persons.first.subjectRect!;
    VisionDetection primary = persons.first;
    double bestArea = _area(primary.subjectRect!);
    for (final VisionDetection person in persons.skip(1)) {
      union = union.expandToInclude(person.subjectRect!);
      final double area = _area(person.subjectRect!);
      if (area > bestArea) {
        bestArea = area;
        primary = person;
      }
    }
    return VisionDetection(
      subjectRect: union,
      hasSubject: true,
      pose: primary.pose,
      sceneSignals: primary.sceneSignals,
      scene: PhotoScene.portrait,
      label: "people",
      confidence: primary.confidence,
      subjectSpan: primary.subjectSpan,
      aimPoint: primary.aimPoint,
      peopleCount: persons.length,
      personRects: <Rect>[
        for (final VisionDetection person in persons) person.subjectRect!,
      ],
      otherPersonRects: <Rect>[
        for (final VisionDetection person in persons)
          if (!identical(person, primary)) person.subjectRect!,
      ],
    );
  }

  static double _area(Rect rect) => math.max(0, rect.width) * math.max(0, rect.height);

  static bool _visible(NormalizedLandmark landmark, double threshold) {
    final double? visibility = landmark.visibility;
    return (visibility ?? 1) >= threshold &&
        landmark.x.isFinite &&
        landmark.y.isFinite;
  }

  static Offset _point(NormalizedLandmark landmark) => Offset(
        landmark.x.clamp(0.0, 1.0).toDouble(),
        landmark.y.clamp(0.0, 1.0).toDouble(),
      );

  /// 人物大小：鼻尖到髋部中点的归一化距离。
  ///
  /// 不用检测框高度：检测框跟着脚踝识别走，脚踝一帧有、一帧没有，框就抖；
  /// 全身/半身切换时目标框还会跳 1.4 倍。头顶到髋部这条骨骼在两个镜头里
  /// 都是同一段身体，量出来的比例可以直接换算成焦距。
  static double? subjectSpan(List<NormalizedLandmark> landmarks) {
    if (landmarks.length <= 24) return null;
    final NormalizedLandmark nose = landmarks[0];
    final NormalizedLandmark leftHip = landmarks[23];
    final NormalizedLandmark rightHip = landmarks[24];
    if (!_visible(nose, 0.5) || !_visible(leftHip, 0.5) || !_visible(rightHip, 0.5)) {
      return null;
    }
    final Offset hips = (_point(leftHip) + _point(rightHip)) / 2;
    final double span = (hips - _point(nose)).distance;
    // 正对镜头时鼻尖到髋部约等于半个身高的 0.9；小于 3% 的画面量不出人。
    return span < 0.03 ? null : span;
  }

  /// 身上该对准的点：两眼之间，看不清眼睛时用鼻尖，再不行用髋部上方的
  /// 身体中线。检测框中心在拍半身时落在胸口，那是"人"的位置，不是脸。
  static Offset? aimPoint(List<NormalizedLandmark> landmarks) {
    if (landmarks.length > 5 &&
        _visible(landmarks[2], 0.5) &&
        _visible(landmarks[5], 0.5)) {
      return (_point(landmarks[2]) + _point(landmarks[5])) / 2;
    }
    if (landmarks.isNotEmpty && _visible(landmarks[0], 0.5)) {
      return _point(landmarks[0]);
    }
    return null;
  }

  /// Derives a person box from the visible landmarks. Pose Landmarker does
  /// not emit a box; a padded landmark hull is stable enough for framing.
  static Rect? subjectRect(List<NormalizedLandmark> landmarks) {
    double minX = 1;
    double maxX = 0;
    double minY = 1;
    double maxY = 0;
    int count = 0;
    for (final NormalizedLandmark landmark in landmarks) {
      final double? visibility = landmark.visibility;
      if (visibility != null && visibility < 0.35) continue;
      if (!landmark.x.isFinite || !landmark.y.isFinite) continue;
      if (landmark.x < -0.05 || landmark.x > 1.05) continue;
      if (landmark.y < -0.05 || landmark.y > 1.05) continue;
      minX = math.min(minX, landmark.x);
      maxX = math.max(maxX, landmark.x);
      minY = math.min(minY, landmark.y);
      maxY = math.max(maxY, landmark.y);
      count += 1;
    }
    if (count < 4) return null;
    final double width = maxX - minX;
    final double height = maxY - minY;
    if (width < 0.04 || height < 0.08) return null;
    final double padX = width * 0.10 + 0.02;
    final double padY = height * 0.05 + 0.02;
    return Rect.fromLTRB(
      (minX - padX).clamp(0.0, 1.0).toDouble(),
      (minY - padY).clamp(0.0, 1.0).toDouble(),
      (maxX + padX).clamp(0.0, 1.0).toDouble(),
      (maxY + padY).clamp(0.0, 1.0).toDouble(),
    );
  }

  /// Coarse head orientation from the nose and ear landmarks. It only drives
  /// "让脸转向镜头", so a simple horizontal/vertical offset is enough.
  static FaceDirection faceDirection(List<NormalizedLandmark> landmarks) {
    if (landmarks.length <= 8) return FaceDirection.unknown;
    final NormalizedLandmark nose = landmarks[0];
    final NormalizedLandmark leftEar = landmarks[7];
    final NormalizedLandmark rightEar = landmarks[8];
    if ((leftEar.visibility ?? 1) < 0.3 || (rightEar.visibility ?? 1) < 0.3) {
      return FaceDirection.unknown;
    }
    final double span = (rightEar.x - leftEar.x).abs();
    if (span < 0.02) return FaceDirection.unknown;
    final double midX = (leftEar.x + rightEar.x) / 2;
    final double horizontal = (nose.x - midX) / span;
    if (horizontal > 0.22) return FaceDirection.left;
    if (horizontal < -0.22) return FaceDirection.right;
    final double midY = (leftEar.y + rightEar.y) / 2;
    final double vertical = (nose.y - midY) / span;
    if (vertical < -0.30) return FaceDirection.up;
    if (vertical > 0.30) return FaceDirection.down;
    return FaceDirection.front;
  }
}
