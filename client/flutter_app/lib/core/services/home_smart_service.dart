import "dart:convert";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "ha_mdns_discovery.dart";
import "nb_http.dart";

/// 手机端「智能家居」连接 API（2026-12-22）。
///
/// 对应服务端 `server/src/routes/http/home.ts`：
///   - GET  /api/home/status               卡片状态（未连接 / 已连接 · N 个设备 / 需重新授权）
///   - POST /api/home/oauth/start          探活 HA + 生成 authorize_url（PKCE/state）
///   - POST /api/home/oauth/exchange       WebView 拦截到 code 后换 token 并落盘（服务端自动续期）
///   - GET  /api/home/brand?brand=米家     厂商账号绑定：一步直达 HA 配置向导的深链 + 绑定状态
class HomeSmartService {
  HomeSmartService._();

  static final HomeSmartService instance = HomeSmartService._();

  static Uri _uri(String path, [Map<String, String>? query]) {
    final Uri base = Uri.parse("${ApiConfig.httpBase}$path");
    final Map<String, String> qp = <String, String>{
      ...ApiConfig.accountAuthQuery,
      ...?query,
    };
    return base.replace(queryParameters: qp);
  }

  static Map<String, dynamic> _decode(http.Response res) {
    try {
      final Object? j = jsonDecode(utf8.decode(res.bodyBytes));
      if (j is Map<String, dynamic>) return j;
    } catch (_) {}
    return <String, dynamic>{
      "ok": false,
      "error": "服务返回异常（HTTP ${res.statusCode}）"
    };
  }

  /// 卡片状态
  Future<Map<String, dynamic>> status({bool force = false}) async {
    try {
      final http.Response res = await NbHttp.get(
        _uri("/api/home/status",
            force ? <String, String>{"refresh": "1"} : null),
      ).timeout(const Duration(seconds: 8));
      return _decode(res);
    } catch (_) {
      return <String, dynamic>{"ok": false};
    }
  }

  /// 第 1 步：校验 HA 地址并生成 OAuth 授权链接
  Future<Map<String, dynamic>> startOAuth(String url) async {
    try {
      final http.Response res = await NbHttp.post(
        _uri("/api/home/oauth/start"),
        headers: <String, String>{"Content-Type": "application/json"},
        body: jsonEncode(<String, dynamic>{
          "url": url,
          ...ApiConfig.accountAuthQuery,
        }),
      ).timeout(const Duration(seconds: 20));
      return _decode(res);
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "连接请求失败：$e"};
    }
  }

  /// 第 2 步：用回调里的 code + state 换 token（服务端完成并落盘）
  Future<Map<String, dynamic>> exchangeCode(
      {required String code, required String state}) async {
    try {
      final http.Response res = await NbHttp.post(
        _uri("/api/home/oauth/exchange"),
        headers: <String, String>{"Content-Type": "application/json"},
        body: jsonEncode(<String, dynamic>{
          "code": code,
          "state": state,
          ...ApiConfig.accountAuthQuery,
        }),
      ).timeout(const Duration(seconds: 20));
      return _decode(res);
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "授权换票失败：$e"};
    }
  }

  /// 第 3 步：厂商账号绑定信息（复用 home.link：已绑定状态 / 一步直达配置向导深链 / 步骤）
  Future<Map<String, dynamic>> brand(String brand) async {
    try {
      final http.Response res = await NbHttp.get(
              _uri("/api/home/brand", <String, String>{"brand": brand}))
          .timeout(const Duration(seconds: 15));
      return _decode(res);
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "查询绑定状态失败：$e"};
    }
  }

  /// 删除本用户的 HA 配置，并尽力撤销 HA 侧 refresh token。
  Future<Map<String, dynamic>> disconnect() async {
    try {
      final http.Response res = await NbHttp.post(
        _uri("/api/home/disconnect"),
        headers: <String, String>{"Content-Type": "application/json"},
        body: jsonEncode(<String, dynamic>{...ApiConfig.accountAuthQuery}),
      ).timeout(const Duration(seconds: 15));
      return _decode(res);
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "断开请求失败：$e"};
    }
  }

  /// 局域网 mDNS 发现 HA 实例
  Future<List<HaDiscoveredInstance>> discoverHa(
      {Duration timeout = const Duration(seconds: 3)}) {
    return discoverHomeAssistant(timeout: timeout);
  }
}
