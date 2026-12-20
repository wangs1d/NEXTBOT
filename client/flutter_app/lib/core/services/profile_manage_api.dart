import "dart:convert";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "nb_http.dart";

class ProfileClaimDetails {
  const ProfileClaimDetails({this.status = "unverified", this.verification = "needs_review", this.scope, this.sourceRef = "", this.quotes = const <String>[]});
  final String status;
  final String verification;
  final String? scope;

  /// 首条证据的来源标记：profile-manage:user-edit = 用户手动补的，其余 = 对话里来的。
  final String sourceRef;
  final List<String> quotes;

  /// 行来源徽章（ChatGPT Memory Sources 同款语义：写进来的 vs 聊出来的）。
  String get sourceBadge => sourceRef.contains("profile-manage") ? "你补充的" : "对话里记下";

  String get label => verification == "needs_review" ? "待核实" : status == "inferred" ? "语境理解（非字面事实）" : "用户自述";
  static ProfileClaimDetails fromJson(dynamic value) {
    final Map<String, dynamic> data = value is Map<String, dynamic> ? value : <String, dynamic>{};
    final List<dynamic> evidence = (data["evidence"] as List<dynamic>?) ?? const <dynamic>[];
    return ProfileClaimDetails(status: data["epistemicStatus"]?.toString() ?? "unverified",
      verification: data["verification"]?.toString() ?? "needs_review", scope: data["scope"]?.toString(),
      sourceRef: evidence.whereType<Map<String, dynamic>>().map((e) => e["sourceRef"]?.toString() ?? "").firstWhere((s) => s.isNotEmpty, orElse: () => ""),
      quotes: evidence.whereType<Map<String, dynamic>>()
        .map((e) => e["quote"]?.toString() ?? "").where((q) => q.isNotEmpty).toList());
  }
}

/// 「它眼里的你」画像管理数据模型（GET /api/profile/manage）。
class ProfileLineData {
  const ProfileLineData({
    required this.text,
    this.claimId = "",
    this.lastConfirmedAt,
    this.seenCount = 0,
    this.claim = const ProfileClaimDetails(),
  });

  final String text;
  final String claimId;
  final String? lastConfirmedAt;
  final int seenCount;
  final ProfileClaimDetails claim;

  /// 占位行（「（待了解…）」）：不是真实事实，列表里隐藏。
  bool get isPlaceholder {
    final String t = text.trim();
    return t.startsWith("（") && t.endsWith("）");
  }

  static ProfileLineData fromJson(Map<String, dynamic> json) => ProfileLineData(
        text: json["text"]?.toString() ?? "",
        claimId: (json["claimId"] ?? json["id"] ?? "").toString(),
        lastConfirmedAt: json["lastConfirmedAt"]?.toString(),
        seenCount: (json["seenCount"] as num?)?.toInt() ?? 0,
        claim: ProfileClaimDetails.fromJson(json["metadata"]),
      );
}

class ProfileSectionData {
  const ProfileSectionData({
    required this.key,
    required this.title,
    required this.lines,
  });

  final String key;
  final String title;
  final List<ProfileLineData> lines;

  List<ProfileLineData> get realLines => lines.where((l) => !l.isPlaceholder).toList();

