import "package:flutter/painting.dart";

import "pose_guidance.dart";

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
  });

  final String title;
  final String instruction;
  final Rect targetRect;
  final String nextInstruction;
  final PoseTemplateId poseTemplate;
  final bool requireFaceForward;
}

class CameraGuidancePlan {
  const CameraGuidancePlan({
    required this.steps,
    this.title = "辅助拍照",
  });

  final String title;
  final List<CameraGuidanceStep> steps;

  CameraGuidanceStep get firstStep => steps.first;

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
