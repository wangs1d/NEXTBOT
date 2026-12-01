import "dart:convert";
import "dart:io";
import "dart:math";
import "package:flutter/foundation.dart" show compute;
import "history_cipher.dart";

/// Encrypted checkpoint + incremental message journal. All calls are serialized by the owner.
class HistoryFilePersistence {
  HistoryFilePersistence(this.file, {HistoryCipher? cipher})
      : cipher = cipher ?? HistoryCipher();
  final File file;
  final HistoryCipher cipher;
  String _generation = "legacy";
  int journalBatches = 0;
  int snapshotWrites = 0;
  int journalWrites = 0;
  bool _truncatedTail = false;
  File get journal => File("${file.path}.journal");

  Future<Map<String, dynamic>> load() async {
    if (!await file.exists() &&
        await journal.exists() &&
        await journal.length() > 0) {
      throw StateError(
          "History checkpoint missing; preserve journal for recovery");
    }
    Map<String, dynamic> decoded = <String, dynamic>{};
    if (await file.exists()) {
      final String raw = await file.readAsString();
      if (raw.trim().isNotEmpty) {
        final Map<String, dynamic> outer =
            jsonDecode(raw) as Map<String, dynamic>;
        decoded = outer.containsKey("format")
            ? jsonDecode(await cipher.open(outer)) as Map<String, dynamic>
            : outer;
      }
    }
    _generation = decoded["generation"] as String? ?? "legacy";
    if (await journal.exists()) {
      final String raw = await journal.readAsString();
      final List<String> lines = raw.split("\n");
      // An incomplete final append is not committed. Never ignore authenticated failures.
      _truncatedTail = lines.last.isNotEmpty;
      for (final String line in lines.take(lines.length - 1)) {
        if (line.isEmpty) continue;
        final Map<String, dynamic> entry = jsonDecode(
                await cipher.open(jsonDecode(line) as Map<String, dynamic>))
            as Map<String, dynamic>;
        if (entry["generation"] != _generation) continue;
        final Map<String, dynamic> messages = decoded.putIfAbsent(
            "messages", () => <String, dynamic>{}) as Map<String, dynamic>;
        for (final dynamic rawMessage in entry["messages"] as List<dynamic>) {
          final Map<String, dynamic> message =
              rawMessage as Map<String, dynamic>;
          final List<dynamic> list = messages.putIfAbsent(
                  message["sessionId"] as String, () => <dynamic>[])
              as List<dynamic>;
          final int index = list.indexWhere(
              (dynamic m) => (m as Map)["messageId"] == message["messageId"]);
          if (index < 0) {
            list.add(message);
          } else {
            list[index] = message;
          }
        }
        journalBatches++;
      }
    }
    return decoded;
  }

  bool get needsCheckpoint =>
      _generation == "legacy" || _truncatedTail || journalBatches >= 100;

  Future<void> appendMessages(List<Map<String, dynamic>> messages) async {
    final String sealed = await cipher.seal(jsonEncode(
        <String, dynamic>{"generation": _generation, "messages": messages}));
    await journal.writeAsString("$sealed\n",
        mode: FileMode.append, flush: true);
    journalBatches++;
    journalWrites++;
  }

  Future<void> checkpoint(Map<String, dynamic> state) async {
    final Random random = Random.secure();
    final String generation =
        base64UrlEncode(List<int>.generate(16, (_) => random.nextInt(256)));
    final String encoded = await compute(
        jsonEncode, <String, dynamic>{...state, "generation": generation});
    final File temporary = File("${file.path}.tmp");
    await temporary.writeAsString(await cipher.seal(encoded), flush: true);
    // Never fall back to truncating the only good copy if atomic replacement fails.
    await temporary.rename(file.path);
    _generation = generation;
    snapshotWrites++;
    // If interrupted before truncation, old-generation entries are ignored on next load.
    await journal.writeAsString("", flush: true);
    journalBatches = 0;
    _truncatedTail = false;
  }
}
