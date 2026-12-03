import "dart:async";

import "package:camera/camera.dart";
import "package:flutter/foundation.dart";

import "alignment_engine.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_state.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "stability_tracker.dart";
import "vision/mock_vision_engine.dart";
import "vision/realtime_vision_engine.dart";
import "vision/vision_detection.dart";

/// Coordinates local detection, alignment and the multi-shot state machine.
///
/// It deliberately contains no widget code. This makes the rules testable and
/// lets a future native detector replace [RealtimeVisionEngine] independently.
class CameraGuidanceController extends ChangeNotifier {
  CameraGuidanceController({
    CameraGuidancePlan? plan,
    RealtimeVisionEngine? visionEngine,
    AlignmentEngine? alignmentEngine,
    StabilityTracker? stabilityTracker,
    PoseGuidanceEngine? poseEngine,
    SceneGuidanceEngine? sceneEngine,
    DateTime Function()? now,
    this.analysisInterval = const Duration(milliseconds: 120),
  })  : plan = plan ?? CameraGuidancePlan.demo,
        visionEngine = visionEngine ?? MockVisionEngine(),
        alignmentEngine = alignmentEngine ?? const AlignmentEngine(),
        stabilityTracker = stabilityTracker ?? StabilityTracker(),
        poseEngine = poseEngine ?? const PoseGuidanceEngine(),
        sceneEngine = sceneEngine ?? const SceneGuidanceEngine(),
        _now = now ?? DateTime.now {
    final CameraGuidanceStep first = this.plan.firstStep;
    _state = CameraGuidanceState(
      status: CameraGuidanceStatus.initializing,
      stepIndex: 0,
      stepCount: this.plan.steps.length,
      targetRect: first.targetRect,
    );
  }

  final CameraGuidancePlan plan;
  final RealtimeVisionEngine visionEngine;
  final AlignmentEngine alignmentEngine;
  final StabilityTracker stabilityTracker;
  final PoseGuidanceEngine poseEngine;
  final SceneGuidanceEngine sceneEngine;
  final Duration analysisInterval;
  final DateTime Function() _now;

  late CameraGuidanceState _state;
  DateTime? _lastAnalyzedAt;
  bool _analysisInFlight = false;
  bool _disposed = false;
  int _capturedCount = 0;

  CameraGuidanceState get state => _state;
  int get capturedCount => _capturedCount;
  CameraGuidanceStep get currentStep => plan.steps[_state.stepIndex];
  bool get isLastStep => _state.stepIndex == plan.steps.length - 1;

  Future<void> initialize() async {
    try {
      await visionEngine.initialize();
      _setState(_state.copyWith(status: CameraGuidanceStatus.recognizing));
    } catch (_) {
      _setState(_state.copyWith(
        status: CameraGuidanceStatus.error,
        errorMessage: "视觉引导暂时不可用",
      ));
    }
  }

  /// Called from the camera image stream. Work is throttled so the model does
  /// not compete with the camera preview or UI rendering.
  void submitFrame(CameraImage frame) {
    if (_disposed || _analysisInFlight) return;
    if (_state.status == CameraGuidanceStatus.captured ||
        _state.status == CameraGuidanceStatus.completed ||
        _state.status == CameraGuidanceStatus.error) {
      return;
    }
    final DateTime now = _now();
    if (_lastAnalyzedAt != null &&
        now.difference(_lastAnalyzedAt!) < analysisInterval) {
      return;
    }
    _lastAnalyzedAt = now;
    _analysisInFlight = true;
    unawaited(_analyze(frame));
  }

  Future<void> _analyze(CameraImage frame) async {
    try {
      final VisionDetection? detection = await visionEngine.analyze(frame);
      if (_disposed || detection == null) return;
      final AlignmentResult result = alignmentEngine.evaluate(
        target: currentStep.targetRect,
        subject: detection.hasSubject ? detection.subjectRect : null,
        horizonRadians: detection.horizonRadians,
      );
      final DateTime now = _now();
      final PoseGuidanceResult? pose = poseEngine.evaluate(
        template: currentStep.poseTemplate,
        pose: detection.pose,
        requireFaceForward: currentStep.requireFaceForward,
      );
      final SceneGuidanceResult? scene = sceneEngine.evaluate(
        detection.sceneSignals,
      );
      final bool poseAligned = pose?.isMatched ?? true;
      final bool sceneAligned = scene == null;
      final bool fullyAligned = result.isAligned && poseAligned && sceneAligned;
      final bool stable = stabilityTracker.update(
        aligned: fullyAligned,
        now: now,
      );
      final CameraGuidanceStatus status;
      if (stable) {
        status = CameraGuidanceStatus.ready;
      } else if (fullyAligned) {
        status = CameraGuidanceStatus.aligned;
      } else if (result.direction == GuidanceDirection.findSubject) {
        status = CameraGuidanceStatus.recognizing;
      } else {
        status = CameraGuidanceStatus.moving;
      }
      _setState(_state.copyWith(
        status: status,
        detection: detection,
        alignment: result,
        pose: pose,
        scene: scene,
        stabilityProgress: fullyAligned
            ? stabilityTracker.progressAt(now)
            : scene?.progress ?? pose?.progress ?? result.progress,
      ));
    } finally {
      _analysisInFlight = false;
    }
  }

  /// Moves to the next planned shot after the current image has been saved.
  Future<void> recordCapture() async {
    if (_state.status != CameraGuidanceStatus.ready || _disposed) return;
    _capturedCount += 1;
    _setState(_state.copyWith(status: CameraGuidanceStatus.captured));
    if (isLastStep) {
      _setState(_state.copyWith(status: CameraGuidanceStatus.completed));
      return;
    }
    await Future<void>.delayed(const Duration(milliseconds: 850));
    if (_disposed) return;
    final int nextIndex = _state.stepIndex + 1;
    stabilityTracker.reset();
    _setState(CameraGuidanceState(
      status: CameraGuidanceStatus.recognizing,
      stepIndex: nextIndex,
      stepCount: plan.steps.length,
      targetRect: plan.steps[nextIndex].targetRect,
    ));
  }

  void setPermissionDenied() {
    _setState(_state.copyWith(status: CameraGuidanceStatus.permissionDenied));
  }

  void setError(String message) {
    _setState(_state.copyWith(
      status: CameraGuidanceStatus.error,
      errorMessage: message,
    ));
  }

  void _setState(CameraGuidanceState next) {
    if (_disposed) return;
    _state = next;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(visionEngine.dispose());
    super.dispose();
  }
}
