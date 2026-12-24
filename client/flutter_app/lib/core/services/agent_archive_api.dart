import "dart:convert";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "nb_http.dart";
import "profile_manage_api.dart";

/// 一份档案里的一条（人设 / 记忆 / 画像共用同一种形状）。
///
/// [id] 是各家的稳定标识：人设 = 键名或 `s{段}l{行}`，记忆 = mem0 记录 id，
/// 画像 = 行原文（画像接口按行定位，UPDATE/DELETE 都要带 match=原文）。
class AgentArchiveEntry {
  const AgentArchiveEntry({
    required this.id,
    this.claimId = "",
    required this.text,
    this.label = "",
    this.section = "",
    this.meta = "",
    this.docSection = -1,
    this.docLine = -1,
    this.readOnly = false,
    this.sourceBadge = "",
    this.traceNote = "",
  });

  /// 稳定标识。
  final String id;

  /// Stable profile claim handle. Other archive kinds use [id] directly.
  final String claimId;

  /// 标签（人设 = 键名；画像 = 分区标题；记忆为空串）。
  final String label;

  /// 正文。
  final String text;

  /// 画像分区 key（改/删画像行必须带）。
  final String section;

  /// 右侧小字（记忆 = 日期；人设/画像不再重复显示）。
  final String meta;

  /// 冻结层（SOUL.md）定位：段落序 / 句序；-1 表示不是 SOUL 正文行。
  final int docSection;
  final int docLine;

  /// 只读行（画像页里的当前位置/围栏等系统观察）：不能点改、不能划删。
  final bool readOnly;

  /// 来源徽章（画像行：「对话里记下」/「你补充的」——ChatGPT Memory Sources
  /// 同款语义：让用户随时知道这条是聊出来的还是自己写的）。
  final String sourceBadge;

  /// 溯源小字（画像行：「聊到过 3 次 · 最后确认 2 天前」）。
  final String traceNote;

  bool get isSoulDoc => docSection >= 0 && docLine >= 0;

  /// 列表内唯一键（编辑/删除定位用；画像行用 分区:原文，跨分区不撞）。
  String get rowKey => section.isEmpty ? id : "$section:$id";
}

/// 档案页里的一组：一条分组标题 + 组内若干行。
///
/// 分层是这一页的主要工作——人设按「本我 / 说话 / 分寸 / 处事」分，记忆按
/// 「最近 / 这个月 / 更早」分，画像按分区标题分。三页共用一种渲染方式。
class AgentArchiveGroup {
  const AgentArchiveGroup({
    required this.title,
    this.hint = "",
    required this.entries,
    this.sectionKey = "",
  });

  final String title;

  /// 组下的一句说明（只在该组第一次出现时显示）。
  final String hint;

  final List<AgentArchiveEntry> entries;

  /// 画像分区的 section key（空分区也要能「新增一行」，不能靠 entries 推导）。
  final String sectionKey;
}

/// Agent 专属页的档案读写（人设 / 记忆 / 画像）。
///
/// 三个来源各自独立，互不兜底：
/// - 人设：`/api/agent-archive/soul`（返回 SOUL.md 分层结构 + 处事层键值）
/// - 记忆：`/api/memory/items`（mem0 条目，可改可删，不支持手写新增）
/// - 画像：`/api/profile/manage`（它眼里的你，可增改删）
class AgentArchiveApi {
  AgentArchiveApi({String? baseUrl, http.Client? client})
      : _baseUrl = baseUrl ?? ApiConfig.httpBase,
        _client = client ?? NbClient();

  final String _baseUrl;
  final http.Client _client;

  Map<String, String> _headers(Uri uri) => <String, String>{
        "Content-Type": "application/json",
        ...NbHttp.headersFor(uri),
      };

  // ── 人设 ─────────────────────────────────────────────────────────

  /// 人设的分层：SOUL.md 的每一段一组，演化层（处事）单独一组收尾。
  ///
  /// [agentName] 用来替换 SOUL.md 正文里的 `{{AGENT_NAME}}` 占位符——
  /// 文件里存的是占位符，用户起的名字在展示时才落地。
  Future<List<AgentArchiveGroup>> soulGroups({String agentName = ""}) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/agent-archive/soul");
      final http.Response res = await _client
          .get(uri, headers: NbHttp.headersFor(uri))
          .timeout(const Duration(seconds: 8));
      if (res.statusCode != 200) return const <AgentArchiveGroup>[];
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (json["ok"] != true) return const <AgentArchiveGroup>[];

      final List<AgentArchiveGroup> groups = <AgentArchiveGroup>[];

