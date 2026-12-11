import "dart:async";

import "package:camera/camera.dart";
import "package:flutter/foundation.dart";
import "package:flutter/painting.dart";

import "alignment_engine.dart";
import "auto_composition.dart";
import "auto_frame.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_state.dart";
import "aesthetic_score.dart";
import "composition_candidates.dart";
import "composition_ranker.dart";
import "guide_geometry.dart";
import "photographer_profile.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "stability_tracker.dart";
import "subject_lock.dart";
import "target_tracker.dart";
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
    PhotographerProfile? profile,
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
    _profile = profile ?? PhotographerProfiles.documentary;
    final CameraGuidanceStep? first =
        plan?.freeCapture == false && plan!.steps.isNotEmpty
            ? plan.steps.first
            : null;
    _state = CameraGuidanceState(
      status: CameraGuidanceStatus.initializing,
      stepCount: plan?.steps.length ?? 1,
      targetRect: first?.targetRect ?? CameraGuidanceState.defaultTargetRect,
      // The ring is anchored to something the camera can actually see. It is
      // hidden until a subject is recognised, so "find the ring" is a real
      // search rather than a reticle that starts already aligned.
      showTargetGuide: false,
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

  /// 最近一帧的人数（合影时 ≥ 2）。目标占空比、候选和推镜档位都按它算。
  int _peopleCount = 1;

  /// 自由人像模式的轻量姿势检查，默认开启：只提示，不拦快门。
  bool lightPose = true;

  /// 最近一次给候选构图打的分。连拍择优和课程卡片都用它。
  Map<CompositionKind, AestheticScore> _candidateScores =
      const <CompositionKind, AestheticScore>{};

  /// 这一帧的四维分（按当前锁定/选中的构图打），没打分时为 null。
  AestheticScore? _aesthetic;

  /// 风景的地平线估计（0..1）。提示和打分都用它。
  double? _horizonRatio;

  Map<CompositionKind, AestheticScore> get compositionScores =>
      _candidateScores;

  /// 当前画面按正在使用的构图打出的四维分。没有主体、又没有风景信息时为空。
  AestheticScore? get aesthetic => _aesthetic;
  final AutoComposition _composition = AutoComposition();
  late PhotographerProfile _profile;
  CompositionKind? _selectedComposition;
  List<CompositionCandidate> _candidates = const <CompositionCandidate>[];
  PhotoScene _sceneType = PhotoScene.unknown;
  PhotoScene? _candidateScene;
  DateTime? _candidateSceneAt;
  double _motion = 0;
  DateTime? _movingSince;
  bool _zoomAdjusting = false;
  bool _zoomResolved = false;

  /// 自动焦段的目标档位：一次算好，发给页面；页面走完之后由
  /// [onZoomApplied] 回报，这里据此把阶段交给对准环。
  double? _zoomTarget;
  int _zoomToken = 0;

  /// 椤甸潰鐢ㄥ畠鍒ゆ柇鎵嬮噷閭ｄ唤鍙樼劍鏄惁宸茬粡琚洿鏂扮殑璁″垝鍙栦唬銆俙n  int get zoomToken => _zoomToken;
  int _generation = 0;
  Duration _adaptiveInterval = Duration.zero;
  DateTime? _lastResultAt;
  Timer? _watchdog;
  Rect? _smoothedRect;

  /// 画面类型。它有记忆：风景里走进一个路人，不会把已经确认的风景变成
  /// 人像；人走了，也不会把镜头打回原地。
  SceneMode _mode = SceneMode.none;
  DateTime? _modeCandidateAt;

  /// 风景里用户点选的目标（临时跟踪器）。只在风景模式里活着。
  TargetTracker? _sceneTarget;

  /// 身上真正该对准的点（两眼中点 / 鼻尖），一欧元滤波后的归一化坐标。
  Offset? _aim;
  DateTime? _aimAt;
  double _aimOpacity = 0;

  /// 目标环的心（归一化）：人像贴在人对准点上，风景贴在点选的目标上。
  Offset? _ringCenter;
  bool _ringAligned = false;
  bool _sceneLost = false;

  /// 风景没有主体：一条线是目标地平线（天空多放在上方三分之一，否则放在
  /// 下方三分之一），一条是手机实时水平线，两条重合就是端平且天地比对了。
  static const double _horizonSkyFraction = 1 / 3;
  static const double _horizonGroundFraction = 2 / 3;


  /// The ring's centre, locked after a few confirmed subject frames. It is
  /// deliberately held across scene re-classification: a point the user is
  /// aiming at must not move just because the classifier changed its mind.
  Rect? _lockedTarget;
  CompositionKind? _lockedKind;
  String _lockedTitle = "";
  int _subjectFrames = 0;

  /// Legacy [CameraGuidanceState.ringRect], derived from the anchor so old
  /// call sites keep working. The painter reads [anchor] directly.
  Rect? get _ringRectFromAnchor => _anchor == null
      ? null
      : Rect.fromCircle(center: _anchor!.center, radius: 0);

  /// The fixed aim point. Rebuilt only on deliberate events (first
  /// recognition, composition pick, viewport change, lens change, subject
  /// pick), never by a dropped frame or a scene re-classification.
  GuideAnchor? _anchor;
  final SubjectLock _subjectLock = SubjectLock();
  final OneEuroFilter _dotFilter = OneEuroFilter();
  Offset? _dot;
  DateTime? _dotAt;
  double _subjectOpacity = 0;
  DateTime? _lastAnchorEventAt;
  int _anchorEpoch = 0;

  /// Ignore scene/target churn for a moment after a shot. A small hand movement
  /// while the photo is being filed must not throw the user into a different
  /// target area.
  DateTime? _captureSettledAt;

  static const Duration _postCaptureHold = Duration(milliseconds: 1600);

  /// Lock on the first subject frame. Waiting for three frames let the ring
  /// hop between scene compositions while the user was already aiming; a
  /// point that appears once and then never moves is what "aim here" means.
  static const int _lockFrames = 1;

  bool mirrorPreview = false;

  /// Smoothed gyro motion, 0..1. A single sample never decides anything: hand
  /// tremor produces spikes, and gating the shutter on those spikes is what
  /// made the assisted shot unfireable.
  static const double _motionCutoff = 0.45;
  static const Duration _motionHold = Duration(milliseconds: 200);

  bool get isDeviceMoving => _motion >= _motionCutoff;

  /// Preview surface size, in logical pixels. The alignment test and the drawn
  /// ring share this, so "inside the ring" and "aligned" are the same thing.
  Size viewport = Size.zero;

  bool _stale = false;
  bool _zoomBusy = false;

  /// 屏幕上实际看得见的那块取景面（像素，0..1 相对可见区域）。相机画面
  /// 按 cover 铺满，上下会被裁掉一截；两个中心如果都按几何中心算，在
  /// 刘海屏和高屏手机上会差出好几十像素。默认等于整个画面。
  Rect visible = const Rect.fromLTWH(0, 0, 1, 1);

  /// 屏幕中心（像素）：准星就画在这里，判定"进环"也是对这一个点。
  Offset get _centerPx => viewport == Size.zero
      ? Offset.zero
      : Offset(
          viewport.width * (visible.left + visible.width / 2),
          viewport.height * (visible.top + visible.height / 2),
        );

  /// 风景目标地平线在画面上的高度（0..1）。天空多就放在上方三分之一，
  /// 否则放在下方三分之一：两条线重合时，天地比例刚好是三分之一。
  double get horizonLineY {
    final double sky = _state.detection?.sceneSignals?.skyRatio ?? 0;
    return sky > 0.5 ? _horizonSkyFraction : _horizonGroundFraction;
  }

  /// 是否有跟踪画面传递过来（只在真机上有）。
  bool get hasFrameImages => _frameImage != null || _sceneTarget != null;

  void setViewport(Size size) {
    if (size.width < 1 || size.height < 1) return;
    if ((size.width - viewport.width).abs() < 1 &&
        (size.height - viewport.height).abs() < 1) {
      return;
    }
    viewport = size;
    // A real surface change moves the pixel-space ring; the anchor itself is
    // fixed in normalized space, so keep it but bump its epoch so the zoom
    // budget and dot filter re-arm. This runs during layout, so it must not
    // notify listeners here.
    final GuideAnchor? anchor = _anchor;
    if (anchor != null) {
      _anchorEpoch += 1;
      _anchor = anchor.copyWith(epoch: _anchorEpoch);
      _lastAnchorEventAt = _now();
      _dotFilter.reset();
      _dot = null;
      _dotAt = null;
      debugPrint("[guide] anchor#$_anchorEpoch rebuilt: viewport");
    }
  }

  /// 可见区域变了（横竖屏切换、胶卷抽屉顶起画面）：只挪几何中心，
  /// 检测到的目标不动。
  void submitVisibleRect(Rect rect) {
    if (_disposed || rect.isEmpty) return;
    if ((rect.left - visible.left).abs() < 0.001 &&
        (rect.top - visible.top).abs() < 0.001 &&
        (rect.width - visible.width).abs() < 0.001 &&
        (rect.height - visible.height).abs() < 0.001) {
      return;
    }
    visible = rect;
  }

  /// Rebuilds the fixed aim point. Only deliberate events may call this.
  void _rebuildAnchor({
    required Offset center,
    required Rect frameRect,
    required String reason,
  }) {
    _anchorEpoch += 1;
    _anchor = GuideAnchor(
      center: center,
      radiusRatio: 0.075,
      frameRect: frameRect,
      epoch: _anchorEpoch,
    );
    final DateTime at = _now();
    final int sinceLast =
        _lastAnchorEventAt == null ? 0 : at.difference(_lastAnchorEventAt!).inMilliseconds;
    _lastAnchorEventAt = at;
    _dotFilter.reset();
    _dot = null;
    _dotAt = null;
    debugPrint("[guide] anchor#$_anchorEpoch rebuilt: $reason (+${sinceLast}ms)");
  }

  /// The lens changed: the old anchor belongs to a different field of view.
  /// Clear it so the first confirmed frame rebuilds it from scratch.
  void onLensChanged() {
    if (_disposed) return;
    resetTracking();
    debugPrint("[guide] anchor cleared: lens");
  }

  bool get isSubjectLocked => _subjectLock.isLocked;

  /// Tap-to-lock. Returns true when the tap hit the tracked subject, so the
  /// page can skip the focus gesture. Tapping the locked subject again
  /// releases it.
  bool lockSubjectAt(Offset localPoint, Size viewport) {
    if (_disposed || viewport.width <= 0 || viewport.height <= 0) return false;
    final Rect? subject = _state.detection?.subjectRect;
    if (subject == null || subject.isEmpty) return false;
    final Offset p = Offset(
      localPoint.dx / viewport.width,
      localPoint.dy / viewport.height,
    );
    final bool hit = subject.contains(p) ||
        (p - subject.center).distance < 0.12;
    if (!hit) return false;
    if (_subjectLock.isLocked) {
      _subjectLock.release();
      debugPrint("[guide] lock released: subject");
      return true;
    }
    _subjectLock.lock(subject);
    _rebuildAnchor(
      center: _anchor?.center ?? CameraGuidanceState.aimRect.center,
      frameRect: _anchor?.frameRect ??
          AutoFrame.targetRectFor(
            scene: _sceneType,
            anchor: CameraGuidanceState.aimRect.center,
            heightScale: _profile.zoomBias,
          ),
      reason: "subject",
    );
    debugPrint("[guide] lock acquired: subject");
    return true;
  }

  /// The page uses this to drop a zoom walk that a newer plan replaced.
  int get zoomToken => _zoomToken;

  /// 页面把这一帧的灰度图交给控制器时的入口；控制器自己也算跟踪结果。
  bool get wantsSceneTracking => _sceneTarget?.hasTarget == true;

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
    final double sample = value.clamp(0.0, 1.0);
    // Exponential smoothing: one accelerometer spike is noise, not a shake.
    _motion = _motion == 0 ? sample : _motion * 0.65 + sample * 0.35;
    final DateTime now = _now();
    if (!isDeviceMoving) {
      _movingSince = null;
      return;
    }
    // Even a real shake has to persist before it cancels a hold. A user
    // holding a phone is never perfectly still at the gyro's resolution.
    _movingSince ??= now;
    if (now.difference(_movingSince!) < _motionHold) return;
    if (_state.guidanceReady || _state.status == CameraGuidanceStatus.aligned) {
      stabilityTracker.reset();
      _setState(_state.copyWith(
          status: CameraGuidanceStatus.moving, stabilityProgress: 0));
    }
  }

  /// 自动焦段一次算好，交给页面去走；页面把这一份领走（只领一次）。
  ///
  /// 以前这里是一条 80ms 的闭环：每 260ms 发一条命令，检测却慢 120–300ms，
  /// 等于拿旧画面反复修正，推过头再拉回。现在只算一次。
  double? takeZoomTarget() {
    final double? target = _zoomTarget;
    _zoomTarget = null;
    return target;
  }

  /// 页面把这次领到的变焦走完了。只有当前这一份的结果才作数：中途用户
  /// 换了构图，旧结果直接丢掉。
  void onZoomApplied(int token) {
    if (_disposed || token != _zoomToken) return;
    _zoomAdjusting = false;
    _zoomTarget = null;
    _spanAtZoom = _zoomForSpan ?? 1;
    stabilityTracker.reset();
    _setState(_state.copyWith(
      zoomAdjusting: false,
      zoomSettling: false,
      phase: _phaseAfterZoom(),
      stabilityProgress: 0,
    ));
  }

  GuidePhase _phaseAfterZoom() {
    if (_state.mode == SceneMode.scenery && _ringCenter == null) {
      return GuidePhase.recognizing;
    }
    return _state.status == CameraGuidanceStatus.ready
        ? GuidePhase.locked
        : GuidePhase.aligning;
  }

  /// 四指捏合或点倍率胶囊：用户自己定了焦段。本次构图内自动焦段退出，
  /// 不会再抢回来。以前是"松手 3 秒后镜头又把焦距抢回去"。
  void onManualZoom() {
    if (_disposed) return;
    _zoomAdjusting = false;
    _zoomResolved = true;
    _zoomTarget = null;
    _zoomToken += 1;
    _guidanceCurrentCapped = false;
    _setState(_state.copyWith(
      zoomAdjusting: false,
      zoomCapped: false,
      zoomSettling: false,
    ));
  }

  /// "重新构图"：焦段重算一次（另一个重新计算的机会是主体丢失 1.5 秒后
  /// 重新出现）。
  void recompose() {
    if (_disposed) return;
    _resetFraming();
    stabilityTracker.reset();
    _setState(_state.copyWith(
      zoomAdjusting: false,
      zoomCapped: false,
      zoomSettling: false,
      stabilityProgress: 0,
      status: CameraGuidanceStatus.moving,
    ));
  }

  /// 风景里点了一下：以点击处那一小块画面为模板逐帧跟踪，它就成为彩色
  /// 目标环。[frame] 是这一帧的灰度图；没有它就没法跟踪。
  void pickSceneTarget(Offset normalized, PatchImage? frame) {
    if (_disposed || frame == null) return;
    final Offset px = Offset(
      normalized.dx * frame.width,
      normalized.dy * frame.height,
    );
    (_sceneTarget ??= TargetTracker()).pick(frame, px);
    _groundSceneAt = normalized;
    _sceneLost = false;
    _setState(_state.copyWith(
      targetLost: false,
      targetRingCenter: normalized,
      sceneAimLine: false,
    ));
  }

  void clearSceneTarget() {
    _sceneTarget?.clear();
    _sceneTarget = null;
    _groundSceneAt = null;
    _sceneLost = false;
  }

  Future<void> initialize() async {
    await visionEngine.initialize();
    if (_disposed) return;
    _watchdog ??= Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (isActivelyGuiding &&
          _lastResultAt != null &&
          // Mid-range phones can spend close to a second per inference; a
          // 1s watchdog tripped on them constantly and killed the countdown.
          _now().difference(_lastResultAt!) >
              const Duration(milliseconds: 1500) &&
          _state.detection != null) {
        _lastResultAt = null;
        // Quiet is not wrong. Keep the target where the user last saw it.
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

  /// 风景目标归一化坐标。跟踪器只存像素，这里换算成归一化给画家用。
  Offset? _groundSceneAt;

  /// 页面每节流投递一帧灰度图：风景模式下在这里跑像素跟踪。
  void submitFrameImage(PatchImage frame) {
    if (_disposed) return;
    _frameImage = frame;
    if (_mode != SceneMode.scenery) return;
    final TargetTracker? tracker = _sceneTarget;
    if (tracker == null || !tracker.hasTarget) return;
    final Offset? found = tracker.update(frame);
    if (found == null) {
      // 跟丢：环不画，提示"再点一下要拍的主体"。
      _groundSceneAt = null;
      if (!_sceneLost) {
        _sceneLost = true;
        _setState(_state.copyWith(
          clearTargetRing: true,
          targetLost: true,
        ));
      }
      return;
    }
    _sceneLost = false;
    _groundSceneAt = Offset(
      (found.dx / frame.width - visible.left) / visible.width,
      (found.dy / frame.height - visible.top) / visible.height,
    );
    _setState(_state.copyWith(
      clearTargetRing: false,
      targetRingCenter: _groundSceneAt,
      targetLost: false,
    ));
  }

  /// 最近一帧的灰度图。页面只在风景模式下持续投递；其他时候为空。
  PatchImage? _frameImage;



  void resetTracking() {
    if (_disposed) return;
    _generation++;
    _smoothedRect = null;
    _lockedTarget = null;
    _lockedKind = null;
    _lockedTitle = "";
    _subjectFrames = 0;
    _lastSubjectSeenAt = null;
    _lastResultAt = null;
    _lastAnalyzedAt = null;
    _zoomAdjusting = false;
    _zoomResolved = false;
    _zoomTarget = null;
    _zoomToken += 1;
    _movingSince = null;
    _stale = false;
    _zoomBusy = false;
    _anchor = null;
    _anchorEpoch = 0;
    _lastAnchorEventAt = null;
    _dot = null;
    _dotAt = null;
    _subjectOpacity = 0;
    _dotFilter.reset();
    _subjectLock.release();
    _captureSettledAt = null;
    _sceneType = PhotoScene.unknown;
    _candidateScene = null;
    _candidateSceneAt = null;
    _mode = SceneMode.none;
    _modeCandidateAt = null;
    _wantsFrame = false;
    _span = null;
    _spanAtZoom = 1;
    _zoomForSpan = null;
    _lostAt = null;
    _peopleNearCenter = false;
    _peopleAt = null;
    clearSceneTarget();
    _aim = null;
    _aimAt = null;
    _aimOpacity = 0;
    _aimFilter.reset();
    _ringCenter = null;
    _ringAligned = false;
    _guidanceCurrentCapped = false;
    _frameImage = null;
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
        clearRingRect: true,
        clearAnchor: true,
        clearSubjectPoint: true,
        subjectOpacity: 0,
        phase: GuidePhase.recognizing,
        showTargetGuide: false,
        zoomAdjusting: false,
        stabilityProgress: 0,
        compositionCandidates: _candidates,
        clearSelectedComposition: true,
        clearActiveComposition: true,
        clearFrameRect: true,
        stale: false,
        mode: SceneMode.none,
        clearAimPoint: true,
        aimOpacity: 0,
        clearTargetRing: true,
        sceneAimLine: false,
        ringAligned: false,
        targetLost: false,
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

  PhotographerProfile get profile => _profile;

  /// Switch personality. Candidates are re-ranked immediately; the frame and
  /// film defaults pick the new bias up on the next deliberate event, so the
  /// aim point never jumps just because the user changed their mind about
  /// style.
  void setProfile(PhotographerProfile value) {
    if (_disposed || value.id == _profile.id) return;
    _profile = value;
    _candidates = value.rankCandidates(_candidates);
    _setState(_state.copyWith(compositionCandidates: _candidates));
    debugPrint("[guide] profile: ${value.id}");
  }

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
    // A deliberate pick re-locks the ring on that framing; handing the choice
    // back to the camera releases the lock so the next clean frame can take it.
    _lockedTarget = kind == null ? null : picked?.rect;
    _lockedKind = picked?.kind;
    _lockedTitle = picked?.title ?? "";
    _subjectFrames = 0;
    // A deliberate framing pick moves the aim point with the new composition.
    // Handing the choice back to the camera re-centres on the default aim.
    _rebuildAnchor(
      center: picked?.rect.center ?? CameraGuidanceState.aimRect.center,
      frameRect: picked?.rect ?? CameraGuidanceState.aimRect,
      reason: "composition",
    );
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
      if (latency.elapsedMilliseconds > 1500) {
        // A slow frame is not a reason to wipe the ring: resetting here on
        // mid-range phones tore the guide down every few seconds and made the
        // target look like it kept moving. Drop this result, keep the lock.
        return;
      }
      final DateTime now = _now();
      _lastResultAt = now;
      if (detection != null && mirrorPreview) {
        detection = detection.mirrored();
      }

      bool hasSubject = detection != null &&
          detection.hasSubject &&
          detection.subjectRect != null;
      // The tapped subject wins: while the lock holds, this frame's detector
      // reading of a different subject is ignored. The lock releases itself
      // only after two seconds of no match.
      if (detection != null && _subjectLock.isLocked) {
        final Rect? held = _subjectLock.track(
          hasSubject ? <Rect>[detection.subjectRect!] : const <Rect>[],
          now,
        );
        if (held != null) {
          detection = detection.withRect(held);
          hasSubject = true;
        }
      }
      // 行人或车辆在画面里小于 8% 时一律忽略：景区里走过一个路人，镜头
      // 不该把他当成主体追过去。位置只记下来，给风景做"有人挡着"的提示。
      final bool incidental =
          hasSubject && _isIncidental(detection!.subjectRect!);
      _absorbPeople(detection, hasSubject, now);
      if (incidental) {
        hasSubject = false;
        detection = detection.withRect(null);
      }
      _trackSubjectLoss(hasSubject, now);
      if (hasSubject) {
        _lastSubjectSeenAt = now;
        _subjectOpacity = 1;
      } else if (_lastSubjectSeenAt != null) {
        final Duration lostFor = now.difference(_lastSubjectSeenAt!);
        if (lostFor < subjectHoldWindow) {
          // A single dropped detection frame must not flip the advice, and it
          // must not throw away the hold either: the anchor and dot stay where
          // the user last saw them, only freshness is suspended.
          _setState(_state.copyWith(
            trackingFresh: false,
            subjectOpacity: 1,
          ));
          return;
        }
        // The miss outlived the hold window. Progress dies with it, but the
        // anchor does not: it is the point the user was told to aim at.
        stabilityTracker.reset();
        _subjectOpacity =
            lostFor < const Duration(milliseconds: 1200) ? 0.4 : 0;
        if (_subjectOpacity == 0) {
          _dot = null;
          _dotAt = null;
          _lastSubjectSeenAt = null;
        }
      } else {
        _subjectOpacity = 0;
        _dot = null;
        _dotAt = null;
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
          subjectPoint: _dot,
          clearSubjectPoint: _dot == null,
          subjectOpacity: _subjectOpacity,
        ));
        return;
      }
      _stale = false;

      final PhotoScene observed = _observeScene(detection, hasSubject, now);
      final bool captureHold =
          _captureSettledAt != null && now.isBefore(_captureSettledAt!);
      if (observed != _sceneType && !captureHold) {
        // Once a target is locked the advice may change with the scene, but
        // the ring stays anchored to the subject. Re-deriving it on every
        // re-classification is what made the point "keep moving".
        final bool lockHeld = _lockedTarget != null;
        if (_sceneType == PhotoScene.unknown ||
            _candidateScene == observed &&
                now.difference(_candidateSceneAt!) >=
                    const Duration(milliseconds: 650)) {
          _sceneType = observed;
          _candidateScene = null;
          if (!lockHeld) {
            _composition.reset();
            _smoothedRect = null;
            stabilityTracker.reset();
            // A framing chosen for a person means nothing once the frame holds
            // food: the choice belongs to the scene it was made for.
            _selectedComposition = null;
          }
        } else if (_candidateScene != observed) {
          _candidateScene = observed;
          _candidateSceneAt = now;
        }
      } else {
        _candidateScene = null;
      }

      // 阶段一只属于"有尺寸的主体"：取景框负责把这个人裁进画面。风景
      // 没有要裁进来的谁，8 成 7 的大框只占地方，所以风景不画框。
      // 合影：人数来自这一帧（姿态模型 300ms 才跑一次，中间帧沿用上一次）。
      // 它同时决定目标占空比、构图候选和推镜档位——只框其中一个人，另一个人
      // 会一直被裁掉。
      final int peopleCount = hasSubject ? detection.peopleCount : 1;
      _peopleCount = peopleCount;
      _wantsFrame = hasSubject && _mode == SceneMode.subject;
      if (_wantsFrame && _anchor == null) {
        _rebuildAnchor(
          center: CameraGuidanceState.aimRect.center,
          frameRect: AutoFrame.targetRectFor(
            scene: _sceneType,
            anchor: CameraGuidanceState.aimRect.center,
            fullBody: detection.pose?["leftAnkle"] != null ||
                detection.pose?["rightAnkle"] != null,
            groupCount: peopleCount,
            heightScale: _profile.zoomBias,
          ),
          reason: "scene",
        );
      }
      if (hasSubject) {
        final Rect raw = detection.subjectRect!;
        if (_smoothedRect == null ||
            (raw.center - _smoothedRect!.center).distance > 0.3) {
          _smoothedRect = raw;
        } else {
          // Near the reticle, damp harder: the model's per-frame jitter is what
          // kept nudging the ring across the trigger boundary.
          final bool nearReticle =
              (raw.center - CameraGuidanceState.aimRect.center).distance < 0.10;
          final double weight =
              _zoomAdjusting ? 0.7 : (nearReticle ? 0.30 : 0.45);
          _smoothedRect = Rect.lerp(_smoothedRect, raw, weight);
        }
        detection = detection.withRect(_smoothedRect);
        _trackDot(detection, now);
      } else {
        _smoothedRect = null;
        // Keep the last dot at its decayed opacity; the anchor stays put.
      }

      // Accelerometer roll is the only reliable horizon source: the pose
      // mapper never emits one, so without it every frame looked level.
      final double horizon =
          _hasDeviceRoll ? -_deviceRoll : detection.horizonRadians;

      final CameraGuidanceStep? step = currentStep;
      final CompositionTarget composition = _composition.target(
        _sceneType,
        detection,
        peopleCount: peopleCount,
      );
      final bool fullBody = detection.pose?["leftAnkle"] != null ||
          detection.pose?["rightAnkle"] != null;
      // 候选不再写死顺序：先用四维评分器给每条候选打一遍分（"如果按这个
      // 框构图，主体、构图、完整度、美感各多少"），再按分数排；人设的偏好
      // 只在分数接近时决定先后。风景的地平线提示也来自同一套规则。
      final SceneSignals? aestheticSignals = detection.sceneSignals;
      final bool aestheticScenery = _sceneType == PhotoScene.landscape ||
          _sceneType == PhotoScene.architecture;
      _horizonRatio = detection.horizonRatio;
      _candidateScores = CompositionRanker.score(
        CompositionCandidates.forScene(
          _sceneType,
          fullBody: fullBody,
          subjectCenterX: detection.subjectRect?.center.dx ?? 0.5,
          peopleCount: peopleCount,
        ),
        detection: detection,
        brightness: aestheticSignals?.brightness ?? 0.5,
        contrast: aestheticSignals?.contrast ?? 0.2,
        saturation: aestheticSignals?.saturation ?? 0.3,
        horizonRadians: horizon,
        horizonRatio: aestheticScenery ? _horizonRatio : null,
        skyRatio: aestheticSignals?.skyRatio ?? 0.5,
      );
      _candidates = CompositionRanker.rank(
        CompositionCandidates.forScene(
          _sceneType,
          fullBody: fullBody,
          subjectCenterX: detection.subjectRect?.center.dx ?? 0.5,
          peopleCount: peopleCount,
        ),
        _candidateScores,
        preferenceOrder: _profile.compositionBias,
      );
      CompositionCandidate? picked;
      for (final CompositionCandidate candidate in _candidates) {
        if (candidate.kind == _selectedComposition) {
          picked = candidate;
          break;
        }
      }
      // A picked framing wins over the automatic one; a plan step still wins
      // over both, because the agent asked for that exact frame. Otherwise the
      // target is locked once and then held: the ring is a fixed point in the
      // picture, which is what makes "aim there and hold" learnable.
      final Rect? pickedRect = picked?.rect;
      final Rect automatic = composition.rect;
      if (step != null) {
        _lockedTarget = step.targetRect;
        _lockedKind = null;
        _lockedTitle = composition.title;
        _subjectFrames = 0;
      } else if (pickedRect != null) {
        _lockedTarget = pickedRect;
        _lockedKind = picked?.kind;
        _lockedTitle = picked?.title ?? composition.title;
        _subjectFrames = 0;
      } else if (_lockedTarget == null && hasSubject) {
        // Lock on subject presence, not on the scene label: waiting for the
        // classifier to settle let the ring wander for the first second, which
        // is exactly when the user starts aiming. A centred point locked early
        // is better than a clever point that moves.
        _subjectFrames += 1;
        if (_subjectFrames >= _lockFrames) {
          _lockedTarget = automatic;
          _lockedKind = composition.kind;
          _lockedTitle = composition.title;
        }
      }
      final Rect target = _lockedTarget ?? automatic;

      // 人物大小：鼻尖到髋部，只在人像/动物/静物里量。风景量的是路人，
      // 不是要拍的东西。
      final double? span =
          _mode == SceneMode.subject ? _measureSpan(detection, hasSubject) : null;
      _aim = _trackAim(detection, hasSubject, now);

      // ---- 对准判定：屏幕中心是准星，目标是环 ----
      _ringCenter = _resolveRing(hasSubject);
      final bool ringVisible = _ringCenter != null && viewport != Size.zero;
      final bool ringAligned = _withinReticle(_ringCenter, _ringRadiusPx);
      _ringAligned = ringAligned;
      final AlignmentResult result = _evaluateAlignment(
        hasSubject: hasSubject,
        ringVisible: ringVisible,
        ringAligned: ringAligned,
        horizon: _hasDeviceRoll ? -_deviceRoll : horizon,
      );

      final PoseGuidanceResult? pose = _poseFor(
        step: step,
        detection: detection,
        hasSubject: hasSubject,
        observed: observed,
      );
      final SceneGuidanceResult? scene = sceneEngine.evaluate(
        _withDeviceMotion(detection.sceneSignals),
        subjectCentric: observed == PhotoScene.portrait,
      );

      // ---- 自动焦段：一次取景只算一次 ----
      _guidanceCurrentCapped = false;
      bool requestedZoom = false;
      if (!_zoomResolved &&
          !_zoomAdjusting &&
          !_zoomBusy &&
          _zoomTarget == null &&
          _canAutoZoom) {
        final double? wanted = _plannedZoom(span);
        if (wanted != null) {
          _zoomTarget = wanted;
          _zoomToken += 1;
          _zoomAdjusting = true;
          _spanAtZoom = _zoomForSpan ?? 1;
          requestedZoom = true;
        } else {
          // 不需要动（已经够大）或者动不了（到最低档人物还是小）：这份
          // 取景的自动焦段到此结束，不再反复修正。
          _zoomResolved = !_guidanceCurrentCapped;
        }
      }
      final bool zooming = _zoomAdjusting || _zoomBusy;
      // 页面走变焦的这 350ms 里，相机画面还有 120–300ms 的延迟：此刻的
      // 检测说的是焦段动之前的事，拿它判"对准"只会先错再对。
      final bool settledFrame = !_zoomAdjusting;

      final bool alignedNow = settledFrame &&
          ringAligned &&
          horizon.abs() <= _tiltHintRadians;
      final bool stable =
          !zooming && stabilityTracker.update(aligned: alignedNow, now: now);
      final CameraGuidanceStatus status;
      if (stable) {
        status = CameraGuidanceStatus.ready;
      } else if (alignedNow) {
        status = CameraGuidanceStatus.aligned;
      } else if (ringVisible) {
        status = CameraGuidanceStatus.moving;
      } else {
        status = CameraGuidanceStatus.recognizing;
      }

      // 每个阶段只留一种元素：取景阶段画推荐取景框，对准阶段画准星和
      // 目标环。两者之间是一次 220ms 的"框收缩成环"，不是淡入淡出。
      final GuidePhase phase;
      if (_wantsFrame && !_zoomResolved && _anchor != null) {
        phase = GuidePhase.framing;
      } else if (zooming) {
        phase = GuidePhase.zooming;
      } else if (ringVisible) {
        phase = stable ? GuidePhase.locked : GuidePhase.aligning;
      } else {
        phase = GuidePhase.recognizing;
      }

      final bool clutter = _mode == SceneMode.scenery &&
          !_hasSceneTarget &&
          _peopleNearCenter;
      _updateHint(
        _hintFor(
          result: result,
          pose: pose,
          scene: scene,
          hasSubject: hasSubject,
          hasRing: ringVisible,
          ringAligned: ringAligned,
          clutter: clutter,
          step: step,
        ),
        now,
      );
      final Rect? frameRect = phase == GuidePhase.framing ||
              phase == GuidePhase.zooming && !_zoomResolved
          ? _anchor?.frameRect
          : null;
      // 按正在使用的构图打这一帧的四维分：课程卡和连拍择优都用它。
      final CompositionKind? activeKind = step == null
          ? (picked?.kind ?? _lockedKind ?? composition.kind)
          : null;
      _aesthetic = activeKind == null
          ? null
          : _candidateScores[activeKind] ??
              CompositionRanker.score(
                <CompositionCandidate>[
                  CompositionCandidate(
                    kind: activeKind,
                    title: composition.title,
                    rect: target,
                    why: "",
                    moveHint: "",
                  ),
                ],
                detection: detection,
                brightness: aestheticSignals?.brightness ?? 0.5,
                contrast: aestheticSignals?.contrast ?? 0.2,
                saturation: aestheticSignals?.saturation ?? 0.3,
                horizonRadians: horizon,
                horizonRatio: aestheticScenery ? _horizonRatio : null,
                skyRatio: aestheticSignals?.skyRatio ?? 0.5,
              )[activeKind];
      _setState(_state.copyWith(
        status: status,
        detection: detection,
        alignment: result,
        pose: pose,
        scene: scene,
        clearPose: pose == null,
        clearScene: scene == null,
        sceneType: _sceneType,
        compositionTitle: _mode == SceneMode.scenery
            ? "风景 · 对齐地平线"
            : (picked?.title ??
                (_lockedTarget != null && _lockedTitle.isNotEmpty
                    ? _lockedTitle
                    : composition.title)),
        targetRect: target,
        compositionCandidates: _candidates,
        selectedComposition: _selectedComposition,
        clearSelectedComposition: _selectedComposition == null,
        activeCompositionKind:
            step == null ? (picked?.kind ?? _lockedKind) : null,
        ringRect: _ringRectFromAnchor,
        showTargetGuide: _mode != SceneMode.none,
        trackingFresh: hasSubject,
        zoomAdjusting: zooming,
        zoomCapped: _guidanceCurrentCapped,
        horizonRadians: horizon,
        frameRect: frameRect,
        clearFrameRect: frameRect == null,
        stale: _stale,
        zoomSettling: zooming,
        anchor: _anchor,
        clearAnchor: _anchor == null,
        subjectPoint: _dot,
        clearSubjectPoint: _dot == null,
        subjectOpacity: _subjectOpacity,
        phase: phase,
        mode: _mode,
        aimPoint: _aim,
        clearAimPoint: _aim == null,
        aimOpacity: _aimOpacity,
        targetRingCenter: _ringCenter,
        clearTargetRing: _ringCenter == null,
        sceneAimLine: _mode == SceneMode.scenery && _ringCenter == null,
        ringAligned: _ringAligned,
        targetLost: _sceneLost && _mode == SceneMode.scenery,
        visible: visible,
        mirrored: mirrorPreview,
        peopleCount: peopleCount,
        horizonGuide: _mode == SceneMode.scenery && detection.horizonNudge != HorizonNudge.none
            ? detection.horizonNudge
            : null,
        clearHorizonGuide: _mode != SceneMode.scenery ||
            detection.horizonNudge == HorizonNudge.none,
        // 没有进度弧：稳定进度只驱动快门自己的细环。稳、准之后，弧交给
        // 四维分里最弱的那一项——"画面可以，但构图还能更好"。
        stabilityProgress: stable || alignedNow
            ? stabilityTracker.progressAt(now)
            : scene?.progress ?? pose?.progress ?? result.progress,
      ));
      // 变焦目标可能在一次状态通知里就交给页面，多喊一声让它马上来领。
      if (requestedZoom) notifyListeners();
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

  /// 这一次取景的姿势检查。
  ///
  /// 有拍摄计划时按计划的模板查（原来的行为）。自由拍摄以前完全不查骨架，
  /// 所以没有人会告诉用户"肩膀歪了"。现在自由人像默认开启轻量检查：[lightPose]
  /// 打开、画面里有人、且是"主体"模式时，按当前骨架猜一个最贴合的模板再查。
  /// 和以前一样，姿势只提示、不拦快门。
  PoseGuidanceResult? _poseFor({
    required CameraGuidanceStep? step,
    required VisionDetection detection,
    required bool hasSubject,
    required PhotoScene observed,
  }) {
    if (step != null) {
      return poseEngine.evaluate(
        template: step.poseTemplate,
        pose: detection.pose,
        requireFaceForward: step.requireFaceForward,
      );
    }
    if (!lightPose ||
        !hasSubject ||
        _mode != SceneMode.subject ||
        observed != PhotoScene.portrait ||
        detection.pose == null) {
      return null;
    }
    final PoseTemplateId guessed = PoseGuidanceEngine.guess(detection.pose);
    if (guessed == PoseTemplateId.none) return null;
    return poseEngine.evaluate(template: guessed, pose: detection.pose);
  }

  /// 把陀螺仪抖动填进这一帧的信号。  ///
  /// 运动以前只用来撤销"就绪"，从来不是提示；而 [SceneGuidanceEngine] 的
  /// motionLevel 一直没人填，"先稳住手机"也就永远不会出现。这里用平滑过
  /// 的陀螺仪值（0..1）直接补上，视觉引擎不需要再管运动。
  SceneSignals? _withDeviceMotion(SceneSignals? signals) {
    if (signals == null) return null;
    if (signals.motionLevel == _motion) return signals;
    return SceneSignals(
      brightness: signals.brightness,
      backlit: signals.backlit,
      motionLevel: _motion,
      subjectOccluded: signals.subjectOccluded,
      contrast: signals.contrast,
      saturation: signals.saturation,
      warmth: signals.warmth,
      skyRatio: signals.skyRatio,
      faceBrightness: signals.faceBrightness,
      surroundBrightness: signals.surroundBrightness,
    );
  }

  bool _wantsFrame = false;

  /// 人物大小（鼻尖→髋部），平滑后的归一化距离。
  double? _span;

  /// 量 [_span] 时镜头所在的倍率：目标档位 = 当前倍率 × 想要的大小 ÷ 现在的大小。
  double _spanAtZoom = 1;
  double? _zoomForSpan;

  /// 镜头已经推到头、人物还是小。每帧重算，不粘住。
  bool _guidanceCurrentCapped = false;

  /// 风景里已经有目标在跟：提示语不再让人重新点。
  bool get _hasSceneTarget => _ringCenter != null && !_sceneLost;

  /// 行人、车辆在画面里小于 8% 时一律忽略。
  static bool _isIncidental(Rect rect) => rect.width * rect.height < 0.08;

  /// 人/车出现时记下位置，只用于风景里的"有人挡着"提示，从不当作主体。
  void _absorbPeople(VisionDetection? detection, bool hasSubject, DateTime now) {
    final Rect? rect = detection?.subjectRect;
    if (!hasSubject || rect == null) {
      if (_peopleAt != null &&
          now.difference(_peopleAt!) > const Duration(seconds: 1)) {
        _peopleNearCenter = false;
      }
      return;
    }
    final Offset center = Offset(
      visible.left + visible.width / 2,
      visible.top + visible.height / 2,
    );
    _peopleNearCenter = (rect.center - center).distance < 0.15;
    _peopleAt = now;
  }

  bool _peopleNearCenter = false;
  DateTime? _peopleAt;

  /// 场景类型：人像/动物/美食/花草/静物里出现主体，画面归为"主体"；
  /// 风景和建筑归为"风景"。切换需要持续证据，所以一个人走进风景不会
  /// 立刻把画面判成人像——这正是以前"镜头追着路人推拉"的那条路。
  PhotoScene _observeScene(
      VisionDetection detection, bool hasSubject, DateTime now) {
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
    if (hasSubject &&
        (observed == PhotoScene.landscape ||
            observed == PhotoScene.architecture)) {
      // The classifier is reading the background behind a tracked subject.
      // Following it would hide the ring and drop the trigger mid-aim. Keep
      // the subject scene we are already coaching; if the session was still
      // a landscape shot, the person in frame turns it into a subject shot.
      observed = _sceneType == PhotoScene.landscape ||
              _sceneType == PhotoScene.architecture ||
              _sceneType == PhotoScene.unknown
          ? (detection.pose != null ? PhotoScene.portrait : PhotoScene.object)
          : _sceneType;
    }
    final bool scenery = observed == PhotoScene.landscape ||
        observed == PhotoScene.architecture;
    final SceneMode wanted = scenery ? SceneMode.scenery : SceneMode.subject;
    if (_mode == SceneMode.none || wanted == _mode) {
      _mode = wanted;
      _modeCandidateAt = null;
      return observed;
    }
    _modeCandidateAt ??= now;
    if (now.difference(_modeCandidateAt!) <
        const Duration(milliseconds: 650)) {
      return observed;
    }
    _mode = wanted;
    _modeCandidateAt = null;
    _resetFraming();
    return observed;
  }

  /// 画面类型换了：上一份取景（框、焦段、点选的目标）属于另一个画面。
  void _resetFraming() {
    _anchor = null;
    _lockedTarget = null;
    _smoothedRect = null;
    clearSceneTarget();
    _zoomResolved = false;
    _zoomTarget = null;
    _zoomAdjusting = false;
    _guidanceCurrentCapped = false;
    stabilityTracker.reset();
    debugPrint("[guide] framing reset: mode $_mode");
  }

  /// 主体丢失超过 1.5 秒后重新出现，焦段才重算一次。这是"只调一次"
  /// 的唯一例外（另一个例外是用户点"重新构图"）。
  void _trackSubjectLoss(bool hasSubject, DateTime now) {
    if (!hasSubject) {
      _lostAt ??= now;
      return;
    }
    final DateTime? lostAt = _lostAt;
    _lostAt = null;
    if (lostAt != null &&
        now.difference(lostAt) >= const Duration(milliseconds: 1500) &&
        _zoomResolved) {
      _zoomResolved = false;
        debugPrint("[guide] subject back after "
          "${now.difference(lostAt).inMilliseconds}ms: recompose");
    }
  }

  DateTime? _lostAt;

  /// 人物大小（鼻尖→髋部）。人用骨骼量，物体用检测框高度换算成同一个
  /// 尺子；两者都按时间平滑，单帧抖动不会换算成一次焦段命令。
  double? _measureSpan(VisionDetection detection, bool hasSubject) {
    final double? raw = hasSubject
        ? (detection.subjectSpan ??
            (detection.subjectRect == null
                ? null
                : detection.subjectRect!.height * 0.45))
        : null;
    if (raw == null) return _span;
    _span = _span == null ? raw : _span! * 0.6 + raw * 0.4;
    return _span;
  }

  /// 自动焦段只在人像、动物、美食、花草、静物里有意义。风景没有"裁进框
  /// 里的人"，风景那一侧改画地平线，不碰镜头。
  bool get _canAutoZoom {
    if (_mode != SceneMode.subject) return false;
    if (_anchor == null) return false;
    return _sceneType != PhotoScene.unknown;
  }

  /// 这次取景该去的固定档；空表示不动镜头（已经合适，或者走不到）。
  ///
  /// 目标是 0.5/1/2/3 里最接近且**偏小**的那一档：系统显示 2x 时取景
  /// 并没有跟着变，吸到用户点得到的档上，胶囊和画面才永远对得上。
  double? _plannedZoom(double? span) {
    if (span == null || _anchor == null) return null;
    final double current = _zoomForSpan ?? 1;
    final Rect frame = _anchor!.frameRect;
    // 鼻尖→髋部约占身高 45%，所以人物该占的画面高度大约是框高的两倍。
    final double wanted = (frame.height * 2).clamp(0.2, 0.95);
    if (!((span - wanted) / wanted).abs().isFinite) return null;
    // 已经在目标大小 ±20% 之内：不动。一次取景只调一次，调完再修正就是回弹。
    if (((span - wanted) / wanted).abs() <= 0.2) return null;
    final bool fullBody = _state.detection?.pose?["leftAnkle"] != null ||
        _state.detection?.pose?["rightAnkle"] != null;
    final double? target = AutoFrame.targetZoomFor(
      scene: _sceneType,
      span: span,
      current: current,
      min: _minZoom,
      max: _maxZoom,
      fullBody: fullBody,
      groupCount: _peopleCount,
      heightScale: _profile.zoomBias,
    );
    if (target == null) return null;
    // 已经是这一档就不动。
    if ((target - current).abs() < 0.08) return null;
    // 到了最低档人物还是小：镜头帮不上，提示用户走近两步。
    if (target <= _minZoom + 0.001 && span < wanted * 0.8) {
      _guidanceCurrentCapped = true;
      return null;
    }
    return target;
  }

  void _applyZoomLevel(double zoom) {
    _zoomForSpan = zoom;
    // 尺子随倍率等比生长；下一次检测马上覆盖它。
    final double? span = _span;
    if (span != null) _span = AutoFrame.projectedSpan(span, _spanAtZoom, zoom);
    _spanAtZoom = zoom;
  }

  double _minZoom = 1;
  double _maxZoom = 10;

  /// 页面把设备真实支持的倍率区间和当前倍率交给控制器：目标档位必须
  /// 落在区间里，且只能是 0.5/1/2/3 这几个固定档。
  void submitZoomRange({required double min, required double max}) {
    _minZoom = min.isFinite && min > 0 ? min : 1;
    _maxZoom = max.isFinite && max > 0 ? max : 1;
    _zoomForSpan ??= 1;
  }

  void submitZoomLevel(double zoom) {
    if (_disposed || !zoom.isFinite || zoom <= 0) return;
    _applyZoomLevel(zoom);
  }

  /// 目标环的位置：人像里贴在人对准点上；风景里贴在用户点选的目标上。
  /// 都没有就为空——屏幕中心只剩准星。
  Offset? _resolveRing(bool hasSubject) {
    if (_mode == SceneMode.scenery) return _hasSceneTarget ? _groundSceneAt : null;
    if (_mode == SceneMode.subject && hasSubject) {
      return _aim;
    }
    return null;
  }

  bool _withinReticle(Offset? ring, double radius) {
    if (ring == null || viewport == Size.zero) return false;
    final Offset center = _centerPx;
    final Offset px =
        Offset(ring.dx * viewport.width, ring.dy * viewport.height);
    final double distance = (px - center).distance;
    // 进 0.65R、出 0.95R：进环要求整点落进去，出门留滞回，手抖不会闪。
    return _ringAligned ? distance <= radius * 0.95 : distance <= radius * 0.65;
  }

  /// 准星半径，像素。它同时是判定半径和画家画的半径。
  double get _ringRadiusPx => AlignmentEngine.ringRadiusFor(
        viewport == Size.zero ? const Size(390, 844) : viewport,
      );

  /// 对准点：两眼中点（或鼻尖），一欧元滤波；丢检时衰减而不是消失。
  final OneEuroFilter _aimFilter = OneEuroFilter();

  Offset? _trackAim(VisionDetection detection, bool hasSubject, DateTime now) {
    if (!hasSubject || _mode != SceneMode.subject) {
      _aimOpacity = (_aimOpacity - 0.2).clamp(0.0, 1.0);
      return _aim;
    }
    _aimOpacity = 1;
    final Offset raw = detection.aimPoint ?? detection.subjectRect!.center;
    if (_aim == null || (raw - _aim!).distance > 0.3) {
      _aimFilter.reset();
      _aim = raw;
      _aimAt = now;
      return raw;
    }
    final double dt = now.difference(_aimAt ?? now).inMicroseconds / 1e6;
    Offset next = _aimFilter.filter(raw, dt);
    final Offset? aim = _aim;
    if (aim != null && (next - aim).distance < 0.0025) next = aim;
    if (aim != null && (next - aim).distance > 0.02) {
      final Offset delta = next - aim;
      next = aim + delta / delta.distance * 0.02;
    }
    _aim = next;
    _aimAt = now;
    return _aim;
  }

  /// 主体中心的点：跟随主体，喂给画面上的虚线（点到环心，指路）。
  void _trackDot(VisionDetection detection, DateTime now) {
    final Offset subjectCenter = detection.subjectRect!.center;
    if (_dot == null || (subjectCenter - _dot!).distance > 0.3) {
      _dotFilter.reset();
      _dot = subjectCenter;
      _dotAt = now;
      return;
    }
    final double dt = now.difference(_dotAt ?? now).inMicroseconds / 1e6;
    Offset next = _dotFilter.filter(subjectCenter, dt);
    final Offset? dot = _dot;
    if (dot != null && (next - dot).distance < 0.0025) next = dot;
    if (dot != null && (next - dot).distance > 0.02) {
      final Offset delta = next - dot;
      next = dot + delta / delta.distance * 0.02;
    }
    _dot = next;
    _dotAt = now;
  }

  /// 只判"环在不在准星里"。尺寸由自动焦段负责，抖动由稳定进度负责。
  AlignmentResult _evaluateAlignment({
    required bool hasSubject,
    required bool ringVisible,
    required bool ringAligned,
    required double horizon,
  }) {
    if (_mode == SceneMode.scenery && !ringVisible) {
      // 风景没有主体：提示用户点一下要拍的东西。地平线由画家画，
      // 端平手机仍旧由最上层的 tilt 提示负责。
      return const AlignmentResult(
        isAligned: false,
        withinRing: false,
        direction: GuidanceDirection.findSubject,
        message: "点一下要拍的塔或亭子",
        progress: 0,
      );
    }
    if (!ringVisible) {
      return const AlignmentResult(
        isAligned: false,
        withinRing: false,
        direction: GuidanceDirection.findSubject,
        message: "把准星对准她",
        progress: 0,
      );
    }
    if (!ringAligned) {
      final Offset? ring = _ringCenter;
      GuidanceDirection direction = GuidanceDirection.none;
      if (ring != null && viewport != Size.zero) {
        final Offset center = _centerPx;
        final Offset px =
            Offset(ring.dx * viewport.width, ring.dy * viewport.height);
        final Offset d = px - center;
        if (d.dx.abs() >= d.dy.abs()) {
          direction = d.dx < 0 ? GuidanceDirection.left : GuidanceDirection.right;
        } else {
          direction = d.dy < 0 ? GuidanceDirection.up : GuidanceDirection.down;
        }
      }
      final String subject = _mode == SceneMode.scenery ? "它" : "她";
      return AlignmentResult(
        isAligned: false,
        withinRing: false,
        direction: direction,
        message: "把准星对准$subject",
        progress: 0,
      );
    }
    if (horizon.abs() > _tiltHintRadians) {
      return const AlignmentResult(
        isAligned: false,
        withinRing: true,
        direction: GuidanceDirection.none,
        message: "端平手机，让地平线放平",
        progress: 0.8,
      );
    }
    return const AlignmentResult(
      isAligned: true,
      withinRing: true,
      direction: GuidanceDirection.none,
      message: "保持稳定",
      progress: 1,
    );
  }

  /// One line, highest priority first. A tilted horizon is the one problem
  /// worth raising without a subject: it is visible in every scene and cannot
  /// be fixed later.
  String? _hintFor({
    required AlignmentResult result,
    required PoseGuidanceResult? pose,
    required SceneGuidanceResult? scene,
    required bool hasSubject,
    required bool hasRing,
    required bool ringAligned,
    required bool clutter,
    required CameraGuidanceStep? step,
  }) {
    if (_state.horizonRadians.abs() > _tiltHintRadians) {
      return "端平手机，让地平线放平";
    }
    if (scene != null) return scene.message;
    if (isDeviceMoving) return "先稳住手机";
    if (_zoomAdjusting) return "正在自动调整取景范围";
    // 自动焦段接管的时候，距离由镜头负责，提示语不再让用户同时靠近：
    // 镜头在推、用户在走，两个都在改人物大小，画面只会越改越乱。
    if (_guidanceCurrentCapped) {
      return _sceneType == PhotoScene.portrait ? "再走近两步" : "再走近两步，让它更大一些";
    }
    if (_mode == SceneMode.scenery && !hasRing) {
      if (clutter) return "有人走过，稍等一下再拍";
      // 风景没有"对准谁"这回事：比起让用户点一下，先说地平线该怎么摆
      // （往上/往下一点），点选是下一步。
      final HorizonNudge nudge = _state.detection?.horizonNudge ?? HorizonNudge.none;
      if (nudge != HorizonNudge.none) return HorizonGuide.message(nudge);
      return "点一下要拍的塔或亭子";
    }
    if (_sceneLost) return "再点一下要拍的主体";
    if (!hasSubject && _mode != SceneMode.scenery) return null;
    if (pose != null && !pose.isMatched) return pose.message;
    if (ringAligned) return null;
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
    _guidanceCurrentCapped = false;
    // 一次拍摄结束，人数重新计：下一张可能只有一个人。
    _peopleCount = 1;
    // The photo is still being filed for a moment. Treat that window as
    // "hands off": scene re-classification and target changes are ignored so a
    // tiny hand movement cannot throw the user into a different area.
    _captureSettledAt = _now().add(_postCaptureHold);
    _setState(_state.copyWith(
      status: CameraGuidanceStatus.captured,
      zoomAdjusting: false,
      zoomCapped: false,
      trackingFresh: false,
      stabilityProgress: 1,
    ));
    await Future<void>.delayed(const Duration(milliseconds: 520));
    if (_disposed) return;
    stabilityTracker.reset();
    // The locked composition and the ring anchor are deliberately kept: the
    // user has not moved, so the next frame starts from the same target.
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
