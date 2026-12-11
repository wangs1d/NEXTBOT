import "dart:math" as math;

import "package:flutter/painting.dart";

import "pose_snapshot.dart";

export "pose_snapshot.dart";

/// 这条指令该由谁做：拿手机的人，还是被拍的人。
///
/// "站侧一点"是被拍的人要做的，"手机压低一点"是拍摄者要做的。混在一起
/// 说，拍摄者会替被拍的人动，画面反而更乱。
enum PoseActor { subject, shooter }

/// 一条姿势提示：一句话 + 做的人 + 要动的关节。
///
/// [highlightJoints] 用来在画面上把"要调整的地方"点亮，[highlightBones]
/// 是这一段的连线（比如"手臂"这条）。
class PoseCue {
  const PoseCue({
    required this.message,
    required this.actor,
    this.joints = const <String>[],
    this.bones = const <List<String>>[],
  });

  final String message;
  final PoseActor actor;
  final List<String> joints;
  final List<List<String>> bones;

  PoseCue withActor(PoseActor value) => PoseCue(
        message: message,
        actor: value,
        joints: joints,
        bones: bones,
      );
}

class PoseGuidanceResult {
  const PoseGuidanceResult({
    required this.isMatched,
    required this.message,
    required this.progress,
    this.actor = PoseActor.subject,
    this.joints = const <String>[],
    this.bones = const <List<String>>[],
    this.template = PoseTemplateId.none,
  });

  final bool isMatched;
  final String message;
  final double progress;

  /// 这句话该谁做。
  final PoseActor actor;

  /// 待调整的关节（画面高亮）。
  final List<String> joints;

  /// 待调整的骨架段。
  final List<List<String>> bones;

  /// 正在检查的模板，课程卡和口播用它挑措辞。
  final PoseTemplateId template;

  /// 完整的一句话："被拍的人：…" / "拍摄者：…"。
  String get spoken => switch (actor) {
        PoseActor.subject => message,
        PoseActor.shooter => "手机这边：$message",
      };

  PoseGuidanceResult withActor(PoseActor value) => PoseGuidanceResult(
        isMatched: isMatched,
        message: message,
        progress: progress,
        actor: value,
        joints: joints,
        bones: bones,
        template: template,
      );
}

/// 轻量姿势检查：只用骨架算关节角，不出声就什么都不说。
///
/// 原则不变：姿势只提示，不拦快门。这里的每一条只回答"这个人现在的样子
/// 像不像这个动作"，以及"如果要更像，该动哪里"。
class PoseGuidanceEngine {
  const PoseGuidanceEngine();

  /// 自由人像默认检查的模板：最自然、最不容易被讨厌的那一个。
  static const PoseTemplateId freeCaptureDefault =
      PoseTemplateId.naturalStanding;

  /// 从当前骨架猜一个最贴合的模板（自由拍摄里没人指定动作时用）。
  static PoseTemplateId guess(PoseSnapshot? pose) {
    if (pose == null) return PoseTemplateId.none;
    final PoseAngles angles = pose.angles;
    final double? widening = angles.shoulderWidening;
    if (widening != null && widening < 0.62) return PoseTemplateId.profile;
    if (pose.faceDirection == FaceDirection.right ||
        pose.faceDirection == FaceDirection.left) {
      return PoseTemplateId.lookingBack;
    }
    return PoseTemplateId.naturalStanding;
  }

  PoseGuidanceResult? evaluate({
    required PoseTemplateId template,
    required PoseSnapshot? pose,
    bool requireFaceForward = false,
  }) {
    if (template == PoseTemplateId.none && !requireFaceForward) return null;
    if (pose == null) {
      return const PoseGuidanceResult(
        isMatched: false,
        message: "让人物完整入镜",
        progress: 0,
        actor: PoseActor.shooter,
      );
    }
    if (requireFaceForward && pose.faceDirection != FaceDirection.front) {
      return PoseGuidanceResult(
        isMatched: false,
        message: "让脸转向镜头",
        progress: 0.35,
        joints: const <String>["nose", "leftEye", "rightEye"],
        template: template,
      );
    }

    final PoseCue? cue = switch (template) {
      PoseTemplateId.none => null,
      PoseTemplateId.naturalStanding => _naturalStanding(pose),
      PoseTemplateId.walking => _walking(pose),
      PoseTemplateId.sitting => _sitting(pose),
      PoseTemplateId.handsOnHips => _handsOnHips(pose),
      PoseTemplateId.profile => _profile(pose),
      PoseTemplateId.lookingBack => _lookingBack(pose),
      PoseTemplateId.chinRest => _chinRest(pose),
      PoseTemplateId.leaningWall => _leaningWall(pose),
    };
    if (cue == null) {
      return PoseGuidanceResult(
        isMatched: true,
        message: "动作合适，保持住",
        progress: 1,
        template: template,
      );
    }
    return PoseGuidanceResult(
      isMatched: false,
      message: cue.message,
      progress: 0.55,
      actor: cue.actor,
      joints: cue.joints,
      bones: cue.bones,
      template: template,
    );
  }

