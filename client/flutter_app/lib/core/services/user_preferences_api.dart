import "dart:convert";

import "package:http/http.dart" as http;

import "nb_http.dart";

/// 用户偏好设置 API 客户端。
///
/// 服务端实现位于 `server/src/routes/http/user-preferences.ts`，
/// 负责存储用户个性化配置（档案 / 主动消息频率档等）。
class UserPreferencesApi {
  UserPreferencesApi({required this.baseUrl, http.Client? client})
      : _client = client ?? NbClient();

  final String baseUrl;
  final http.Client _client;

  static const Duration _timeout = Duration(seconds: 10);

  static const String moodFunny = "funny";
  static const String moodSad = "sad";
  static const String moodCool = "cool";
  static const String moodGentle = "gentle";
  static const String moodEnergetic = "energetic";
  static const String moodMysterious = "mysterious";

  /// 拉取指定会话的偏好。
  Future<Map<String, dynamic>> getPreferences(String sessionId) async {
    final Uri uri = Uri.parse("$baseUrl/api/user-preferences?sessionId=$sessionId");
    final http.Response res = await _client
        .get(uri, headers: NbHttp.headersFor(uri))
        .timeout(_timeout);
    if (res.statusCode != 200) {
      throw Exception("获取偏好失败: ${res.statusCode}");
    }
    final Map<String, dynamic> data =
        jsonDecode(res.body) as Map<String, dynamic>;
    final Object? prefs = data["preferences"];
    if (prefs is Map) {
      return prefs.cast<String, dynamic>();
    }
    return <String, dynamic>{};
  }

  /// 更新偏好设置（档案 / 主动消息频率档）。
  ///
  /// 任意参数为 `null` 时不会发送到服务端，保留原值。
  Future<Map<String, dynamic>> updatePreferences(
    String sessionId, {
    Map<String, Object?>? agentProfile,
    // 主动消息频率档（§3.10）：quiet / normal / chatty
    String? frequencyTier,
  }) async {
    final Uri uri = Uri.parse("$baseUrl/api/user-preferences");
    final Map<String, Object?> body = <String, Object?>{
      "sessionId": sessionId,
      "preferences": <String, Object?>{
        if (agentProfile != null) "agentProfile": agentProfile,
        if (frequencyTier != null)
          "proactivity": <String, Object?>{"frequencyTier": frequencyTier},
      },
    };
    final http.Response res = await _client
        .put(
          uri,
          headers: <String, String>{
            "Content-Type": "application/json",
            ...NbHttp.headersFor(uri),
          },
          body: jsonEncode(body),
        )
        .timeout(_timeout);
    if (res.statusCode != 200) {
      throw Exception("更新偏好失败: ${res.statusCode}");
    }
    final Map<String, dynamic> data =
        jsonDecode(res.body) as Map<String, dynamic>;
    final Object? prefs = data["preferences"];
    if (prefs is Map) {
      return prefs.cast<String, dynamic>();
    }
    return <String, dynamic>{};
  }
}
