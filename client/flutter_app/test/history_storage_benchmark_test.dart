import "dart:convert";
import "dart:io";
import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/db/isar_local_history_store.dart";
import "package:nextbot/core/models/chat_models.dart";
import "helpers/temp_path_provider.dart";

// Reproduces HEAD 3fc2e590's full JSON / tmp + flush + rename write algorithm.
// This measures IO amplification on synthetic text records, not phone p95 latency.
void main() {
  test("compare 50-save burst with 1000 existing 512-byte text messages",
      () async {
    final paths = TempPathProviderPlatform();
    PathProviderPlatform.instance = paths;
    final root = paths.directory.path;
    try {
      final text = List<String>.filled(512, "x").join();
      final key = sha256.convert(utf8.encode("test-pin")).bytes;
      final source = utf8.encode(text);
      final masked = base64Encode(List<int>.generate(
          source.length, (i) => source[i] ^ key[i % key.length]));
      Map<String, dynamic> message(int id) => <String, dynamic>{
            "messageId": "$id",
            "sessionId": "main",
            "role": "user",
            "text": masked,
            "timestamp":
                DateTime(2026).add(Duration(seconds: id)).toIso8601String(),
            "attachmentImageCount": 0,
          };
      final messages = List<Map<String, dynamic>>.generate(1000, message);
      final state = <String, dynamic>{
        "sessions": [],
        "messages": {"main": messages},
        "preferences": {},
        "scheduleEvents": []
      };
      final file = File("$root/nextbot_store.json");
      await file.writeAsString(jsonEncode(state), flush: true);
      final store = IsarLocalHistoryStore(userPin: "test-pin");
      await store
          .init(); // Exclude one-time legacy migration and key provisioning.
      final initial = store.persistenceStats;
      final journal = File("${file.path}.journal");
      final journalBefore = await journal.length();
      for (int id = 1000; id < 1050; id++) {
        messages.add(message(id));
      }
      final oldFile = File("$root/baseline.json");
      int oldBytes = 0;
      final oldTimer = Stopwatch()..start();
      for (int i = 0; i < 50; i++) {
        // Old serialized chain snapshots after the synchronous burst has mutated memory.
        final encoded = jsonEncode(state);
        oldBytes += utf8.encode(encoded).length;
        final tmp = File("${oldFile.path}.tmp");
        await tmp.writeAsString(encoded, flush: true);
        await tmp.rename(oldFile.path);
      }
      oldTimer.stop();
      final newTimer = Stopwatch()..start();
      await Future.wait(List<Future<void>>.generate(
          50,
          (i) => store.saveMessage(ChatMessage(
                messageId: "${1000 + i}",
                sessionId: "main",
                role: "user",
                text: text,
                timestamp: DateTime(2026).add(Duration(seconds: 1000 + i)),
              ))));
      newTimer.stop();
      final newBytes = await journal.length() - journalBefore;
      final newWrites = store.persistenceStats.journals - initial.journals;
      expect(newWrites, 1);
      expect(store.persistenceStats.snapshots, initial.snapshots);
      expect(newBytes, lessThan(oldBytes ~/ 10));
      expect(
          await IsarLocalHistoryStore(userPin: "test-pin").listMessages("main"),
          hasLength(1050));
      // ignore: avoid_print
      print("ENGINEERING_STORAGE ${jsonEncode({
            "fixture": {"existing": 1000, "burst": 50, "textBytes": 512},
            "before": {
              "snapshotWrites": 50,
              "payloadBytesWritten": oldBytes,
              "elapsedMs": oldTimer.elapsedMilliseconds
            },
            "after": {
              "snapshotWrites": 0,
              "journalWrites": newWrites,
              "payloadBytesWritten": newBytes,
              "elapsedMs": newTimer.elapsedMilliseconds
            }
          })}");
    } finally {
      await paths.directory.delete(recursive: true);
    }
  });
}
