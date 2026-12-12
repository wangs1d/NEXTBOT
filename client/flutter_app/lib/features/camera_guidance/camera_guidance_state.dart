import "package:flutter/painting.dart";

import "alignment_engine.dart";
import "composition_candidates.dart";
import "crosshair_geometry.dart";
import "guide_geometry.dart";
import "horizon_guide.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "vision/vision_detection.dart";
import "auto_composition.dart";

export "horizon_guide.dart";

/// 引导流程所处的阶段。框只在 framing/zooming 显示，环在 aligning/locked 接管。
enum GuidePhase { recognizing, framing, zooming, aligning, locked }

/// 画面里有什么。它决定屏幕中心画的是什么：
/// * [subject]：有主体（人、宠物、美食、花、静物）。中心是固定的准星，
///   人身上才是彩色目标环，提示语是"把准星对准她"。
/// * [scenery]：风景/建筑。没有"对准谁"这回事，画两条线让用户把手机的
///   实时水平线和目标地平线重合；点一下要拍的东西才会出现目标环。
enum SceneMode { none, subject, scenery }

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
    this.mode = SceneMode.none,
    this.aimPoint,
    this.aimOpacity = 0,
    this.targetRingCenter,
    this.ringAligned = false,
    this.crosshair = const Offset(0.5, 0.35),
    this.nudge = CrosshairNudge.none,
    this.targetLost = false,
    this.sceneAimLine = false,
    this.visible = const Rect.fromLTWH(0, 0, 1, 1),
    this.mirrored = false,
    this.peopleCount = 1,
    this.horizonGuide,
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

  /// 画面类型，决定屏幕上画框、画人身上的环，还是画地平线。
  final SceneMode mode;

  /// 身上真正该对准的点（两眼中点，归一化）。准星固定在屏幕中心，这个
  /// 点是它要送到的地方；它和 [subjectRect] 的中心不同，拍半身时后者落在
  /// 胸口。
  final Offset? aimPoint;

  /// 对准点的可见度，0..1，丢检时衰减而不是闪没。
  final double aimOpacity;

  /// 人身上的彩色目标环（归一化像素坐标，请用 [targetRingNormalized]）。
  /// 风景里没有主体时为空；用户点选了要拍的东西后，它是跟踪到的位置。
  final Offset? targetRingCenter;

  /// 目标环正落在屏幕中心的准星里。
  /// 目标环正落在屏幕准星里（准星对准了她）。
  final bool ringAligned;

  /// 准星在画面上的位置（归一化）。人像放在上三分线，横屏放在可见区域正中。
  final Offset crosshair;

  /// 准星需要往哪挪才落到目标环上。画面上是一条从准星指向环的线。
  final CrosshairNudge nudge;

  /// 用户点选的目标跟丢了：环不画，提示"再点一下要拍的主体"。
  final bool targetLost;

  /// 风景里还没有目标：屏幕上画两条地平线（目标虚线 + 手机实时水平线），
  /// 让人把手机转到两条线重合；这时中心只画准星，不画目标环。
  final bool sceneAimLine;

  /// 相机画面里真正看得见的区域（0..1，相对整幅画面）。准星、地平线都在
  /// 这块区域里定位，而不是整幅画面的正中。
  final Rect visible;

  /// 前置摄像头镜像：画出来的准星和环要和用户看到的画面一致。
  final bool mirrored;

  /// 画面里的人数（合影时 ≥ 2）。构图候选据此换成"并排 / 对称"。
  final int peopleCount;

  /// 风景的三分提示：往上或往下一点，让地平线落到三分线上。没有就是 null。
  final HorizonNudge? horizonGuide;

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

  /// 模型认为这是这条建议的最好时机。它只影响提示（文字、颜色、振动、
  /// 语音），不拦快门：拍不拍始终是用户的事。
  bool get guidanceReady => status == CameraGuidanceStatus.ready;

  /// 目标环在画面上的位置（归一化）。主体模式下它贴在人对准点上；风景
  /// 模式下贴在用户点选的目标上；没有目标时为空。
  Offset? get targetRingNormalized => targetRingCenter;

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
    SceneMode? mode,
    Offset? aimPoint,
    bool clearAimPoint = false,
    double? aimOpacity,
    Offset? targetRingCenter,
    bool clearTargetRing = false,
    bool? ringAligned,
    Offset? crosshair,
    CrosshairNudge? nudge,
    bool? targetLost,
    bool? sceneAimLine,
    Rect? visible,
    bool? mirrored,
    int? peopleCount,
    HorizonNudge? horizonGuide,
    bool clearHorizonGuide = false,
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
      mode: mode ?? this.mode,
      aimPoint: clearAimPoint ? null : aimPoint ?? this.aimPoint,
      aimOpacity: aimOpacity ?? this.aimOpacity,
      targetRingCenter:
          clearTargetRing ? null : targetRingCenter ?? this.targetRingCenter,
      ringAligned: ringAligned ?? this.ringAligned,
      crosshair: crosshair ?? this.crosshair,
      nudge: nudge ?? this.nudge,
      targetLost: targetLost ?? this.targetLost,
      sceneAimLine: sceneAimLine ?? this.sceneAimLine,
      visible: visible ?? this.visible,
      mirrored: mirrored ?? this.mirrored,
      peopleCount: peopleCount ?? this.peopleCount,
      horizonGuide:
          clearHorizonGuide ? null : horizonGuide ?? this.horizonGuide,
    );
  }
}
