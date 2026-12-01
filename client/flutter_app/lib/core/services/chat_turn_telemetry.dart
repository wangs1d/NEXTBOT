import "dart:collection";

import "client_telemetry.dart";

typedef TurnTimingSink = void Function(String traceId, String stage, int ms);

/// Monotonic client timings, bounded to 64 recent turns. Never stores message text.
/// received != visible: bubble pacing and frame scheduling are intentionally separate.
class ChatTurnTelemetry {
  ChatTurnTelemetry({int Function()? nowMs, TurnTimingSink? sink})
      : _nowMs = nowMs ?? (() => _clock.elapsedMilliseconds),
        _sink = sink;

  static final Stopwatch _clock = Stopwatch()..start();
  static final ChatTurnTelemetry instance = ChatTurnTelemetry(
    sink: (id, stage, ms) => ClientEventTelemetry.track("chat_turn_timing",
        deliveryId: id, props: <String, Object>{"stage": stage, "ms": ms}),
  );
  final int Function() _nowMs;
  final TurnTimingSink? _sink;
  final LinkedHashMap<String, _TurnTiming> _turns = LinkedHashMap();
  String? _latest;

  void begin(String id) {
    if (id.isEmpty || id.length > 96 || _turns.containsKey(id)) return;
    _turns[id] = _TurnTiming(_nowMs());
    _latest = id;
    while (_turns.length > 64) {
      _turns.remove(_turns.keys.first);
    }
  }

  void mark(String? id, String stage) {
    if (!const <String>{"received", "visible", "done"}.contains(stage)) return;
    final _TurnTiming? turn = _turns[id];
    if (turn == null || turn.ms.containsKey(stage)) return;
    final int elapsed = _nowMs() - turn.start;
    if (elapsed < 0 || elapsed > 30 * 60 * 1000) return;
    turn.ms[stage] = elapsed;
    try {
      _sink?.call(id!, stage, elapsed);
    } catch (_) {/* diagnostics cannot break chat */}
  }

  bool isPending(String id, String stage) {
    final turn = _turns[id];
    return turn != null &&
        !turn.ms.containsKey(stage) &&
        _nowMs() - turn.start <= 30 * 60 * 1000;
  }

  Map<String, Object> get latestDiagnostics {
    final _TurnTiming? turn = _turns[_latest];
    if (turn == null || _nowMs() - turn.start > 30 * 60 * 1000) {
      return <String, Object>{};
    }
    return <String, Object>{
      "traceId": _latest!,
      for (final entry in turn.ms.entries) "chat_${entry.key}_ms": entry.value
    };
  }
}

class _TurnTiming {
  _TurnTiming(this.start);
  final int start;
  final Map<String, int> ms = <String, int>{};
}
