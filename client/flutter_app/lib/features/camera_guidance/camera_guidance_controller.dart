import "dart:async";

import "package:camera/camera.dart";
import "package:flutter/foundation.dart";
import "package:flutter/painting.dart";

import "alignment_engine.dart";
import "auto_composition.dart";
import "auto_frame.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_state.dart";
import "composition_candidates.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "stability_tracker.dart";
import "vision/mock_vision_engine.dart";
import "vision/realtime_vision_engine.dart";
import "vision/vision_detection.dart";

/// Coordinates local detection, framing advice and step progression.
///
/// Contract the UI relies on:
/// * Guidance is advice, never a gate. [CameraGuidanceState.canCapture] never
///   depends on detection quality, so the shutter always works.
/// * Nothing is said until something worth saying exists: the viewfinder stays
///   silent with no subject, and one line appears only when the frame has a
///   real problem.
class CameraGuidanceController extends ChangeNotifier {
  CameraGuidanceController({
    CameraGuidancePlan? plan,
    RealtimeVisionEngine? visionEngine,
    AlignmentEngine? alignmentEngine,
    StabilityTracker? stabilityTracker,
    SceneGuidanceEngine? sceneEngine,
    PoseGuidanceEngine? poseEngine,
    DateTime Function()? now,
    this.analysisInterval = const Duration(milliseconds: 120),
    this.subjectHoldWindow = const Duration(milliseconds: 500),
    this.hintDebounce = const Duration(milliseconds: 350),
  })  : plan = plan,
        visionEngine = visionEngine ?? MockVisionEngine(),
        alignmentEngine = alignmentEngine ?? const AlignmentEngine(),
        stabilityTracker = stabilityTracker ?? StabilityTracker(),
        sceneEngine = sceneEngine ?? const SceneGuidanceEngine(),
        poseEngine = poseEngine ?? const PoseGuidanceEngine(),
        _now = now ?? DateTime.now {
    final CameraGuidanceStep? first =
        plan?.freeCapture == false && plan!.steps.isNotEmpty
            ? plan.steps.first
            : null;
    _state = CameraGuidanceState(
      status: CameraGuidanceStatus.initializing,
      stepCount: plan?.steps.length ?? 1,
      targetRect: first?.targetRect ?? CameraGuidanceState.defaultTargetRect,
      showTargetGuide: first != null,
    );
  }

  /// Agent-provided shooting plan (docs §8.1). Null means free capture: no
  /// step progression and no target box.
  final CameraGuidancePlan? plan;

  final RealtimeVisionEngine visionEngine;
  final AlignmentEngine alignmentEngine;
  final StabilityTracker stabilityTracker;
  final SceneGuidanceEngine sceneEngine;
  final PoseGuidanceEngine poseEngine;
  final Duration analysisInterval;

  /// How long the previous coaching survives a dropped detection. Without it
  /// the advice flickers between portrait and scenery whenever the model
  /// misses a single frame.
  final Duration subjectHoldWindow;

  /// A hint has to survive this long before it is shown, so a single noisy
  /// frame does not flash a sentence on screen.
  final Duration hintDebounce;

  final DateTime Function() _now;

  late CameraGuidanceState _state;
  DateTime? _lastAnalyzedAt;
  DateTime? _lastSubjectSeenAt;
  double _deviceRoll = 0;
  bool _hasDeviceRoll = false;
  String? _hint;
  String? _hintCandidate;
  DateTime? _hintCandidateSince;
  bool _analysisInFlight = false;
  bool _disposed = false;
  int _capturedCount = 0;
  final AutoComposition _composition = AutoComposition();
  CompositionKind? _selectedComposition;
  List<CompositionCandidate> _candidates = const <CompositionCandidate>[];
  PhotoScene _sceneType = PhotoScene.unknown;
  PhotoScene? _candidateScene;
  DateTime? _candidateSceneAt;
  double _motion = 0;
  bool _zoomAdjusting = false;
  int _generation = 0;
  Duration _adaptiveInterval = Duration.zero;
  DateTime? _lastResultAt;
  Timer? _watchdog;
  Rect? _smoothedRect;
  bool mirrorPreview = false;
  bool get isDeviceMoving => _motion >= 0.35;

  /// Preview surface size, in logical pixels. The alignment test and the drawn
  /// ring share this, so "inside the ring" and "aligned" are the same thing.
  Size viewport = Size.zero;

