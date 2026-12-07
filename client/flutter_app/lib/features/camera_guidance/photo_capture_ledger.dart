import "dart:convert";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:path_provider/path_provider.dart";

/// 拍照台账：每一次引导拍照落库的元数据（分数、连拍会话、构图）。
///
/// 相册侧的「废片清理」「连拍聚组」都从这里取数——分数在按下快门那一刻
/// 已经算好（PhotoScorer），这里只是把它和落库文件名钉在一起持久化，
/// 相册打开时零计算成本。台账只增不改，删除照片时同步遗忘。
///
/// 文件位置：应用文档目录下 `photo_capture_ledger.json`，上限 3000 条，
/// 超出裁掉最旧的（拍照元数据，不是照片本身，丢了也不伤资产）。
class CaptureLedgerEntry {
  const CaptureLedgerEntry({
    required this.fileName,
    required this.takenAtMs,
    required this.sessionId,
    required this.score,
    required this.verdict,
    this.compositionTitle,
    this.sceneType,
    this.preset,
    this.saveTarget = "gallery",
  });

  factory CaptureLedgerEntry.fromJson(Map<String, dynamic> json) {
    return CaptureLedgerEntry(
      fileName: (json["fileName"] as String?) ?? "",
      takenAtMs: (json["takenAtMs"] as num?)?.toInt() ?? 0,
      sessionId: (json["sessionId"] as String?) ?? "",
      score: (json["score"] as num?)?.toInt() ?? 0,
      verdict: (json["verdict"] as String?) ?? "",
      compositionTitle: json["compositionTitle"] as String?,
      sceneType: json["sceneType"] as String?,
      preset: json["preset"] as String?,
      saveTarget: (json["saveTarget"] as String?) ?? "gallery",
    );
  }

  /// 落库时的文件名（NEXTBOT_*.jpg）。与手机相册 AssetEntity.title 对账。
  final String fileName;
  final int takenAtMs;

  /// 同一次引导拍摄（连拍/防闭眼多帧/多步计划）共享一个会话 id。
  final String sessionId;
  final int score;
  final String verdict;
  final String? compositionTitle;
  final String? sceneType;
  final String? preset;

  /// gallery=系统相册 / appFolder=应用目录兜底。
  final String saveTarget;

  DateTime get takenAt =>
      DateTime.fromMillisecondsSinceEpoch(takenAtMs);

  bool get isLowScore => score < 60;

  Map<String, dynamic> toJson() => <String, dynamic>{
        "fileName": fileName,
        "takenAtMs": takenAtMs,
        "sessionId": sessionId,
        "score": score,
        "verdict": verdict,
        if (compositionTitle != null) "compositionTitle": compositionTitle,
        if (sceneType != null) "sceneType": sceneType,
        if (preset != null) "preset": preset,
        "saveTarget": saveTarget,
      };
}

abstract final class CaptureLedger {
  static const int _maxEntries = 3000;
  static const String _fileName = "photo_capture_ledger.json";

  static List<CaptureLedgerEntry>? _cache;
  static Future<File?>? _fileFuture;

  /// 记一条（拍照保存成功后调用）。失败静默——台账缺失只影响整理功能，
  /// 永不影响拍照主链路。
  static Future<void> record(CaptureLedgerEntry entry) async {
    try {
      final List<CaptureLedgerEntry> entries = List<CaptureLedgerEntry>.of(
          await load());
      entries.add(entry);
      if (entries.length > _maxEntries) {
        entries.removeRange(0, entries.length - _maxEntries);
      }
      _cache = entries;
      await _write(entries);
    } catch (_) {
      // 台账写失败不影响拍照。
    }
  }

  /// 全量读取（内存缓存优先）。
  static Future<List<CaptureLedgerEntry>> load() async {
    final List<CaptureLedgerEntry>? cached = _cache;
    if (cached != null) return List<CaptureLedgerEntry>.unmodifiable(cached);
    try {
      final File? file = await _ledgerFile();
      if (file == null || !await file.exists()) {
        _cache = <CaptureLedgerEntry>[];
        return const <CaptureLedgerEntry>[];
      }
      final dynamic decoded =
          jsonDecode(await file.readAsString());
      final List<dynamic> list = decoded is List<dynamic> ? decoded : <dynamic>[];
      final List<CaptureLedgerEntry> entries = list
          .whereType<Map<String, dynamic>>()
          .map(CaptureLedgerEntry.fromJson)
          .toList(growable: true);
      _cache = entries;
      return List<CaptureLedgerEntry>.unmodifiable(entries);
    } catch (_) {
      _cache = <CaptureLedgerEntry>[];
      return const <CaptureLedgerEntry>[];
    }
  }