      final Map<String, dynamic>? doc = json["doc"] as Map<String, dynamic>?;
      final List<dynamic> sections =
          (doc?["sections"] as List<dynamic>?) ?? <dynamic>[];
      for (int si = 0; si < sections.length; si++) {
        final Map<String, dynamic> s = sections[si] as Map<String, dynamic>;
        final List<dynamic> lines =
            (s["lines"] as List<dynamic>?) ?? <dynamic>[];
        final List<AgentArchiveEntry> entries = <AgentArchiveEntry>[];
        for (int li = 0; li < lines.length; li++) {
          final String text = _fillName(lines[li]?.toString() ?? "", agentName);
          if (text.isEmpty) continue;
          entries.add(AgentArchiveEntry(
            id: "s${si}l$li",
            text: text,
            docSection: si,
            docLine: li,
          ));
        }
        if (entries.isEmpty) continue;
        final String heading = (s["heading"]?.toString() ?? "").trim();
        groups.add(AgentArchiveGroup(
          title: heading.isEmpty ? "本我" : heading,
          hint: si == 0 ? "根设定：它是个什么样的存在。写在仓库文件里，改前会备份。" : "",
          entries: entries,
        ));
      }

      final List<dynamic> raw =
          (json["entries"] as List<dynamic>?) ?? <dynamic>[];
      final List<AgentArchiveEntry> evolved = <AgentArchiveEntry>[];
      for (final dynamic e in raw.whereType<Map<String, dynamic>>()) {
        final String key = e["key"]?.toString() ?? "";
        final String value = e["value"]?.toString() ?? "";
        if (key.isEmpty || value.isEmpty) continue;
        evolved.add(AgentArchiveEntry(id: key, label: key, text: value));
      }
      if (evolved.isNotEmpty) {
        groups.add(AgentArchiveGroup(
          title: "处事",
          hint: "处出来的默契，周级反思会自己更新，你也可以直接改。",
          entries: evolved,
        ));
      }
      return groups;
    } catch (_) {
      return const <AgentArchiveGroup>[];
    }
  }

  /// 改写冻结层的一句（段/行定位由服务端按文件顺序校验）。
  Future<bool> saveSoulDocLine({
    required int section,
    required int line,
    required String text,
  }) async {
    return _postOk("/api/agent-archive/soul-doc", <String, dynamic>{
      "section": section,
      "line": line,
      "text": text,
    });
  }

  /// 改写/新增一条处事层默契。
  Future<bool> saveSoul({
    required String key,
    required String value,
  }) async {
    return _postOk("/api/agent-archive/soul", <String, dynamic>{
      "key": key,
      "value": value,
    });
  }

  /// 删掉一条处事层默契（人设文档里删掉一行）。
  Future<bool> deleteSoul({required String key}) async {
    return _postOk("/api/agent-archive/soul/delete", <String, dynamic>{
      "key": key,
    });
  }

  String _fillName(String text, String agentName) {
    final String name = agentName.trim();
    if (name.isEmpty) {
      // 用户还没给 agent 取名：占位句直接不显示，不用产品名兜底
      return text.contains("{{AGENT_NAME}}") ? "" : text;
    }
    return text.replaceAll("{{AGENT_NAME}}", name);
  }

  // ── 记忆 ─────────────────────────────────────────────────────────

  /// 日志固化前缀：`[日志固化 2026-10-07 00:06·用户] 周末好无聊`。
  /// 括号里是时间（右侧日期列已有）+ 说话方（主语，保留）。
  static final RegExp _logFreezePrefix =
      RegExp(r"^\[日志固化\s+[^·\]]*·([^\]]+)\]\s*");

  /// 清掉固化时间戳、保留说话方作主语：「用户：周末好无聊」。
  /// 说话方不是用户/助手的（fact 等），整段括号丢掉只留正文。
  static String _cleanMemoryText(String raw) {
    final RegExpMatch? m = _logFreezePrefix.firstMatch(raw.trim());
    if (m == null) return raw.trim();
    final String rest = raw.trim().substring(m.end).trim();
    final String role = m.group(1)?.trim() ?? "";
    if (role == "用户" || role == "助手") return "$role：$rest";
    return rest;
  }

  /// 记忆的分层：按最后更新时间切成「最近 / 这个月 / 更早」。
  ///
  /// 不按 mem0 的 `source` 分——那是采集管道名，用户看不懂；时间的意义是
  /// 「它最近在记什么」，一眼能对上你们最近聊的事。没有时间戳的落最后一组。
  ///
  /// 展示层去重（2026-12-02 用户定：界面里一定不能有重复）：同一条日志固化
  /// 会被管道记两遍（「以后叫我王哥」出现两次就是它）。按清洗后的正文归一，
  /// 时间线已是新→旧，重复条目保留最新一条。
  Future<List<AgentArchiveGroup>> memoryGroups({int limit = 300}) async {
    final List<AgentArchiveEntry> all = await _memoryEntries(limit: limit);
    if (all.isEmpty) return const <AgentArchiveGroup>[];
    final Set<String> seen = <String>{};
    final List<AgentArchiveEntry> unique = <AgentArchiveEntry>[];
    for (final AgentArchiveEntry e in all) {
      final String clean = _cleanMemoryText(e.text);
      if (clean.isEmpty) continue;
      final String norm = clean.toLowerCase().replaceAll(RegExp(r"\s+"), "");
      if (!seen.add(norm)) continue;
      unique.add(AgentArchiveEntry(
        id: e.id,
        text: clean,
        meta: e.meta,
      ));
    }
    if (unique.isEmpty) return const <AgentArchiveGroup>[];
    final DateTime now = DateTime.now();
    final List<AgentArchiveEntry> recent = <AgentArchiveEntry>[];
    final List<AgentArchiveEntry> month = <AgentArchiveEntry>[];
    final List<AgentArchiveEntry> older = <AgentArchiveEntry>[];
    for (final AgentArchiveEntry e in unique) {
      final DateTime? t = DateTime.tryParse(e.meta)?.toLocal();
      if (t == null) {
        older.add(e);
      } else if (now.difference(t).inDays < 7) {
        recent.add(e);
      } else if (now.difference(t).inDays < 30) {
        month.add(e);
      } else {
        older.add(e);
      }
    }
    final List<AgentArchiveGroup> groups = <AgentArchiveGroup>[];
    if (recent.isNotEmpty) {
      groups.add(AgentArchiveGroup(
        title: "最近",
        hint: "它这几天的见闻。改了就按新的记，删了就是真忘。",
        entries: recent,
      ));
    }
    if (month.isNotEmpty) {
      groups.add(AgentArchiveGroup(title: "这个月", entries: month));
    }
    if (older.isNotEmpty) {
      groups.add(AgentArchiveGroup(title: "更早", entries: older));
    }
    return groups;
  }

  Future<List<AgentArchiveEntry>> _memoryEntries({int limit = 300}) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl/api/memory/items").replace(
        queryParameters: <String, String>{
          "actorId": ApiConfig.effectiveActorId,
          "limit": "$limit",
        },
      );
      final http.Response res = await _client
          .get(uri, headers: NbHttp.headersFor(uri))
          .timeout(const Duration(seconds: 12));
      if (res.statusCode != 200) return const <AgentArchiveEntry>[];
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (json["ok"] != true) return const <AgentArchiveEntry>[];
      final List<dynamic> raw =
          (json["items"] as List<dynamic>?) ?? <dynamic>[];
      return raw
          .whereType<Map<String, dynamic>>()
          .map((Map<String, dynamic> m) {
            final String stamp =
                (m["updatedAt"] ?? m["createdAt"] ?? "").toString();
            return AgentArchiveEntry(
              id: m["id"]?.toString() ?? "",
              text: m["content"]?.toString() ?? "",
              meta: stamp,
            );
          })
          .where((AgentArchiveEntry e) => e.id.isNotEmpty && e.text.isNotEmpty)
          .toList();
    } catch (_) {
      return const <AgentArchiveEntry>[];
    }
  }

  /// 改一条记忆（向量同步重建由服务端负责）。
  Future<bool> updateMemory({
    required String id,
    required String content,
  }) async {
    return _postOk("/api/memory/update", <String, dynamic>{
      "actorId": ApiConfig.effectiveActorId,
      "id": id,
      "content": content,
    });
  }

  Future<bool> deleteMemory(String id) async {
    return _postOk("/api/memory/delete", <String, dynamic>{
      "actorId": ApiConfig.effectiveActorId,
      "id": id,
    });
  }

  // ── 画像 ─────────────────────────────────────────────────────────

  /// 画像的分层：按分区标题分组，组序沿用画像文件里的顺序。
  ///
  /// 「居住与位置」块（2026-12-02 用户定）：居住地 + 当前位置 + 用户围栏要有
  /// 专门一块，不再散在基本信息/备注里。当前位置与围栏来自定位管线，不是
  /// 画像行——落成只读条目（不能点改、不能划删），画像行照常可编辑。
  ///
  /// 5 个分区恒显示（2026-12-02 对齐 Muse/ChatGPT 固定分区档案）：空分区给
  /// 空态引导 + 「新增一行」入口，不再让分区凭空消失。每行带来源徽章与
  /// 确认次数（ChatGPT Memory Sources 同款溯源）。
  Future<List<AgentArchiveGroup>> profileGroups() async {
    final ProfileManageData? data = await ProfileManageApi().fetch();
    if (data == null) return const <AgentArchiveGroup>[];
    final List<AgentArchiveGroup> groups = <AgentArchiveGroup>[];
    bool hasLocationGroup = false;
    for (int i = 0; i < data.sections.length; i++) {
      final ProfileSectionData s = data.sections[i];
      if (s.key == "location") hasLocationGroup = true;
      final List<AgentArchiveEntry> entries = <AgentArchiveEntry>[
        for (final ProfileLineData l in s.realLines)
          AgentArchiveEntry(
            id: l.claimId.isNotEmpty ? l.claimId : l.text,
            claimId: l.claimId,
            label: "",
            text: l.text,
            section: s.key,
            sourceBadge: l.claim.sourceBadge,
            traceNote: _profileTraceNote(l),
          ),
      ];
      if (s.key == "location") {
        entries.addAll(_locationSystemRows(data));
      }
      groups.add(AgentArchiveGroup(
        title: s.title,
        sectionKey: s.key,
        hint: entries.isEmpty
            // Muse 同款空态口径：不必一次设完，聊天里会自己长出来。
            ? "还没有内容。聊天里聊到会自己长出来；也可以直接写一条。"
            : (i == 0 ? "它对你的理解。改了下一次就这么认，删了就不再提。" : ""),
        entries: entries,
      ));
    }
    // 画像文件里还没有「居住与位置」分区时，位置/围栏数据单独成块，不丢。
    if (!hasLocationGroup) {
      final List<AgentArchiveEntry> systemRows = _locationSystemRows(data);
      if (systemRows.isNotEmpty) {
        groups.add(AgentArchiveGroup(
          title: "居住与位置",
          sectionKey: "location",
          entries: systemRows,
        ));
      }
    }
    return groups;
  }

  /// 画像行的溯源小字：确认次数 + 最后确认时间（Muse/ChatGPT 溯源口径）。
  static String _profileTraceNote(ProfileLineData l) {
    final List<String> parts = <String>[];
    if (l.seenCount > 0) parts.add("聊到过 ${l.seenCount} 次");
    final DateTime? t = DateTime.tryParse(l.lastConfirmedAt ?? "")?.toLocal();
    if (t != null) {
      final int days = DateTime.now().difference(t).inDays;
      parts.add(days >= 1 ? "最后确认 $days 天前" : "最后确认 今天");
    }
    return parts.join(" · ");
  }

  /// 位置块的系统观察行（只读）：当前位置 + 每条用户围栏。
  static List<AgentArchiveEntry> _locationSystemRows(ProfileManageData data) {
    final List<AgentArchiveEntry> rows = <AgentArchiveEntry>[];
    final String place = (data.currentPlace ?? "").trim();
    if (place.isNotEmpty) {
      rows.add(AgentArchiveEntry(
        id: "location-current",
        text: "当前位置：$place（自动观察，跟着设备走）",
        section: "location",
        readOnly: true,
      ));
    }
    for (final ProfileGeofenceItem f in data.geofences) {
      final String line = f.line;
      if (line.isEmpty) continue;
      rows.add(AgentArchiveEntry(
        id: "geofence-${f.name}",
        text: line,
        section: "location",
        readOnly: true,
      ));
    }
    return rows;
  }

  /// 画像行：新增（line 必填）/ 改写（line + match）/ 删除（match）。
  Future<bool> mutateProfileLine({
    required String op,
    required String section,
    String? line,
    String? match,
    String? claimId,
  }) async {
    final String? markdown = await ProfileManageApi().mutateLine(
      op: op,
      section: section,
      line: line,
      match: match,
      claimId: claimId,
    );
    return markdown != null;
  }

  Future<bool> _postOk(String path, Map<String, dynamic> body) async {
    try {
      final Uri uri = Uri.parse("$_baseUrl$path");
      final http.Response res = await _client
          .post(uri, headers: _headers(uri), body: jsonEncode(body))
          .timeout(const Duration(seconds: 12));
      final Map<String, dynamic> json =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      return json["ok"] == true;
    } catch (_) {
      return false;
    }
  }
}
