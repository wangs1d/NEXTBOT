import "dart:math" as math;

import "package:flutter/painting.dart";

enum PoseTemplateId {
  none,
  naturalStanding,
  walking,
  sitting,
  handsOnHips,
  profile,
  lookingBack,
  chinRest,
  leaningWall,
}

enum FaceDirection { unknown, front, left, right, up, down }

class PoseLandmark {
  const PoseLandmark({required this.point, this.confidence = 1});

  final Offset point;
  final double confidence;
}

/// Normalized pose output. Keys match the joints the overlay draws, so the
/// native MediaPipe adapter can map its landmarks here without exposing SDK
/// classes to the rest of the feature.
///
/// 关节名对应 MediaPipe 的 33 个关键点里用得上的那些；[allJoints] 是画
/// 骨架和算关节角时认识的完整集合。
class PoseSnapshot {
  const PoseSnapshot({
    required this.landmarks,
    this.faceDirection = FaceDirection.front,
  });

  static const List<String> joints = <String>[
    "nose",
    "leftEye",
    "rightEye",
    "leftEar",
    "rightEar",
    "leftShoulder",
    "rightShoulder",
    "leftElbow",
    "rightElbow",
    "leftWrist",
    "rightWrist",
    "leftHip",
    "rightHip",
    "leftKnee",
    "rightKnee",
    "leftAnkle",
    "rightAnkle",
  ];

  /// 骨架连线：画家按它画线条，关节高亮按它找"要动的那一段"。
  static const List<List<String>> bones = <List<String>>[
    <String>["leftShoulder", "rightShoulder"],
    <String>["leftShoulder", "leftElbow"],
    <String>["leftElbow", "leftWrist"],
    <String>["rightShoulder", "rightElbow"],
    <String>["rightElbow", "rightWrist"],
    <String>["leftShoulder", "leftHip"],
    <String>["rightShoulder", "rightHip"],
    <String>["leftHip", "rightHip"],
    <String>["leftHip", "leftKnee"],
    <String>["leftKnee", "leftAnkle"],
    <String>["rightHip", "rightKnee"],
    <String>["rightKnee", "rightAnkle"],
  ];

  final Map<String, PoseLandmark> landmarks;
  final FaceDirection faceDirection;

  PoseLandmark? operator [](String name) => landmarks[name];

  /// 由上面几个关节算出来的关节角（弧度）。没看到某个关节就是 null。
  ///
  /// 只算姿势指导真正会用到的那几个：肘、膝、肩髋（站姿是否正对镜头）、
  /// 手腕到脸/腰的距离换算成的"手放哪儿"。
  PoseAngles get angles => PoseAngles(this);

  static PoseSnapshot demo(PoseTemplateId template) {
    final Map<String, PoseLandmark> points = <String, PoseLandmark>{
      "nose": const PoseLandmark(point: Offset(0.50, 0.20)),
      "leftEar": const PoseLandmark(point: Offset(0.44, 0.21)),
      "rightEar": const PoseLandmark(point: Offset(0.56, 0.21)),
      "leftShoulder": const PoseLandmark(point: Offset(0.40, 0.34)),
      "rightShoulder": const PoseLandmark(point: Offset(0.60, 0.34)),
      "leftElbow": const PoseLandmark(point: Offset(0.37, 0.46)),
      "rightElbow": const PoseLandmark(point: Offset(0.63, 0.46)),
      "leftHip": const PoseLandmark(point: Offset(0.43, 0.58)),
      "rightHip": const PoseLandmark(point: Offset(0.57, 0.58)),
      "leftWrist": const PoseLandmark(point: Offset(0.37, 0.52)),
      "rightWrist": const PoseLandmark(point: Offset(0.63, 0.52)),
      "leftKnee": const PoseLandmark(point: Offset(0.44, 0.76)),
      "rightKnee": const PoseLandmark(point: Offset(0.56, 0.76)),
      "leftAnkle": const PoseLandmark(point: Offset(0.44, 0.93)),
      "rightAnkle": const PoseLandmark(point: Offset(0.56, 0.93)),
    };
    if (template == PoseTemplateId.walking) {
      points["leftAnkle"] = const PoseLandmark(point: Offset(0.35, 0.92));
      points["rightAnkle"] = const PoseLandmark(point: Offset(0.59, 0.93));
    }
    if (template == PoseTemplateId.sitting) {
      points["leftKnee"] = const PoseLandmark(point: Offset(0.34, 0.67));
      points["rightKnee"] = const PoseLandmark(point: Offset(0.66, 0.67));
    }
    if (template == PoseTemplateId.handsOnHips) {
      points["leftWrist"] = const PoseLandmark(point: Offset(0.43, 0.58));
      points["rightWrist"] = const PoseLandmark(point: Offset(0.57, 0.58));
    }
    if (template == PoseTemplateId.profile) {
      // 侧身：两个肩膀几乎重合，踝也一前一后。
      points["leftShoulder"] = const PoseLandmark(point: Offset(0.47, 0.34));
      points["rightShoulder"] = const PoseLandmark(point: Offset(0.53, 0.34));
      points["leftHip"] = const PoseLandmark(point: Offset(0.48, 0.58));
      points["rightHip"] = const PoseLandmark(point: Offset(0.52, 0.58));
    }
    if (template == PoseTemplateId.lookingBack) {
      // 背对镜头，脸却转过来：鼻子偏向一只耳朵。
      points["nose"] = const PoseLandmark(point: Offset(0.60, 0.20));
    }
    if (template == PoseTemplateId.chinRest) {
      points["leftWrist"] = const PoseLandmark(point: Offset(0.46, 0.26));
      points["rightWrist"] = const PoseLandmark(point: Offset(0.54, 0.26));
    }
    if (template == PoseTemplateId.leaningWall) {
      // 靠在墙上：身体向一侧倾，肩线和髋线一起歪。
      points["leftShoulder"] = const PoseLandmark(point: Offset(0.44, 0.34));
      points["rightShoulder"] = const PoseLandmark(point: Offset(0.62, 0.36));
      points["leftHip"] = const PoseLandmark(point: Offset(0.47, 0.58));
      points["rightHip"] = const PoseLandmark(point: Offset(0.60, 0.60));
    }
    return PoseSnapshot(
      landmarks: points,
      faceDirection: template == PoseTemplateId.lookingBack
          ? FaceDirection.right
          : FaceDirection.front,
    );
  }
}

