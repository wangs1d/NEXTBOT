// 差量合成器单测：补丁格式解析 + 逐字节还原 + 校验失败路径。
// 与 scripts/release/make-apk-delta.mjs 同一格式（PAIDLT01），这里手工构造
// 小样本补丁，不依赖 Node 脚本。
import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/apk_delta_patcher.dart";

/// 补丁指令：从旧包拷 [length] 字节（起点 [offset]）
class _Copy {
  const _Copy(this.offset, this.length);
  final int offset;
  final int length;
}

/// 补丁指令：直接写入字面量
class _Add {
  const _Add(this.bytes);
  final List<int> bytes;
}

Uint8List _u32(int n) =>
    (ByteData(4)..setUint32(0, n, Endian.little)).buffer.asUint8List();

Uint8List _u64(int n) =>
    (ByteData(8)..setUint64(0, n, Endian.little)).buffer.asUint8List();

Uint8List _encodePatch({
  required int baseSize,
  required List<int> target,
  required List<Object> ops,
  String? shaOverride,
}) {
  final Uint8List headerBytes = utf8.encode(jsonEncode(<String, Object>{
    "baseSize": baseSize,
    "targetSize": target.length,
    "targetSha256": shaOverride ?? sha256.convert(target).toString(),
    "blockSize": 4096,
  }));
  final BytesBuilder out = BytesBuilder();
  out.add(ascii.encode(ApkDeltaPatcher.magic));
  out.add(_u32(headerBytes.length));
  out.add(headerBytes);
  for (final Object op in ops) {
    if (op is _Add) {
      out.add(<int>[0]);
      out.add(_u32(op.bytes.length));
      out.add(op.bytes);
    } else if (op is _Copy) {
      out.add(<int>[1]);
      out.add(_u64(op.offset));
      out.add(_u32(op.length));
    }
  }
  return out.toBytes();
}

void main() {
  late Directory dir;

  setUp(() async {
    dir = await Directory.systemTemp.createTemp("delta_patch_test");
  });

  tearDown(() async {
    if (dir.existsSync()) await dir.delete(recursive: true);
  });

  /// base[0..8192) 去掉中间 512 字节换成 0xAB，其余不变
  Uint8List buildBase() =>
      Uint8List.fromList(List<int>.generate(8192, (int i) => i % 251));

  Uint8List buildTarget(Uint8List base) {
    final Uint8List t = Uint8List.fromList(base);
    t.fillRange(4096, 4608, 0xAB);
    return t;
  }

  test("COPY + ADD 混合：还原结果逐字节等于目标", () async {
    final Uint8List base = buildBase();
    final Uint8List target = buildTarget(base);
    final File baseFile = File("${dir.path}/base.apk")..writeAsBytesSync(base);
    final File patchFile = File("${dir.path}/patch.bin")
      ..writeAsBytesSync(_encodePatch(
        baseSize: base.length,
        target: target,
        ops: <Object>[
          const _Copy(0, 4096),
          _Add(target.sublist(4096, 4608)),
          const _Copy(4608, 8192 - 4608),
        ],
      ));
    final File out = File("${dir.path}/out.apk");

    await ApkDeltaPatcher.apply(
      base: baseFile,
      patch: patchFile,
      target: out,
      expectedSha256: sha256.convert(target).toString(),
    );

    expect(out.existsSync(), isTrue);
    expect(out.readAsBytesSync(), target);
  });

  test("清单 sha256 不一致：抛 DeltaPatchException", () async {
    final Uint8List base = buildBase();
    final Uint8List target = buildTarget(base);
    final File baseFile = File("${dir.path}/base.apk")..writeAsBytesSync(base);
    final File patchFile = File("${dir.path}/patch.bin")
      ..writeAsBytesSync(_encodePatch(
        baseSize: base.length,
        target: target,
        ops: <Object>[
          const _Copy(0, 4096),
          _Add(target.sublist(4096, 4608)),
          const _Copy(4608, 8192 - 4608),
        ],
      ));

    await expectLater(
      ApkDeltaPatcher.apply(
        base: baseFile,
        patch: patchFile,
        target: File("${dir.path}/out.apk"),
        expectedSha256: sha256.convert(utf8.encode("not-the-target")).toString(),
      ),
      throwsA(isA<DeltaPatchException>()),
    );
  });

  test("旧包尺寸与补丁基线不符：抛 DeltaPatchException", () async {
    final Uint8List base = buildBase();
    final Uint8List target = buildTarget(base);
    final File baseFile = File("${dir.path}/base.apk")
      ..writeAsBytesSync(base.sublist(0, 4096));
    final File patchFile = File("${dir.path}/patch.bin")
      ..writeAsBytesSync(_encodePatch(
        baseSize: base.length,
        target: target,
        ops: <Object>[
          const _Copy(0, 4096),
          _Add(target.sublist(4096, 4608)),
          const _Copy(4608, 8192 - 4608),
        ],
      ));

    await expectLater(
      ApkDeltaPatcher.apply(
        base: baseFile,
        patch: patchFile,
        target: File("${dir.path}/out.apk"),
      ),
      throwsA(isA<DeltaPatchException>()),
    );
  });
}
