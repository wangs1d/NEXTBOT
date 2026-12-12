import "dart:convert";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "nb_http.dart";

/// 云端 byok 保存入口（`POST /api/service-config/model-binding`）。
///
/// 服务端在同一次请求里完成「有效性校验 → 按 actor 绑定」并同步回结果：
///  - 200 + ok → 已绑定（可能带 warning：模型名不在 /models 清单里）；
///  - 400 + error → 未保存，`error` 是可直接展示给用户的原因（如「API Key 无效」）。
///
/// 走 HTTP 而不是只靠 session.init 的旁路上送：后者是先写本机再 reannounce，
/// 失败只能变成一条聊天错误帧，设置页会一直显示「已保存并生效」。
class CloudModelBindingApi {
  /// 服务端探测最长 ~8s（/models）+ 兜底对话探针 ~20s，留出网络余量。
  static const Duration _timeout = Duration(seconds: 35);

  static Future<CloudModelBindingResult> save({
    required String baseUrl,
    required String apiKey,
    required String model,
  }) async {
    try {
      final http.Response res = await NbHttp.post(
            Uri.parse("${ApiConfig.httpBase}/api/service-config/model-binding"),
            headers: <String, String>{"Content-Type": "application/json"},
            body: jsonEncode(<String, dynamic>{
              "baseUrl": baseUrl,
              "apiKey": apiKey,
              "model": model,
              ...ApiConfig.accountAuthQuery,
            }),
          )
          .timeout(_timeout);
      Map<String, dynamic> body = <String, dynamic>{};
      try {
        body = (jsonDecode(utf8.decode(res.bodyBytes)) as Map).cast<String, dynamic>();
      } catch (_) {
        // 非 JSON（网关错误页）：下面按状态码给通用提示
      }
      if (res.statusCode == 200 && body["ok"] == true) {
        return CloudModelBindingResult.ok(warning: body["warning"]?.toString());
      }
      if (res.statusCode == 404 || res.statusCode == 503) {
        // 旧服务端没接这条路由/绑定仓未接线：调用方退回「本机保存 + reannounce」
        return const CloudModelBindingResult.fail(
          "服务端未启用保存前校验",
          code: "UNSUPPORTED",
        );
      }
      return CloudModelBindingResult.fail(
        body["error"]?.toString() ?? "保存失败（HTTP ${res.statusCode}）",
        code: body["code"]?.toString(),
      );
    } catch (e) {
      return CloudModelBindingResult.fail("保存失败：$e");
    }
  }
}

class CloudModelBindingResult {
  const CloudModelBindingResult.ok({this.warning})
      : ok = true,
        error = null,
        code = null;

  const CloudModelBindingResult.fail(this.error, {this.code})
      : ok = false,
        warning = null;

  final bool ok;
  final String? warning;
  final String? error;
  final String? code;

  /// 服务端没这条能力（旧部署）：调用方应退回本地保存路径。
  bool get unsupported => code == "UNSUPPORTED";
}
