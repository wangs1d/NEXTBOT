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
import "crosshair_geometry.dart";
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

  /// 这一帧实际呈现给用户的模式：`_mode` 带着上一帧的记忆（防止路人
  /// 把风景顶成人像），但人一走出画面，屏幕上就没有环可对了，呈现出去
  /// 的必须是跟画面对得上的那个值。
  SceneMode _displayMode = SceneMode.none;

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

  /// 这一次"镜头在走"是什么时候开始的：看门狗按它计时。
  DateTime? _zoomAdjustStartedAt;

  /// 兜底时长：正常一次取景推镜约 350ms，超过这个时间还没收到回报
  /// 就当作已落地（DOKA 不会让界面卡在"调整中"）。
  static const Duration _zoomAdjustWatchdog = Duration(milliseconds: 1200);

  /// 最近一次真正落地的自动焦段（镜头停在这一档）。
  double? _guideZoom;


  /// 自动焦段的目标档位：一次算好，发给页面；页面走完之后由
  /// [onZoomApplied] 回报，这里据此把阶段交给对准环。
  double? _zoomTarget;
  int _zoomToken = 0;

  /// 上一帧页面是否正在走自动焦段（[_analyze] 开头读取）。
  bool _wasZoomBusy = false;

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
  /// 准星像素位置。屏幕中心的准星只有一个定义，判定和绘制都读它：
  /// 竖屏放在上三分线（拍人时眼睛就在那里），横屏放可见区域正中。
  Offset get _centerPx => Offset(
        _crosshairNormalized.dx * _pxWidth,
        _crosshairNormalized.dy * _pxHeight,
      );

  /// 风景目标地平线的高度（0..1）：和人像准星同一个锚点（上三分线）。
  double get horizonLineY => reticleFramingY;

  /// 是否有跟踪画面传递过来（只在真机上有）。
  bool get hasFrameImages => _frameImage != null || _sceneTarget != null;

  void setViewport(Size size) {
    if (size.width < 1 || size.height < 1) return;
    if ((size.width - viewport.width).abs() < 1 &&
        (size.height - viewport.height).abs() < 1) {
      _recomputeReticle();
      return;
    }
    viewport = size;
    _recomputeReticle();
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
      _recomputeReticle();
      return;
    }
    visible = rect;
    // 尺寸没变但被挪动过（横竖屏切换、抽屉收起）时，setViewport 会提前
    // 返回，这里补一次重算，准星和判定跟着新的可见区域走。
    _recomputeReticle();
  }

  /// 视口或可见区域变了：锚点要重新取一次（布局期间不能通知监听者，
  /// 分析帧里自然带上新值）。
  void _recomputeReticle() {}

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
    // 手在晃：只让"保持稳定"的进度归零，不改变任何判定结论——判定只是
    // 给用户的参考，不拦快门，也没有"可以拍/不能拍"这回事。
    if (_state.stabilityProgress > 0) {
      stabilityTracker.reset();
      _setState(_state.copyWith(stabilityProgress: 0));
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
    // 这份取景的焦段已经落地：到此为止，不再重新规划（"只调一次"）。但取景窗
    // 是屏幕上的节奏（框先给人看），不因为镜头走完就提前收起。
    _zoomResolved = true;
    // 刚落地的那一档就是"这一帧的取像倍率"：下一刻再量，框和它是对上的，
    // 不能因为重新量了一次就再推一遍同档，否则框永远收不起来。
    // 注意：尺子的倍率换算只在 _applyZoomLevel 里做一次；这里再除一次
    // 就会把同一帧的量算小两遍，镜头于是越推越远。
    _guideZoom = _zoomForSpan;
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
    _displayMode = SceneMode.none;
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
    // 这一帧拍下时镜头是否正在走变焦：结果回来时页面可能已经走完了，
    // 但画面仍然是变焦之前的，不能当成新的一帧去判"对准"。
    _wasZoomBusy = _zoomAdjusting || _zoomBusy;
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
      // 走到画面里的路人、开过去的车，不是要拍的主体：风景看向远处时，
      // 镜头不该被一个走过的人带走。这条只作用于"风景构图"——人像里
      // 站在远处的人就是用户要拍的人，再小也算主体。
      final bool incidental = hasSubject &&
          _mode == SceneMode.scenery &&
          _isIncidental(detection!);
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

      // 目标环的位置先定下来：它决定要不要动镜头——屏幕上根本没有环可对
      // 时，推镜只会让画面更糟。
      final Rect? rawSubject = detection.subjectRect;
      // 人物大小：鼻尖到髋部。没有骨架的主体（美食、花、宠物）退回检测框
      // 高度换算；风景量的是路人，不是要拍的东西，所以不量。
      final double? rawSpan =
          rawSubject == null ? null : _rawSpanFor(detection);
      final double? span =
          _mode == SceneMode.subject ? _smoothSpan(rawSpan) : null;
      _aim = _trackAim(detection, hasSubject, now);
      // 环画在两眼中点上，那是"她"的位置；引导线从准星连到这个点，而不是
      // 检测框中心。
      _ringCenter = _mode == SceneMode.scenery
          ? (_hasSceneTarget ? _groundSceneAt : null)
          : (_mode == SceneMode.subject && hasSubject ? _aim : null);

      // 呈现出去的"模式"必须是屏幕上真能看到的那个：人走了、环没了，
      // 就不能还告诉页面"这是人像对准阶段"，否则画家按风景画、页面按
      // 人像显示，两边对不上。
      _displayMode = _mode == SceneMode.scenery
          ? SceneMode.scenery
          : (_ringCenter != null ? SceneMode.subject : SceneMode.none);

      // ---- 对准判定：屏幕中心是准星，目标是环 ----
      final bool ringVisible = _ringCenter != null && viewport != Size.zero;
      // 人像里但量不出人在哪（框太大或者没有对准点）：自动焦段拿不到可信
      // 的大小，保持不动，等下一帧；拖太久才放弃。
      // 取景框是**镜头用的**，不是给人看的：框给出"人该占多大"的基准，
      // 镜头据此把焦段推到合适的档；焦段一定，框就立刻收成环。
      // 取景框是镜头用的，不是给人看的：框给出"人该占多大"的基准，镜头据此
      // 把焦段推到合适的档；镜头一动框就在，镜头停框就收成环。
      // 具体是否显示在下面调度完变焦之后决定（_framingActive）。
      bool spanUnmeasurable = false;
      if (_mode == SceneMode.subject && hasSubject && span == null) {
        _unmeasurableSince ??= now;
        spanUnmeasurable = true;
        // 量不出大小给镜头用：等满两秒也不再框着屏幕，直接进入对准。
        if (now.difference(_unmeasurableSince!) > const Duration(seconds: 2)) {
          _zoomResolved = true;
          spanUnmeasurable = false;
        }
      } else {
        _unmeasurableSince = null;
      }
      final bool ringAligned = _withinReticle(_ringCenter, _ringRadiusPx);
      _ringAligned = ringAligned;
      // "把准星对准她"：屏幕中心那枚准星，落到她脸上的目标环里。准星是
      // 固定的，动的是环——判定就是环心离准星有多近。
      final Offset? ringPx = _toScreen(_ringCenter);
      final Offset reticlePx = _centerPx;
      _ringAlignedToCrosshair = ringPx != null &&
          (ringPx - reticlePx).distance <= alignmentTolerancePx;
      final CrosshairNudge crosshair = ringPx == null
          ? CrosshairNudge.none
          : nudgeFromPx(reticlePx, ringPx);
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
      // 上一帧还在走变焦：这一帧的检测是变焦之前的画面，先别下结论。
      bool zoomPending = _wasZoomBusy;
      // 没有骨架的主体（美食、花）用检测框高度换算尺子，单帧会跳着变；
      // 尺子还在抖就暂不下结论，等它稳下来再算。
      final double? spanBefore = _span;

      // 一帧只做一件事：镜头在走（或刚走完、这帧画面还是走之前的）时不重规划，
      // 否则推焦途中每帧都在算新档位，镜头永远"还在调整"，屏幕上就一直是框。
      //
      // DOKA 的兜底：实现方迟迟不回报"落地"时，取景框也必须自己收起来。
      // 阶段推进绝不能依赖一个可能永远不来的回调——否则界面会死在
      // "正在自动调整取景"上，用户连对准这一步都看不到。
      if (_zoomAdjusting &&
          _zoomAdjustStartedAt != null &&
          now.difference(_zoomAdjustStartedAt!) > _zoomAdjustWatchdog) {
        _zoomAdjusting = false;
        _zoomResolved = true;
        _zoomAdjustStartedAt = null;
      }
      if (!_wasZoomBusy && !_zoomAdjusting && _zoomTarget == null && _canAutoZoom) {
        if (spanUnmeasurable) {
          // 量不出人在哪：不动镜头，也先别宣布就绪。
          zoomPending = true;
        } else {
          // 镜头按框跟随（慢跟随）：主体大小和框对不上才重算一次。
          final double? wanted = _plannedZoom(span);
          if (wanted != null) {
            _zoomTarget = wanted;
            _zoomToken += 1;
            _zoomAdjusting = true;
            _zoomAdjustStartedAt = now;
            _spanAtZoom = _zoomForSpan ?? 1;
            requestedZoom = true;
            zoomPending = true;
          } else if (span != null &&
              spanBefore != null &&
              spanBefore > 0 &&
              span.isFinite &&
              ((span - spanBefore).abs() / spanBefore) > 0.06) {
            // 大小还在变：等它稳一帧再算档位，别拿半路的数去推镜。
            zoomPending = true;
          } else {
            _zoomResolved = true;
          }
        }
      }
      final bool zooming = _zoomAdjusting || _zoomBusy;
      // 取景框出现在"正在为这次取景定焦段"的这一刻，并在镜头停下的那一帧立刻
      // 收成环。它存在的长度由镜头决定，不靠任何固定时长。
      final bool framing = _wantsFrame && _anchor != null && zooming;
      // 页面走变焦的这 350ms 里，相机画面还有 120–300ms 的延迟：此刻的
      // 检测说的是焦段动之前的事，拿它判"对准"只会先错再对。
      final bool settledFrame = !_zoomAdjusting;

      final bool alignedNow = settledFrame &&
          _ringAlignedToCrosshair &&
          horizon.abs() <= _tiltHintRadians;
      // 自动焦段还没动完（规划着或正在走）：此刻的"对准"只是这一步的结果，
      // 稳定窗只是往前走，不宣布就绪——否则镜头一动，快门先亮一下再灭。
      final bool held = stabilityTracker.update(aligned: alignedNow, now: now);
      // 取景窗（框还在屏幕上）里不宣布就绪：屏幕上是框，说"就是现在"会和画面矛盾。
      // 只有镜头在动、稳定窗没走满、或还在取景段时，才不报就绪。
      final bool stable = held && !zoomPending && !framing;

      final CameraGuidanceStatus status;
      if (stable) {
        status = CameraGuidanceStatus.ready;
      } else if (alignedNow) {
        status = CameraGuidanceStatus.aligned;
      } else if (ringVisible ||
          result.direction != GuidanceDirection.findSubject) {
        // 环在画面里没进准星，或者已经端平在等稳定：都算"调整中"。
        status = CameraGuidanceStatus.moving;
      } else {
        status = CameraGuidanceStatus.recognizing;
      }

      // 每个阶段只留一种元素：取景阶段画推荐取景框，对准阶段画准星和
      // 目标环。两者之间是一次 220ms 的"框收缩成环"，不是淡入淡出。
      // DOKA 的阶段只看"用户该做什么"，不看"镜头在做什么"：
      //   认出人 → 把人放进取景框；框收到位上 → 把准星对准她。
      // 镜头推焦是背景动作，它推它的，屏幕上该给的对准提示一刻都不停。
      // 以前把"镜头在走"做成一个阶段，镜头回报晚一步，界面就整屏停在
      // "正在自动调整取景"，用户连对准这一步都看不到。
      // 取景框仍然画出来（框是镜头定焦段的基准），但它不再拦住对准。
      final GuidePhase phase;
      if (ringVisible) {
        phase = stable ? GuidePhase.locked : GuidePhase.aligning;
      } else if (_mode == SceneMode.scenery) {
        // 风景没有环可对：屏幕上只有两条地平线，准星照常画。
        phase = stable ? GuidePhase.locked : GuidePhase.aligning;
      } else if (framing) {
        // 人已经认出来、框已经就位：这一步的指令是"把人放进框里"。
        phase = GuidePhase.framing;
      } else {
        phase = GuidePhase.recognizing;
      }

      final bool clutter = _mode == SceneMode.scenery &&
          !_hasSceneTarget &&
          _peopleNearCenter;
      // 先按准星偏差说话：屏幕上那条线就是用户要看的东西。
      final String? crosshairHint =
          crosshair == CrosshairNudge.none
              ? null
              : nudgeHint(crosshair, scenery: _mode == SceneMode.scenery);
      _updateHint(
        _hintFor(
          result: result,
          pose: pose,
          scene: scene,
          hasSubject: hasSubject,
          hasRing: ringVisible,
          ringAligned: _ringAlignedToCrosshair,
          clutter: clutter,
          step: step,
          crosshairHint: crosshairHint,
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
        // 认出主体才有"去找"这回事；风景先画地平线，点选之后才有环。
        showTargetGuide: ringVisible || _wantsFrame,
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
        mode: _displayMode,
        aimPoint: _aim,
        clearAimPoint: _aim == null,
        aimOpacity: _aimOpacity,
        targetRingCenter: _ringCenter,
        clearTargetRing: _ringCenter == null,
        sceneAimLine: _mode == SceneMode.scenery && _ringCenter == null,
        ringAligned: _ringAlignedToCrosshair,
        crosshair: _crosshairNormalized,
        nudge: crosshair,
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
      // 即使这一帧中途提前返回，只要算出了目标档位也要通知页面。
      if (_zoomTarget != null && !_disposed) notifyListeners();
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
  /// 远处的行人、开过去的路人、车流：它们是"画面里有东西"，不是要拍的主体。
  /// 只有人/车在画面里小于 8% 才忽略；美食、花、静物再小也是用户要拍的东西。
  static bool _isIncidental(VisionDetection detection) {
    final Rect? rect = detection.subjectRect;
    if (rect == null) return false;
    final String label = detection.label.toLowerCase();
    final bool personOrVehicle = detection.scene == PhotoScene.portrait ||
        label.contains("person") ||
        label.contains("car") ||
        label.contains("truck") ||
        label.contains("bus") ||
        label.contains("motorcycle");
    if (!personOrVehicle) return false;
    return rect.width * rect.height < 0.08;
  }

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
    }
  }

  DateTime? _lostAt;

  /// 当前的原始尺子：有骨骼就是鼻尖→髋部，没有就按检测框高度 × 0.45
  /// 换算成同一把尺子（物体没有骨架，只能这样量）。
  double? _rawSpanFor(VisionDetection detection) {
    final double? span = detection.subjectSpan;
    if (span != null && span > 0) return span;
    final Rect? rect = detection.subjectRect;
    if (rect == null || rect.height <= 0) return _span;
    return rect.height * 0.45;
  }

  /// 时间平滑：单帧抖动不会换算成一次焦段命令。
  ///
  /// 尺子统一换算到 1× 再存：检测是在当前倍率下量出来的，2× 时人看起来
  /// 是两倍大，不除以倍率，镜头会以为"已经够大"，永远不推。
  double? _smoothSpan(double? raw) {
    if (raw == null || !raw.isFinite || raw <= 0) return _span;
    final double zoom = _zoomForSpan ?? 1;
    final double atUnit = raw / (zoom <= 0 ? 1 : zoom);
    _span = _span == null ? atUnit : _span! * 0.6 + atUnit * 0.4;
    // 尺子记的是"这一刻镜头停在哪一档量出来的"：不更新这个基准，
    // 下一帧会把同一个量再按新倍率除一次，尺子越缩越小、镜头越推越远。
    _spanAtZoom = zoom;
    return _span;
  }

  /// 人像里量不出尺子已经多久（用来在 2 秒后放弃自动焦段）。
  DateTime? _unmeasurableSince;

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
    // 尺子存的是 1× 下的值；当前倍率由页面回报。
    final double current = _zoomForSpan ?? 1;
    const Rect frame = CameraGuidanceState.aimRect;
    // 鼻尖→髋部约占身高 45%，所以人物该占的画面高度大约是框高的两倍。
    final double wanted = (frame.height * 2).clamp(0.2, 0.95);
    if (!((span - wanted) / wanted).abs().isFinite) return null;
    // 已经在目标大小 ±45% 之内：不动。一次取景只调一次，调完再修正就是回弹。
    if (((span - wanted) / wanted).abs() <= 0.45) return null;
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
    // 上一份取景刚落到这一档：画面就是这一档拍的，不再重复推。
    if (_guideZoom != null && (target - _guideZoom!).abs() < 0.08) return null;
    // 到了最低档人物还是小：镜头帮不上，提示用户走近两步。
    if (target <= _minZoom + 0.001 && span < wanted * 0.8) {
      _guidanceCurrentCapped = true;
      return null;
    }
    return target;
  }

  void _applyZoomLevel(double zoom) {
    // 倍率没变就不动尺子：重复"投影"会把同一帧的量一遍遍缩放，尺子越缩
    // 越小，镜头就被带着越推越远（这正是之前焦距乱动的另一半来源）。
    if (_zoomForSpan != null && (_zoomForSpan! - zoom).abs() < 0.001) return;
    final double? span = _span;
    if (span != null && _spanAtZoom > 0) {
      _span = AutoFrame.projectedSpan(span, _spanAtZoom, zoom);
    }
    _spanAtZoom = zoom;
    _zoomForSpan = zoom;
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


  bool _withinReticle(Offset? ring, double radius) {
    // 没有视口时和 _toScreen 一样退回归一化空间，判定和绘制才是同一套算术。
    if (ring == null) return false;
    final Offset center = _centerPx;
    final Offset px = Offset(ring.dx * _pxWidth, ring.dy * _pxHeight);
    final double distance = (px - center).distance;
    // 进 0.65R、出 0.95R：进环要求整点落进去，出门留滞回，手抖不会闪。
    return _ringAligned ? distance <= radius * 0.95 : distance <= radius * 0.65;
  }

  /// 准星半径，像素。它同时是判定半径和画家画的半径。
  double get _ringRadiusPx => AlignmentEngine.ringRadiusFor(
        viewport == Size.zero ? const Size(390, 844) : viewport,
      );

  /// 准星在画面上的位置（归一化）：竖屏放在"准星锚点"上，横屏放在可见
  /// 区域正中——竖直方向的空间更宽裕。
  Offset get reticleNormalized => viewport == Size.zero
      ? const Offset(0.5, 0.5)
      : viewport.width >= viewport.height
          ? Offset(
              visible.left + visible.width / 2,
              visible.top + visible.height / 2,
            )
          : reticleAnchor(visible);

  /// 归一化 → 像素。没有视口（例如还没有布局）时退回归一化空间：判定用的是
  /// 同一套算术，只是单位不同，结果不能因为"没有像素"就永远判不成对准。
  double get _pxWidth => viewport == Size.zero ? 1 : viewport.width;
  double get _pxHeight => viewport == Size.zero ? 1 : viewport.height;

  Offset? _toScreen(Offset? normalized) => normalized == null
      ? null
      : Offset(normalized.dx * _pxWidth, normalized.dy * _pxHeight);

  bool _ringAlignedToCrosshair = false;

  /// 准星位置。每次用到时直接从当前视口和可见区域算：布局会在分析帧
  /// 中途改这两个值，缓存一帧就会让准星落在过期的位置上。
  Offset get _crosshairNormalized => reticleNormalized;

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
    // 同一个点在手抖级别内：不动。否则滤波器会沿着一阶滞后的方向慢慢"爬"，
    // 目标静止时环也会漂到没有人的地方——这是之前环跑到下巴下方的原因。
    if ((raw - _aim!).distance < 0.004) {
      _aimAt = now;
      return _aim;
    }
    Offset next = _aimFilter.filter(raw, dt);
    final Offset? aim = _aim;
    // 画面上的环和准星用的是同一个点：不做额外限速，只做滤波，避免静止时
    // 环慢慢爬向目标。
    if (aim != null && (next - aim).distance < 0.0025) next = aim;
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
      // 风景没有主体：屏幕上没有"把准星对准谁"这回事。手机的实时水平线
      // 与目标地平线重合就是端平；歪了就说歪了，不歪才引导用户点一下
      // 要拍的东西（点完才会有目标环）。
      if (horizon.abs() > _tiltHintRadians) {
        return const AlignmentResult(
          isAligned: false,
          withinRing: false,
          direction: GuidanceDirection.none,
          message: "端平手机，让地平线放平",
          progress: 0.5,
        );
      }
      // 风景的就绪就是"端平且稳定"：地平线由画家画，稳定窗还照常计时。
      return AlignmentResult(
        isAligned: true,
        withinRing: true,
        direction: GuidanceDirection.none,
        message: "地平线稳住了，可以拍",
        progress: 1,
      );
    }
    if (!ringVisible) {
      // DOKA 的一致性：中心准星一直在，找不到目标时准星就摆在正中间，
      // 让人"把准星对准她"。画面里还没认出人时找不到对象，所以说的是
      // 找人，而不是一条没有主语的指令。
      return AlignmentResult(
        isAligned: false,
        withinRing: false,
        direction: GuidanceDirection.findSubject,
        message: _mode == SceneMode.scenery
            ? "点一下要拍的塔或亭子"
            : (hasSubject ? "把准星对准她" : "把手机转向想拍的人"),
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
    String? crosshairHint,
  }) {
    if (_state.horizonRadians.abs() > _tiltHintRadians) {
      return "端平手机，让地平线放平";
    }
    if (scene != null) return scene.message;
    if (isDeviceMoving) return "先稳住手机";
    // 镜头推焦是背景动作，不占用户的主提示位：屏幕上该让人对准，就让人对准。
    // 以前这里会说"正在自动调整取景范围"，用户以为要等，其实什么都不用做。
    // 自动焦段接管的时候，距离由镜头负责，提示语不再让用户同时靠近：
    // 镜头在推、用户在走，两个都在改人物大小，画面只会越改越乱。
    if (_guidanceCurrentCapped) {
      return _sceneType == PhotoScene.portrait ? "再走近两步" : "再走近两步，让它更大一些";
    }
    if (_mode == SceneMode.scenery && !hasRing) {
      if (clutter) return "有人走过，稍等一下再拍";
      // 风景的主提示永远是这条：屏幕上两条线，让它们重合。
      if (ringAligned) {
        // 已经端平且稳定：换一句"可以拍"，并引导去点选要拍的东西。
        return "地平线对上了 · 点一下要拍的塔或亭子";
      }
      // 风景没有"对准谁"这回事：先说地平线该怎么摆，点选是下一步。
      final HorizonNudge nudge = _state.detection?.horizonNudge ?? HorizonNudge.none;
      if (nudge != HorizonNudge.none) return HorizonGuide.message(nudge);
      if (_hasDeviceRoll && _deviceRoll.abs() <= _tiltHintRadians) {
        // 已经端平、地平线也对上：这时才轮到"点一下要拍的东西"。
        return "点一下要拍的塔或亭子";
      }
      return "端平手机，让两条线重合";
    }
    if (_sceneLost) return "再点一下要拍的主体";
    if (!hasSubject && _mode != SceneMode.scenery) return null;
    if (pose != null && !pose.isMatched) return pose.message;
    // 屏幕上那条从准星指向环的线，就是用户要说的话。
    if (crosshairHint != null) return crosshairHint;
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
