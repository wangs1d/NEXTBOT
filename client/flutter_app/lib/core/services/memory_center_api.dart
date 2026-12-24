import "dart:async";
import "dart:convert";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "nb_http.dart";

/// 记忆中心读模型（GET /api/memory-center）的一个条目。
class MemoryCenterItem {
  const MemoryCenterItem({
    required this.id,
    this.claimId = "",
    this.type = "line",
    required this.text,
    this.field = "",
    this.topic = "",
    this.section = "",
    this.sectionTitle = "",
    this.sourceType = "user_text",
    this.sourceLabel = "",
    this.evidenceCount = 0,
    this.confidence,
    this.serverConfidenceLabel = "",
    this.pinned = false,
    this.suppressed = false,
    this.sensitivity = "normal",
    this.firstSeenAt,
    this.lastConfirmedAt,
    this.isNew = false,
    this.freshness = "",
    this.quotes = const <String>[],
    this.category = "",
    this.slot = "",
  });

  final String id;
  final String claimId;
  final String type; // fact | line
  final String text;
  final String field;
  final String topic;
  final String section;
  final String sectionTitle;
  final String sourceType; // user_text | user_edit | observation | import
  final String sourceLabel;
  final int evidenceCount;
  final double? confidence;

  /// 服务端下发的可解释人话置信度（第六阶段；为空时回退本地阈值换算，兼容旧服务端）。
  final String serverConfidenceLabel;
  final bool pinned;
  final bool suppressed;
  final String sensitivity; // normal | private | restricted
  final String? firstSeenAt;
  final String? lastConfirmedAt;
  final bool isNew;
  /// 服务端下发的生命周期分层：hot / warm / cold / archive / unknown。
  final String freshness;
  final List<String> quotes;

  /// 服务端权威分格（Agent 语义归类：居住与位置 / 兴趣与习惯 / 沟通偏好 / 备注与边界 / 其他）。
  final String category;

  /// 服务端权威落位：alias / sprout（最近新学到）/ profile（档案格）/ archived / suppressed。
  final String slot;

  bool get isSensitive =>
      sensitivity == "private" || sensitivity == "restricted";

  /// 置信度的人话表达（不直接暴露模型分数）。
  String get confidenceLabel {
    if (sourceType == "user_edit") return "你写的";
    if (serverConfidenceLabel.isNotEmpty) return serverConfidenceLabel;
    if (confidence == null) return "";
    if (confidence! >= 0.9) return "很确定";
    if (confidence! >= 0.72) return "比较确定";
    return "还不太确定";
  }

  static MemoryCenterItem fromJson(Map<String, dynamic> json) =>
      MemoryCenterItem(
        id: json["id"]?.toString() ?? "",
        claimId: json["claimId"]?.toString() ?? "",
        type: json["type"]?.toString() ?? "line",
        text: json["text"]?.toString() ?? "",
        field: json["field"]?.toString() ?? "",
        topic: json["topic"]?.toString() ?? "",
        section: json["section"]?.toString() ?? "",
        sectionTitle: json["sectionTitle"]?.toString() ?? "",
        sourceType: json["sourceType"]?.toString() ?? "user_text",
        sourceLabel: json["sourceLabel"]?.toString() ?? "",
        evidenceCount: (json["evidenceCount"] as num?)?.toInt() ?? 0,
        confidence: (json["confidence"] as num?)?.toDouble(),
        serverConfidenceLabel: json["confidenceLabel"]?.toString() ?? "",
        pinned: json["pinned"] == true,
        suppressed: json["suppressed"] == true,
        sensitivity: json["sensitivity"]?.toString() ?? "normal",
        firstSeenAt: json["firstSeenAt"]?.toString(),
        lastConfirmedAt: json["lastConfirmedAt"]?.toString(),
        isNew: json["isNew"] == true,
        freshness: json["freshness"]?.toString() ?? "",
        quotes: ((json["quotes"] as List<dynamic>?) ?? <dynamic>[])
            .map((dynamic e) => e.toString())
            .where((String e) => e.isNotEmpty)
            .toList(),
        category: json["category"]?.toString() ?? "",
        slot: json["slot"]?.toString() ?? "",
      );
}

