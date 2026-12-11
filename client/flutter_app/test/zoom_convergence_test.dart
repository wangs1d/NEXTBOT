import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";

void main() {
  test("命令间隔内不允许连续发力", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    expect(convergence.ready(now), isTrue);
    convergence.markCommand(now);
    expect(convergence.ready(now.add(const Duration(milliseconds: 100))),
        isFalse);
    expect(
        convergence.ready(now.add(ZoomConvergence.commandInterval +
            const Duration(milliseconds: 1))),
        isTrue);
  });

  test("没拿到命令生效后的新占空比之前，不重复发同一条命令", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    convergence.observe(0.40, now);
    convergence.markCommand(now);
    now = now.add(const Duration(milliseconds: 400));
    // 检测还是旧值：说明镜头还没动完，不能拿旧数据再推一次。
    convergence.observe(0.40, now);
    expect(convergence.ready(now), isFalse);
    now = now.add(const Duration(milliseconds: 200));
    convergence.observe(0.72, now);
    expect(convergence.ready(now), isTrue);
  });

  test("到位后连续稳定一段时间才算收敛", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    convergence.observe(1.02, now);
    expect(convergence.converged, isFalse);
    now = now.add(ZoomConvergence.settleHold);
    convergence.observe(1.01, now);
    expect(convergence.converged, isTrue);
    expect(convergence.ready(now), isFalse);
  });

  test("收敛后用户走近，误差持续够久才重新推镜", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    convergence.observe(1.0, now);
    now = now.add(ZoomConvergence.settleHold);
    convergence.observe(1.0, now);
    expect(convergence.converged, isTrue);

    // 单帧抖动不算走路。
    convergence.observe(0.80, now);
    convergence.observe(0.99, now);
    expect(convergence.converged, isTrue);

    // 真的走远了：误差持续超过 driftHold 才重新跟。
    convergence.observe(0.60, now);
    now = now.add(const Duration(milliseconds: 300));
    convergence.observe(0.58, now);
    expect(convergence.converged, isTrue);
    now = now.add(ZoomConvergence.driftHold);
    convergence.observe(0.58, now);
    expect(convergence.converged, isFalse);
    expect(convergence.ready(now), isTrue);
  });

  test("相机连续不响应时放弃，不会无限空转", () {
    DateTime now = DateTime(2026);
    final ZoomConvergence convergence = ZoomConvergence();
    convergence.observe(0.40, now);
    for (int i = 0; i < ZoomConvergence.maxIneffectiveCommands; i++) {
      convergence.markCommand(now);
      now = now.add(ZoomConvergence.staleGuard);
      convergence.observe(0.40, now);
      convergence.ready(now);
    }
    expect(convergence.converged, isTrue);
  });
}
