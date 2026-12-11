import "dart:math" as math;

import "package:flutter/material.dart";

import "auto_composition.dart";
import "camera_guidance_state.dart";
import "film_lut.dart";
import "look_presets.dart";
import "photo_auto_enhance.dart";
import "photographer_profile.dart";
import "scene_guidance.dart";

/// 色调：实时预览矩阵、冻结的快门数值、胶卷推荐。
///
/// 预览和成片必须出自同一个 [LookSnapshot]；亮度基准走 ValueNotifier，
/// 只让预览子树重建，而不是整页 setState（那会把相机预览和覆盖层一起卷进来）。
class CameraToneController extends ChangeNotifier {
  CameraToneController({required PhotographerProfile profile})
      : _profile = profile,
        look = _initialLook(profile);

  /// 新会话从人设的默认胶卷开始；明确选了"原图"的人设就从原图开始。
  static FilmLook _initialLook(PhotographerProfile profile) {
    final FilmLook film = profile.film;
    return profile.filmId == "original" ? FilmLooks.original : film;
  }

  /// 实时调色的亮度基准，约 4Hz 变一次。
  final ValueNotifier<double> pivot = ValueNotifier<double>(0.5);

  FilmLook look;
  double _strength = 0.75;
  bool _chosen = false;
  PhotographerProfile _profile;
  bool _lastRecommendationVisible = false;
  bool _drawerOpen = false;
  DateTime? _lastUpdate;

  double get strength => _strength;
  bool get chosenByUser => _chosen;

  /// 这一帧用于预览的分析值。数字来自取景时同一个 384px 帧。
  PhotoAnalysis analysisFor(SceneSignals? signals) => PhotoAnalysis(
        brightness: pivot.value,
        contrast: signals?.contrast ?? 0.2,
        saturation: signals?.saturation ?? 0.3,
        warmth: signals?.warmth ?? 0,
        clippedHighlights: 0,
      );

  /// 按下快门那一刻冻结的数值。预览与保存的字节都由它产生，不可能互相矛盾。
  LookSnapshot freeze([SceneSignals? signals]) {
    final PhotoAnalysis analysis = analysisFor(signals);
    final PhotoAdjustments raw = look.adjustmentsFor(analysis);
    final double s = _strength.clamp(0.0, 1.0);
    final PhotoAdjustments scaled = PhotoAdjustments(
      exposure: 1 + (raw.exposure - 1) * s,
      contrast: 1 + (raw.contrast - 1) * s,
      saturation: 1 + (raw.saturation - 1) * s,
      warmth: raw.warmth * s,
    );
    return LookSnapshot(
      look: look,
      adjustments: scaled,
      pivot: pivot.value,
      settings: FilmRenderSettings.fromLook(look),
    );
  }

  /// 与预览同一个矩阵的相机画面。相机纹理作为 child 原样复用，
  /// 只有这一小块跟着亮度基准重建。
  Widget buildPreview(Widget cameraPreview) {
    return ValueListenableBuilder<double>(
      valueListenable: pivot,
      child: RepaintBoundary(child: cameraPreview),
      builder: (_, __, Widget? child) {
        final Widget source = child ?? cameraPreview;
        final LookSnapshot snapshot = freeze();
        if (snapshot.isIdentity) return source;
        final Widget graded = ColorFiltered(
          colorFilter: ColorFilter.matrix(snapshot.previewMatrix),
          child: source,
        );
        final FilmRenderSettings settings = snapshot.settings;
        if (settings.grain <= 0 && settings.vignette <= 0) return graded;
        return Stack(
          fit: StackFit.expand,
          children: <Widget>[
            graded,
            if (settings.grain > 0)
              _GrainOverlay(
                intensity: settings.grain,
                seed: look.id.hashCode,
              ),
            if (settings.vignette > 0)
              _VignetteOverlay(strength: settings.vignette),
          ],
        );
      },
    );
  }

  /// 每帧调用。预览用的是成片会用的数字；4Hz 重算矩阵足够了——颜色不需要
  /// 60fps，而每帧重建相机预览会和图像流互相打架。返回 true 表示亮度基准
  /// 变了（预览子树自己会重建，页面不需要再 setState）。
  bool syncPreview(CameraGuidanceState state, {DateTime? now}) {
    final DateTime at = now ?? DateTime.now();
    final double brightness =
        state.detection?.sceneSignals?.brightness ?? pivot.value;
    if ((brightness - pivot.value).abs() < 0.02 &&
        (_lastUpdate == null ||
            at.difference(_lastUpdate!) < const Duration(milliseconds: 220))) {
      return false;
    }
    if (_lastUpdate != null &&
        at.difference(_lastUpdate!) < const Duration(milliseconds: 220)) {
      return false;
    }
    _lastUpdate = at;
    pivot.value = brightness.clamp(0.05, 0.95);
    return true;
  }

