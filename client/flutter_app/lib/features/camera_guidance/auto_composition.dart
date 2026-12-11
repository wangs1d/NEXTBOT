import "dart:math" as math;

import "package:flutter/painting.dart";

import "composition_candidates.dart";
import "vision/vision_detection.dart";
import "auto_frame.dart";

enum PhotoScene {
  unknown,
  portrait,
  food,
  pet,
  object,
  landscape,
  architecture,
  plant
}

extension PhotoScenePresentation on PhotoScene {
  String get label => switch (this) {
        PhotoScene.unknown => "识别画面中",
        PhotoScene.portrait => "人像",
        PhotoScene.food => "美食",
        PhotoScene.pet => "动物",
        PhotoScene.object => "静物",
        PhotoScene.landscape => "风景",
        PhotoScene.architecture => "建筑",
        PhotoScene.plant => "花草",
      };

  String get advice => switch (this) {
        PhotoScene.portrait => "留出头顶和脚下空间，让人物自然入镜",
        PhotoScene.food => "让食物填满取景区域，避开桌边杂物",
        PhotoScene.pet => "靠近它的视线高度，留出朝向的空间",
        PhotoScene.object => "让主体突出，保留四周的呼吸感",
        PhotoScene.landscape => "参考三分线安排天空与地面，保持水平",
        PhotoScene.architecture => "保留建筑边缘，避免过度仰拍",
        PhotoScene.plant => "突出一处花叶，让背景尽量简单",
        PhotoScene.unknown => "转向想拍的画面，我会自动调整取景",
      };
}

/// Model labels determine the scene. No empty frame is called a landscape.
abstract final class PhotoSceneLabels {
  static PhotoScene fromLabel(String label) {
    final String value = label.toLowerCase().replaceAll('_', ' ');
    if (_matches(value, <String>["person"])) return PhotoScene.portrait;
    if (_matches(value, <String>[
      "food",
      "pizza",
      "banana",
      "apple",
      "orange",
      "broccoli",
      "carrot",
      "sandwich",
      "hot dog",
      "cake",
      "donut",
      "plate",
      "bowl",
      "cup",
      "coffee",
      "espresso",
      "ice cream",
      "strawberry",
      "lemon",
      "bread",
    ])) {
      return PhotoScene.food;
    }
    if (_matches(value, <String>[
      "cat",
      "pet",
      "animal",
      "dog",
      "bird",
      "horse",
      "sheep",
      "cow",
      "elephant",
      "bear",
      "zebra",
      "giraffe",
      "retriever",
      "terrier",
      "poodle",
      "tabby",
      "kitten",
      "puppy",
      "rabbit",
      "hamster",
      "parrot",
    ])) {
      return PhotoScene.pet;
    }
    if (_matches(value, <String>[
      "mountain",
      "landscape",
      "scenery",
      "valley",
      "seashore",
      "lakeside",
      "volcano",
      "cliff",
      "waterfall",
      "alp",
      "promontory",
      "sandbar",
      "coral reef",
    ])) {
      return PhotoScene.landscape;
    }
    if (_matches(value, <String>[
      "palace",
      "architecture",
      "castle",
      "church",
      "monastery",
      "mosque",
      "building",
      "tower",
      "bridge",
      "cathedral",
      "library",
      "boathouse",
      "pagoda",
    ])) {
      return PhotoScene.architecture;
    }
    if (_matches(value, <String>[
      "flower",
      "daisy",
      "rose",
      "sunflower",
      "rapeseed",
      "orchid",
      "plant",
      "pot",
      "tree",
      "mushroom",
    ])) {
      return PhotoScene.plant;
    }
    return PhotoScene.unknown;
  }

  static bool _matches(String value, List<String> terms) => terms.any(
        (String term) =>
            RegExp('(^|[^a-z])${RegExp.escape(term)}([^a-z]|\u0024)')
                .hasMatch(value),
      );
}