/// 历史变更（旧理解 / 过去的事实）。
class MemoryCenterHistory {
  const MemoryCenterHistory({
    required this.id,
    required this.type,
    required this.label,
    required this.text,
    this.topic = "",
    this.successor,
    this.at,
  });

  final String id;
  final String type;
  final String label;
  final String text;
  final String topic;
  final String? successor;
  final String? at;

  static MemoryCenterHistory fromJson(Map<String, dynamic> json) =>
      MemoryCenterHistory(
        id: json["id"]?.toString() ?? "",
        type: json["type"]?.toString() ?? "understanding",
        label: json["label"]?.toString() ?? "",
        text: json["text"]?.toString() ?? "",
        topic: json["topic"]?.toString() ?? "",
        successor: json["successor"]?.toString(),
        at: json["at"]?.toString(),
      );
}

/// 人设：核心人格（只读）里的一个段落。
class MemoryCenterCoreSection {
  const MemoryCenterCoreSection({required this.section, required this.lines});

  final String section;
  final List<String> lines;
}

/// 长期记忆 / 事件 / 承诺。
class MemoryCenterMemory {
  const MemoryCenterMemory({
    required this.id,
    required this.text,
    this.sourceLabel = "",
    this.meta = "",
    this.sensitive = false,
    this.status = "",
  });

  final String id;
  final String text;
  final String sourceLabel;
  final String meta;
  final bool sensitive;
  final String status;

  static MemoryCenterMemory fromJson(Map<String, dynamic> json,
      {required String kind}) {
    final String time =
        (json["updatedAt"] ?? json["eventTime"] ?? json["at"] ?? "").toString();
    final String sourceLabel = kind == "longTerm"
        ? (json["sourceLabel"]?.toString() ?? "")
        : kind == "episodic"
            ? "对话事件"
            : "承诺跟进";
    final String status = kind == "commitment"
        ? switch (json["status"]?.toString()) {
            "fulfilled" => "已跟进",
            "cancelled" => "已取消",
            _ => "待跟进",
          }
        : "";
    return MemoryCenterMemory(
      id: json["id"]?.toString() ?? "",
      text: (json["text"] ?? json["content"] ?? "").toString(),
      sourceLabel: sourceLabel,
      meta: time,
      sensitive: json["sensitive"] == true ||
          json["sensitivity"] == "private" ||
          json["sensitivity"] == "restricted",
      status: status,
    );
  }
}

/// 记忆页「我记得的第一次」里程碑（服务端从对话轮次派生，无独立存储）。
class MemoryCenterMilestone {
  const MemoryCenterMilestone({
    required this.id,
    required this.label,
    required this.date,
    this.quote = "",
  });

  final String id;
  final String label;

  /// ISO 时间字符串（客户端格式化为 MM.DD）。
  final String date;

  /// 对方当时的原话片段（不带引号）。
  final String quote;

  static MemoryCenterMilestone fromJson(Map<String, dynamic> json) =>
      MemoryCenterMilestone(
        id: json["id"]?.toString() ?? "",
        label: json["label"]?.toString() ?? "",
        date: json["date"]?.toString() ?? "",
        quote: json["quote"]?.toString() ?? "",
      );
}

/// GET /api/memory-center 全量数据。
class MemoryCenterData {
  const MemoryCenterData({
    required this.revision,
    this.soulDoc = false,
    this.core = const <MemoryCenterCoreSection>[],
    this.settings = const <MapEntry<String, String>>[],
    this.confirmed = const <MemoryCenterItem>[],
    this.recent = const <MemoryCenterItem>[],
    this.history = const <MemoryCenterHistory>[],
    this.observations = const <MapEntry<String, String>>[],
    this.episodic = const <MemoryCenterMemory>[],
    this.commitments = const <MemoryCenterMemory>[],
    this.longTerm = const <MemoryCenterMemory>[],
    this.milestones = const <MemoryCenterMilestone>[],
  });

  final String revision;

  /// 是否白名单账号（服务端 `persona.soulDoc`）：只有这些账号看得到底层 SOUL 文档。

  final bool soulDoc;
  final List<MemoryCenterCoreSection> core;
  final List<MapEntry<String, String>> settings;
  final List<MemoryCenterItem> confirmed;
  final List<MemoryCenterItem> recent;
  final List<MemoryCenterHistory> history;
  final List<MapEntry<String, String>> observations;
  final List<MemoryCenterMemory> episodic;
  final List<MemoryCenterMemory> commitments;
  final List<MemoryCenterMemory> longTerm;