  // --------------------------------------------------------------------
  // 每个模板：返回 null 表示做到位了，否则告诉用户该动哪里。
  // --------------------------------------------------------------------

  PoseCue? _naturalStanding(PoseSnapshot pose) {
    final PoseLandmark? leftShoulder = pose["leftShoulder"];
    final PoseLandmark? rightShoulder = pose["rightShoulder"];
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    if (leftShoulder == null ||
        rightShoulder == null ||
        leftHip == null ||
        rightHip == null) {
      return const PoseCue(
        message: "让她的肩膀和胯都进画面",
        actor: PoseActor.shooter,
        joints: <String>[
          "leftShoulder",
          "rightShoulder",
          "leftHip",
          "rightHip"
        ],
      );
    }
    final double shoulderTilt =
        (rightShoulder.point.dy - leftShoulder.point.dy).abs();
    if (shoulderTilt >= 0.08) {
      return PoseCue(
        message: "肩膀有点歪，放平一点",
        actor: PoseActor.subject,
        joints: <String>[
          rightShoulder.point.dy > leftShoulder.point.dy
              ? "rightShoulder"
              : "leftShoulder",
        ],
        bones: const <List<String>>[
          <String>["leftShoulder", "rightShoulder"],
        ],
      );
    }
    final double hipTilt = (rightHip.point.dy - leftHip.point.dy).abs();
    if (hipTilt >= 0.10) {
      return PoseCue(
        message: "重心放匀，让胯摆正",
        actor: PoseActor.subject,
        joints: <String>[
          rightHip.point.dy > leftHip.point.dy ? "rightHip" : "leftHip",
        ],
        bones: const <List<String>>[
          <String>["leftHip", "rightHip"],
        ],
      );
    }
    return null;
  }

  PoseCue? _walking(PoseSnapshot pose) {
    final PoseLandmark? left = pose["leftAnkle"];
    final PoseLandmark? right = pose["rightAnkle"];
    if (left == null || right == null) {
      return const PoseCue(
        message: "把脚也拍进来",
        actor: PoseActor.shooter,
        joints: <String>["leftAnkle", "rightAnkle"],
      );
    }
    if ((left.point.dx - right.point.dx).abs() > 0.12) return null;
    return const PoseCue(
      message: "迈开一步，动作自然一点",
      actor: PoseActor.subject,
      joints: <String>["leftAnkle", "rightAnkle"],
      bones: <List<String>>[
        <String>["leftHip", "leftKnee", "leftAnkle"],
        <String>["rightHip", "rightKnee", "rightAnkle"],
      ],
    );
  }

  PoseCue? _sitting(PoseSnapshot pose) {
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    final PoseLandmark? leftKnee = pose["leftKnee"];
    final PoseLandmark? rightKnee = pose["rightKnee"];
    if (leftHip == null ||
        rightHip == null ||
        leftKnee == null ||
        rightKnee == null) {
      return const PoseCue(
        message: "把膝盖也拍进来",
        actor: PoseActor.shooter,
        joints: <String>["leftKnee", "rightKnee"],
      );
    }
    if (leftKnee.point.dy - leftHip.point.dy > 0.04 &&
        rightKnee.point.dy - rightHip.point.dy > 0.04) {
      return null;
    }
    return const PoseCue(
      message: "坐直一点，膝盖放松",
      actor: PoseActor.subject,
      joints: <String>["leftKnee", "rightKnee"],
      bones: <List<String>>[
        <String>["leftHip", "leftKnee"],
        <String>["rightHip", "rightKnee"],
      ],
    );
  }

  PoseCue? _handsOnHips(PoseSnapshot pose) {
    final PoseLandmark? leftWrist = pose["leftWrist"];
    final PoseLandmark? rightWrist = pose["rightWrist"];
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    if (leftWrist == null ||
        rightWrist == null ||
        leftHip == null ||
        rightHip == null) {
      return const PoseCue(
        message: "手放在腰间，把手拍进来",
        actor: PoseActor.shooter,
        joints: <String>["leftWrist", "rightWrist"],
      );
    }
    final bool left = _near(leftWrist.point, leftHip.point);
    final bool right = _near(rightWrist.point, rightHip.point);
    if (left && right) return null;
    return PoseCue(
      message: left || right ? "另一只手也放到腰间" : "双手放在腰间",
      actor: PoseActor.subject,
      joints: <String>[
        if (!left) "leftWrist",
        if (!right) "rightWrist",
      ],
      bones: <List<String>>[
        if (!left) <String>["leftShoulder", "leftElbow", "leftWrist"],
        if (!right) <String>["rightShoulder", "rightElbow", "rightWrist"],
      ],
    );
  }