  static ProfileSectionData fromJson(Map<String, dynamic> json) => ProfileSectionData(
        key: json["key"]?.toString() ?? "",
        title: json["title"]?.toString() ?? "",
        lines: ((json["lines"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileLineData.fromJson)
            .toList(),
      );
}

class ProfileUnderstandingItem {
  const ProfileUnderstandingItem({
    required this.topic,
    required this.note,
    required this.kind,
    this.id = "",
    this.claim = const ProfileClaimDetails(),
  });

  final String topic;
  final String note;
  final String kind;
  final String id;
  final ProfileClaimDetails claim;

  static ProfileUnderstandingItem fromJson(Map<String, dynamic> json) =>
      ProfileUnderstandingItem(
        topic: json["topic"]?.toString() ?? "",
        note: json["note"]?.toString() ?? "",
        kind: json["kind"]?.toString() ?? "",
        id: json["id"]?.toString() ?? "",
        claim: ProfileClaimDetails.fromJson(json["metadata"]),
      );
}

class ProfileFactItem {
  const ProfileFactItem({required this.field, required this.value, this.id = "", this.claim = const ProfileClaimDetails()});

  final String field;
  final String value;
  final String id;
  final ProfileClaimDetails claim;

  static ProfileFactItem fromJson(Map<String, dynamic> json) => ProfileFactItem(
        field: json["field"]?.toString() ?? "",
        value: json["value"]?.toString() ?? "",
        id: (json["factId"] ?? json["id"] ?? "").toString(),
        claim: ProfileClaimDetails.fromJson(json["metadata"]),
      );
}

/// 一条用户围栏（地理围栏，画像页「居住与位置」块里只读展示）。
class ProfileGeofenceItem {
  const ProfileGeofenceItem({
    required this.name,
    this.radiusMeters = 0,
    this.event = "",
    this.enabled = true,
  });

  final String name;
  final int radiusMeters;

  /// enter / leave / both
  final String event;
  final bool enabled;

  /// 主语明确的一行文案：「用户围栏「家」：到达或离开时触发（半径 200 米）」。
  String get line {
    final String ev = switch (event) {
      "enter" => "到达时触发",
      "leave" => "离开时触发",
      _ => "到达或离开时触发",
    };
    final String suffix = enabled ? "" : "（已停用）";
    return "用户围栏「$name」：$ev，半径 $radiusMeters 米$suffix";
  }

  static ProfileGeofenceItem fromJson(Map<String, dynamic> json) => ProfileGeofenceItem(
        name: json["name"]?.toString() ?? "",
        radiusMeters: (json["radiusMeters"] as num?)?.toInt() ?? 0,
        event: json["event"]?.toString() ?? "",
        enabled: json["enabled"] != false,
      );
}

/// 一条理解演变记录（旧理解 → 取代它的新理解）。
/// 用于回答「你现在为什么这么认为我」，是理解档案唯一的可解释数据面。
class ProfileChangeItem {
  const ProfileChangeItem({
    required this.topic,
    required this.note,
    required this.successorNote,
    this.kind = "",
    this.supersededAt = "",
  });

  final String topic;
  final String note;
  final String successorNote;
  final String kind;
  final String supersededAt;

  static ProfileChangeItem fromJson(Map<String, dynamic> json) => ProfileChangeItem(
        topic: json["topic"]?.toString() ?? "",
        note: json["note"]?.toString() ?? "",
        successorNote: json["successorNote"]?.toString() ?? "",
        kind: json["kind"]?.toString() ?? "",
        supersededAt: json["supersededAt"]?.toString() ?? "",
      );
}

class ProfileManageData {
  const ProfileManageData({
    required this.markdown,
    required this.sections,
    required this.understandings,
    required this.facts,
    required this.pendingTurns,
    this.pendingClaims = const <ProfileUnderstandingItem>[],
    this.understandingChanges = const <ProfileChangeItem>[],
    this.understandingStats = const <String, int>{},
    this.currentPlace,
    this.geofences = const <ProfileGeofenceItem>[],
  });

  final String markdown;
  final List<ProfileSectionData> sections;
  final List<ProfileUnderstandingItem> understandings;
  final List<ProfileFactItem> facts;
  final int pendingTurns;
  final List<ProfileUnderstandingItem> pendingClaims;
  final List<ProfileChangeItem> understandingChanges;

  /// active / pending / reviewed / superseded 计数（监控待确认积压用）。
  final Map<String, int> understandingStats;

  /// 当前位置（服务端从最新定位快照取的行政区划描述；null = 没有有效快照）。
  final String? currentPlace;

  /// 用户围栏（画像页「居住与位置」块只读展示；非画像行，不可编辑）。
  final List<ProfileGeofenceItem> geofences;

  static ProfileManageData fromJson(Map<String, dynamic> json) => ProfileManageData(
        markdown: json["markdown"]?.toString() ?? "",
        sections: ((json["sections"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileSectionData.fromJson)
            .toList(),
        understandings: ((json["understandings"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileUnderstandingItem.fromJson)
            .toList(),
        facts: ((json["facts"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileFactItem.fromJson)
            .toList(),
        pendingTurns: (json["pendingTurns"] as num?)?.toInt() ?? 0,
        pendingClaims: ((json["pendingClaims"] as List<dynamic>?) ?? <dynamic>[])
          .whereType<Map<String, dynamic>>().map(ProfileUnderstandingItem.fromJson).toList(),
        understandingChanges: ((json["understandingChanges"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileChangeItem.fromJson)
            .toList(),
        understandingStats: ((json["understandingStats"] as Map<String, dynamic>?) ?? <String, dynamic>{})
            .map((String key, dynamic value) => MapEntry<String, int>(key, (value as num?)?.toInt() ?? 0)),
        currentPlace: (json["location"] as Map<String, dynamic>?)?["currentPlace"]?.toString(),
        geofences: (((json["location"] as Map<String, dynamic>?)?["geofences"] as List<dynamic>?) ?? <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .map(ProfileGeofenceItem.fromJson)
            .toList(),
      );
}

/// 画像管理 API（「它眼里的你」设置分区）。
class ProfileManageApi {
  ProfileManageApi({String? baseUrl, http.Client? client})
      : _baseUrl = baseUrl ?? ApiConfig.httpBase,
        _client = client ?? NbClient();

  final String _baseUrl;
  final http.Client _client;

  Future<bool> reviewClaim(String id, {required bool confirm}) => _postMutation("/api/profile/manage/claim/review", <String, dynamic>{"id": id, "action": confirm ? "confirm" : "reject"});

  Future<bool> correctFact(String field, String value, {String? factId}) => _postMutation("/api/profile/manage/fact", <String, dynamic>{if (factId != null && factId.isNotEmpty) "factId": factId, "field": field, "value": value, "changeKind": "correction"});

  Future<bool> forgetFact(String factId) => _postMutation("/api/profile/manage/fact/forget", <String, dynamic>{"factId": factId});

  Future<bool> _postMutation(String path, Map<String, dynamic> body) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl$path");
      final http.Response response = await _client.post(uri, headers: <String, String>{"Content-Type": "application/json", ...NbHttp.headersFor(uri)},
        body: jsonEncode(<String, dynamic>{"actorId": ApiConfig.effectiveActorId, ...body})).timeout(const Duration(seconds: 15));
      return response.statusCode == 200 && (jsonDecode(utf8.decode(response.bodyBytes)) as Map<String, dynamic>)["ok"] == true;
    } catch (_) { return false; }
  }

  Future<ProfileManageData?> fetch() async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/profile/manage")
          .replace(queryParameters: <String, String>{"actorId": ApiConfig.effectiveActorId});
      final http.Response res = await _client
          .get(uri, headers: NbHttp.headersFor(uri))
          .timeout(const Duration(seconds: 8));
      if (res.statusCode != 200) return null;
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (json["ok"] != true) return null;
      return ProfileManageData.fromJson(json);
    } catch (_) {
      return null;
    }
  }

  /// 关键词遗忘：事实、理解、图节点、Mem0 与 FTS 统一级联。
  Future<Map<String, dynamic>?> forget(String target) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/memory/forget");
      final http.Response res = await _client.post(
        uri,
        headers: <String, String>{
          "Content-Type": "application/json",
          ...NbHttp.headersFor(uri),
        },
        body: jsonEncode(<String, dynamic>{
          "actorId": ApiConfig.effectiveActorId,
          "target": target,
        }),
      ).timeout(const Duration(seconds: 15));
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      return json["ok"] == true ? json : null;
    } catch (_) {
      return null;
    }
  }

  /// 行级修改：op=ADD/UPDATE/DELETE（UPDATE/DELETE 须带 match 定位旧行）。
  /// 返回 null = 请求失败；非 null = 成功（含服务端回传的最新画像全文）。
  Future<String?> mutateLine({
    required String op,
    required String section,
    String? line,
    String? match,
    String? claimId,
  }) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/profile/manage/line");
      final http.Response res = await _client
          .post(
            uri,
            headers: <String, String>{
              "Content-Type": "application/json",
              ...NbHttp.headersFor(uri),
            },
            body: jsonEncode(<String, dynamic>{
              "actorId": ApiConfig.effectiveActorId,
              "op": op,
              "section": section,
              if (line != null && line.isNotEmpty) "line": line,
              if (match != null && match.isNotEmpty) "match": match,
              if (claimId != null && claimId.isNotEmpty) "claimId": claimId,
            }),
          )
          .timeout(const Duration(seconds: 8));
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (json["ok"] != true) return null;
      return json["markdown"]?.toString();
    } catch (_) {
      return null;
    }
  }
}
