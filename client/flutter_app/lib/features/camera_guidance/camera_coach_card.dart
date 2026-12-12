import "package:flutter/material.dart";

import "alignment_engine.dart";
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

    final String action = unavailable
        ? state.errorMessage ?? "需要相机权限"
        : state.status == CameraGuidanceStatus.completed
            ? "本组拍摄已完成"
            : ready
                ? "就是现在，按快门"
                : state.zoomCapped
                    ? "再走近两步"
                    // 镜头推焦是背景动作：屏幕上永远说用户该做的那件事，
                    // 不说"正在自动调整"——那会让人以为要等。
                    : hint ??
                            (state.alignment?.withinRing == true
                                // 进了准星、正在等稳定：说清楚还差什么。
                                ? "保持稳定"
                                : switch (state.alignment?.direction) {
                                    GuidanceDirection.left => "把准星对准她：手机向左转",
                                    GuidanceDirection.right => "把准星对准她：手机向右转",
                                    GuidanceDirection.up => "把准星对准她：镜头上抬",
                                    GuidanceDirection.down => "把准星对准她：镜头放低",
                                    GuidanceDirection.closer => "再靠近一点",
                                    GuidanceDirection.farther => "稍微退后一点",
                                    GuidanceDirection.tiltLeft ||
                                    GuidanceDirection.tiltRight =>
                                      "端平手机，让地平线放平",
                                    GuidanceDirection.findSubject =>
                                      state.mode == SceneMode.scenery
                                          ? "点一下要拍的塔或亭子"
                                          : "把手机转向想拍的人",
                                    GuidanceDirection.none =>
                                      state.mode == SceneMode.scenery
                                          ? "端平手机，让两条线重合"
                                          : "把手机转向想拍的人",
                                    null => state.mode == SceneMode.scenery
                                        ? "端平手机，让两条线重合"
                                        : "把手机转向想拍的人",
                                  });

    final IconData icon = unavailable
        ? Icons.no_photography_outlined
        : state.status == CameraGuidanceStatus.completed
            ? Icons.done_all_rounded
            : ready
                ? Icons.check_rounded
                : state.zoomCapped
                    ? Icons.directions_walk_rounded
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
                        _ => Icons.auto_awesome_rounded,
                      };

    final double progress = unavailable
        ? 0
        : ready || holding
            ? state.stabilityProgress
            : (state.alignment?.progress ?? 0);

    // DOKA 的到位反馈是"文字 + 形状 + 颜色"一起变，不只靠一个进度弧。
    final bool holdLocked = holding &&
        (state.alignment?.withinRing == true) &&
        progress >= 0.999;

    return Semantics(
      liveRegion: true,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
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
                // 到位：图标换成实心勾、底色变绿，和文字"就是现在"一起确认。
                locked: holdLocked,
              ),
              const SizedBox(width: 12),
              Flexible(
                // 一条动作，永远完整可读：DOKA 的提示读完就能做，被截断
                // 的提示等于没给信息，所以这里允许折成两行而不是省略号。
                child: AnimatedSwitcher(
                  duration: const Duration(milliseconds: 180),
                  child: Text(
                    action,
                    key: ValueKey<String>(action),
                    maxLines: 2,
                    overflow: TextOverflow.clip,
                    style: TextStyle(
                      color: ready ? accent : Colors.white,
                      fontSize: 14.5,
                      height: 1.25,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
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
    this.locked = false,
  });

  final IconData icon;
  final Color accent;
  final double progress;
  final bool locked;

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
                strokeWidth: locked ? 3 : 2,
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
              color: locked
                  ? accent.withValues(alpha: 0.92)
                  : accent.withValues(alpha: 0.14),
            ),
            child: Icon(
              locked ? Icons.check_rounded : icon,
              color: locked ? const Color(0xFF101418) : accent,
              size: 16,
            ),
          ),
        ],
      ),
    );
  }
}