  /// A subject has been seen at least once this scene: the guide stays on
  /// screen from then on, even through dropped frames.
  bool _anchored = false;
  bool _wasAligned = false;
  bool _stale = false;
  bool _zoomBusy = false;

  void setViewport(Size size) {
    if (size.width < 1 || size.height < 1) return;
    if ((size.width - viewport.width).abs() < 0.5 &&
        (size.height - viewport.height).abs() < 0.5) {
      return;
    }
    viewport = size;
  }

  /// The camera is currently walking the zoom. Guidance progress is held, not
  /// cleared: a zoom step is not the user's mistake.
  void submitZoomBusy(bool value) {
    if (_disposed || _zoomBusy == value) return;
    _zoomBusy = value;
    _setState(_state.copyWith(zoomSettling: value));
  }

  bool get isActivelyGuiding => const <CameraGuidanceStatus>{
        CameraGuidanceStatus.recognizing,
        CameraGuidanceStatus.moving,
        CameraGuidanceStatus.aligned,
        CameraGuidanceStatus.ready,
      }.contains(_state.status);

  void submitMotion(double value) {
    if (_disposed || !value.isFinite) return;
    _motion = value.clamp(0.0, 1.0);
    if (isDeviceMoving &&
        (_state.guidanceReady ||
            _state.status == CameraGuidanceStatus.aligned)) {
      stabilityTracker.reset();
      _setState(_state.copyWith(
          status: CameraGuidanceStatus.moving, stabilityProgress: 0));
    }
  }

  void setZoomAdjusting(bool value) {
    if (_zoomAdjusting == value || _disposed) return;
    _zoomAdjusting = value;
    stabilityTracker.reset();
    _setState(_state.copyWith(
        zoomAdjusting: value,
        status: CameraGuidanceStatus.moving,
        stabilityProgress: 0));
  }

  void resetTracking() {
    if (_disposed) return;
    _generation++;
    _smoothedRect = null;
    _lastSubjectSeenAt = null;
    _lastResultAt = null;
    _lastAnalyzedAt = null;
    _zoomAdjusting = false;
    _anchored = false;
    _wasAligned = false;
    _stale = false;
    _zoomBusy = false;
    _sceneType = PhotoScene.unknown;
    _candidateScene = null;
    _candidateSceneAt = null;
    _composition.reset();
    stabilityTracker.reset();
    _hint = null;
    _hintCandidate = null;
    _candidates = const <CompositionCandidate>[];
    _selectedComposition = null;
    _setState(_state.copyWith(
        status: CameraGuidanceStatus.recognizing,
        clearDetection: true,
        trackingFresh: false,
        sceneType: _sceneType,
        compositionTitle: "正在观察画面",
        clearScene: true,
        clearPose: true,
        showTargetGuide: currentStep != null,
        zoomAdjusting: false,
        stabilityProgress: 0,
        compositionCandidates: _candidates,
        clearSelectedComposition: true,
        clearActiveComposition: true,
        clearFrameRect: true,
        stale: false,
        zoomSettling: false));
  }

  static const double _tiltHintRadians = 0.061; // ~3.5°

  CameraGuidanceState get state => _state;

  /// Device roll fed by the accelerometer. Positive is a clockwise tilt.
  void submitDeviceRoll(double radians) {
    if (_disposed || !radians.isFinite) return;
    _deviceRoll = radians;
    _hasDeviceRoll = true;
  }

  /// True while a subject is actually in the frame. With nothing to photograph
  /// the camera stays completely silent.
  bool get hasSubject => _state.detection?.hasSubject ?? false;

  /// The single line of advice currently worth showing, or null for a clean
  /// viewfinder. Debounced so it does not flicker between frames.
  String? get hintMessage => _hint;

  /// Framings that fit what is in the frame right now, never more than three.
  List<CompositionCandidate> get compositionCandidates => _candidates;

  CompositionKind? get selectedComposition => _selectedComposition;

  /// The user picks the framing; the camera never picks for them once they
  /// have. Passing null hands the choice back to the camera.
  void selectComposition(CompositionKind? kind) {
    if (_disposed || kind == _selectedComposition) return;
    _selectedComposition = kind;
    stabilityTracker.reset();
    CompositionCandidate? picked;
    for (final CompositionCandidate candidate in _candidates) {
      if (candidate.kind == kind) {
        picked = candidate;
        break;
      }
    }
    _setState(_state.copyWith(
      selectedComposition: kind,
      clearSelectedComposition: kind == null,
      activeCompositionKind: picked?.kind,
      targetRect: picked?.rect ?? _state.targetRect,
      compositionTitle: picked?.title ?? _state.compositionTitle,
      status: CameraGuidanceStatus.moving,
      stabilityProgress: 0,
    ));
  }

