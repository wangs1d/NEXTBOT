import "package:flutter/painting.dart";

import "alignment_engine.dart";
import "composition_candidates.dart";
import "guide_geometry.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "vision/vision_detection.dart";
import "auto_composition.dart";

/// 引导流程所处的阶段。框只在 framing/zooming 显示，环在 aligning/locked 接管。
enum GuidePhase { recognizing, framing, zooming, aligning, locked }

enum CameraGuidanceStatus {
  initializing,
  recognizing,
  moving,
  aligned,
  ready,
  captured,
  completed,
  permissionDenied,
  error,
}

class CameraGuidanceState {
  const CameraGuidanceState({
    required this.status,
    this.stepIndex = 0,
    this.stepCount = 1,
    this.targetRect = defaultTargetRect,
    this.ringRect,
    this.showTargetGuide = false,
    this.detection,
    this.alignment,
    this.pose,
    this.scene,
    this.stabilityProgress = 0,
    this.errorMessage,
    this.sceneType = PhotoScene.unknown,
    this.compositionTitle = "正在观察画面",
    this.trackingFresh = false,
    this.zoomAdjusting = false,
    this.zoomCapped = false,
    this.horizonRadians = 0,
    this.compositionCandidates = const <CompositionCandidate>[],
    this.selectedComposition,
    this.activeCompositionKind,
    this.frameRect,
    this.stale = false,
    this.zoomSettling = false,
    this.anchor,
    this.subjectPoint,
    this.subjectOpacity = 0,
    this.phase = GuidePhase.recognizing,
  });

  /// Framing rule used when no plan is driving the session.
  static const Rect defaultTargetRect = Rect.fromLTWH(0.29, 0.12, 0.42, 0.76);

  /// The fixed reticle: exactly the middle of the viewfinder. The ring never
  /// moves while the user aims — the subject dot is what travels, and the
  /// dashed path points from that dot into this circle.
  static const Rect aimRect = Rect.fromLTWH(0.29, 0.12, 0.42, 0.76);

  final CameraGuidanceStatus status;

  /// Position in an agent-provided plan, or 0/1 for a free session.
  final int stepIndex;
  final int stepCount;

  /// Where the subject should sit for the current step.
  final Rect targetRect;

  /// Where the rainbow ring currently is, in normalized screen space. The ring
  /// is anchored to the tracked subject, so panning the phone slides it across
  /// the picture while the centre ball stays put. Null before anything is
  /// recognised, which is what makes "go find the ring" true.
  final Rect? ringRect;

  /// Show the planned or automatically selected composition once identified.
  final bool showTargetGuide;
  final VisionDetection? detection;
  final AlignmentResult? alignment;

  /// Pose coaching result for a plan step that asks for a specific stance.
  final PoseGuidanceResult? pose;
  final SceneGuidanceResult? scene;
  final double stabilityProgress;
  final String? errorMessage;
  final PhotoScene sceneType;
  final String compositionTitle;
  final bool trackingFresh;
  final bool zoomAdjusting;

  /// 镜头已经推到自动变焦的上限，目标框仍然填不满：靠变焦做不到，
  /// 只能让用户走近。
  final bool zoomCapped;
  final double horizonRadians;

  /// At most three framings that fit the current scene. Empty while the
  /// scene is still unknown.
  final List<CompositionCandidate> compositionCandidates;

  /// The framing the user picked, or null when the camera chose for them.
  final CompositionKind? selectedComposition;

  /// The framing rule actually driving the target box right now — the user's
  /// pick when there is one, otherwise the camera's automatic choice. The
  /// viewfinder draws the matching reference lines (grid, symmetry axis)
  /// under it; null means no rule is settled yet.
  final CompositionKind? activeCompositionKind;

  /// The recommended framing box (rectangle with rounded corners) drawn while
  /// the camera converges the zoom. Null when no subject is tracked.
  final Rect? frameRect;

  /// Detection went quiet. The guide stays on screen but stops claiming to be
  /// fresh; this is what keeps the target from vanishing between frames.
  final bool stale;

  /// The camera is walking the zoom towards [frameRect].
  final bool zoomSettling;

  /// 固定目标锚点。环只由它决定，检测结果不许改它。
  final GuideAnchor? anchor;

  /// 滤波后的主体中心（归一化）。环固定，点跟随主体。
  final Offset? subjectPoint;

  /// 主体点的可见度，0..1。丢检时按时间衰减，而不是让环消失。
  final double subjectOpacity;

  /// 当前引导阶段。
  final GuidePhase phase;

