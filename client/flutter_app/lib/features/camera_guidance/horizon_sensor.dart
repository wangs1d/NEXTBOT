import "dart:async";
import "dart:math" as math;

import "package:sensors_plus/sensors_plus.dart";
import "package:flutter/foundation.dart";

/// Device roll from the accelerometer, which is the only framing signal that
/// works without a model and without a subject.
///
/// Sign convention: 0 is level. Positive means the phone is rotated clockwise
/// as seen from the front, so a level horizon appears tilted counter-clockwise
/// on screen. Callers that draw on screen should negate it.
class HorizonSensor {
  HorizonSensor({this.smoothing = 0.25});

  /// Weight of each new sample. Low enough to ignore hand shake, high enough
  /// that a deliberate tilt shows up immediately.
  final double smoothing;

  final StreamController<double> _out = StreamController<double>.broadcast();
  StreamSubscription<AccelerometerEvent>? _subscription;
  StreamSubscription<GyroscopeEvent>? _gyroSubscription;
  final StreamController<double> _motion = StreamController<double>.broadcast();
  double? _value;
  bool _failed = false;
  double _orientation = 0;

  void setOrientation(double radians) {
    if (_orientation == radians) return;
    _orientation = radians;
    _value = null;
  }

  Stream<double> get rollRadians => _out.stream;
  Stream<double> get motion => _motion.stream;

  /// Latest smoothed roll, or null before the first sample.
  double? get roll => _value;

  /// False on platforms without an accelerometer (desktop builds) and after a
  /// platform error. Callers keep working, they just lose the level guide.
  bool get isAvailable => !_failed && _value != null;

  void start() {
    if (_subscription != null || _failed) return;
    if (!kIsWeb &&
        defaultTargetPlatform != TargetPlatform.android &&
        defaultTargetPlatform != TargetPlatform.iOS) {
      _failed = true;
      return;
    }
    try {
      _subscription = accelerometerEventStream(
        samplingPeriod: SensorInterval.uiInterval,
      ).listen(_onEvent, onError: (Object _) => _failed = true);
      _gyroSubscription = gyroscopeEventStream(
        samplingPeriod: SensorInterval.uiInterval,
      ).listen((GyroscopeEvent e) {
        final double speed = math.sqrt(e.x * e.x + e.y * e.y + e.z * e.z);
        if (!_motion.isClosed && speed.isFinite) {
          _motion.add((speed / 1.5).clamp(0.0, 1.0));
        }
      }, onError: (Object _) {});
    } catch (_) {
      _failed = true;
    }
  }

  void _onEvent(AccelerometerEvent event) {
    // Accelerometers report proper acceleration: an upright phone has +y.
    // Near-flat phones have no observable roll; do not invent a horizon.
    final double? raw =
        rollFromAcceleration(event.x, event.y, orientation: _orientation);
    if (raw == null) {
      _value = null;
      if (!_out.isClosed) _out.add(0);
      return;
    }
    final double? previous = _value;
    final double next = previous == null
        ? raw
        : previous +
            math.atan2(math.sin(raw - previous), math.cos(raw - previous)) *
                smoothing;
    _value = next;
    if (!_out.isClosed) _out.add(next);
  }

  static double? rollFromAcceleration(double x, double y,
      {double orientation = 0}) {
    if (!x.isFinite || !y.isFinite || math.sqrt(x * x + y * y) < 2) return null;
    final double angle = math.atan2(x, y) - orientation;
    return math.atan2(math.sin(angle), math.cos(angle));
  }

  void stop() {
    _subscription?.cancel();
    _subscription = null;
    _gyroSubscription?.cancel();
    _gyroSubscription = null;
  }

  void dispose() {
    stop();
    _out.close();
    _motion.close();
  }
}
