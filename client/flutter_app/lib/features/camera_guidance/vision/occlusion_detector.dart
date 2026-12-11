import "package:flutter/painting.dart";

import "../pose_snapshot.dart";

/// 从姿态关键点的可见度，认出"肩或髋突然看不见了"。
///
/// 骨骼模型在正常站位下总能看见肩膀和髋部。上一帧还在、这一帧突然丢失，
/// 通常不是人消失了（人还在框里），而是有东西挡在前面：手臂、包、柱子。
/// 只丢一个点算模型抖动，两个同侧的点（肩+髋）一起丢才算遮挡。
///
/// 反方向也要留一个窗口：人真的被完全挡住时，髋部和肩膀一起丢，同时人也
/// 会从框里消失；这里只管"人还在、但身体被挡住一半"的那种。
class OcclusionDetector {
  OcclusionDetector({this.missingRatio = 0.35});

  /// 可见度低于它就算"看不见"。和 [MediaPipeLandmarkMapper] 保留关键点的
  /// 阈值一致，所以"看不见"和"骨骼里没有这个点"是同一件事。
  static const double visibilityFloor = 0.35;

  /// 某一侧（左或右）的肩+髋里看不见的比例达到它就算这一侧被挡住。
  final double missingRatio;

  static const List<List<String>> _sides = <List<String>>[
    <String>["leftShoulder", "leftHip"],
    <String>["rightShoulder", "rightHip"],
  ];

  bool _wasVisible = false;
  bool _occluded = false;

  /// 当前是否判定为遮挡。
  bool get isOccluded => _occluded;

  /// 每帧喂一次。返回本帧的判定。
  ///
  /// [detectionLost] 表示这一帧整帧都没认出人：那不是"被挡住"，是丢检，
  /// 由上层的时间窗处理，这里直接清状态。
  bool update(PoseSnapshot? pose, {bool detectionLost = false}) {
    if (pose == null || detectionLost) {
      _wasVisible = false;
      _occluded = false;
      return false;
    }
    final bool shoulderVisible = _visible(pose, "leftShoulder") ||
        _visible(pose, "rightShoulder");
    final bool hipVisible =
        _visible(pose, "leftHip") || _visible(pose, "rightHip");
    if (!shoulderVisible && !hipVisible) {
      _wasVisible = false;
      _occluded = false;
      return false;
    }
    final bool sideBlocked = _sides.any((List<String> side) {
      final int missing =
          side.where((String joint) => !_visible(pose, joint)).length;
      return missing / side.length >= missingRatio;
    });
    // 只有"之前看得见"才可能"被挡住"：第一次认出人时缺个髋不是遮挡。
    _occluded = _wasVisible && sideBlocked;
    _wasVisible = true;
    return _occluded;
  }

  void reset() {
    _wasVisible = false;
    _occluded = false;
  }

  static bool _visible(PoseSnapshot pose, String joint) {
    final PoseLandmark? landmark = pose[joint];
    return landmark != null && landmark.confidence >= visibilityFloor;
  }

  /// 关键点的可见度在保留点之上，但比平时低很多（模型给的是 0..1 的
  /// 可信度，部分被挡时常见 0.4–0.6）。这里不用它判遮挡，只作为线索。
  static double averageConfidence(PoseSnapshot pose) {
    final Iterable<PoseLandmark> points = pose.landmarks.values;
    if (points.isEmpty) return 0;
    double sum = 0;
    for (final PoseLandmark point in points) {
      sum += point.confidence;
    }
    return sum / points.length;
  }

  static Rect? union(Iterable<Rect> rects) {
    Rect? out;
    for (final Rect rect in rects) {
      out = out == null ? rect : out.expandToInclude(rect);
    }
    return out;
  }
}