  /// 推荐一条胶卷但不改动当前选择。用户已经亲手选过胶卷、或者正开着胶卷
  /// 抽屉时不推荐——那是在打断用户正在做的事。
  LookRecommendation? recommendFor(
      PhotoScene scene, CameraGuidanceState state) {
    if (scene == PhotoScene.unknown || _chosen || _drawerOpen) return null;
    final SceneSignals? signals = state.detection?.sceneSignals;
    final LookRecommendation base = FilmRecommender.recommend(
      sceneLabel: scene.label,
      brightness: signals?.brightness ?? 0.5,
      backlit: signals?.backlit ?? false,
    );
    // 在意这个场景的人设会换上自己的胶卷；句子用这个人的口吻重写。
    final FilmLook film = _profile.preferredFilm(scene, fallback: base.look);
    return LookRecommendation(
      look: film,
      reason: _profile.copy(
        base.reason,
        reason: film.id == _profile.filmId && film.id != base.look.id
            ? "这是${_profile.name}模式的默认胶卷"
            : null,
      ),
    );
  }

  /// 气泡的显隐变化时才通知页面；场景没变、推荐没变就不喊。
  void setRecommendationVisible(bool visible) {
    if (_lastRecommendationVisible == visible) return;
    _lastRecommendationVisible = visible;
    notifyListeners();
  }

  bool get recommendationVisible => _lastRecommendationVisible;

  void apply(FilmLook value, {required bool chosen}) {
    look = value;
    _chosen = _chosen || chosen;
    notifyListeners();
  }

  void setStrength(double value) {
    final double next = value.clamp(0.0, 1.0);
    if ((next - _strength).abs() < 0.0001) return;
    _strength = next;
    notifyListeners();
  }

  void setDrawerOpen(bool value) {
    if (_drawerOpen == value) return;
    _drawerOpen = value;
    notifyListeners();
  }

  /// 换人设：默认胶卷跟着换，这一场景的推荐作废，等新的人设重新推荐。
  void setProfile(PhotographerProfile profile) {
    _profile = profile;
    look = _initialLook(profile);
    _chosen = true;
    _lastRecommendationVisible = false;
    notifyListeners();
  }

  @override
  void dispose() {
    pivot.dispose();
    super.dispose();
  }
}

/// 预览颗粒。很轻（≤6%）且确定性，读起来像胶片颗粒而不是视频噪点。
class _GrainOverlay extends StatelessWidget {
  const _GrainOverlay({required this.intensity, required this.seed});

  final double intensity;
  final int seed;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: CustomPaint(
        painter: _GrainPainter(
          alpha: (intensity.clamp(0.0, 1.0) * 0.06),
          seed: seed,
        ),
        size: Size.infinite,
      ),
    );
  }
}

class _GrainPainter extends CustomPainter {
  const _GrainPainter({required this.alpha, required this.seed});

  final double alpha;
  final int seed;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final math.Random random = math.Random(seed);
    final Paint light = Paint()..color = Colors.white.withValues(alpha: alpha);
    final Paint dark = Paint()
      ..color = Colors.black.withValues(alpha: alpha * 0.85);
    final int count =
        (size.width * size.height / 2400).clamp(300, 1600).toInt();
    for (int i = 0; i < count; i += 1) {
      final Offset point = Offset(
        random.nextDouble() * size.width,
        random.nextDouble() * size.height,
      );
      canvas.drawCircle(
        point,
        0.4 + random.nextDouble() * 0.8,
        i.isEven ? light : dark,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _GrainPainter oldDelegate) =>
      oldDelegate.alpha != alpha || oldDelegate.seed != seed;
}

/// 边角衰减，最多 12%，和成片的暗角一致。
class _VignetteOverlay extends StatelessWidget {
  const _VignetteOverlay({required this.strength});

  final double strength;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            radius: 0.78,
            stops: const <double>[0.55, 1.0],
            colors: <Color>[
              const Color(0x00000000),
              Colors.black.withValues(
                alpha: (strength.clamp(0.0, 1.0) * 0.12),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 每台手机相机都用它表示 "颜色/滤镜" 的三个叠圆。用画的而不是图标字体里的：
/// Material 里对应的是半框相机，读起来像 "切换相机"。
class FilterGlyphPainter extends CustomPainter {
  const FilterGlyphPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint fill = Paint()..style = PaintingStyle.fill;
    // 三个同心的圆，iOS 画滤镜按钮就是这么画的：小到能重叠，读起来是一个
    // 标记，而不是一堆点。
    final double r = size.height * 0.27;
    final Offset center = Offset(size.width / 2, size.height / 2);
    final double orbit = r * 0.62;
    fill.color = color.withValues(alpha: 0.45);
    canvas.drawCircle(center + Offset(-orbit, -orbit * 0.72), r, fill);
    fill.color = color.withValues(alpha: 0.65);
    canvas.drawCircle(center + Offset(orbit, -orbit * 0.72), r, fill);
    fill.color = color.withValues(alpha: 0.98);
    canvas.drawCircle(center + Offset(0, orbit * 0.78), r, fill);
    final Paint edge = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.2
      ..color = color.withValues(alpha: 0.95);
    canvas.drawCircle(center + Offset(0, orbit * 0.78), r, edge);
  }

  @override
  bool shouldRepaint(covariant FilterGlyphPainter oldDelegate) =>
      oldDelegate.color != color;
}
