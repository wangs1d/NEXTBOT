import "dart:async";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";

import "../../core/services/user_settings_store.dart";

/// The three things this camera does that a normal camera does not.
///
/// Deliberately skippable and shown once: a camera that forces a tutorial on
/// first launch is the single most common one-star review for this category.
/// Nothing here explains a gesture — the gestures teach themselves — it only
/// names the three things the user can see on screen.
class FirstRunGuide extends StatefulWidget {
  const FirstRunGuide({super.key, required this.onDone});

  /// Called for both "skip" and "start shooting": both mean the user has seen
  /// it, and neither should come back.
  final VoidCallback onDone;

  static const String settingsKey = "camera_guide_seen_v1";

  /// Widget tests never render the coach layer: it covers the shutter and
  /// would make every existing camera test depend on onboarding state. The
  /// QA screenshot job flips [debugForce] to review its layout.
  @visibleForTesting
  static bool debugForce = false;

  static bool get suppressed => !debugForce &&
      !kIsWeb &&
      Platform.environment["FLUTTER_TEST"] != null;

  /// True when the guide should be shown. Failure to read the flag is treated
  /// as "already seen": a settings hiccup must not re-teach the camera every
  /// single launch.
  static Future<bool> shouldShow() async {
    if (debugForce) return true;
    if (suppressed) return false;
    try {
      final Map<String, dynamic>? value = await UserSettingsStore.instance
          .read(settingsKey)
          .timeout(const Duration(milliseconds: 600));
      return value?["seen"] != true;
    } catch (_) {
      return false;
    }
  }

  static Future<void> markSeen() async {
    try {
      await UserSettingsStore.instance
          .write(settingsKey, <String, dynamic>{"seen": true})
          .timeout(const Duration(milliseconds: 800));
    } catch (_) {
      // Best effort; worst case the guide shows one extra time.
    }
  }

  @override
  State<FirstRunGuide> createState() => _FirstRunGuideState();
}

class _FirstRunGuideState extends State<FirstRunGuide> {
  int _step = 0;

  static const List<_GuideStep> _steps = <_GuideStep>[
    _GuideStep(
      icon: Icons.crop_free_rounded,
      title: "先让相机框住它",
      body: "把主体放进取景框，焦段会自动凑上来，最多调三步就停住，不会一直变。",
    ),
    _GuideStep(
      icon: Icons.center_focus_strong_rounded,
      title: "再让白点走进圆环",
      body: "彩色圆环固定在构图点不动，只有白点跟着主体走。点进环里就是对准了。",
    ),
    _GuideStep(
      icon: Icons.camera_roll_rounded,
      title: "画面就是成片",
      body: "点右上角胶卷换风格，看到的颜色就是存进相册的颜色，拍完不用再调。",
    ),
  ];

  void _finish() {
    unawaited(FirstRunGuide.markSeen());
    widget.onDone();
  }

  @override
  Widget build(BuildContext context) {
    final _GuideStep step = _steps[_step];
    final bool last = _step == _steps.length - 1;
    return Positioned.fill(
      child: ColoredBox(
        color: Colors.black.withValues(alpha: 0.95),
        child: SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(28, 20, 28, 54),
            child: Column(
              children: <Widget>[
                Expanded(
                  child: Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Container(
                          width: 92,
                          height: 92,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: Colors.white.withValues(alpha: 0.06),
                            border: Border.all(
                                color: Colors.white.withValues(alpha: 0.16)),
                          ),
                          child: Icon(step.icon, color: Colors.white, size: 40),
                        ),
                        const SizedBox(height: 26),
                        AnimatedSwitcher(
                          duration: const Duration(milliseconds: 180),
                          child: Column(
                            key: ValueKey<int>(_step),
                            children: <Widget>[
                              Text(
                                step.title,
                                textAlign: TextAlign.center,
                                style: const TextStyle(
                                  color: Colors.white,
                                  fontSize: 20,
                                  fontWeight: FontWeight.w600,
                                  height: 1.3,
                                ),
                              ),
                              const SizedBox(height: 12),
                              Text(
                                step.body,
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  color: Colors.white.withValues(alpha: 0.72),
                                  fontSize: 13.5,
                                  height: 1.6,
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 30),
                        Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: <Widget>[
                            for (int i = 0; i < _steps.length; i++)
                              Container(
                                width: i == _step ? 16 : 6,
                                height: 6,
                                margin:
                                    const EdgeInsets.symmetric(horizontal: 3),
                                decoration: BoxDecoration(
                                  color: i == _step
                                      ? Colors.white
                                      : Colors.white
                                          .withValues(alpha: 0.24),
                                  borderRadius: BorderRadius.circular(3),
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
                Row(
                  children: <Widget>[
                    TextButton(
                      onPressed: _finish,
                      child: Text(
                        "跳过",
                        style: TextStyle(
                            color: Colors.white.withValues(alpha: 0.55)),
                      ),
                    ),
                    const Spacer(),
                    SizedBox(
                      height: 44,
                      child: FilledButton(
                        onPressed: () {
                          if (last) {
                            _finish();
                          } else {
                            setState(() => _step += 1);
                          }
                        },
                        style: FilledButton.styleFrom(
                          backgroundColor: Colors.white,
                          foregroundColor: Colors.black,
                          padding: const EdgeInsets.symmetric(horizontal: 26),
                        ),
                        child: Text(last ? "开始拍" : "下一步"),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _GuideStep {
  const _GuideStep({
    required this.icon,
    required this.title,
    required this.body,
  });

  final IconData icon;
  final String title;
  final String body;
}
