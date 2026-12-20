import "dart:convert";
import "dart:io";
import "dart:isolate";
import "dart:typed_data";

import "package:crypto/crypto.dart";

/// 安装包块级差分（blockmap）规划器（与 scripts/release/make-apk-blockmap.mjs
/// 同一格式）。
///
/// 2026-12-18 v2：从「固定 4KB 对齐块」升级为「内容定义分块（CDC / Gear 滚动
/// 哈希）」。固定块在 APK 插入大资产/压缩条目整体位移后会全部错位（实测
/// 0.2.11→0.2.12 加 SenseVoice 模型后复用率掉到 0%）；CDC 的切分边界由内容
/// 决定，同一段字节即使整体偏移也能重新对上，任意旧版本都能直达最新版。
///
/// blockmap 格式（小端）：
///   "NBAPKBM2" | u32 headerLen | header JSON(utf8) | chunkCount 条记录
///   header: { chunking:"cdc-gear1", minSize, avgSize, maxSize,
///             targetSize, targetSha256, chunkCount, hash:"sha256:8" }
///   每条记录 16 字节：u32 offset | u32 length | u64 hash
///   hash = sha256(该块实际字节) 前 8 字节按小端 u64 读取；分块算法见
///   [_planSync] 与 Node 脚本，两端必须逐位一致。
///
/// 规划结果 [BlockmapPlan.ops] 按目标文件顺序排列、覆盖整个目标：
///   - copy=true ：从旧包 [offset, offset+length) 拷贝
///   - copy=false：从新包地址以 HTTP Range 下载 [offset, offset+length)
/// 下载/拼接与最终校验由调用方（更新下载控制器）完成；合成结果必须整包
/// sha256 校验一致才会交给系统安装器，任何异常都会回落全量下载。
const String kBlockmapMagic = "NBAPKBM2";
const String kBlockmapChunking = "cdc-gear1";

/// 内容定义分块参数：最小 4KB、平均 16KB（mask=16383）、最大 64KB。
/// 平均块越大 blockmap 越小、扫描越快；越小则局部改动下载粒度越细。
const int kBlockmapCdcMinSize = 4096;
const int kBlockmapCdcAvgSize = 16384;
const int kBlockmapCdcMaxSize = 65536;

/// 缺失区间之间若只隔了不超过该长度的已命中块，直接并进区间一起拉，
/// 用多下几十~几百 KB 换更少的 Range 请求数（与 make-apk-blockmap.mjs 一致）。
const int kBlockmapMergeGap = 128 * 1024;

class BlockmapException implements Exception {
  const BlockmapException(this.message);

  final String message;

  @override
  String toString() => "BlockmapException: $message";
}

/// 规划出来的一段：拷贝（来自旧包）或下载（来自新包 URL）
class BlockmapOp {
  const BlockmapOp({
    required this.copy,
    required this.offset,
    required this.length,
  });

  /// true = 从旧包 [offset] 拷贝；false = 从新包 URL 的 [offset] 起 Range 下载
  final bool copy;
  final int offset;
  final int length;
}

class BlockmapPlan {
  const BlockmapPlan({
    required this.targetSize,
    required this.targetSha256,
    required this.ops,
    required this.copyBytes,
    required this.downloadBytes,
    required this.downloadRanges,
  });

  final int targetSize;
  final String targetSha256;
  final List<BlockmapOp> ops;
  final int copyBytes;
  final int downloadBytes;
  final int downloadRanges;
}

class _TargetChunk {
  const _TargetChunk(this.offset, this.length, this.hash);
  final int offset;
  final int length;
  final int hash;
}

/// Gear 滚动哈希查表：xorshift32(0x9e3779b9) 生成，Node 脚本用同一张表。
final Uint32List _kGearTable = _buildGearTable();

Uint32List _buildGearTable() {
  final Uint32List t = Uint32List(256);
  int x = 0x9e3779b9;
  for (int i = 0; i < 256; i += 1) {
    x ^= (x << 13) & 0xFFFFFFFF;
    x &= 0xFFFFFFFF;
    x ^= x >>> 17;
    x ^= (x << 5) & 0xFFFFFFFF;
    x &= 0xFFFFFFFF;
    t[i] = x;
  }
  return t;
}

class ApkBlockmapPatcher {
  const ApkBlockmapPatcher._();