  /// 我记得的第一次（服务端读模型派生；旧服务端不返回时为空）。
  final List<MemoryCenterMilestone> milestones;

  static MemoryCenterData fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> persona =
        (json["persona"] as Map<String, dynamic>?) ?? <String, dynamic>{};
    final Map<String, dynamic> profile =
        (json["profile"] as Map<String, dynamic>?) ?? <String, dynamic>{};
    final Map<String, dynamic> memories =
        (json["memories"] as Map<String, dynamic>?) ?? <String, dynamic>{};

    // 核心人格按段落聚回（服务端每条带 section）。
    final Map<String, List<String>> coreMap = <String, List<String>>{};
    for (final dynamic raw
        in (persona["core"] as List<dynamic>?) ?? <dynamic>[]) {
      if (raw is! Map<String, dynamic>) continue;
      final String section = raw["section"]?.toString() ?? "本我";
      // 「样子」是只给系统提示词用的 few-shot 示例，不在人设页展示（服务端也已过滤，这里兜底旧缓存）。
      if (section == "样子") continue;
      final String text = raw["text"]?.toString() ?? "";
      if (text.isEmpty) continue;
      coreMap.putIfAbsent(section, () => <String>[]).add(text);
    }

    List<MapEntry<String, String>> settingsFrom(dynamic raw) =>
        ((raw as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map((Map<String, dynamic> e) => MapEntry<String, String>(
                  e["key"]?.toString() ?? "",
                  e["value"]?.toString() ?? "",
                ))
            .where((MapEntry<String, String> e) => e.key.isNotEmpty)
            .toList();

    return MemoryCenterData(
      revision: json["revision"]?.toString() ?? "",
      soulDoc: persona["soulDoc"] == true,
      core: coreMap.entries
          .map((MapEntry<String, List<String>> e) =>
              MemoryCenterCoreSection(section: e.key, lines: e.value))
          .toList(),
      settings: settingsFrom(persona["preferences"] ?? persona["disposition"]),
      confirmed: ((profile["confirmed"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map(MemoryCenterItem.fromJson)
          .toList(),
      recent: ((profile["recent"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map(MemoryCenterItem.fromJson)
          .toList(),
      history: ((profile["history"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map(MemoryCenterHistory.fromJson)
          .toList(),
      observations: ((profile["observations"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> e) => MapEntry<String, String>(
                e["text"]?.toString() ?? "",
                e["detail"]?.toString() ?? "",
              ))
          .where((MapEntry<String, String> e) => e.key.isNotEmpty)
          .toList(),
      episodic: ((memories["episodic"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> e) =>
              MemoryCenterMemory.fromJson(e, kind: "episodic"))
          .where((MemoryCenterMemory m) => m.text.isNotEmpty)
          .toList(),
      commitments: ((memories["commitments"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> e) =>
              MemoryCenterMemory.fromJson(e, kind: "commitment"))
          .where((MemoryCenterMemory m) => m.text.isNotEmpty)
          .toList(),
      longTerm: ((memories["longTerm"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> e) =>
              MemoryCenterMemory.fromJson(e, kind: "longTerm"))
          .where((MemoryCenterMemory m) => m.text.isNotEmpty)
          .toList(),
      milestones: ((memories["milestones"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>()
          .map(MemoryCenterMilestone.fromJson)
          .where((MemoryCenterMilestone m) =>
              m.label.isNotEmpty && m.date.isNotEmpty)
          .toList(),
    );
  }
}

/// 一次写操作的结果：成功时带回服务端最新 revision 与影响面说明。
class MemoryCenterActionResult {
  const MemoryCenterActionResult({
    required this.ok,
    this.revision = "",
    this.changed = false,
    this.affects = const <String>[],
    this.error = "",
  });

  final bool ok;
  final String revision;
  final bool changed;
  final List<String> affects;
  final String error;

  static MemoryCenterActionResult fromJson(Map<String, dynamic> json) {
    final dynamic affects = json["affects"];
    final List<String> labels = <String>[];
    if (affects is Map<String, dynamic>) {
      for (final String key in affects.keys) {
        final dynamic value = affects[key];
        if (value == false) continue;
        labels.add(switch (key) {
          "profile" => "画像与 Prompt 中的画像块",
          "prompt" => "下一轮对话的 Prompt",
          "recall" => "长期记忆召回索引",
          "facts" => "结构化事实库",
          "memories" => "长期记忆列表",
          "understanding" => "语境理解档案",
          "episodic" => "事件记忆",
          "commitments" => "承诺与跟进",
          "history" => "旧值进入历史可追溯",
          "projections" => "相关投影入口",
          _ => key,
        });
      }
    }
    return MemoryCenterActionResult(
      ok: json["ok"] == true,
      revision: json["revision"]?.toString() ?? "",
      changed: json["changed"] != false,
      affects: labels,
      error: json["error"]?.toString() ?? "",
    );
  }
}

/// 导入记忆预览出来的一条事实（POST /api/memory-center/memories/import 非确认态）。
class MemoryImportFact {
  const MemoryImportFact({required this.text, this.duplicate = false});

  final String text;

  /// 长期记忆里已经有同一句（确认写入时会跳过）。
  final bool duplicate;
}

/// 导入记忆预览结果。
class MemoryImportPreview {
  const MemoryImportPreview({
    required this.ok,
    this.facts = const <MemoryImportFact>[],
    this.skippedSensitive = 0,
    this.error = "",
  });

  final bool ok;
  final List<MemoryImportFact> facts;
  final int skippedSensitive;
  final String error;

  int get freshCount =>
      facts.where((MemoryImportFact f) => !f.duplicate).length;
}

/// 「记忆」文件（GET /api/memory-center/memory-doc）：只记「我和他之间」的一份 Markdown 文档。
class MemoryDocData {
  const MemoryDocData({
    required this.text,
    this.revision = 0,
    this.updatedAt = "",
    this.itemCount = 0,
    this.sourceCount = 0,
    this.profileHints = const <String>[],
  });

  final String text;
  final int revision;
  final String updatedAt;
  final int itemCount;

  /// 来源段数（整理时参考过的对话 / 规则数），为 0 时不展示。
  final int sourceCount;

  /// 服务端提示：像「关于他本人」的档案句（建议放画像，不拦保存）。
  final List<String> profileHints;

  bool get isEmpty => text.trim().isEmpty;

  static MemoryDocData fromJson(Map<String, dynamic> json) => MemoryDocData(
        text: json["text"]?.toString() ?? "",
        revision: (json["revision"] as num?)?.toInt() ?? 0,
        updatedAt: json["updatedAt"]?.toString() ?? "",
        itemCount: (json["itemCount"] as num?)?.toInt() ?? 0,
        sourceCount: (json["sourceCount"] as num?)?.toInt() ?? 0,
        profileHints: ((json["profileHints"] as List<dynamic>?) ?? <dynamic>[])
            .map((dynamic e) => e.toString())
            .where((String e) => e.isNotEmpty)
            .toList(),
      );
}

/// 记忆文件写操作（保存 / 导入 / 重置 / 忘掉）结果。
class MemoryDocSaveResult {
  const MemoryDocSaveResult({
    required this.ok,
    this.conflict = false,
    this.error = "",
    this.doc,
    this.added = 0,
    this.skippedProfile = 0,
    this.skippedDuplicate = 0,
    this.skippedSensitive = 0,
  });

  final bool ok;

  /// 保存时 baseRevision 落后：doc 带回服务端最新稿，界面可「重载」。
  final bool conflict;
  final String error;
  final MemoryDocData? doc;
  final int added;
  final int skippedProfile;
  final int skippedDuplicate;
  final int skippedSensitive;
}

/// 缓存是否过期：只有双方都有 revision 且不一致才算过期。
bool isMemoryCenterCacheStale(String? cachedRevision, String? serverRevision) {
  final String a = (cachedRevision ?? "").trim();
  final String b = (serverRevision ?? "").trim();
  if (a.isEmpty || b.isEmpty) return false;
  return a != b;
}

/// 手机端记忆中心 API（读写统一走 /api/memory-center 与 /api/memory/claims/:id/*）。
class MemoryCenterApi {
  MemoryCenterApi({String? baseUrl, http.Client? client})
      : _baseUrl = baseUrl ?? ApiConfig.httpBase,
        _client = client ?? NbClient();

  final String _baseUrl;
  final http.Client _client;

  /// 最近一次 fetch 的原始服务端 JSON（含 revision），供页面写入缓存。
  Map<String, dynamic>? lastRaw;

  Map<String, String> _headers(Uri uri) => <String, String>{
        "Content-Type": "application/json",
        ...NbHttp.headersFor(uri),
      };

  Future<Map<String, dynamic>?> _getJson(
      String path, Map<String, String> query) async {
    try {
      final Uri uri =
          Uri.parse("$_baseUrl$path").replace(queryParameters: query);
      final http.Response res = await _client
          .get(uri, headers: NbHttp.headersFor(uri))
          .timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) return null;
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      return json["ok"] == true ? json : null;
    } catch (_) {
      return null;
    }
  }

  Future<MemoryCenterActionResult> _post(
      String path, Map<String, dynamic> body) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl$path");
      final http.Response res = await _client
          .post(
            uri,
            headers: _headers(uri),
            body: jsonEncode(<String, dynamic>{
              "actorId": ApiConfig.effectiveActorId,
              ...body
            }),
          )
          .timeout(const Duration(seconds: 15));
      final dynamic decoded = jsonDecode(utf8.decode(res.bodyBytes));
      final Map<String, dynamic> json =
          decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
      return MemoryCenterActionResult.fromJson(json);
    } catch (e) {
      return MemoryCenterActionResult(ok: false, error: "$e");
    }
  }

  Future<MemoryCenterData?> fetch() async {
    final Map<String, dynamic>? json = await _getJson(
      "/api/memory-center",
      <String, String>{"actorId": ApiConfig.effectiveActorId},
    );
    if (json == null) {
      lastRaw = null;
      return null;
    }
    lastRaw = json;
    return MemoryCenterData.fromJson(json);
  }

  Future<MemoryCenterActionResult> correctClaim(String id, String value) =>
      _post("/api/memory/claims/${Uri.encodeComponent(id)}/correct",
          <String, dynamic>{"value": value});

  Future<MemoryCenterActionResult> pinClaim(String id, {bool pinned = true}) =>
      _post("/api/memory/claims/${Uri.encodeComponent(id)}/pin",
          <String, dynamic>{"pinned": pinned});

  Future<MemoryCenterActionResult> suppressClaim(String id,
          {bool suppressed = true}) =>
      _post("/api/memory/claims/${Uri.encodeComponent(id)}/suppress",
          <String, dynamic>{"suppressed": suppressed});

  Future<MemoryCenterActionResult> forgetClaim(String id, {String? text}) =>
      _post(
          "/api/memory/claims/${Uri.encodeComponent(id)}/forget",
          <String, dynamic>{
            if (text != null && text.isNotEmpty) "text": text,
          });

  /// 导入记忆第一步：把别的 AI 整理好的 Markdown 记忆快照解析成可确认的事实句（不落库）。
  Future<MemoryImportPreview> previewMemoryImport(String markdown) async {
    try {
      final Uri uri =
          Uri.parse("$_baseUrl/api/memory-center/memories/import");
      final http.Response res = await _client
          .post(
            uri,
            headers: _headers(uri),
            body: jsonEncode(<String, dynamic>{
              "actorId": ApiConfig.effectiveActorId,
              "markdown": markdown,
              "confirm": false,
            }),
          )
          .timeout(const Duration(seconds: 20));
      final dynamic decoded = jsonDecode(utf8.decode(res.bodyBytes));
      final Map<String, dynamic> json =
          decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
      final List<MemoryImportFact> facts =
          ((json["facts"] as List<dynamic>?) ?? <dynamic>[])
              .whereType<Map<String, dynamic>>()
              .map((Map<String, dynamic> e) => MemoryImportFact(
                    text: e["text"]?.toString() ?? "",
                    duplicate: e["duplicate"] == true,
                  ))
              .where((MemoryImportFact f) => f.text.isNotEmpty)
              .toList();
      final dynamic counts = json["counts"];
      final int skipped = (json["skippedSensitive"] as num?)?.toInt() ??
          (counts is Map<String, dynamic>
              ? (counts["skippedSensitive"] as num?)?.toInt() ?? 0
              : 0);
      return MemoryImportPreview(
        ok: json["ok"] == true && facts.isNotEmpty,
        facts: facts,
        skippedSensitive: skipped,
        error: json["error"]?.toString() ?? "",
      );
    } catch (e) {
      return const MemoryImportPreview(ok: false, error: "读不出来，检查一下网络再试");
    }
  }

  /// 导入记忆第二步：用户过目确认后写入长期记忆（服务端按文本去重，幂等）。
  Future<MemoryCenterActionResult> confirmMemoryImport(
    List<String> facts, {
    String? idempotencyKey,
  }) =>
      _post("/api/memory-center/memories/import", <String, dynamic>{
        "confirm": true,
        "facts": facts,
        if (idempotencyKey != null && idempotencyKey.isNotEmpty)
          "idempotencyKey": idempotencyKey,
      });

  // ── 「记忆」文件（memory-doc） ──────────────────────────────

  Future<MemoryDocSaveResult> _docRequest(
    String method,
    String path, [
    Map<String, dynamic>? body,
  ]) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl$path");
      final Map<String, dynamic> payload = <String, dynamic>{
        "actorId": ApiConfig.effectiveActorId,
        ...?body,
      };
      final http.Response res = switch (method) {
        "PUT" => await _client
            .put(uri, headers: _headers(uri), body: jsonEncode(payload))
            .timeout(const Duration(seconds: 15)),
        _ => await _client
            .post(uri, headers: _headers(uri), body: jsonEncode(payload))
            .timeout(const Duration(seconds: 20)),
      };
      final dynamic decoded = jsonDecode(utf8.decode(res.bodyBytes));
      final Map<String, dynamic> json =
          decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
      final bool ok = res.statusCode == 200 && json["ok"] == true;
      final bool hasDoc = json["revision"] != null && json["text"] is String;
      return MemoryDocSaveResult(
        ok: ok,
        conflict: json["conflict"] == true,
        error: json["error"]?.toString() ?? "",
        doc: hasDoc ? MemoryDocData.fromJson(json) : null,
        added: (json["added"] as num?)?.toInt() ?? 0,
        skippedProfile: (json["skippedProfile"] as num?)?.toInt() ?? 0,
        skippedDuplicate: (json["skippedDuplicate"] as num?)?.toInt() ?? 0,
        skippedSensitive: (json["skippedSensitive"] as num?)?.toInt() ?? 0,
      );
    } catch (e) {
      return MemoryDocSaveResult(ok: false, error: "$e");
    }
  }

  /// 取「记忆」文件（服务端首次读取时会用已有规则 / 里程碑生成初始稿）。
  Future<MemoryDocData?> fetchMemoryDoc() async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/memory-center/memory-doc")
          .replace(queryParameters: <String, String>{
        "actorId": ApiConfig.effectiveActorId,
      });
      final http.Response res = await _client
          .get(uri, headers: NbHttp.headersFor(uri))
          .timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) return null;
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (json["ok"] != true) return null;
      return MemoryDocData.fromJson(json);
    } catch (_) {
      return null;
    }
  }

  /// 整篇保存（带 baseRevision，服务端冲突时返回 conflict + 最新稿）。
  Future<MemoryDocSaveResult> saveMemoryDoc({
    required String text,
    required int baseRevision,
  }) =>
      _docRequest("PUT", "/api/memory-center/memory-doc", <String, dynamic>{
        "text": text,
        "baseRevision": baseRevision,
      });

  /// 粘贴别的 AI 的回答：只收「我们之间」四节，档案句 / 敏感 / 重复跳过。
  Future<MemoryDocSaveResult> importMemoryDoc(String text) => _docRequest(
        "POST",
        "/api/memory-center/memory-doc/import",
        <String, dynamic>{"text": text},
      );

  /// 清空这份记忆（画像与原对话不动）。
  Future<MemoryDocSaveResult> resetMemoryDoc() =>
      _docRequest("POST", "/api/memory-center/memory-doc/reset");

  /// 删掉包含某段文字的行（「忘掉 xx」）。
  Future<MemoryDocSaveResult> forgetMemoryDocLine(String query) =>
      _docRequest("POST", "/api/memory-center/memory-doc/forget",
          <String, dynamic>{"query": query});
}
