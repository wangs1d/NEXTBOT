import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";

void main() {
  test("每轮最多三步，完成后停止", () {
    final ZoomConvergence convergence = ZoomConvergence();
    DateTime now = DateTime(2026);
    int commands = 0;
    for (int i = 0; i < 12; i++) {
      now = now.add(const Duration(milliseconds: 240));
      final double? budget = convergence.stepBudget(now);
      if (budget == null) continue;
      convergence.markCommand(now);
      commands += 1;
    }
    expect(commands, 3);
    expect(convergence.finished, isTrue);
  });

  test("误差 12% 持续 1.2s 后重启一轮；两轮后不再重启", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    // Finish round one.
    for (int i = 0; i < 3; i++) {
      now = now.add(const Duration(milliseconds: 240));
      expect(convergence.stepBudget(now), isNotNull);
      convergence.markCommand(now);
    }
    expect(convergence.finished, isTrue);

    // Drift has to survive the cooldown and the drift hold.
    now = now.add(const Duration(seconds: 3));
    expect(convergence.shouldRestart(fill: 1.3, now: now), isFalse);
    now = now.add(const Duration(milliseconds: 1300));
    expect(convergence.shouldRestart(fill: 1.3, now: now), isTrue);
    expect(convergence.rounds, 2);
    expect(convergence.finished, isFalse);

    // Finish round two.
    for (int i = 0; i < 3; i++) {
      now = now.add(const Duration(milliseconds: 240));
      expect(convergence.stepBudget(now), isNotNull);
      convergence.markCommand(now);
    }
    now = now.add(const Duration(seconds: 3));
    expect(convergence.shouldRestart(fill: 1.3, now: now), isFalse,
        reason: "每目标最多两轮");
    now = now.add(const Duration(milliseconds: 1300));
    expect(convergence.shouldRestart(fill: 1.3, now: now), isFalse);
    expect(convergence.rounds, 2);
  });

  test("误差小于 12% 不会重启", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    for (int i = 0; i < 3; i++) {
      now = now.add(const Duration(milliseconds: 240));
      convergence.stepBudget(now);
      convergence.markCommand(now);
    }
    now = now.add(const Duration(seconds: 3));
    expect(convergence.shouldRestart(fill: 1.05, now: now), isFalse);
    now = now.add(const Duration(seconds: 2));
    expect(convergence.shouldRestart(fill: 1.05, now: now), isFalse);
  });
}