  /// A lighting or shake problem bad enough to wreck the shot. This is the
  /// only thing the UI paints red.
  bool get hasRuinedShotWarning => scene?.severity == SceneSeverity.ruinsShot;

  /// The candidate the user picked, if it is still offered.
  CompositionCandidate? get selectedCandidate {
    if (selectedComposition == null) return null;
    for (final CompositionCandidate candidate in compositionCandidates) {
      if (candidate.kind == selectedComposition) return candidate;
    }
    return null;
  }

  /// The shutter is available whenever the camera can take a picture.
  /// Guidance never blocks a shot: a slightly off frame is still the user's
  /// photo to take.
  bool get canCapture =>
      status != CameraGuidanceStatus.initializing &&
      status != CameraGuidanceStatus.permissionDenied &&
      status != CameraGuidanceStatus.error;

  /// The coached shot is at its best moment. This only highlights the shutter,
  /// it does not gate it.
  bool get guidanceReady => status == CameraGuidanceStatus.ready;

  /// The centre ball has been steered into the ring. This is the moment the
  /// reference/target picture is revealed.
  bool get targetFound =>
      alignment?.withinRing == true ||
      status == CameraGuidanceStatus.aligned ||
      status == CameraGuidanceStatus.ready;

  CameraGuidanceState copyWith({
    CameraGuidanceStatus? status,
    int? stepIndex,
    int? stepCount,
    Rect? targetRect,
    Rect? ringRect,
    bool clearRingRect = false,
    bool? showTargetGuide,
    VisionDetection? detection,
    AlignmentResult? alignment,
    PoseGuidanceResult? pose,
    SceneGuidanceResult? scene,
    double? stabilityProgress,
    String? errorMessage,
    bool clearPose = false,
    bool clearScene = false,
    bool clearDetection = false,
    PhotoScene? sceneType,
    String? compositionTitle,
    bool? trackingFresh,
    bool? zoomAdjusting,
    bool? zoomCapped,
    double? horizonRadians,
    List<CompositionCandidate>? compositionCandidates,
    CompositionKind? selectedComposition,
    bool clearSelectedComposition = false,
    CompositionKind? activeCompositionKind,
    bool clearActiveComposition = false,
    Rect? frameRect,
    bool clearFrameRect = false,
    bool? stale,
    bool? zoomSettling,
    GuideAnchor? anchor,
    bool clearAnchor = false,
    Offset? subjectPoint,
    bool clearSubjectPoint = false,
    double? subjectOpacity,
    GuidePhase? phase,
  }) {
    return CameraGuidanceState(
      status: status ?? this.status,
      stepIndex: stepIndex ?? this.stepIndex,
      stepCount: stepCount ?? this.stepCount,
      targetRect: targetRect ?? this.targetRect,
      ringRect: clearRingRect ? null : ringRect ?? this.ringRect,
      showTargetGuide: showTargetGuide ?? this.showTargetGuide,
      detection: clearDetection ? null : detection ?? this.detection,
      alignment: alignment ?? this.alignment,
      pose: clearPose ? null : pose ?? this.pose,
      scene: clearScene ? null : scene ?? this.scene,
      stabilityProgress: stabilityProgress ?? this.stabilityProgress,
      errorMessage: errorMessage ?? this.errorMessage,
      sceneType: sceneType ?? this.sceneType,
      compositionTitle: compositionTitle ?? this.compositionTitle,
      trackingFresh: trackingFresh ?? this.trackingFresh,
      zoomAdjusting: zoomAdjusting ?? this.zoomAdjusting,
      zoomCapped: zoomCapped ?? this.zoomCapped,
      horizonRadians: horizonRadians ?? this.horizonRadians,
      compositionCandidates:
          compositionCandidates ?? this.compositionCandidates,
      selectedComposition: clearSelectedComposition
          ? null
          : selectedComposition ?? this.selectedComposition,
      activeCompositionKind: clearActiveComposition
          ? null
          : activeCompositionKind ?? this.activeCompositionKind,
      frameRect: clearFrameRect ? null : frameRect ?? this.frameRect,
      stale: stale ?? this.stale,
      zoomSettling: zoomSettling ?? this.zoomSettling,
      anchor: clearAnchor ? null : anchor ?? this.anchor,
      subjectPoint:
          clearSubjectPoint ? null : subjectPoint ?? this.subjectPoint,
      subjectOpacity: subjectOpacity ?? this.subjectOpacity,
      phase: phase ?? this.phase,
    );
  }
}
