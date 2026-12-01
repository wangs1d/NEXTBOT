import "dart:convert";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/services/account_session_store.dart";
import "package:nextbot/core/services/chat_turn_telemetry.dart";
import "package:nextbot/core/services/feedback_api.dart";
import "helpers/temp_path_provider.dart";

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
      "feedback carries recent trace and durations without changing submit contract",
      () async {
    final paths = TempPathProviderPlatform();
    PathProviderPlatform.instance = paths;
    final client = MockClient((request) async {
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      expect(request.url.queryParameters["userId"], "trace-test@example.com");
      final diagnostics = body["diagnostics"] as Map;
      expect(diagnostics["traceId"], "feedback-turn-123");
      expect(diagnostics["chat_received_ms"], isA<int>());
      expect(diagnostics["surface"], "help");
      expect(diagnostics.containsKey("query"), false);
      return http.Response(
          jsonEncode({
            "ok": true,
            "feedback": {
              "id": "fixture",
              "type": "bug",
              "title": "slow",
              "description": "fixture",
              "status": "open",
            }
          }),
          200);
    });
    try {
      await AccountSessionStore.instance.save("trace-test@example.com");
      ChatTurnTelemetry.instance.begin("feedback-turn-123");
      ChatTurnTelemetry.instance.mark("feedback-turn-123", "received");
      final result =
          await FeedbackApi(baseUrl: "http://fixture.invalid", client: client)
              .submit(
        type: "bug",
        title: "slow",
        description: "fixture",
        diagnostics: {"surface": "help"},
      );
      expect(result.ok, true, reason: result.error);
    } finally {
      client.close();
      await AccountSessionStore.instance.clear();
      await paths.directory.delete(recursive: true);
    }
  });
}
