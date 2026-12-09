import "dart:math" as math;
import "dart:typed_data";

import "package:flutter/material.dart";

import "camera_guidance_painter.dart";
import "camera_guidance_state.dart";
import "composition_templates.dart";

/// Crossfade between the two guided stages. `t` is the handoff progress:
/// 0 = frame only, 1 = ring only. The two layers never both sit at full
/// strength, so the viewfinder never doubles its glow.
///
/// Exposed for the UI test that asserts the two alphas stay mutually exclusive.
@visibleForTesting
({double frame, double ring}) guideAlphas(GuidePhase phase, double t) {
  if (phase == GuidePhase.recognizing) {
    return (frame: 0, ring: 0);
  }
  final double p = t.clamp(0.0, 1.0);
  final bool frameStage =
      phase == GuidePhase.framing || phase == GuidePhase.zooming;
  final double frameTarget = frameStage ? 1.0 : 0.0;
  return (frame: frameTarget * (1 - p), ring: p);
}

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
  /// One-shot fade when the guide first appears. It never re-runs on ordinary
  /// frame updates, which is what used to turn jitter into a drifting guide.
  late final AnimationController _fade = AnimationController(
      vsync: this, duration: const Duration(milliseconds: 220))
    ..value = 1;

  /// 180ms frame → ring handoff.
  late final AnimationController _handoff = AnimationController(
      vsync: this, duration: const Duration(milliseconds: 180));

  /// Drives the ring's conic gradient. 8s per turn reads as a slow shimmer,
  /// not a spinner, and the ticker stops whenever no reticle is on screen.
  late final AnimationController _ringSpin =
      AnimationController(vsync: this, duration: const Duration(seconds: 8));

  bool _handoffOn = false;

  @override
  void initState() {
    super.initState();
    _handoffOn = _isRingStage(widget.state.phase);
    _handoff.value = _handoffOn ? 1 : 0;
    _syncSpin();
  }

  static bool _isRingStage(GuidePhase phase) =>
      phase == GuidePhase.aligning || phase == GuidePhase.locked;

  void _syncSpin() {
    if (widget.state.anchor != null && _handoffOn) {
      if (!_ringSpin.isAnimating) _ringSpin.repeat();
    } else if (_ringSpin.isAnimating) {
      _ringSpin.stop();
    }
  }

  @override
  void didUpdateWidget(covariant CameraGuidanceOverlay oldWidget) {
    super.didUpdateWidget(oldWidget);
    final bool appeared =
        oldWidget.state.anchor == null && widget.state.anchor != null;
    final bool locked = oldWidget.state.phase != GuidePhase.locked &&
        widget.state.phase == GuidePhase.locked;
    if (appeared || locked) _fade.forward(from: 0);

    if (widget.state.anchor == null) {
      _handoffOn = false;
      _handoff.value = 0;
    } else {
      final bool on = _isRingStage(widget.state.phase);
      if (on != _handoffOn) {
        _handoffOn = on;
        if (on) {
          _handoff.forward();
        } else {
          _handoff.reverse();
        }
      }
    }
    _syncSpin();
  }

  @override
  Widget build(BuildContext context) {
    final Uint8List? reference = widget.referenceImageBytes;
    // The reference/target picture is the reward: it fades in only once the
    // dot is inside the ring, instead of sitting faintly over the preview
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
                  animation: Listenable.merge(
                      <Listenable>[_fade, _handoff, _ringSpin]),
                  builder: (_, __) {
                    final ({double frame, double ring}) alphas =
                        guideAlphas(widget.state.phase, _handoff.value);
                    final double fade = _fade.value;
                    return CustomPaint(
                        painter: CameraGuidancePainter(
                            state: widget.state,
                            progress: widget.state.stabilityProgress,
                            template: widget.template,
                            ringPhase: _ringSpin.value * 2 * math.pi,
                            ringAlpha: alphas.ring * fade,
                            frameAlpha: alphas.frame * fade));
                  })),
        ],
      ),
    );
  }

  @override
  void dispose() {
    _ringSpin.dispose();
    _handoff.dispose();
    _fade.dispose();
    super.dispose();
  }
}
