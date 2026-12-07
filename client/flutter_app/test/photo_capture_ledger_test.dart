import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/photo_capture_ledger.dart";

void main() {
  late Directory tempDir;
  late File ledgerFile;

  setUp(() {
    tempDir = Directory.systemTemp.createTempSync("capture_ledger_test");
    ledgerFile = File("${tempDir.path}${Platform.pathSeparator}ledger.json");
    resetCaptureLedgerCacheForTest();
    // 注入临时文件：load/record 走真实磁盘 JSON，但落点可控可清理。
    CaptureLedger.fileOverride = ledgerFile;
  });

  tearDown(() {
    resetCaptureLedgerCacheForTest();
    tempDir.deleteSync(recursive: true);
  });

  CaptureLedgerEntry entry(
    String fileName, {
    int score = 80,
    String sessionId = "s1",
    int takenAtMs = 1000,
    String composition = "三分构图",
  }) {
    return CaptureLedgerEntry(
      fileName: fileName,
      takenAtMs: takenAtMs,
      sessionId: sessionId,
      score: score,
      verdict: score >= 85 ? "稳、准，可以直接发" : "不错，下次再稳一点",
      compositionTitle: composition,
      saveTarget: "gallery",
    );
  }

  test("record + load 往返，文件名与分数保持原样", () async {
    await CaptureLedger.record(entry("NEXTBOT_a.jpg", score: 72, takenAtMs: 111));
    final List<CaptureLedgerEntry> loaded = await CaptureLedger.load();
    expect(loaded, hasLength(1));
    expect(loaded.first.fileName, "NEXTBOT_a.jpg");
    expect(loaded.first.score, 72);
    expect(loaded.first.sessionId, "s1");
  });

  test("lowScoreCandidates 只给 <60 的，新拍的在前", () async {
    await CaptureLedger.record(entry("ok.jpg", score: 82, takenAtMs: 100));
    await CaptureLedger.record(entry("bad_old.jpg", score: 40, takenAtMs: 200));
    await CaptureLedger.record(entry("bad_new.jpg", score: 55, takenAtMs: 300));
    final List<CaptureLedgerEntry> low = await CaptureLedger.lowScoreCandidates();
    expect(low.map((e) => e.fileName).toList(), <String>["bad_new.jpg", "bad_old.jpg"]);
  });

  test("burstGroups：同会话 ≥2 张成组，组内分数降序，组间新组在前", () async {
    // s1：三张连拍（乱序写入，组内应按分数排）
    await CaptureLedger.record(entry("b1.jpg", score: 70, sessionId: "s1", takenAtMs: 100));
    await CaptureLedger.record(entry("b3.jpg", score: 92, sessionId: "s1", takenAtMs: 300));
    await CaptureLedger.record(entry("b2.jpg", score: 80, sessionId: "s1", takenAtMs: 200));
    // s2：两张，拍摄时间晚于 s1 → 组间排前
    await CaptureLedger.record(entry("c1.jpg", score: 60, sessionId: "s2", takenAtMs: 500));
    await CaptureLedger.record(entry("c2.jpg", score: 65, sessionId: "s2", takenAtMs: 510));
    // 孤张不成组
    await CaptureLedger.record(entry("solo.jpg", score: 90, sessionId: "s3", takenAtMs: 600));

    final List<List<CaptureLedgerEntry>> groups = await CaptureLedger.burstGroups();
    expect(groups, hasLength(2));
    // 新会话在前
    expect(groups.first.map((e) => e.fileName).toList(), <String>["c2.jpg", "c1.jpg"]);
    // 组内按分数降序
    expect(groups.last.map((e) => e.fileName).toList(), <String>["b3.jpg", "b2.jpg", "b1.jpg"]);
    expect(groups.last.first.score, 92);
  });

  test("forget 只删对应文件名的条目", () async {
    await CaptureLedger.record(entry("keep.jpg", score: 70, takenAtMs: 100));
    await CaptureLedger.record(entry("gone.jpg", score: 40, takenAtMs: 200));
    await CaptureLedger.forget(<String>["gone.jpg"]);
    final List<CaptureLedgerEntry> loaded = await CaptureLedger.load();
    expect(loaded.map((e) => e.fileName).toList(), <String>["keep.jpg"]);
  });

  test("磁盘持久化：重置内存缓存后仍能从文件读回", () async {
    await CaptureLedger.record(entry("persist.jpg", score: 66, takenAtMs: 900));
    resetCaptureLedgerCacheForTest();
    CaptureLedger.fileOverride = ledgerFile;
    final List<CaptureLedgerEntry> loaded = await CaptureLedger.load();
    expect(loaded, hasLength(1));
    expect(loaded.first.fileName, "persist.jpg");
    expect(loaded.first.compositionTitle, "三分构图");
  });

  test("上限裁剪：超过 3000 条丢最旧", () async {
    for (int i = 0; i < 3005; i++) {
      await CaptureLedger.record(entry("f$i.jpg", score: 80, takenAtMs: i));
    }
    final List<CaptureLedgerEntry> loaded = await CaptureLedger.load();
    expect(loaded.length, 3000);
    expect(loaded.first.fileName, "f5.jpg");
    expect(loaded.last.fileName, "f3004.jpg");
  });
}
