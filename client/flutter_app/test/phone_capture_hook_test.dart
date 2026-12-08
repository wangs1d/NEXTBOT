// 统一本地数据源 hook 通道回归：原生 onLocalDataChanged(kind) → Dart 流。
// 不发真实网络，直接向 MethodChannel 注入平台消息。
library;

import "dart:async";

import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/phone_capture_service.dart";

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<void> deliver(String kind) async {
    await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .handlePlatformMessage(
      "pai/phone_msg_events",
      const StandardMethodCodec().encodeMethodCall(
        MethodCall("onLocalDataChanged", <String, dynamic>{"kind": kind}),
      ),
      (ByteData? _) {},
    );
    await Future<void>.delayed(Duration.zero);
  }

  test("onLocalDataChanged：kind 原样透传到 Dart 统一 hook 流", () async {
    final PhoneCaptureService service = PhoneCaptureService.instance;
    service.ensureInitialized();
    final List<String> received = <String>[];
    final StreamSubscription<String> sub =
        service.onLocalDataChanged.listen(received.add);

    await deliver("sms");
    await deliver("call_log");

    expect(received, <String>["sms", "call_log"]);
    await sub.cancel();
  });

  test("onLocalDataChanged：空 kind 不进入 hook 流（不猜数据源）", () async {
    final PhoneCaptureService service = PhoneCaptureService.instance;
    service.ensureInitialized();
    final List<String> received = <String>[];
    final StreamSubscription<String> sub =
        service.onLocalDataChanged.listen(received.add);

    await deliver("");
    await deliver("sms");

    expect(received, <String>["sms"]);
    await sub.cancel();
  });
}
