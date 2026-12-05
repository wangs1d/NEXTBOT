/// 端上抠图管线探针（2026-12-04 验证用，不进 CI 语义）。

library;

import "dart:typed_data";

///
/// 用真实本机头像跑 [DigitalHumanLocalMatte.matteFile] 全链路
/// （MediaPipe Selfie Segmenter → alpha 合成 → PNG），把产物写到
/// scratch/local_matte_probe.png，供与现有服务端抠图（同目录
/// `digital-human-avatar-cutout-<hash16>.png`）做像素/视觉对比。
///
/// 本机没有对应素材时直接 skip，不报错。

import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/digital_human_local_matte.dart";

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test("端上抠图管线：真实头像 → 透明 PNG 产物", () async {
    const String avatarPath =
        r"C:\Users\Administrator\AppData\Roaming\top.nextbot\NEXTBOT\digital-human-avatar.png";
    final File avatar = File(avatarPath);
    if (!await avatar.exists()) {
      // 测试机没有真实素材：跳过而非失败。
      return;
    }

    final Uint8List? png = await DigitalHumanLocalMatte.matteFile(avatarPath);
    expect(png, isNotNull, reason: "matteFile 不应返回 null（解码/模型应成功）");
    expect(png, isNotEmpty);

    final File out = File(r"E:\ws-project\NextBot\scratch\local_matte_probe.png");
    await out.parent.create(recursive: true);
    await out.writeAsBytes(png!);

    // 产物必须是合法 PNG（8 字节签名）。
    final List<int> head = png.sublist(0, 8);
    expect(
      head,
      equals(<int>[137, 80, 78, 71, 13, 10, 26, 10]),
      reason: "产物应为合法 PNG",
    );

    // ignore: avoid_print
    print("端上抠图产物: ${out.path} (${png.length} bytes)");
  }, timeout: const Timeout(Duration(minutes: 3)));
}