  /// 侧身：两个肩膀几乎重合。
  PoseCue? _profile(PoseSnapshot pose) {
    final double? widening = pose.angles.shoulderWidening;
    if (widening == null) {
      return const PoseCue(
        message: "让她的肩膀进画面",
        actor: PoseActor.shooter,
        joints: <String>["leftShoulder", "rightShoulder"],
      );
    }
    if (widening < 0.62) return null;
    return const PoseCue(
      message: "侧一点身，别正对着镜头",
      actor: PoseActor.subject,
      joints: <String>["leftShoulder", "rightShoulder", "leftHip", "rightHip"],
      bones: <List<String>>[
        <String>["leftShoulder", "rightShoulder"],
        <String>["leftHip", "rightHip"],
      ],
    );
  }

  /// 回头：脸要转过来。
  PoseCue? _lookingBack(PoseSnapshot pose) {
    if (pose.faceDirection == FaceDirection.unknown) {
      return const PoseCue(
        message: "把头转过来，让脸露出来",
        actor: PoseActor.subject,
        joints: <String>["nose", "leftEar", "rightEar"],
      );
    }
    if (pose.faceDirection != FaceDirection.front) return null;
    return const PoseCue(
      message: "再回头一点，露出侧脸",
      actor: PoseActor.subject,
      joints: <String>["nose", "leftEar", "rightEar"],
    );
  }

  /// 托腮：至少一只手贴到脸旁。
  PoseCue? _chinRest(PoseSnapshot pose) {
    final PoseAngles angles = pose.angles;
    final double? left = angles.leftHandToFace;
    final double? right = angles.rightHandToFace;
    if (left == null && right == null) {
      return const PoseCue(
        message: "把手拍进来，才好托腮",
        actor: PoseActor.shooter,
        joints: <String>["leftWrist", "rightWrist"],
      );
    }
    final bool cheek = (left ?? 1) < 0.09 || (right ?? 1) < 0.09;
    if (cheek) return null;
    return const PoseCue(
      message: "一只手托住下巴，手肘自然垂下",
      actor: PoseActor.subject,
      joints: <String>["leftWrist", "rightWrist"],
      bones: <List<String>>[
        <String>["leftShoulder", "leftElbow", "leftWrist"],
        <String>["rightShoulder", "rightElbow", "rightWrist"],
      ],
    );
  }

  /// 靠墙：肩线和髋线一起向一侧倾，重心落在一边。
  PoseCue? _leaningWall(PoseSnapshot pose) {
    final PoseLandmark? leftShoulder = pose["leftShoulder"];
    final PoseLandmark? rightShoulder = pose["rightShoulder"];
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    if (leftShoulder == null ||
        rightShoulder == null ||
        leftHip == null ||
        rightHip == null) {
      return const PoseCue(
        message: "让她全身进画面，靠墙的姿势才看得清",
        actor: PoseActor.shooter,
      );
    }
    final double tilt = ((rightShoulder.point.dy - leftShoulder.point.dy) +
            (rightHip.point.dy - leftHip.point.dy)) /
        2;
    if (tilt.abs() >= 0.05) return null;
    return const PoseCue(
      message: "身体往一边靠一点，重心放在一条腿上",
      actor: PoseActor.subject,
      joints: <String>["leftHip", "rightHip"],
      bones: <List<String>>[
        <String>["leftShoulder", "rightShoulder"],
        <String>["leftHip", "rightHip"],
      ],
    );
  }

  bool _near(Offset a, Offset b) => (a - b).distance < 0.12;

  /// 关节角工具：[angle] 是 (a, b, c) 在 b 处的夹角（弧度）。
  static double angle(Offset a, Offset center, Offset b) =>
      PoseAngles.angle(a, center, b);

  /// 模板的中文名，口播和课程卡用。
  static String label(PoseTemplateId template) => switch (template) {
        PoseTemplateId.none => "自然",
        PoseTemplateId.naturalStanding => "自然站姿",
        PoseTemplateId.walking => "走动",
        PoseTemplateId.sitting => "坐姿",
        PoseTemplateId.handsOnHips => "叉腰",
        PoseTemplateId.profile => "侧身",
        PoseTemplateId.lookingBack => "回头",
        PoseTemplateId.chinRest => "托腮",
        PoseTemplateId.leaningWall => "靠墙",
      };

  /// 弧度 → 度，日志和测试里看得习惯。
  static double degrees(double radians) => radians * 180 / math.pi;
}
