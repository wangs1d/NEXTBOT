import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/stability_tracker.dart";

void main() {
  test("becomes stable only after the required continuous duration", () {
    final StabilityTracker tracker = StabilityTracker(
      requiredStable: const Duration(milliseconds: 700),
    );
    final DateTime start = DateTime(2026, 12, 3, 12);

    expect(tracker.update(aligned: true, now: start), isFalse);
    expect(
      tracker.update(
        aligned: true,
        now: start.add(const Duration(milliseconds: 699)),
      ),
      isFalse,
    );
    expect(
      tracker.update(
        aligned: true,
        now: start.add(const Duration(milliseconds: 700)),
      ),
      isTrue,
    );
  });

  test("a brief missed frame keeps the hold running", () {
    final StabilityTracker tracker = StabilityTracker(
      requiredStable: const Duration(milliseconds: 700),
      grace: const Duration(milliseconds: 260),
    );
    final DateTime start = DateTime(2026, 12, 3, 12);

    expect(tracker.update(aligned: true, now: start), isFalse);
    // The detector blinks once: the hand did not move, so the hold survives.
    expect(
      tracker.update(
        aligned: false,
        now: start.add(const Duration(milliseconds: 400)),
      ),
      isFalse,
    );
    expect(
      tracker.update(
        aligned: true,
        now: start.add(const Duration(milliseconds: 600)),
      ),
      isFalse,
    );
    // The original start is still the anchor, not the re-acquisition frame.
    expect(
      tracker.update(
        aligned: true,
        now: start.add(const Duration(milliseconds: 700)),
      ),
      isTrue,
    );
  });

  test("resets when the subject moves out of alignment", () {
    final StabilityTracker tracker = StabilityTracker(
      requiredStable: const Duration(milliseconds: 500),
    );
    final DateTime start = DateTime(2026, 12, 3, 12);

    tracker.update(aligned: true, now: start);
    tracker.update(
      aligned: true,
      now: start.add(const Duration(milliseconds: 400)),
    );
    expect(
      tracker.update(
        aligned: false,
        now: start.add(const Duration(milliseconds: 401)),
      ),
      isFalse,
    );
    expect(
      tracker.update(
        aligned: true,
        now: start.add(const Duration(milliseconds: 901)),
      ),
      isFalse,
    );
  });
}
