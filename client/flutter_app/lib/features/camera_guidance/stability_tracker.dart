class StabilityTracker {
  StabilityTracker({this.requiredStable = const Duration(milliseconds: 700)});

  final Duration requiredStable;
  DateTime? _stableSince;

  bool update({required bool aligned, required DateTime now}) {
    if (!aligned) {
      reset();
      return false;
    }
    _stableSince ??= now;
    return now.difference(_stableSince!) >= requiredStable;
  }

  Duration get elapsed {
    if (_stableSince == null) return Duration.zero;
    return DateTime.now().difference(_stableSince!);
  }

  double progressAt(DateTime now) {
    if (_stableSince == null) return 0;
    return (now.difference(_stableSince!).inMicroseconds /
            requiredStable.inMicroseconds)
        .clamp(0.0, 1.0);
  }

  void reset() => _stableSince = null;
}
