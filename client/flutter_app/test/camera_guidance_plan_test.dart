import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_plan.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
import "package:nextbot/features/camera_guidance/pose_snapshot.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

class _SilentEngine implements RealtimeVisionEngine {
  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async =>
      VisionDetection.lost;

  @override
  Future<void> dispose() async {}
}

CameraImage _frame() => CameraImage.fromPlatformInterface(
      CameraImageData(
        format: const CameraImageFormat(ImageFormatGroup.yuv420, raw: 35),
        height: 1,
        width: 1,
        planes: <CameraImagePlane>[
          CameraImagePlane(
            bytes: Uint8List.fromList(<int>[0]),
            bytesPerRow: 1,
            bytesPerPixel: 1,
            height: 1,
            width: 1,
          ),
        ],
      ),
    );

const Map<String, dynamic> _serverPlan = <String, dynamic>{
  "version": 1,
  "sessionId": "photo-session-001",
  "planVersion": 3,
  "mode": "composition",
  "referenceImageUrl": "https://example.com/ref.jpg",
  "steps": <dynamic>[
    <String, dynamic>{
      "order": 1,
      "mode": "composition",
      "instruction": "让人物位于画面左侧三分之一处",
      "subject": <String, dynamic>{"type": "person", "count": 1},
      "overlay": <String, dynamic>{
        "type": "target_box",
        "normalizedRect": <String, dynamic>{
          "left": 0.10,
          "top": 0.22,
          "width": 0.38,
          "height": 0.58,
        },
      },
      "requiredStableMs": 800,
    },
    <String, dynamic>{
      "order": 2,
      "mode": "pose",
      "instruction": "靠近一点，站直",
    },
  ],
};

void main() {
  test("parses the server plan payload", () {
    final CameraGuidancePlan plan = CameraGuidancePlan.fromJson(_serverPlan);

    expect(plan.sessionId, "photo-session-001");
    expect(plan.planVersion, 3);
    expect(plan.mode, "composition");
    expect(plan.referenceImageUrl, "https://example.com/ref.jpg");
    expect(plan.freeCapture, isFalse);
    expect(plan.steps.length, 2);
    expect(plan.steps.first.instruction, "让人物位于画面左侧三分之一处");
    expect(plan.steps.first.targetRect.left, 0.10);
    expect(plan.steps.first.targetRect.width, 0.38);
    expect(plan.steps.first.requiredStableMs, 800);
  });

  test("pose steps request a stance template", () {
    final CameraGuidancePlan plan = CameraGuidancePlan.fromJson(_serverPlan);

    expect(plan.steps[1].poseTemplate, PoseTemplateId.naturalStanding);
    expect(plan.steps[0].poseTemplate, PoseTemplateId.none);
  });

  test("an empty plan degrades to free capture", () {
    final CameraGuidancePlan plan =
        CameraGuidancePlan.fromJson(<String, dynamic>{"steps": <dynamic>[]});

    expect(plan.freeCapture, isTrue);
    expect(plan.steps.length, 1);
  });

  test("a plan drives the target box and advances shot by shot", () async {
    final CameraGuidancePlan plan = CameraGuidancePlan.fromJson(_serverPlan);
    final CameraGuidanceController controller = CameraGuidanceController(
      plan: plan,
      visionEngine: _SilentEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    controller.submitFrame(_frame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.state.showTargetGuide, isTrue);
    expect(controller.state.stepCount, 2);
    expect(controller.state.stepIndex, 0);

    await controller.recordCapture();
    await Future<void>.delayed(const Duration(milliseconds: 600));
    expect(controller.state.stepIndex, 1);
    expect(controller.state.targetRect.left, 0.29, reason: "step 2 has no box");

    await controller.recordCapture();
    await Future<void>.delayed(const Duration(milliseconds: 600));
    expect(controller.state.status, CameraGuidanceStatus.completed);
    controller.dispose();
  });

  test("free capture always shows the aim ring", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SilentEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    // The assisted camera must show its target before anything is detected;
    // an empty frame without a ring is what looked like an unwired feature.
    expect(controller.state.showTargetGuide, isTrue);
    controller.submitFrame(_frame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.state.showTargetGuide, isTrue);
    expect(controller.state.stepCount, 1);
    controller.dispose();
  });
}