class CompositionTarget {
  const CompositionTarget({
    required this.rect,
    required this.title,
    this.kind,
  });
  final Rect rect;
  final String title;

  /// The framing rule this target expresses, so the viewfinder can draw the
  /// matching reference lines (grid, symmetry axis) under it.
  final CompositionKind? kind;
}

/// Prefer a prominent central subject; retain it only while it remains a
/// credible candidate. A distant person must not steal a foreground food shot.
VisionDetection? selectPrimarySubject(List<VisionDetection> candidates,
    {VisionDetection? previous}) {
  double score(VisionDetection d) {
    final Rect? r = d.subjectRect;
    if (r == null || r.isEmpty || r.width * r.height < .015) return 0;
    return r.width *
        r.height *
        (1 - (r.center - const Offset(.5, .5)).distance * .6).clamp(.1, 1) *
        (d.confidence > 0 ? d.confidence : .6);
  }

  VisionDetection? best;
  double bestScore = 0;
  for (final VisionDetection candidate in candidates) {
    final double value = score(candidate);
    if (value > bestScore) {
      best = candidate;
      bestScore = value;
    }
  }
  final Rect? old = previous?.subjectRect;
  if (old != null) {
    for (final VisionDetection candidate in candidates) {
      final Rect? r = candidate.subjectRect;
      if (r == null ||
          candidate.scene != previous!.scene ||
          score(candidate) < bestScore * .8) {
        continue;
      }
      final Rect intersection = r.intersect(old);
      if (intersection.isEmpty) continue;
      final double area = intersection.width * intersection.height;
      if (area / (r.width * r.height + old.width * old.height - area) > .45) {
        return candidate;
      }
    }
  }
  return best;
}

/// Targets stay fixed for a scene, rather than chasing the current box.
/// The full/half body split is the one exception: locking it on the first
/// noisy frame makes the target permanently unreachable, and the user gets
/// "再靠近一点" / "稍微退后一点" forever. It follows the ankles with a short
/// hysteresis instead.
class AutoComposition {
  double? _portraitCenter;
  bool? _fullBody;
  int _fullBodyVotes = 0;

  void reset() {
    _portraitCenter = null;
    _fullBody = null;
    _fullBodyVotes = 0;
  }

  bool _resolveFullBody(VisionDetection detection) {
    final bool ankles = detection.pose?["leftAnkle"] != null ||
        detection.pose?["rightAnkle"] != null;
    final bool? locked = _fullBody;
    if (locked == null || locked == ankles) {
      _fullBody = ankles;
      _fullBodyVotes = 0;
      return ankles;
    }
    // A framing change has to survive a few frames: a single missed or
    // hallucinated ankle must not flip the target mid-shot.
    _fullBodyVotes += 1;
    if (_fullBodyVotes >= 6) {
      _fullBody = ankles;
      _fullBodyVotes = 0;
      return ankles;
    }
    return locked;
  }

