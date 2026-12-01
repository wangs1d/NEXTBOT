import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/chat_turn_telemetry.dart";

void main() {
  test("monotonic stages are deduplicated and receipt is not visibility", () {
    int now = 10;
    final events = <String>[];
    final timing = ChatTurnTelemetry(
        nowMs: () => now,
        sink: (id, stage, ms) {
          events.add("$id:$stage:$ms");
        });
    timing.begin("turn");
    now = 100;
    timing.begin("turn");
    timing.mark("turn", "received");
    timing.mark("turn", "received");
    expect(
        timing.latestDiagnostics, {"traceId": "turn", "chat_received_ms": 90});
    now = 950;
    timing.mark("turn", "visible");
    expect(events, ["turn:received:90", "turn:visible:940"]);
  });
  test("bounded turns expire and telemetry failure does not escape", () {
    int now = 0;
    final timing = ChatTurnTelemetry(
        nowMs: () => now, sink: (_, __, ___) => throw StateError("sink"));
    for (int i = 0; i < 100; i++) {
      timing.begin("$i");
    }
    timing.mark("0", "received");
    timing.mark("99", "done");
    expect(timing.latestDiagnostics["chat_done_ms"], 0);
    now = 31 * 60 * 1000;
    expect(timing.latestDiagnostics, isEmpty);
  });
}