  /// 照片已删除：把对应条目从台账里遗忘（按文件名对账）。
  static Future<void> forget(List<String> fileNames) async {
    if (fileNames.isEmpty) return;
    final Set<String> gone = fileNames.toSet();
    final List<CaptureLedgerEntry> entries = await load();
    final List<CaptureLedgerEntry> kept = entries
        .where((CaptureLedgerEntry e) => !gone.contains(e.fileName))
        .toList(growable: true);
    if (kept.length == entries.length) return;
    _cache = kept;
    await _write(kept);
  }

  /// 废片清理候选：低分（<60）条目，新拍的在前。
  static Future<List<CaptureLedgerEntry>> lowScoreCandidates() async {
    final List<CaptureLedgerEntry> entries = await load();
    return entries.where((CaptureLedgerEntry e) => e.isLowScore).toList()
          ..sort((CaptureLedgerEntry a, CaptureLedgerEntry b) =>
              b.takenAtMs.compareTo(a.takenAtMs));
  }

  /// 连拍聚组：同会话 ≥2 张的组，组内按分数降序（选片视角），
  /// 组间按最新拍摄时间排序。主相册保持时间序，聚组只在这里出现。
  static Future<List<List<CaptureLedgerEntry>>> burstGroups() async {
    final List<CaptureLedgerEntry> entries = await load();
    final Map<String, List<CaptureLedgerEntry>> bySession =
        <String, List<CaptureLedgerEntry>>{};
    for (final CaptureLedgerEntry e in entries) {
      if (e.sessionId.isEmpty) continue;
      bySession.putIfAbsent(e.sessionId, () => <CaptureLedgerEntry>[]).add(e);
    }
    final List<List<CaptureLedgerEntry>> groups = bySession.values
        .where((List<CaptureLedgerEntry> g) => g.length >= 2)
        .map((List<CaptureLedgerEntry> g) {
          final List<CaptureLedgerEntry> sorted =
              List<CaptureLedgerEntry>.of(g)
                ..sort((CaptureLedgerEntry a, CaptureLedgerEntry b) {
                  final int byScore = b.score.compareTo(a.score);
                  return byScore != 0 ? byScore : a.takenAtMs.compareTo(b.takenAtMs);
                });
          return sorted;
        })
        .toList(growable: false);
    groups.sort((List<CaptureLedgerEntry> a, List<CaptureLedgerEntry> b) => b
        .first.takenAtMs
        .compareTo(a.first.takenAtMs));
    return groups;
  }

  /// 测试注入：指向临时 json 文件，null 恢复默认位置。
  @visibleForTesting
  static File? fileOverride;

  static Future<File?> _ledgerFile() async {
    final File? overridden = fileOverride;
    if (overridden != null) return overridden;
    final Future<File?>? pending = _fileFuture;
    if (pending != null) return pending;
    final Future<File?> future = () async {
      try {
        final Directory root = await getApplicationDocumentsDirectory();
        return File(
            "${root.path}${Platform.pathSeparator}$_fileName");
      } catch (_) {
        return null;
      }
    }();
    _fileFuture = future;
    return future;
  }

  static Future<void> _write(List<CaptureLedgerEntry> entries) async {
    final File? file = await _ledgerFile();
    if (file == null) return;
    final String body = jsonEncode(
        <Map<String, dynamic>>[for (final CaptureLedgerEntry e in entries) e.toJson()]);
    await file.writeAsString(body, flush: true);
  }
}

/// 仅测试使用：清空进程内缓存（磁盘文件不动）。
@visibleForTesting
void resetCaptureLedgerCacheForTest() {
  CaptureLedger._cache = null;
  CaptureLedger._fileFuture = null;
  CaptureLedger.fileOverride = null;
}