  CompositionTarget target(
    PhotoScene scene,
    VisionDetection detection, {
    int peopleCount = 1,
  }) {
    if (peopleCount >= 2 && scene == PhotoScene.portrait) {
      return _groupTarget(peopleCount);
    }
    if (scene == PhotoScene.portrait) {
      _portraitCenter ??= (detection.subjectRect?.center.dx ?? 0.5) < 0.43
          ? 0.34
          : (detection.subjectRect?.center.dx ?? 0.5) > 0.57
              ? 0.66
              : 0.5;
      final bool fullBody = _resolveFullBody(detection);
      return CompositionTarget(
        rect: Rect.fromCenter(
          center: Offset(_portraitCenter!, 0.49),
          width: fullBody ? 0.38 : 0.54,
          height: fullBody ? 0.76 : 0.62,
        ),
        title: fullBody ? "全身人像 · 保留环境" : "半身人像 · 突出人物",
        kind: fullBody
            ? CompositionKind.fullBody
            : _portraitCenter == 0.5
                ? CompositionKind.halfBody
                : CompositionKind.thirds,
      );
    }
    return switch (scene) {
      PhotoScene.food => const CompositionTarget(
          rect: Rect.fromLTWH(0.17, 0.25, 0.66, 0.50),
          title: "美食构图 · 突出细节",
          kind: CompositionKind.center),
      PhotoScene.pet => const CompositionTarget(
          rect: Rect.fromLTWH(0.20, 0.22, 0.60, 0.56),
          title: "动物构图 · 留出视线空间",
          kind: CompositionKind.center),
      PhotoScene.plant => const CompositionTarget(
          rect: Rect.fromLTWH(0.22, 0.22, 0.56, 0.56),
          title: "花草构图 · 简洁背景",
          kind: CompositionKind.center),
      PhotoScene.architecture => const CompositionTarget(
          rect: Rect.fromLTWH(0.10, 0.14, 0.80, 0.72),
          title: "建筑取景 · 保留边缘",
          kind: CompositionKind.symmetry),
      PhotoScene.landscape => const CompositionTarget(
          rect: Rect.fromLTWH(0.06, 0.14, 0.88, 0.72),
          title: "风景取景 · 三分参考",
          kind: CompositionKind.thirds),
      _ => const CompositionTarget(
          rect: Rect.fromLTWH(0.22, 0.22, 0.56, 0.56),
          title: "主体构图 · 留出空间",
          kind: CompositionKind.center),
    };
  }

  /// 合影的自动目标：所有人并排，框的宽度按人数给，中心就是准星。
  static CompositionTarget _groupTarget(int peopleCount) {
    final FrameOccupancy occupancy = AutoFrame.occupancyForGroup(peopleCount);
    return CompositionTarget(
      rect: Rect.fromCenter(
        center: const Offset(0.5, 0.49),
        width: occupancy.width,
        height: occupancy.height,
      ),
      title: peopleCount > 2 ? "$peopleCount 人合影 · 都在画面里" : "两人合影 · 并排入镜",
      kind: CompositionKind.sideBySide,
    );
  }
}

/// Proportional zoom controller with a dead band and a bounded rate of change.
/// Uses both dimensions so tall subjects cannot be cropped to fill the width.
class AutoZoomPolicy {
  double? _proposal;
  DateTime? _since;
  DateTime? _lastCommand;

  void reset() {
    _proposal = null;
    _since = null;
    _lastCommand = null;
  }

  double? evaluate({
    required Rect? subject,
    required Rect target,
    required PhotoScene scene,
    required double current,
    required double min,
    required double max,
    required DateTime now,
  }) {
    final bool wideScene =
        scene == PhotoScene.landscape || scene == PhotoScene.architecture;
    if (max < min ||
        !current.isFinite ||
        (!wideScene && (subject == null || subject.isEmpty)) ||
        scene == PhotoScene.unknown) {
      _proposal = null;
      _since = null;
      return null;
    }
    final double fit = wideScene
        ? min / current
        : math.min(
            target.width / subject!.width, target.height / subject.height);
    if ((fit - 1).abs() < 0.13) {
      _proposal = null;
      _since = null;
      return null;
    }
    // Do not zoom in on an off-centre subject and crop it out of view.
    if (!wideScene &&
        fit > 1 &&
        (subject!.center - target.center).distance > 0.16) {
      _proposal = null;
      _since = null;
      return null;
    }
    final double desired =
        (current * fit).clamp(min, math.max(min, math.min(max, 3.0)));
    if ((desired - current).abs() < 0.035) return null;
    if (_proposal == null || (_proposal! - desired).abs() > 0.22) {
      _proposal = desired;
      _since = now;
      return null;
    }
    if (now.difference(_since!) < const Duration(milliseconds: 450) ||
        (_lastCommand != null &&
            now.difference(_lastCommand!) <
                const Duration(milliseconds: 150))) {
      return null;
    }
    _lastCommand = now;
    return (current + (desired - current).clamp(-0.075, 0.075)).clamp(min, max);
  }
}
