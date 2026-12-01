import "dart:convert";
import "dart:io";
import "package:flutter_secure_storage/flutter_secure_storage.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/db/coalescing_writer.dart";
import "package:nextbot/core/db/isar_local_history_store.dart";
import "package:nextbot/core/models/chat_models.dart";
import "helpers/temp_path_provider.dart";

void main() {
  late TempPathProviderPlatform paths;
  setUp(() {
    paths = TempPathProviderPlatform();
    PathProviderPlatform.instance = paths;
  });
  tearDown(() async {
    await paths.directory.delete(recursive: true);
  });
  ChatMessage message(int id, [String text = "private message"]) => ChatMessage(
        messageId: "$id",
        sessionId: "main",
        role: "user",
        text: text,
        timestamp: DateTime(2026, 1, 1).add(Duration(seconds: id)),
      );

  test(
      "50 concurrent saves coalesce into one incremental journal write and survive restart",
      () async {
    final store = IsarLocalHistoryStore(userPin: "test-pin");
    await store.init();
    final before = store.persistenceStats;
    await Future.wait(
        List<Future<void>>.generate(50, (i) => store.saveMessage(message(i))));
    expect(store.persistenceStats.snapshots - before.snapshots, 0);
    expect(store.persistenceStats.journals - before.journals, 1);
    final restarted = IsarLocalHistoryStore(userPin: "test-pin");
    expect(await restarted.listMessages("main"), hasLength(50));
    await restarted.saveMessage(message(0, "updated"));
    expect(
        (await IsarLocalHistoryStore(userPin: "test-pin").listMessages("main"))
            .first
            .text,
        "updated");
  });

  test(
      "legacy JSON migrates and stale journal cannot resurrect deleted messages",
      () async {
    final file = File("${paths.directory.path}/nextbot_store.json");
    await file.writeAsString(jsonEncode({
      "sessions": [],
      "messages": {},
      "preferences": {"legacy": true},
      "scheduleEvents": []
    }));
    final store = IsarLocalHistoryStore(userPin: "test-pin");
    await store.init();
    expect(await store.getPreference("legacy"), true);
    expect(await file.readAsString(), isNot(contains('"preferences"')));
    await store.saveMessage(message(1));
    final oldJournal = await File("${file.path}.journal").readAsString();
    await store.deleteMessagesForSession("main");
    await File("${file.path}.journal").writeAsString(oldJournal);
    expect(
        await IsarLocalHistoryStore(userPin: "test-pin").listMessages("main"),
        isEmpty);
  });

  test("authentication failure preserves original data and blocks writes",
      () async {
    final store = IsarLocalHistoryStore(userPin: "test-pin");
    await store.init();
    await store.saveMessage(message(1));
    await store.savePreference("force-checkpoint", true);
    final file = File("${paths.directory.path}/nextbot_store.json");
    final envelope =
        jsonDecode(await file.readAsString()) as Map<String, dynamic>;
    final bytes = base64Decode(envelope["ciphertext"] as String);
    bytes[0] ^= 1;
    envelope["ciphertext"] = base64Encode(bytes);
    final tampered = jsonEncode(envelope);
    await file.writeAsString(tampered);
    final restarted = IsarLocalHistoryStore(userPin: "test-pin");
    await restarted.init();
    await expectLater(restarted.saveMessage(message(2)), throwsStateError);
    expect(await file.readAsString(), tampered);
  });

  test(
      "truncated journal tail recovers committed entries before another append",
      () async {
    final store = IsarLocalHistoryStore(userPin: "test-pin");
    await store.init();
    await store.saveMessage(message(1));
    final file = File("${paths.directory.path}/nextbot_store.json");
    await File("${file.path}.journal")
        .writeAsString("incomplete", mode: FileMode.append);
    final restarted = IsarLocalHistoryStore(userPin: "test-pin");
    expect(await restarted.listMessages("main"), hasLength(1));
    await restarted.saveMessage(message(2));
    expect(
        await IsarLocalHistoryStore(userPin: "test-pin").listMessages("main"),
        hasLength(2));
  });

  test("loss of an established OS key never silently provisions a replacement",
      () async {
    final store = IsarLocalHistoryStore(userPin: "test-pin");
    await store.init();
    await store.saveMessage(message(1));
    final file = File("${paths.directory.path}/nextbot_store.json");
    final original = await file.readAsString();
    final journal = File("${file.path}.journal");
    final originalJournal = await journal.readAsString();
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
    await expectLater(store.saveMessage(message(2)), throwsStateError);
    expect(await file.readAsString(), original);
    expect(await journal.readAsString(), originalJournal);
  });

  test("coalescer propagates failure but subsequent writes still run",
      () async {
    int writes = 0;
    final writer = CoalescingWriter(() async {
      if (++writes == 1) throw StateError("disk full");
    });
    await expectLater(writer.request(), throwsStateError);
    await writer.request();
    expect(writes, 2);
  });
}
