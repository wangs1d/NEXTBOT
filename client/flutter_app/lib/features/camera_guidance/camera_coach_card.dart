import "package:flutter/material.dart";

import "alignment_engine.dart";
import "auto_composition.dart";
import "camera_guidance_state.dart";

/// One action at a time, with recognition and holding states kept explicit.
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
    final Color accent = ready
        ? const Color(0xFF56E39F)
        : tracked
            ? const Color(0xFFFFD166)
            : Colors.white70;
    final String action = unavailable
        ? state.errorMessage ?? "需要相机权限"
        : state.status == CameraGuidanceStatus.completed
            ? "本组拍摄已完成"
            : state.zoomAdjusting
                ? "正在自动调整取景"
                : hint ??
                    (ready
                        ? "构图就绪，按下快门"
                        : holding
                            ? "保持住，马上就好"
                            : tracked
                                ? "正在确认构图…"
                                : "对准你想拍的画面");
    final IconData icon = ready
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
    return Semantics(
      liveRegion: true,
      child: Container(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        decoration: BoxDecoration(
          color: const Color(0xEF171C20),
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: accent.withValues(alpha: 0.22)),
        ),
        child: Row(children: <Widget>[
          AnimatedContainer(
            duration: const Duration(milliseconds: 200),
            width: 44,
            height: 44,
            decoration: BoxDecoration(
                color: accent.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(14)),
            child: Icon(icon, color: accent, size: 26),
          ),
          const SizedBox(width: 12),
          Expanded(
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                Text(
                    step ??
                        (state.sceneType == PhotoScene.unknown
                            ? "自动识别 · 实时构图"
                            : state.compositionTitle),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style:
                        const TextStyle(color: Colors.white54, fontSize: 11)),
                const SizedBox(height: 4),
                AnimatedSwitcher(
                    duration: const Duration(milliseconds: 160),
                    child: Align(
                        key: ValueKey<String>(action),
                        alignment: Alignment.centerLeft,
                        child: Text(action,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                                color: ready ? accent : Colors.white,
                                fontSize: 16,
                                fontWeight: FontWeight.w600)))),
                const SizedBox(height: 6),
                if (holding || ready)
                  TweenAnimationBuilder<double>(
                      tween:
                          Tween<double>(begin: 0, end: state.stabilityProgress),
                      duration: const Duration(milliseconds: 160),
                      builder: (_, double value, __) => LinearProgressIndicator(
                          value: value,
                          minHeight: 3,
                          borderRadius: BorderRadius.circular(2),
                          backgroundColor: Colors.white12,
                          color: accent))
                else
                  Text(
                      state.zoomAdjusting
                          ? "倍率平滑调整中，请保持手机稳定"
                          : tracked
                              ? "让实心点靠近圆环 · 随时可以按快门"
                              : state.sceneType.advice,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style:
                          const TextStyle(color: Colors.white54, fontSize: 10)),
              ])),
        ]),
      ),
    );
  }
}
