class StabilityTracker {
  StabilityTracker({
    this.requiredStable = const Duration(milliseconds: 700),
    this.grace = const Duration(milliseconds: 260),
  });

  Duration requiredStable;

  /// How long a brief loss of alignment is forgiven. The detector jitters by a
  /// frame or two while the hand is still; resetting the hold on every one of
  /// those frames is exactly why the shutter used to never fire.
  Duration grace;

  DateTime? _stableSince;
  DateTime? _missSince;

  bool update({required bool aligned, required DateTime now}) {
    if (!aligned) {
      if (_stableSince == null) return false;
      final DateTime missedAt = _missSince ??= now;
      if (now.difference(missedAt) > grace) {
        reset();
        return false;
      }
      // Inside the grace window the hold keeps running: the subject is still
      // where the user put it, only this frame is noisy.
      return now.difference(_stableSince!) >= requiredStable;
    }
    if (_missSince != null && now.difference(_missSince!) > grace) {
      // The gap itself outlived the grace window, so the old hold is dead even
      // though this frame is aligned again.
      reset();
    }
    _missSince = null;
    _stableSince ??= now;
    return now.difference(_stableSince!) >= requiredStable;
  }

  double progressAt(DateTime now) {
    if (_stableSince == null) return 0;
    return (now.difference(_stableSince!).inMicroseconds /
            requiredStable.inMicroseconds)
        .clamp(0.0, 1.0);
  }

  void reset() {
    _stableSince = null;
    _missSince = null;
  }
}