  int get capturedCount => _capturedCount;

  CameraGuidanceStep? get currentStep => plan == null ||
          plan!.freeCapture ||
          _state.stepIndex >= plan!.steps.length
      ? null
      : plan!.steps[_state.stepIndex];

  bool get isLastStep =>
      plan == null || _state.stepIndex >= plan!.steps.length - 1;

  Future<void> initialize() async {
    await visionEngine.initialize();
    if (_disposed) return;
    _watchdog ??= Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (isActivelyGuiding &&
          _lastResultAt != null &&
          _now().difference(_lastResultAt!) >
              const Duration(milliseconds: 1000) &&
          _state.detection != null) {
        _lastResultAt = null;
        // Quiet is not wrong. Mark the guide stale and keep the target where
        // the user last saw it; wiping everything on a slow frame is what made
        // the ring vanish mid-aim.
        if (!_stale) {
          _stale = true;
          _setState(_state.copyWith(
            status: CameraGuidanceStatus.recognizing,
            stale: true,
            trackingFresh: false,
            stabilityProgress: 0,
          ));
        }
      }
    });
    // A missing model must not take the camera away: the page still takes
    // pictures, it just loses the coaching line.
    _setState(_state.copyWith(status: CameraGuidanceStatus.recognizing));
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
        now.difference(_lastAnalyzedAt!) <
            (analysisInterval > _adaptiveInterval
                ? analysisInterval
                : _adaptiveInterval)) {
      return;
    }
    _lastAnalyzedAt = now;
    _analysisInFlight = true;
    unawaited(_analyze(frame));
  }

  Future<void> _analyze(CameraImage frame) async {
    final int generation = _generation;
    final Stopwatch latency = Stopwatch()..start();
    try {
      VisionDetection? detection = await visionEngine.analyze(frame);
      if (_disposed || generation != _generation) return;
      if (latency.elapsedMilliseconds > 900) {
        resetTracking();
        return;
      }
      final DateTime now = _now();
      _lastResultAt = now;
      if (detection != null && mirrorPreview) {
        detection = detection.mirrored();
      }

      final bool hasSubject = detection != null &&
          detection.hasSubject &&
          detection.subjectRect != null;
      if (hasSubject) {
        _lastSubjectSeenAt = now;
      } else if (_lastSubjectSeenAt != null &&
          now.difference(_lastSubjectSeenAt!) < subjectHoldWindow) {
        // A single dropped detection frame must not flip the advice. Hold the
        // previous coaching for a short window while the model re-acquires.
        stabilityTracker.reset();
        _setState(_state.copyWith(
            status: CameraGuidanceStatus.recognizing,
            trackingFresh: false,
            stabilityProgress: 0));
        return;
      } else {
        _lastSubjectSeenAt = null;
      }

      if (detection == null) {
        _updateHint(null, now);
        _stale = true;
        _setState(_state.copyWith(
          status: CameraGuidanceStatus.recognizing,
          clearScene: true,
          clearDetection: true,
          trackingFresh: false,
          stale: true,
        ));
        return;
      }
      _stale = false;

      PhotoScene observed = detection.scene;
      if (observed == PhotoScene.unknown && hasSubject) {
        // A subject in frame whose pose landmarks dropped for a moment is
        // still the scene we already confirmed: flipping it to "object" would
        // reset the composition target and swing the coaching back and forth.
        observed = detection.pose != null
            ? PhotoScene.portrait
            : _sceneType == PhotoScene.unknown
                ? PhotoScene.object
                : _sceneType;
      }
      if (observed != _sceneType) {
        if (_sceneType == PhotoScene.unknown ||
            _candidateScene == observed &&
                now.difference(_candidateSceneAt!) >=
                    const Duration(milliseconds: 650)) {
          _sceneType = observed;
          _composition.reset();
          _smoothedRect = null;
          stabilityTracker.reset();
          _candidateScene = null;
          // A framing chosen for a person means nothing once the frame holds
          // food: the choice belongs to the scene it was made for.
          _selectedComposition = null;
        } else if (_candidateScene != observed) {
          _candidateScene = observed;
          _candidateSceneAt = now;
        }
      } else {
        _candidateScene = null;
      }
      if (hasSubject) {
        _anchored = true;
        final Rect raw = detection.subjectRect!;
        _smoothedRect = _smoothedRect == null ||
                (raw.center - _smoothedRect!.center).distance > 0.3
            ? raw
            : Rect.lerp(_smoothedRect, raw, _zoomAdjusting ? 0.7 : 0.45);
        detection = detection.withRect(_smoothedRect);
      } else {
        _smoothedRect = null;
      }

      // Accelerometer roll is the only reliable horizon source: the pose
      // mapper never emits one, so without it every frame looked level.
      final double horizon =
          _hasDeviceRoll ? -_deviceRoll : detection.horizonRadians;

      final CameraGuidanceStep? step = currentStep;
      final CompositionTarget composition =
          _composition.target(_sceneType, detection);
      final bool fullBody = detection.pose?["leftAnkle"] != null ||
          detection.pose?["rightAnkle"] != null;
      _candidates = CompositionCandidates.forScene(
        _sceneType,
        fullBody: fullBody,
        subjectCenterX: detection.subjectRect?.center.dx ?? 0.5,
      );
      CompositionCandidate? picked;
      for (final CompositionCandidate candidate in _candidates) {
        if (candidate.kind == _selectedComposition) {
          picked = candidate;
          break;
        }
      }
      // A picked framing wins over the automatic one; a plan step still wins
      // over both, because the agent asked for that exact frame.
      final Rect target =
          step?.targetRect ?? picked?.rect ?? composition.rect;
      final String compositionTitle =
          step == null ? picked?.title ?? composition.title : composition.title;
      final PhotoScene requiredScene =
          PhotoSceneLabels.fromLabel(step?.subjectType ?? "");
      final bool validSubject = hasSubject &&
          (step?.requireSubject != true ||
              requiredScene == PhotoScene.unknown ||
              observed == requiredScene);
      final bool sceneOnly = !hasSubject &&
          (_sceneType == PhotoScene.landscape ||
              _sceneType == PhotoScene.architecture) &&
          observed == _sceneType &&
          (step == null || !step.requireSubject || requiredScene == observed);
      stabilityTracker.requiredStable =
          Duration(milliseconds: step?.requiredStableMs ?? 700);
      final AlignmentResult result = alignmentEngine.evaluate(
        target: target,
        subject: validSubject ? detection.subjectRect : null,
        horizonRadians: horizon,
        requireSubject: sceneOnly ? false : step?.requireSubject ?? hasSubject,
        subjectMissingMessage: "对准要拍的东西",
        sceneAlignedMessage: "画面很稳，可以拍",
        viewport: viewport == Size.zero ? null : viewport,
        wasAligned: _wasAligned,
      );
      _wasAligned = result.isAligned;
      final Rect? frameRect =
          AutoFrame.rectFor(_sceneType, hasSubject ? detection.subjectRect : null);
      final PoseGuidanceResult? pose = step == null
          ? null
          : poseEngine.evaluate(
              template: step.poseTemplate,
              pose: detection.pose,
              requireFaceForward: step.requireFaceForward,
            );
      final SceneGuidanceResult? scene = sceneEngine.evaluate(
        detection.sceneSignals,
        subjectCentric: observed == PhotoScene.portrait,
      );
      final bool sceneAligned = scene == null;
      final bool poseAligned = pose?.isMatched ?? true;
      final bool sceneConfirmed = observed == _sceneType;
      final bool fullyAligned = sceneConfirmed &&
          (validSubject || sceneOnly) &&
          result.isAligned &&
          sceneAligned &&
          poseAligned &&
          _motion < 0.35 &&
          !_zoomAdjusting;
      final bool stable = _zoomBusy && !fullyAligned
          // Hold the progress while the camera changes focal length; only a
          // real frame problem is allowed to reset it.
          ? false
          : stabilityTracker.update(
              aligned: fullyAligned,
              now: now,
            );
      final CameraGuidanceStatus status;
      if (stable) {
        status = CameraGuidanceStatus.ready;
      } else if (fullyAligned) {
        status = CameraGuidanceStatus.aligned;
      } else if (!validSubject && !sceneOnly ||
          result.direction == GuidanceDirection.findSubject) {
        status = CameraGuidanceStatus.recognizing;
      } else {
        status = CameraGuidanceStatus.moving;
      }
      _updateHint(
        _hintFor(
          result: result,
          pose: pose,
          scene: scene,
          hasSubject: hasSubject,
          horizon: horizon,
        ),
        now,
      );
      _setState(_state.copyWith(
        status: status,
        detection: detection,
        alignment: result,
        pose: pose,
        scene: scene,
        clearPose: pose == null,
        clearScene: scene == null,
        sceneType: _sceneType,
        compositionTitle: compositionTitle,
        targetRect: target,
        compositionCandidates: _candidates,
        selectedComposition: _selectedComposition,
        clearSelectedComposition: _selectedComposition == null,
        activeCompositionKind: step == null
            ? (picked?.kind ?? composition.kind)
            : null,
        showTargetGuide: step != null || _anchored || sceneOnly,
        trackingFresh: sceneConfirmed && (validSubject || sceneOnly),
        zoomAdjusting: _zoomAdjusting,
        horizonRadians: horizon,
        frameRect: frameRect,
        clearFrameRect: frameRect == null,
        stale: _stale,
        zoomSettling: _zoomBusy,
        stabilityProgress: fullyAligned
            ? stabilityTracker.progressAt(now)
            : scene?.progress ?? pose?.progress ?? result.progress,
      ));
    } catch (_) {
      if (!_disposed) resetTracking();
    } finally {
      latency.stop();
      _adaptiveInterval = Duration(
          milliseconds: latency.elapsedMilliseconds > 160
              ? latency.elapsedMilliseconds.clamp(160, 300)
              : 0);
      _analysisInFlight = false;
    }
  }

  /// One line, highest priority first. A tilted horizon is the one problem
  /// worth raising without a subject: it is visible in every scene and cannot
  /// be fixed later.
  String? _hintFor({
    required AlignmentResult result,
    required PoseGuidanceResult? pose,
    required SceneGuidanceResult? scene,
    required bool hasSubject,
    required double horizon,
  }) {
    if (horizon.abs() > _tiltHintRadians) return "端平手机，让地平线放平";
    // Exposure and shake apply to any frame, with or without a subject, so
    // recognition keeps coaching the user instead of waiting for a person.
    if (scene != null) return scene.message;
    if (_motion >= 0.35) return "先稳住手机";
    if (_zoomAdjusting) return "正在自动调整取景范围";
    if (!hasSubject) return null;
    if (pose != null && !pose.isMatched) return pose.message;
    if (result.direction == GuidanceDirection.none) return null;
    return result.message;
  }

  void _updateHint(String? candidate, DateTime now) {
    if (candidate == _hint) {
      _hintCandidate = null;
      return;
    }
    if (candidate == null) {
      _hint = null;
      _hintCandidate = null;
      return;
    }
    if (candidate != _hintCandidate) {
      _hintCandidate = candidate;
      _hintCandidateSince = now;
      return;
    }
    final DateTime since = _hintCandidateSince ?? now;
    if (now.difference(since) >= hintDebounce) {
      _hint = candidate;
      _hintCandidate = null;
    }
  }

  /// Records one shot. It never refuses: the shutter belongs to the user.
  /// A planned session advances to the next shot; free capture just keeps
  /// going.
  Future<void> recordCapture() async {
    if (_disposed) return;
    _capturedCount += 1;
    _zoomAdjusting = false;
    _setState(_state.copyWith(
      status: CameraGuidanceStatus.captured,
      zoomAdjusting: false,
      trackingFresh: false,
      stabilityProgress: 1,
    ));
    await Future<void>.delayed(const Duration(milliseconds: 520));
    if (_disposed) return;
    stabilityTracker.reset();
    if (currentStep != null && !isLastStep) {
      final int next = _state.stepIndex + 1;
      _setState(_state.copyWith(
        status: CameraGuidanceStatus.recognizing,
        stepIndex: next,
        targetRect: plan!.steps[next].targetRect,
        showTargetGuide: true,
        stabilityProgress: 0,
        clearPose: true,
      ));
      return;
    }
    if (currentStep != null) {
      _setState(_state.copyWith(status: CameraGuidanceStatus.completed));
      return;
    }
    _setState(_state.copyWith(
      status: CameraGuidanceStatus.recognizing,
      stabilityProgress: 0,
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
    _watchdog?.cancel();
    unawaited(visionEngine.dispose());
    super.dispose();
  }
}