  /// 扫描旧包 + 读 blockmap，生成按序拼接新包的执行计划（独立 isolate）。
  ///
  /// [expectedSha256] 非空时必须与 blockmap 头里的 targetSha256 一致，防止
  /// 清单与 blockmap 版本错配。旧包与 blockmap 完全无匹配（copyBytes == 0）
  /// 会抛 [BlockmapException]，由调用方回落全量下载。
  static Future<BlockmapPlan> plan({
    required File base,
    required File blockmap,
    String expectedSha256 = "",
  }) {
    return Isolate.run(
      () => _planSync(base.path, blockmap.path, expectedSha256),
    );
  }

  static BlockmapPlan _planSync(
    String basePath,
    String blockmapPath,
    String expectedSha256,
  ) {
    final Uint8List bytes = File(blockmapPath).readAsBytesSync();
    if (bytes.length < kBlockmapMagic.length + 4) {
      throw const BlockmapException("blockmap 文件损坏：长度不足");
    }
    if (String.fromCharCodes(
            bytes.sublist(0, kBlockmapMagic.length)) !=
        kBlockmapMagic) {
      throw const BlockmapException("blockmap 格式不匹配");
    }
    final ByteData view = ByteData.sublistView(bytes);
    int pos = kBlockmapMagic.length;
    final int headerLen = view.getUint32(pos, Endian.little);
    pos += 4;
    if (headerLen <= 0 || pos + headerLen > bytes.length) {
      throw const BlockmapException("blockmap 文件损坏：头部越界");
    }
    final Object? decoded =
        jsonDecode(utf8.decode(bytes.sublist(pos, pos + headerLen)));
    if (decoded is! Map<String, dynamic>) {
      throw const BlockmapException("blockmap 头部不是合法 JSON");
    }
    pos += headerLen;
    final String chunking = decoded["chunking"]?.toString() ?? "";
    final int minSize = (decoded["minSize"] as num?)?.toInt() ?? 0;
    final int avgSize = (decoded["avgSize"] as num?)?.toInt() ?? 0;
    final int maxSize = (decoded["maxSize"] as num?)?.toInt() ?? 0;
    final int targetSize = (decoded["targetSize"] as num?)?.toInt() ?? -1;
    final String targetSha = decoded["targetSha256"]?.toString() ?? "";
    final int chunkCount = (decoded["chunkCount"] as num?)?.toInt() ?? -1;
    final String hashAlgo = decoded["hash"]?.toString() ?? "";
    if (chunking != kBlockmapChunking) {
      throw BlockmapException("不支持的 blockmap 分块算法: $chunking");
    }
    if (hashAlgo != "sha256:8") {
      throw BlockmapException("不支持的块哈希算法: $hashAlgo");
    }
    _validateChunkParams(minSize, avgSize, maxSize);
    if (targetSize <= 0 || targetSha.isEmpty || chunkCount <= 0) {
      throw const BlockmapException("blockmap 头部字段缺失");
    }
    if (expectedSha256.isNotEmpty && expectedSha256 != targetSha) {
      throw const BlockmapException("blockmap 目标校验值与清单不一致");
    }
    final int recordsStart = pos;
    final int recordsEnd = recordsStart + chunkCount * 16;
    if (recordsEnd > bytes.length) {
      throw const BlockmapException("blockmap 文件损坏：分块表越界");
    }
    final List<_TargetChunk> chunks = <_TargetChunk>[];
    int expectedOffset = 0;
    for (int i = 0; i < chunkCount; i += 1) {
      final int rec = recordsStart + i * 16;
      final int offset = view.getUint32(rec, Endian.little);
      final int length = view.getUint32(rec + 4, Endian.little);
      final int hash = view.getUint64(rec + 8, Endian.little);
      if (offset != expectedOffset ||
          length <= 0 ||
          length > maxSize ||
          offset + length > targetSize) {
        throw const BlockmapException("blockmap 分块表不连续或越界");
      }
      chunks.add(_TargetChunk(offset, length, hash));
      expectedOffset = offset + length;
    }
    if (expectedOffset != targetSize) {
      throw const BlockmapException("blockmap 分块总长度与目标不一致");
    }

    // 1) 扫描旧包：用同一 CDC 算法切块并建 hash -> (offset,length) 索引
    final File baseFile = File(basePath);
    if (!baseFile.existsSync()) {
      throw const BlockmapException("旧安装包不存在");
    }
    final int baseSize = baseFile.lengthSync();
    if (baseSize < minSize) {
      throw const BlockmapException("旧安装包过小，无法作为差分基线");
    }
    final Map<int, int> baseOffsets = <int, int>{};
    final Map<int, int> baseLengths = <int, int>{};
    final Uint8List chunkBuf = Uint8List(maxSize);
    final Uint8List readBuf = Uint8List(1 << 20);
    final int mask = avgSize - 1;
    final RandomAccessFile baseRaf = baseFile.openSync();
    try {
      int filePos = 0;
      int chunkLen = 0;
      int h = 0;
      void recordChunk() {
        final int hash = _hashOf(Uint8List.sublistView(chunkBuf, 0, chunkLen));
        if (!baseOffsets.containsKey(hash)) {
          baseOffsets[hash] = filePos - chunkLen;
          baseLengths[hash] = chunkLen;
        }
        chunkLen = 0;
        h = 0;
      }

      while (true) {
        final int n = baseRaf.readIntoSync(readBuf, 0, readBuf.length);
        if (n <= 0) break;
        for (int j = 0; j < n; j += 1) {
          final int b = readBuf[j];
          chunkBuf[chunkLen] = b;
          chunkLen += 1;
          h = ((h << 1) + _kGearTable[b]) & 0xFFFFFFFF;
          filePos += 1;
          if (chunkLen >= maxSize ||
              (chunkLen >= minSize && (h & mask) == 0)) {
            recordChunk();
          }
        }
      }
      if (chunkLen > 0) recordChunk();
    } finally {
      baseRaf.closeSync();
    }

    // 2) 目标每个分块查旧包命中（hash + 长度都一致才算命中）
    final int count = chunks.length;
    final List<int> hits = List<int>.filled(count, -1);
    for (int i = 0; i < count; i += 1) {
      final _TargetChunk c = chunks[i];
      final int? off = baseOffsets[c.hash];
      if (off != null && baseLengths[c.hash] == c.length) hits[i] = off;
    }

    // 3) 连续缺失块成段，再把「间隙 <= mergeGap」的缺失段并在一起
    final List<List<int>> missingRuns = <List<int>>[];
    {
      int start = -1;
      for (int i = 0; i < count; i += 1) {
        if (hits[i] < 0) {
          if (start < 0) start = i;
        } else if (start >= 0) {
          missingRuns.add(<int>[start, i]);
          start = -1;
        }
      }
      if (start >= 0) missingRuns.add(<int>[start, count]);
    }
    final List<List<int>> mergedRuns = <List<int>>[];
    for (final List<int> run in missingRuns) {
      if (mergedRuns.isNotEmpty) {
        final int prevEnd = mergedRuns.last[1];
        final int prevEndByte =
            prevEnd < count ? chunks[prevEnd].offset : targetSize;
        final int runStartByte = chunks[run[0]].offset;
        if (runStartByte - prevEndByte <= kBlockmapMergeGap) {
          mergedRuns.last[1] = run[1];
          continue;
        }
      }
      mergedRuns.add(<int>[run[0], run[1]]);
    }

    // 4) 按目标顺序产出操作：拷贝段（旧包内连续的命中块合成一条）与下载段交错
    final List<BlockmapOp> ops = <BlockmapOp>[];
    int copyBytes = 0;
    int downloadBytes = 0;
    int downloadRanges = 0;
    int i = 0;
    int r = 0;
    while (i < count) {
      final bool atDownload = r < mergedRuns.length && i == mergedRuns[r][0];
      if (atDownload) {
        final int startByte = chunks[mergedRuns[r][0]].offset;
        final int endIdx = mergedRuns[r][1];
        final int endByte = endIdx < count ? chunks[endIdx].offset : targetSize;
        ops.add(BlockmapOp(
          copy: false,
          offset: startByte,
          length: endByte - startByte,
        ));
        downloadBytes += endByte - startByte;
        downloadRanges += 1;
        i = endIdx;
        r += 1;
      } else {
        final int baseOff = hits[i];
        if (baseOff < 0) {
          throw const BlockmapException("blockmap 规划状态异常");
        }
        int len = chunks[i].length;
        i += 1;
        // 目标位置连续、旧包位置也连续的命中块合并成一条拷贝
        while (i < count &&
            !(r < mergedRuns.length && i == mergedRuns[r][0]) &&
            hits[i] >= 0 &&
            hits[i] == baseOff + len) {
          len += chunks[i].length;
          i += 1;
        }
        ops.add(BlockmapOp(copy: true, offset: baseOff, length: len));
        copyBytes += len;
      }
    }
    // 不变量：ops 必须按目标顺序无缝覆盖整个文件。
    // 注意 copy 操作的 offset 是旧包内偏移，不要求等于目标游标；
    // download 操作的 offset 是新包 URL 上的 Range 偏移，必须等于目标游标。
    int cursor = 0;
    for (final BlockmapOp op in ops) {
      if (op.length <= 0) {
        throw const BlockmapException("blockmap 规划结果包含非法分段");
      }
      if (op.copy) {
        if (op.offset < 0 || op.offset + op.length > baseSize) {
          throw const BlockmapException("blockmap 拷贝偏移越界");
        }
      } else if (op.offset != cursor) {
        throw const BlockmapException("blockmap 下载区间未对齐目标顺序");
      }
      cursor += op.length;
    }
    if (cursor != targetSize) {
      throw const BlockmapException("blockmap 规划结果长度与目标不一致");
    }
    if (copyBytes == 0) {
      throw const BlockmapException("旧安装包没有任何可复用块");
    }
    return BlockmapPlan(
      targetSize: targetSize,
      targetSha256: targetSha,
      ops: ops,
      copyBytes: copyBytes,
      downloadBytes: downloadBytes,
      downloadRanges: downloadRanges,
    );
  }

