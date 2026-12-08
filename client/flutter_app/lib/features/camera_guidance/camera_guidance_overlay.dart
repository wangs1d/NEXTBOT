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
    this.referenceOpacity = 0.22,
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
  late final AnimationController _ringSpin = AnimationController(
      vsync: this, duration: const Duration(seconds: 8));

  Rect? _fromSubject;
  late Rect _fromTarget = widget.state.targetRect;
  double _fromProgress = 0;

  Rect? get _subject => Rect.lerp(
      _fromSubject, widget.state.detection?.subjectRect, _animation.value);
  Rect get _target =>
      Rect.lerp(_fromTarget, widget.state.targetRect, _animation.value)!;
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
    _fromSubject =
        Rect.lerp(_fromSubject, oldWidget.state.detection?.subjectRect, t) ??
            widget.state.detection?.subjectRect;
    _fromTarget = Rect.lerp(_fromTarget, oldWidget.state.targetRect, t)!;
    _fromProgress += (oldWidget.state.stabilityProgress - _fromProgress) * t;
    super.didUpdateWidget(oldWidget);
    _animation.forward(from: 0);
    _syncSpin();
  }

  @override
  Widget build(BuildContext context) {
    final Uint8List? reference = widget.referenceImageBytes;
    return IgnorePointer(
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (reference != null)
            Opacity(
              opacity: widget.referenceOpacity,
              child: Image.memory(
                reference,
                fit: BoxFit.contain,
                gaplessPlayback: true,
              ),
            ),
          RepaintBoundary(
              child: AnimatedBuilder(
                  animation: Listenable.merge(<Listenable>[_animation, _ringSpin]),
                  builder: (_, __) => CustomPaint(
                      painter: CameraGuidancePainter(
                          state: widget.state,
                          subjectRect: _subject,
                          targetRect: _target,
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
