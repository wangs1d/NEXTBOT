import "dart:typed_data";

import "package:flutter/material.dart";

import "camera_guidance_painter.dart";
import "camera_guidance_state.dart";
import "composition_templates.dart";

/// 阶段之间同时可见的元素。
///
/// DOKA 一屏最多两个元素，这里也最多两个：取景阶段只有推荐取景框，对准
/// 阶段只有准星和目标环。切换是"同一个图形从框收缩成环"——框还在、环还
/// 没有的那一小段（[t]>0 且未走到 1）时，画家用 [morph] 把那个图形画在
/// 两者之间。旧版本是"一个淡出、一个淡入"，形状差异大，切换时很突兀。
///
/// [t] 是框→环的进度：0 = 纯取景框，1 = 纯对准环。
typedef GuideElements = ({bool frame, bool ring, double morph});

/// Exposed for the UI test that asserts only one element is ever on screen.
@visibleForTesting
GuideElements guideElements(GuidePhase phase, double t) {
  final double p = t.clamp(0.0, 1.0);
  switch (phase) {
    case GuidePhase.recognizing:
      // 还没认出主体：屏幕上什么都不画，画面本身就是界面。
      return (frame: false, ring: false, morph: 0);
    case GuidePhase.framing:
    case GuidePhase.zooming:
      // 只有框。环在这一阶段不出现。
      return (frame: true, ring: false, morph: 0);
    case GuidePhase.aligning:
    case GuidePhase.locked:
      if (p < 1) {
        // 框正在收缩成环：仍然只有一个图形，交给画家按 p 变形。
        return (frame: false, ring: false, morph: p);
      }
      return (frame: false, ring: true, morph: 1);
  }
}

/// 框收缩成环的时长。220ms 足够看出"同一个东西变小了"，短到不会让人以为
/// 镜头在调焦。
const Duration guideMorphDuration = Duration(milliseconds: 220);

/// 对准成功时目标环放大的一下。只换颜色和粗细，不加进度弧。
const Duration guideLockPulse = Duration(milliseconds: 250);

/// Framing guides painted over the live preview, plus the optional reference
/// frame the agent asked the user to match (docs §9.3).
class CameraGuidanceOverlay extends StatefulWidget {
  const CameraGuidanceOverlay({
    super.key,
    required this.state,
    this.referenceImageBytes,
    this.referenceOpacity = 0.5,
    this.template = CompositionTemplate.thirds,
    this.horizonY = 2 / 3,
    this.rollRadians = 0,
    this.templateFade = 0,
  });

  final CameraGuidanceState state;
  final Uint8List? referenceImageBytes;
  final double referenceOpacity;
  final CompositionTemplate template;

  /// 风景的目标地平线在画面上的高度（0..1）。
  final double horizonY;

  /// 手机滚转（弧度），驱动风景的实时水平线。
  final double rollRadians;

  /// 构图参考线只在长按时显示；其余时间它是 0。
  final double templateFade;

  @override
  State<CameraGuidanceOverlay> createState() => _CameraGuidanceOverlayState();
}

class _CameraGuidanceOverlayState extends State<CameraGuidanceOverlay>
    with TickerProviderStateMixin {
  /// 框 → 环的收缩。只在阶段切换时跑一次，不做循环动画。
  late final AnimationController _morph = AnimationController(
    vsync: this,
    duration: guideMorphDuration,
    value: _isRingStage(widget.state.phase) ? 1 : 0,
  );

  /// 环刚制造出来时的一次淡入，避免从无到有地"跳"出来。挂载时环已经在
  /// 屏幕上（例如热重载、页面重建）就从 1 开始，否则环会一直是透明的。
  late final AnimationController _appear = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 160),
    value: widget.state.targetRingNormalized != null ? 1 : 0,
  );

  /// 对准成功：环变绿并放大一下。
  late final AnimationController _lock = AnimationController(
    vsync: this,
    duration: guideLockPulse,
    value: widget.state.ringAligned ? 1 : 0,
  );

  static bool _isRingStage(GuidePhase phase) =>
      phase == GuidePhase.aligning || phase == GuidePhase.locked;

  @override
  void didUpdateWidget(covariant CameraGuidanceOverlay oldWidget) {
    super.didUpdateWidget(oldWidget);
    final bool hadRing = oldWidget.state.targetRingNormalized != null;
    final bool hasRing = widget.state.targetRingNormalized != null;
    if (hasRing && !hadRing) {
      _appear.forward(from: 0);
    } else if (!hasRing && hadRing) {
      _appear.value = 0;
    } else if (hasRing && _appear.value < 0.01) {
      // 兜底：环在，但淡入控制器还停在 0（首帧检测晚于 ok 阶段切换）。
      _appear.value = 1;
    }
    final bool wasOn = _isRingStage(oldWidget.state.phase);
    final bool on = _isRingStage(widget.state.phase);
    if (on && !wasOn) {
      _morph.forward();
      // 锁定状态在切换那一刻才成立的话，放大的一下不能丢。
      if (widget.state.phase == GuidePhase.locked &&
          !_lock.isAnimating) {
        _lock.forward(from: 0);
      }
    } else if (!on && wasOn) {      _morph.value = 0;
      _lock.value = 0;
    }
    if (widget.state.ringAligned && !oldWidget.state.ringAligned) {
      _lock.forward(from: 0);
    } else if (!widget.state.ringAligned && oldWidget.state.ringAligned) {
      _lock.value = 0;
    }
  }

  @override
  Widget build(BuildContext context) {
    final Uint8List? reference = widget.referenceImageBytes;
    // The reference/target picture is the reward: it fades in only once the
    // ring is in the crosshair, instead of sitting faintly over the preview
    // forever and giving the eye no clear "found it" moment.
    final bool found = widget.state.targetFound;
    return IgnorePointer(
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (reference != null)
            AnimatedOpacity(
              opacity: found ? widget.referenceOpacity : 0,
              duration: const Duration(milliseconds: 220),
              curve: Curves.easeOut,
              child: Image.memory(
                reference,
                fit: BoxFit.contain,
                gaplessPlayback: true,
              ),
            ),
          RepaintBoundary(
            child: AnimatedBuilder(
              animation:
                  Listenable.merge(<Listenable>[_morph, _appear, _lock]),
              builder: (_, __) => CustomPaint(
                painter: CameraGuidancePainter(
                  state: widget.state,
                  template: widget.template,
                  templateAlpha: widget.templateFade,
                  morph: _morph.value,
                  ringAlpha: _appear.value,
                  lockPulse: _lock.value,
                  horizonY: widget.horizonY,
                  rollRadians: widget.rollRadians,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  @override
  void dispose() {
    _morph.dispose();
    _appear.dispose();
    _lock.dispose();
    super.dispose();
  }
}
