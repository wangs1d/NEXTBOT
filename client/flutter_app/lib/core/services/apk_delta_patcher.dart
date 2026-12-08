import "dart:convert";
import "dart:io";
import "dart:isolate";
import "dart:typed_data";

import "package:crypto/crypto.dart";

/// 安装包差量合成（与 scripts/release/make-apk-delta.mjs 同一补丁格式）。
///
/// 格式（小端）：
///   "PAIDLT01" | u32 headerLen | header JSON | 指令流
///   header: { baseSize, targetSize, targetSha256, blockSize }
///   指令 0：ADD  u32 len + len 字节
///   指令 1：COPY u64 offset + u32 len
///
/// 纯 Dart 实现：链路里不引入原生库/NDK，客户端只需能读写文件。合成结果是
/// 逐字节等于发版方产物的完整 APK，签名原样保留，可直接交系统安装器。
///
/// 合成放在独立 isolate 里跑：160MB 级的读改写若压在主 isolate 上会卡住
/// 动画与手势；失败只抛 [DeltaPatchException]，由调用方决定回落全量。
class ApkDeltaPatcher {
  const ApkDeltaPatcher._();

  static const String magic = "PAIDLT01";

  /// [expectedSha256] 为空表示不校验（仍会校验尺寸与补丁头里的 targetSha256）。
  static Future<void> apply({
    required File base,
    required File patch,
    required File target,
    String expectedSha256 = "",
  }) {
    return Isolate.run(
      () => _applySync(
        base.path,
        patch.path,
        target.path,
        expectedSha256,
      ),
    );
  }

  static void _applySync(
    String basePath,
    String patchPath,
    String targetPath,
    String expectedSha256,
  ) {
    final Uint8List bytes = File(patchPath).readAsBytesSync();
    if (bytes.length < 12) {
      throw const DeltaPatchException("补丁文件损坏：长度不足");
    }
    if (String.fromCharCodes(bytes.sublist(0, magic.length)) != magic) {
      throw const DeltaPatchException("补丁格式不匹配");
    }
    final ByteData view = ByteData.sublistView(bytes);
    int pos = magic.length;
    final int headerLen = view.getUint32(pos, Endian.little);
    pos += 4;
    if (pos + headerLen > bytes.length) {
      throw const DeltaPatchException("补丁文件损坏：头部越界");
    }
    final Map<String, dynamic> header =
        jsonDecode(utf8.decode(bytes.sublist(pos, pos + headerLen)))
            as Map<String, dynamic>;
    pos += headerLen;
    final int baseSize = (header["baseSize"] as num?)?.toInt() ?? -1;
    final int targetSize = (header["targetSize"] as num?)?.toInt() ?? -1;
    final String targetSha = header["targetSha256"]?.toString() ?? "";
    if (targetSize < 0 || baseSize < 0) {
      throw const DeltaPatchException("补丁头部字段缺失");
    }

    final RandomAccessFile base = File(basePath).openSync();
    final RandomAccessFile out = File(targetPath).openSync(mode: FileMode.write);
    final _DigestCapture capture = _DigestCapture();
    final ByteConversionSink sink = sha256.startChunkedConversion(capture);
    int written = 0;
    try {
      if (base.lengthSync() != baseSize) {
        throw const DeltaPatchException("旧安装包与补丁基线不一致");
      }
      final Uint8List copyBuffer = Uint8List(1 << 20);
      while (pos < bytes.length) {
        final int op = bytes[pos++];
        if (op == 0) {
          if (pos + 4 > bytes.length) {
            throw const DeltaPatchException("补丁指令越界");
          }
          final int len = view.getUint32(pos, Endian.little);
          pos += 4;
          if (pos + len > bytes.length) {
            throw const DeltaPatchException("补丁指令越界");
          }
          final Uint8List chunk = Uint8List.sublistView(bytes, pos, pos + len);
          out.writeFromSync(chunk);
          sink.add(chunk);
          written += len;
          pos += len;
        } else if (op == 1) {
          if (pos + 12 > bytes.length) {
            throw const DeltaPatchException("补丁指令越界");
          }
          final int offset = view.getUint64(pos, Endian.little);
          pos += 8;
          final int len = view.getUint32(pos, Endian.little);
          pos += 4;
          if (offset + len > baseSize) {
            throw const DeltaPatchException("补丁引用了超出旧包的范围");
          }
          base.setPositionSync(offset);
          int remaining = len;
          while (remaining > 0) {
            final int n = remaining < copyBuffer.length
                ? remaining
                : copyBuffer.length;
            final int read = base.readIntoSync(copyBuffer, 0, n);
            if (read <= 0) {
              throw const DeltaPatchException("读取旧安装包失败");
            }
            out.writeFromSync(copyBuffer, 0, read);
            sink.add(Uint8List.sublistView(copyBuffer, 0, read));
            remaining -= read;
            written += read;
          }
        } else {
          throw DeltaPatchException("未知补丁指令 $op");
        }
      }
    } finally {
      base.closeSync();
      out.closeSync();
      sink.close();
    }

    if (written != targetSize) {
      throw const DeltaPatchException("合成结果尺寸不符");
    }
    final String actual = capture.value?.toString() ?? "";
    if (targetSha.isNotEmpty && actual != targetSha) {
      throw const DeltaPatchException("合成结果校验失败");
    }
    if (expectedSha256.isNotEmpty && actual != expectedSha256) {
      throw const DeltaPatchException("合成结果与清单校验不一致");
    }
  }
}

class DeltaPatchException implements Exception {
  const DeltaPatchException(this.message);

  final String message;

  @override
  String toString() => "DeltaPatchException: $message";
}

/// 收集 `Hash.startChunkedConversion` 产出的单个 Digest。
class _DigestCapture implements Sink<Digest> {
  Digest? value;

  @override
  void add(Digest data) => value = data;

  @override
  void close() {}
}
