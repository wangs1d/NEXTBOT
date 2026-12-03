// 续期去重回归（2026-11-30「桌面端一登录就退出」）：
// HTTP 401 与 WS TOKEN_INVALID 两路会同时调 AccessAuthApi.refresh()。
// 若各自拿同一枚旧 token 换一次，服务端原地轮换后后到的请求必 401，
// 客户端据此清凭据回登录页。锁必须下沉到 AccessAuthApi 且跨实例共享。
library;

import "dart:convert";
import "dart:io";

import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:nextbot/core/services/access_auth_api.dart";

http.Response _json(Object body, int status) =>
    http.Response.bytes(utf8.encode(jsonEncode(body)), status);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  // path_provider 在纯 Dart 测试里无平台实现，凭据落盘改指临时目录。
  final Directory tmp = Directory.systemTemp.createTempSync("nb-refresh-test-");
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
    const MethodChannel("plugins.flutter.io/path_provider"),
    (MethodCall call) async {
      if (call.method == "getApplicationSupportDirectory") return tmp.path;
      return null;
    },
  );
  tearDownAll(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
      const MethodChannel("plugins.flutter.io/path_provider"),
      null,
    );
    if (tmp.existsSync()) tmp.deleteSync(recursive: true);
  });

  const String baseUrl = "http://refresh-dedupe.test";

  setUp(() async {
    await AccessCredentialStore.instance.save(
      const AccessDeviceBinding(token: "old-token", userId: "owner@example.com"),
    );
  });

  tearDown(() async {
    await AccessCredentialStore.instance.clear();
  });

  test("并发续期：两路调用共用同一次请求，只写一次新凭据", () async {
    int calls = 0;
    final http.Client client = MockClient((http.Request req) async {
      calls++;
      expect(req.url.path, "/api/auth/refresh");
      expect(jsonDecode(req.body)["token"], "old-token");
      await Future<void>.delayed(const Duration(milliseconds: 60));
      return _json(<String, dynamic>{
        "ok": true,
        "token": "new-token-$calls",
        "tokenId": "at_new",
        "userId": "owner@example.com",
        "deviceId": "inst_test",
        "expiresAt": DateTime.now().add(const Duration(days: 90)).millisecondsSinceEpoch,
      }, 200);
    });

    // 两个独立实例（模拟 HTTP 出口与 WS 服务各持一个）同时打续期。
    final Future<AccessAuthResult<bool>> a =
        AccessAuthApi(baseUrl: baseUrl, client: client).refresh();
    final Future<AccessAuthResult<bool>> b =
        AccessAuthApi(baseUrl: baseUrl, client: client).refresh();
    final List<AccessAuthResult<bool>> results = await Future.wait(<Future<AccessAuthResult<bool>>>[a, b]);

    expect(calls, 1, reason: "同一 baseUrl 的并发续期必须去重到一次请求");
    expect(results.every((AccessAuthResult<bool> r) => r.ok), isTrue);
    expect(AccessCredentialStore.instance.token, "new-token-1");
  });

  test("401 后短退避重试：一次失败不当场判登录失效", () async {
    int calls = 0;
    final http.Client client = MockClient((http.Request _) async {
      calls++;
      if (calls == 1) {
        return _json(<String, dynamic>{
          "ok": false,
          "code": "TOKEN_INVALID",
          "error": "本机访问凭据已失效，请重新登录",
        }, 401);
      }
      return _json(<String, dynamic>{
        "ok": true,
        "token": "retry-token",
        "userId": "owner@example.com",
        "deviceId": "inst_test",
        "expiresAt": 0,
      }, 200);
    });
    final AccessAuthApi api = AccessAuthApi(baseUrl: baseUrl, client: client);
    final AccessAuthResult<bool> result = await api.refresh();
    expect(result.ok, isTrue, reason: "单次 401 应被重试覆盖");
    expect(calls, 2);
    expect(AccessCredentialStore.instance.token, "retry-token");
  });

  test("续期完成后锁释放：下一次调用能再次发起请求", () async {
    int calls = 0;
    final http.Client client = MockClient((http.Request _) async {
      calls++;
      return _json(<String, dynamic>{
        "ok": true,
        "token": "token-$calls",
        "userId": "owner@example.com",
        "expiresAt": 0,
      }, 200);
    });
    final AccessAuthApi api = AccessAuthApi(baseUrl: baseUrl, client: client);
    expect((await api.refresh()).ok, isTrue);
    expect((await api.refresh()).ok, isTrue);
    expect(calls, 2, reason: "锁只在 in-flight 期间生效，不能永久挡住后续续期");
  });
}