/// 关节角与相对位置。角度单位是弧度，取 (0, π]。
class PoseAngles {
  PoseAngles(this.pose);

  final PoseSnapshot pose;

  static double angle(Offset a, Offset b, Offset c) {
    final Offset first = a - b;
    final Offset second = c - b;
    final double denominator = first.distance * second.distance;
    if (denominator < 1e-9) return 0;
    final double cosine =
        (first.dx * second.dx + first.dy * second.dy) / denominator;
    return math.acos(cosine.clamp(-1.0, 1.0));
  }

  /// 肩 → 肘 → 腕。
  double? get leftElbow => _triple("leftShoulder", "leftElbow", "leftWrist");
  double? get rightElbow =>
      _triple("rightShoulder", "rightElbow", "rightWrist");

  /// 髋 → 膝 → 踝。
  double? get leftKnee => _triple("leftHip", "leftKnee", "leftAnkle");
  double? get rightKnee => _triple("rightHip", "rightKnee", "rightAnkle");

  double? _triple(String a, String b, String c) {
    final Offset? pa = pose[a]?.point;
    final Offset? pb = pose[b]?.point;
    final Offset? pc = pose[c]?.point;
    if (pa == null || pb == null || pc == null) return null;
    final double value = angle(pa, pb, pc);
    return value <= 0 ? null : value;
  }

  /// 两个手腕是否都靠近脸（下巴/嘴的位置用鼻子下方估）。返回两只手各自
  /// 离脸多近，0 表示贴在脸上。
  double? get leftHandToFace => _handToFace("leftWrist");
  double? get rightHandToFace => _handToFace("rightWrist");

  double? _handToFace(String wrist) {
    final Offset? hand = pose[wrist]?.point;
    final Offset? nose = pose["nose"]?.point;
    if (hand == null || nose == null) return null;
    return (hand - nose).distance;
  }

  /// 手腕离最近那只髋（腰间）的距离。
  double? get leftHandToHip => _handToHip("leftWrist");
  double? get rightHandToHip => _handToHip("rightWrist");

  double? _handToHip(String wrist) {
    final Offset? hand = pose[wrist]?.point;
    final Offset? hip = pose["leftHip"]?.point;
    if (hand == null || hip == null) return null;
    return (hand - hip).distance;
  }

  /// 肩宽 ÷ 髋宽：侧身时两个都变小，但肩线"缩"得比髋更明显。用来区分
  /// 正对和侧身。
  double? get shoulderWidening {
    final double? sw = _width("leftShoulder", "rightShoulder");
    final double? hw = _width("leftHip", "rightHip");
    if (sw == null || hw == null || hw < 1e-6) return null;
    return sw / hw;
  }

  double? _width(String left, String right) {
    final Offset? a = pose[left]?.point;
    final Offset? b = pose[right]?.point;
    if (a == null || b == null) return null;
    return (a - b).distance;
  }
}
