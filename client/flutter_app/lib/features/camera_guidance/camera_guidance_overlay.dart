import "dart:math" as math;
import "dart:typed_data";

import "package:flutter/material.dart";

import "camera_guidance_painter.dart";
import "camera_guidance_state.dart";
import "composition_templates.dart";

/// Framing guides painted over the live preview, plus the optional reference
/// frame the agent asked the user to match (docs §9.3).
class CameraGuidanceOverlay extends StatefulWidget {
  const CameraGuidanceOverlay({
    super.key,
    required this.state,
    this.referenceImageBytes,
    this.referenceOpacity = 0.5,
    this.template = CompositionTemplate.thirds,
  });

  final CameraGuidanceState state;
  final Uint8List? referenceImageBytes;
  final double referenceOpacity;
  final CompositionTemplate template;

  @override
  State<CameraGuidanceOverlay> createState() => _CameraGuidanceOverlayState();
}

class _CameraGuidanceOverlayState extends State<CameraGuidanceOverlay>
    with TickerProviderStateMixin {
  late final AnimationController _animation = AnimationController(
      vsync: this, duration: const Duration(milliseconds: 180))
    ..value = 1;

  /// Drives the ring's conic gradient. 8s per turn reads as a slow shimmer,
  /// not a spinner, and the ticker stops whenever no reticle is on screen.
  late final AnimationController _ringSpin =
      AnimationController(vsync: this, duration: const Duration(seconds: 8));

  late Rect _fromRing = widget.state.ringRect ?? widget.state.targetRect;
  double _fromProgress = 0;

  Rect get _ring =>
      Rect.lerp(_fromRing, widget.state.ringRect ?? widget.state.targetRect,
          _animation.value) ??
      _fromRing;
  double get _progress =>
      _fromProgress +
      (widget.state.stabilityProgress - _fromProgress) * _animation.value;

  @override
  void initState() {
    super.initState();
    _syncSpin();
  }

  void _syncSpin() {
    if (widget.state.showTargetGuide) {
      if (!_ringSpin.isAnimating) _ringSpin.repeat();
    } else if (_ringSpin.isAnimating) {
      _ringSpin.stop();
    }
  }

  @override
  void didUpdateWidget(covariant CameraGuidanceOverlay oldWidget) {
    final double t = _animation.value;
    _fromRing = Rect.lerp(_fromRing,
            oldWidget.state.ringRect ?? oldWidget.state.targetRect, t) ??
        _fromRing;
    _fromProgress += (oldWidget.state.stabilityProgress - _fromProgress) * t;
    super.didUpdateWidget(oldWidget);
    _animation.forward(from: 0);
    _syncSpin();
  }

  @override
  Widget build(BuildContext context) {
    final Uint8List? reference = widget.referenceImageBytes;
    // The reference/target picture is the reward: it fades in only once the
    // centre ball is inside the ring, instead of sitting faintly over the
    // preview forever and giving the eye no clear "found it" moment.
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
                      Listenable.merge(<Listenable>[_animation, _ringSpin]),
                  builder: (_, __) => CustomPaint(
                      painter: CameraGuidancePainter(
                          state: widget.state,
                          ringRect: _ring,
                          progress: _progress,
                          template: widget.template,
                          ringPhase: _ringSpin.value * 2 * math.pi)))),
        ],
      ),
    );
  }

  @override
  void dispose() {
    _ringSpin.dispose();
    _animation.dispose();
    super.dispose();
  }
}
