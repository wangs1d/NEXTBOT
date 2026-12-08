import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/services/digital_human_avatar_store.dart";

import "helpers/temp_path_provider.dart";

/// 本地数字人头像必须按 User ID 隔离（2026-12-08）：
/// A 账号的头像文件只能落在 A 的目录里，切到 B 后既不可见，也不会被当成
/// B 的本地素材（例如云端空缺时反向补推）。
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test("本地头像按 actor 分目录：切换账号不可见、互不覆盖", () async {
    PathProviderPlatform.instance = TempPathProviderPlatform();

    final List<int> bytesA = List<int>.generate(64, (int i) => i);
    final List<int> bytesB = List<int>.generate(64, (int i) => 255 - i);

    ApiConfig.runtimeUserId = "alice@example.com";
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    await store.setBytes(bytesA);
    final String? pathA = store.currentPath;
    expect(pathA, isNotNull);

    // 切到 B：当前头像必须变空，A 的文件仍在 A 自己的目录里。
    ApiConfig.runtimeUserId = "bob@example.com";
    await store.switchActor();
    expect(store.currentPath, isNull);
    expect(await File(pathA!).exists(), isTrue);

    // B 上传自己的头像：目录与 A 必须不同。
    await store.setBytes(bytesB);
    final String? pathB = store.currentPath;
    expect(pathB, isNotNull);
    expect(File(pathB!).parent.path, isNot(File(pathA).parent.path));

    // 切回 A：拿到的还是 A 原来那张，字节未被 B 覆盖。
    ApiConfig.runtimeUserId = "alice@example.com";
    await store.switchActor();
    expect(store.currentPath, pathA);
    expect(await File(pathA).readAsBytes(), bytesA);
  });

  test("旧账号在飞的云端结果不会写进新账号目录", () async {
    PathProviderPlatform.instance = TempPathProviderPlatform();

    ApiConfig.runtimeUserId = "carol@example.com";
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    await store.setBytes(List<int>.generate(32, (int i) => i));
    final String? pathCarol = store.currentPath;
    expect(pathCarol, isNotNull);

    ApiConfig.runtimeUserId = "dave@example.com";
    await store.switchActor();

    // 模拟 carol 的云端响应晚到：expectedActor 对不上，必须丢弃。
    final bool adopted = await store.adoptIfChanged(
      List<int>.filled(32, 7),
      expectedActor: "carol@example.com",
    );
    expect(adopted, isFalse);
    expect(store.currentPath, isNull);
    expect(await File(pathCarol!).readAsBytes(),
        List<int>.generate(32, (int i) => i));
  });
}
