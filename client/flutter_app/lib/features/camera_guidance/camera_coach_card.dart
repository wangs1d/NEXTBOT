import "package:flutter/material.dart";

import "alignment_engine.dart";
import "auto_composition.dart";
import "camera_guidance_state.dart";

/// A single floating line of coaching above the viewfinder.
///
/// Camera apps stay quiet: one compact glass capsule tells the user what is
/// happening right now, and its thin progress track shows how close the frame
/// is to the moment the shutter fires on its own.
class CameraCoachCard extends StatelessWidget {
  const CameraCoachCard({super.key, required this.state, this.hint, this.step});

  final CameraGuidanceState state;
  final String? hint;
  final String? step;

  @override
  Widget build(BuildContext context) {
    final bool ready = state.guidanceReady;
    final bool holding = state.status == CameraGuidanceStatus.aligned;
    final bool tracked = state.trackingFresh;
    final bool unavailable = state.status == CameraGuidanceStatus.error ||
        state.status == CameraGuidanceStatus.permissionDenied;

    final Color accent = unavailable
        ? Colors.white38
        : state.hasRuinedShotWarning
            ? const Color(0xFFFF6B5E)
            : ready
                ? const Color(0xFF56E39F)
                : tracked
                    ? const Color(0xFFFFD166)
                    : Colors.white70;

    final String caption = unavailable
        ? "拍摄辅助"
        : state.scene?.action ??
            step ??
            (state.sceneType == PhotoScene.unknown
                ? "自动识别 · 实时构图"
                : state.compositionTitle);

    final String action = unavailable
        ? state.errorMessage ?? "需要相机权限"
        : state.status == CameraGuidanceStatus.completed
            ? "本组拍摄已完成"
            : state.zoomAdjusting
                ? "正在自动调整取景"
                :                     hint ??
                        (ready
                            ? "就是现在"
                            : holding
                                ? "保持住，马上就好"
                                : tracked
                                    ? "正在确认构图…"
                                    : "对准你想拍的画面");

    final IconData icon = unavailable
        ? Icons.no_photography_outlined
        : state.status == CameraGuidanceStatus.completed
            ? Icons.done_all_rounded
            : ready
                ? Icons.check_rounded
                : state.zoomAdjusting
                    ? Icons.zoom_in_rounded
                    : switch (state.alignment?.direction) {
                        GuidanceDirection.left => Icons.west_rounded,
                        GuidanceDirection.right => Icons.east_rounded,
                        GuidanceDirection.up => Icons.north_rounded,
                        GuidanceDirection.down => Icons.south_rounded,
                        GuidanceDirection.closer => Icons.zoom_in_rounded,
                        GuidanceDirection.farther => Icons.zoom_out_rounded,
                        GuidanceDirection.tiltLeft ||
                        GuidanceDirection.tiltRight =>
                          Icons.screen_rotation_rounded,
                        _ => Icons.center_focus_weak_rounded,
                      };

    final double progress = unavailable
        ? 0
        : ready || holding
            ? state.stabilityProgress
            : (state.alignment?.progress ?? 0);

    return Semantics(
      liveRegion: true,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 320),
        child: Container(
          padding: const EdgeInsets.fromLTRB(12, 10, 16, 10),
          decoration: BoxDecoration(
            color: const Color(0xE6101418),
            borderRadius: BorderRadius.circular(24),
            border: Border.all(color: accent.withValues(alpha: 0.20)),
            boxShadow: <BoxShadow>[
              BoxShadow(
                color: Colors.black.withValues(alpha: 0.35),
                blurRadius: 24,
                spreadRadius: -4,
                offset: const Offset(0, 10),
              ),
            ],
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              _StatusOrb(
                icon: icon,
                accent: accent,
                progress: progress.clamp(0.0, 1.0),
              ),
              const SizedBox(width: 12),
              Flexible(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      caption,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Colors.white54,
                        fontSize: 10.5,
                        fontWeight: FontWeight.w500,
                        letterSpacing: 0.4,
                      ),
                    ),
                    const SizedBox(height: 3),
                    AnimatedSwitcher(
                      duration: const Duration(milliseconds: 180),
                      child: Text(
                        action,
                        key: ValueKey<String>(action),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: ready ? accent : Colors.white,
                          fontSize: 15,
                          height: 1.15,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The status glyph doubles as the progress ring, so the capsule stays short
/// and only one edge glows.
class _StatusOrb extends StatelessWidget {
  const _StatusOrb({
    required this.icon,
    required this.accent,
    required this.progress,
  });

  final IconData icon;
  final Color accent;
  final double progress;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 38,
      height: 38,
      child: Stack(
        alignment: Alignment.center,
        children: <Widget>[
          TweenAnimationBuilder<double>(
            tween: Tween<double>(begin: 0, end: progress),
            duration: const Duration(milliseconds: 220),
            builder: (_, double value, __) => SizedBox.expand(
              child: CircularProgressIndicator(
                value: value,
                strokeWidth: 2,
                strokeCap: StrokeCap.round,
                backgroundColor: Colors.white.withValues(alpha: 0.10),
                color: accent,
              ),
            ),
          ),
          AnimatedContainer(
            duration: const Duration(milliseconds: 220),
            width: 30,
            height: 30,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: accent.withValues(alpha: 0.14),
            ),
            child: Icon(icon, color: accent, size: 16),
          ),
        ],
      ),
    );
  }
}