  /// 测试/校验辅助：按与 Node 脚本相同的 CDC 格式构造 blockmap
  /// （生产环境 blockmap 由 scripts/release/make-apk-blockmap.mjs 生成）。
  static Uint8List buildBlockmapBytes(
    Uint8List target, {
    int minSize = kBlockmapCdcMinSize,
    int avgSize = kBlockmapCdcAvgSize,
    int maxSize = kBlockmapCdcMaxSize,
  }) {
    _validateChunkParams(minSize, avgSize, maxSize);
    if (target.isEmpty) {
      throw const BlockmapException("目标文件为空");
    }
    final List<_TargetChunk> chunks = <_TargetChunk>[];
    final int mask = avgSize - 1;
    int chunkStart = 0;
    int h = 0;
    for (int i = 0; i < target.length; i += 1) {
      h = ((h << 1) + _kGearTable[target[i]]) & 0xFFFFFFFF;
      final int len = i + 1 - chunkStart;
      if (len >= maxSize || (len >= minSize && (h & mask) == 0)) {
        final int hash =
            _hashOf(Uint8List.sublistView(target, chunkStart, i + 1));
        chunks.add(_TargetChunk(chunkStart, len, hash));
        chunkStart = i + 1;
        h = 0;
      }
    }
    if (chunkStart < target.length) {
      final int hash =
          _hashOf(Uint8List.sublistView(target, chunkStart, target.length));
      chunks.add(_TargetChunk(chunkStart, target.length - chunkStart, hash));
    }
    final Uint8List header = utf8.encode(jsonEncode(<String, Object>{
      "chunking": kBlockmapChunking,
      "minSize": minSize,
      "avgSize": avgSize,
      "maxSize": maxSize,
      "targetSize": target.length,
      "targetSha256": sha256.convert(target).toString(),
      "chunkCount": chunks.length,
      "hash": "sha256:8",
    }));
    final BytesBuilder out = BytesBuilder();
    out.add(ascii.encode(kBlockmapMagic));
    out.add((ByteData(4)..setUint32(0, header.length, Endian.little))
        .buffer
        .asUint8List());
    out.add(header);
    final ByteData rec = ByteData(16);
    for (final _TargetChunk c in chunks) {
      rec.setUint32(0, c.offset, Endian.little);
      rec.setUint32(4, c.length, Endian.little);
      rec.setUint64(8, c.hash, Endian.little);
      out.add(rec.buffer.asUint8List());
    }
    return out.toBytes();
  }

  static void _validateChunkParams(int minSize, int avgSize, int maxSize) {
    if (minSize < 512 ||
        avgSize < minSize ||
        maxSize < avgSize ||
        maxSize > (1 << 20) ||
        (avgSize & (avgSize - 1)) != 0) {
      throw const BlockmapException("blockmap 分块参数非法");
    }
  }

  static int _hashOf(Uint8List block) {
    final List<int> b = sha256.convert(block).bytes;
    return (b[0]) |
        (b[1] << 8) |
        (b[2] << 16) |
        (b[3] << 24) |
        (b[4] << 32) |
        (b[5] << 40) |
        (b[6] << 48) |
        (b[7] << 56);
  }

  /// 大文件 sha256（独立 isolate，避免卡 UI）
  static Future<String> sha256OfFile(File file) {
    final String path = file.path;
    return Isolate.run(() async {
      return (await sha256.bind(File(path).openRead()).first).toString();
    });
  }
}