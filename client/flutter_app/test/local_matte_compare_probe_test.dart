/// 端上抠图 vs 服务端抠图 对比探针（2026-12-04 验证用）。
///
/// 读 scratch/local_matte_probe.png（端上管线产物）与 app support 里的
/// 服务端抠图，统计尺寸/不透明占比/alpha 分布，并把两张图分别合成到
/// 白底输出到 scratch/，供视觉检查。
library;

import "dart:io";

import "package:image/image.dart" as img;
import "package:flutter_test/flutter_test.dart";

Future<img.Image?> _load(String path) async {
  final File f = File(path);
  if (!await f.exists()) return null;
  return img.decodeImage(await f.readAsBytes());
}

/// 图像叠到白底（防透明区渲染成黑底干扰目检），输出到 outPath。
Future<void> _flatten(img.Image src, String outPath) async {
  final img.Image flat = img.Image(
      width: src.width, height: src.height, numChannels: 3);
  for (int y = 0; y < src.height; y++) {
    for (int x = 0; x < src.width; x++) {
      final img.Pixel p = src.getPixel(x, y);
      final double a = p.a / 255.0;
      final double r = p.r * a + 255 * (1 - a);
      final double g = p.g * a + 255 * (1 - a);
      final double b = p.b * a + 255 * (1 - a);
      flat.setPixelRgba(x, y, r.toInt(), g.toInt(), b.toInt(), 255);
    }
  }
  await File(outPath).writeAsBytes(img.encodePng(flat));
}

/// 叠到品红底：白底图上透明与白色不可分辨，品红底能直接暴露 alpha 真实形状。
Future<void> _flattenMagenta(img.Image src, String outPath) async {
  final img.Image flat = img.Image(
      width: src.width, height: src.height, numChannels: 3);
  for (int y = 0; y < src.height; y++) {
    for (int x = 0; x < src.width; x++) {
      final img.Pixel p = src.getPixel(x, y);
      final double a = p.a / 255.0;
      final double r = p.r * a + 255 * (1 - a);
      final double g = p.g * a + 0 * (1 - a);
      final double b = p.b * a + 255 * (1 - a);
      flat.setPixelRgba(x, y, r.toInt(), g.toInt(), b.toInt(), 255);
    }
  }
  await File(outPath).writeAsBytes(img.encodePng(flat));
}

/// alpha 通道灰度图（黑=全透明，白=不透明）。
Future<void> _alphaGray(img.Image src, String outPath) async {
  final img.Image gray = img.Image(
      width: src.width, height: src.height, numChannels: 3);
  for (int y = 0; y < src.height; y++) {
    for (int x = 0; x < src.width; x++) {
      final int a = src.getPixel(x, y).a.toInt();
      gray.setPixelRgba(x, y, a, a, a, 255);
    }
  }
  await File(outPath).writeAsBytes(img.encodePng(gray));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test("端上抠图 vs 服务端抠图统计对比", () async {
    final img.Image? local = await _load(
        r"E:\ws-project\NextBot\scratch\local_matte_probe.png");
    final img.Image? server = await _load(
        r"C:\Users\Administrator\AppData\Roaming\top.nextbot\NEXTBOT"
        r"\digital-human-avatar-cutout-78e5478da0307e04.png");
    if (local == null || server == null) {
      // 验证机没有真实素材/产物：跳过而非失败（探针不进 CI 语义）。
      return;
    }

    String stats(String name, img.Image im) {
      int opaque = 0, semi = 0, transparent = 0;
      double alphaSum = 0;
      for (final img.Pixel p in im) {
        final int a = p.a.toInt();
        alphaSum += a;
        if (a > 200) {
          opaque++;
        } else if (a > 20) {
          semi++;
        } else {
          transparent++;
        }
      }
      final int total = im.width * im.height;
      final String s = "$name: ${im.width}x${im.height} "
          "不透明${(opaque / total * 100).toStringAsFixed(1)}% "
          "半透明${(semi / total * 100).toStringAsFixed(1)}% "
          "透明${(transparent / total * 100).toStringAsFixed(1)}% "
          "平均alpha ${(alphaSum / total).toStringAsFixed(1)}";
      // ignore: avoid_print
      print(s);
      return s;
    }

    stats("端上(local_matte_probe)", local);
    stats("服务端(cutout-78e5..)", server);

    await _flatten(local, r"E:\ws-project\NextBot\scratch\local_matte_on_white.png");
    await _flatten(server, r"E:\ws-project\NextBot\scratch\server_cutout_on_white.png");
    await _flattenMagenta(local, r"E:\ws-project\NextBot\scratch\local_matte_on_magenta.png");
    await _flattenMagenta(server, r"E:\ws-project\NextBot\scratch\server_cutout_on_magenta.png");
    await _alphaGray(local, r"E:\ws-project\NextBot\scratch\local_matte_alpha.png");
    await _alphaGray(server, r"E:\ws-project\NextBot\scratch\server_cutout_alpha.png");
    // ignore: avoid_print
    print("白底可视化已输出 scratch/local_matte_on_white.png / server_cutout_on_white.png");
  }, timeout: const Timeout(Duration(minutes: 3)));
}
