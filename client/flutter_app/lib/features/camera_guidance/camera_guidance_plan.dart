import "package:flutter/painting.dart";

import "pose_snapshot.dart";

/// One small action that the user can complete in the camera view.
///
/// The plan is intentionally made of simple actions instead of a long
/// natural-language prompt. The agent can create this structure remotely and
/// the phone can execute it without a network round trip for every frame.
class CameraGuidanceStep {
  const CameraGuidanceStep({
    required this.title,
    required this.instruction,
    required this.targetRect,
    this.nextInstruction = "",
    this.poseTemplate = PoseTemplateId.none,
    this.requireFaceForward = false,
    this.requiredStableMs = 700,
    this.subjectType = "person",
    this.requireSubject = true,
  });

  /// Parses one step of the server plan described in
  /// docs/design/mobile-camera-agent-guidance.md §8.1.
  factory CameraGuidanceStep.fromJson(
    Map<String, dynamic> json, {
    int fallbackOrder = 1,
  }) {
    final int order = (json["order"] as num?)?.toInt() ?? fallbackOrder;
    final String mode = (json["mode"] as String?) ?? "composition";
    final Map<String, dynamic>? overlay =
        (json["overlay"] as Map?)?.cast<String, dynamic>();
    final Map<String, dynamic>? rect =
        (overlay?["normalizedRect"] as Map?)?.cast<String, dynamic>();
    double bounded(String key, double fallback, double lower, double upper) {
      final dynamic raw = rect?[key];
      final double value = raw is num ? raw.toDouble() : fallback;
      return (value.isFinite ? value : fallback).clamp(lower, upper);
    }

    final double left = bounded("left", 0.29, 0, 0.95);
    final double top = bounded("top", 0.12, 0, 0.95);
    final double width = bounded("width", 0.42, 0.05, 1 - left);
    final double height = bounded("height", 0.76, 0.05, 1 - top);
    final Map<String, dynamic>? subject =
        (json["subject"] as Map?)?.cast<String, dynamic>();
    final String templateName =
        json["poseTemplateId"]?.toString() ?? "naturalStanding";
    return CameraGuidanceStep(
      title: "第 $order 张",
      instruction: (json["instruction"] as String?)?.trim().isNotEmpty == true
          ? (json["instruction"] as String).trim()
          : "对着虚线框按快门",
      targetRect: Rect.fromLTWH(left, top, width, height),
      poseTemplate: mode == "pose"
          ? PoseTemplateId.values.firstWhere(
              (PoseTemplateId t) => t.name == templateName,
              orElse: () => PoseTemplateId.naturalStanding)
          : PoseTemplateId.none,
      requireFaceForward: json["requireFaceForward"] == true,
      subjectType: subject?["type"]?.toString() ?? "person",
      requireSubject: subject?["required"] != false,
      requiredStableMs:
          ((json["requiredStableMs"] as num?)?.toInt() ?? 700).clamp(200, 5000),
    );
  }

  final String title;
  final String instruction;
  final Rect targetRect;
  final String nextInstruction;
  final PoseTemplateId poseTemplate;
  final bool requireFaceForward;

  /// How long the frame must stay aligned before the shutter is highlighted.
  final int requiredStableMs;
  final String subjectType;
  final bool requireSubject;
}

class CameraGuidancePlan {
  const CameraGuidancePlan({
    required this.steps,
    this.title = "辅助拍照",
    this.freeCapture = false,
    this.sessionId,
    this.planVersion = 1,
    this.mode = "composition",
    this.referenceImageUrl,
  });

  /// Builds a plan from the server payload (docs §8.1). Missing or malformed
  /// steps degrade to free capture instead of throwing.
  factory CameraGuidancePlan.fromJson(Map<String, dynamic> json) {
    final List<dynamic> rawSteps =
        (json["steps"] as List<dynamic>?) ?? const <dynamic>[];
    final List<CameraGuidanceStep> steps = <CameraGuidanceStep>[];
    for (int i = 0; i < rawSteps.length; i++) {
      final dynamic raw = rawSteps[i];
      if (raw is! Map) continue;
      steps.add(CameraGuidanceStep.fromJson(
        raw.cast<String, dynamic>(),
        fallbackOrder: i + 1,
      ));
    }
    return CameraGuidancePlan(
      steps: steps.isEmpty ? free.steps : steps,
      title: (json["title"] as String?) ?? "辅助拍照",
      freeCapture: steps.isEmpty,
      sessionId: json["sessionId"] as String?,
      planVersion: (json["planVersion"] as num?)?.toInt() ?? 1,
      mode: (json["mode"] as String?) ?? "composition",
      referenceImageUrl: json["referenceImageUrl"] as String?,
    );
  }

  final String title;
  final List<CameraGuidanceStep> steps;

  /// Free shooting has no required shots and no step progression: the user
  /// keeps the shutter at all times and guidance is purely advisory.
  final bool freeCapture;

  /// Present when the plan came from the agent; it identifies the shooting
  /// session in the protocol events.
  final String? sessionId;
  final int planVersion;
  final String mode;

  /// Optional reference frame the agent wants the user to match (docs §9.3).
  final String? referenceImageUrl;

  CameraGuidanceStep get firstStep => steps.first;

  /// The plan used when the user simply opens the camera. One open step, no
  /// framing box and no completion state, so it behaves like a normal camera.
  static CameraGuidancePlan get free => const CameraGuidancePlan(
        freeCapture: true,
        steps: <CameraGuidanceStep>[
          CameraGuidanceStep(
            title: "自由拍摄",
            instruction: "对准想拍的画面，随时按快门",
            targetRect: Rect.fromLTWH(0.29, 0.12, 0.42, 0.76),
          ),
        ],
      );

  static CameraGuidancePlan get demo => const CameraGuidancePlan(
        steps: <CameraGuidanceStep>[
          CameraGuidanceStep(
            title: "人物入景",
            instruction: "把人物放进虚线框",
            nextInstruction: "拍好后，我会继续告诉你下一步",
            targetRect: Rect.fromLTWH(0.27, 0.19, 0.46, 0.60),
          ),
          CameraGuidanceStep(
            title: "换一个角度",
            instruction: "向前走半步，让画面更有层次",
            nextInstruction: "让人物和参考轮廓重合",
            targetRect: Rect.fromLTWH(0.19, 0.23, 0.52, 0.54),
          ),
          CameraGuidanceStep(
            title: "补一张近景",
            instruction: "靠近一点，拍下人物表情",
            nextInstruction: "保持稳定，完成最后一张",
            targetRect: Rect.fromLTWH(0.30, 0.25, 0.40, 0.48),
            poseTemplate: PoseTemplateId.naturalStanding,
            requireFaceForward: true,
          ),
        ],
      );
}
