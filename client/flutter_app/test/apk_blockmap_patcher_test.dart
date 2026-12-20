// 块级差分规划器单测：CDC blockmap 解析、缺失区间合并、规划结果还原逐字节
// 一致、校验失败路径。blockmap 由 ApkBlockmapPatcher.buildBlockmapBytes 按与
// Node 发布脚本相同的 CDC 格式生成（小参数版本，便于覆盖边界）。
import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/services/apk_blockmap_patcher.dart";

/// 测试用小参数：min=512 / avg=1024 / max=2048，格式与生产完全一致，
/// 只是分块更细，便于在小样本上验证 CDC 边界与合并逻辑。
const int _tMin = 512;
const int _tAvg = 1024;
const int _tMax = 2048;

/// 按 make-apk-blockmap.mjs 的 CDC 格式构造 blockmap
Uint8List buildBlockmap(Uint8List target) =>
    ApkBlockmapPatcher.buildBlockmapBytes(
      target,
      minSize: _tMin,
      avgSize: _tAvg,
      maxSize: _tMax,
    );

/// 按规划结果从 base 拷贝 + 从 target 对应偏移取缺失字节，还原出合成结果
Uint8List applyPlan(Uint8List base, Uint8List target, BlockmapPlan plan) {
  final BytesBuilder out = BytesBuilder();
  for (final BlockmapOp op in plan.ops) {
    if (op.copy) {
      out.add(base.sublist(op.offset, op.offset + op.length));
    } else {
      out.add(target.sublist(op.offset, op.offset + op.length));
    }
  }
  return out.toBytes();
}

void main() {
  late Directory dir;

  setUp(() async {
    dir = await Directory.systemTemp.createTemp("blockmap_test");
  });

  tearDown(() async {
    if (dir.existsSync()) await dir.delete(recursive: true);
  });

  Uint8List pattern(int length, int seed) => Uint8List.fromList(
        List<int>.generate(length, (int i) => (i * seed + (i >> 8)) % 251),
      );

  Future<File> write(String name, List<int> bytes) async {
    final File f = File("${dir.path}${Platform.pathSeparator}$name");
    f.writeAsBytesSync(bytes);
    return f;
  }

  void expectCoverage(BlockmapPlan plan, int targetLength) {
    int cursor = 0;
    for (final BlockmapOp op in plan.ops) {
      // copy 的 offset 是旧包偏移；download 的 offset 是目标包偏移，需对齐游标
      if (!op.copy) {
        expect(op.offset, cursor, reason: "download");
      }
      expect(op.length, greaterThan(0));
      cursor += op.length;
    }
    expect(cursor, targetLength);
    expect(plan.copyBytes + plan.downloadBytes, targetLength);
  }

  test("旧包整体位移（插入大资产）：CDC 仍能命中复用并还原目标", () async {
    final Uint8List base = pattern(512 * 1024, 7);
    // 在 160KB 处插入 6KB：后半段整体位移，固定块方案这里会 0 命中
    final Uint8List target = Uint8List.fromList(<int>[
      ...base.sublist(0, 160 * 1024),
      ...pattern(6 * 1024, 13),
      ...base.sublist(160 * 1024),
    ]);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: baseFile,
      blockmap: blockmapFile,
      expectedSha256: sha256.convert(target).toString(),
    );

    expect(plan.targetSize, target.length);
    expect(plan.copyBytes, greaterThan(120 * 1024),
        reason: "整体位移后同一段字节应重新对上");
    expect(plan.downloadBytes, greaterThan(0));
    expect(plan.downloadBytes, lessThan(target.length ~/ 2));
    expectCoverage(plan, target.length);
    expect(applyPlan(base, target, plan), target);
  });

  test("相同文件：全部拷贝，0 下载、0 Range", () async {
    final Uint8List base = pattern(16 * 1024, 17);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(base));

    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: baseFile,
      blockmap: blockmapFile,
    );

    expect(plan.copyBytes, base.length);
    expect(plan.downloadBytes, 0);
    expect(plan.downloadRanges, 0);
    expectCoverage(plan, base.length);
    expect(plan.ops.every((BlockmapOp op) => op.copy), isTrue);
    expect(applyPlan(base, base, plan), base);
  });

  test("短间隙（<= 128KB 命中块）并入同一缺失区间，减少 Range 请求数", () async {
    final Uint8List base = pattern(512 * 1024, 3);
    final Uint8List changed = pattern(8 * 1024, 41);
    // 保留前缀 128KB → 变更 8KB → 中间保留 base 32KB → 再变更 → 保留尾部
    final Uint8List target = Uint8List.fromList(<int>[
      ...base.sublist(0, 128 * 1024),
      ...changed,
      ...base.sublist(128 * 1024, 160 * 1024),
      ...changed,
      ...base.sublist(160 * 1024),
    ]);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: baseFile,
      blockmap: blockmapFile,
    );

    expect(plan.downloadRanges, 1,
        reason: "中间仅隔 32KB <= 128KB，应合并成一个下载段");
    expect(plan.copyBytes, greaterThan(200 * 1024));
    expectCoverage(plan, target.length);
    expect(applyPlan(base, target, plan), target);
  });

  test("长间隙（> 128KB 命中块）不合并：保持两段独立 Range", () async {
    final Uint8List base = pattern(512 * 1024, 5);
    final Uint8List changed = pattern(8 * 1024, 53);
    // 保留前缀 128KB → 变更 8KB → 中间保留 base 160KB（> 128KB）→ 再变更 → 尾部
    final Uint8List target = Uint8List.fromList(<int>[
      ...base.sublist(0, 128 * 1024),
      ...changed,
      ...base.sublist(128 * 1024, 288 * 1024),
      ...changed,
      ...base.sublist(288 * 1024),
    ]);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: baseFile,
      blockmap: blockmapFile,
    );

    expect(plan.downloadRanges, 2);
    expect(plan.copyBytes, greaterThan(200 * 1024));
    expectCoverage(plan, target.length);
    expect(applyPlan(base, target, plan), target);
  });

  test("目标末尾追加新内容：前面命中的块拷贝，只下新增部分", () async {
    final Uint8List base = pattern(16 * 1024, 11);
    final Uint8List target = Uint8List.fromList(<int>[
      ...base,
      ...pattern(1234, 17),
    ]);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: baseFile,
      blockmap: blockmapFile,
    );

    expect(plan.copyBytes, greaterThan(12 * 1024));
    expect(plan.downloadBytes, greaterThanOrEqualTo(1234));
    expect(plan.downloadBytes, lessThan(1234 + _tMax));
    expectCoverage(plan, target.length);
    expect(applyPlan(base, target, plan), target);
  });

  test("旧包完全不同：没有任何可复用块 → 抛 BlockmapException", () async {
    final Uint8List base = pattern(8 * 1024, 61);
    final Uint8List target = pattern(8 * 1024, 67);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    await expectLater(
      ApkBlockmapPatcher.plan(base: baseFile, blockmap: blockmapFile),
      throwsA(isA<BlockmapException>()),
    );
  });

  test("清单 sha256 与 blockmap 不一致 → 抛 BlockmapException", () async {
    final Uint8List base = pattern(8 * 1024, 71);
    final Uint8List target = Uint8List.fromList(<int>[
      ...base,
      ...pattern(100, 73),
    ]);
    final File baseFile = await write("base.apk", base);
    final File blockmapFile = await write("t.blockmap", buildBlockmap(target));

    await expectLater(
      ApkBlockmapPatcher.plan(
        base: baseFile,
        blockmap: blockmapFile,
        expectedSha256: sha256.convert(utf8.encode("other")).toString(),
      ),
      throwsA(isA<BlockmapException>()),
    );
  });

  test("旧版固定块/错误魔数/截断 → 抛 BlockmapException", () async {
    final Uint8List base = pattern(4 * 1024, 7);
    final File baseFile = await write("base.apk", base);
    final File oldMagic = await write(
      "bad1.blockmap",
      ascii.encode("NBAPKBM1" "1234"),
    );
    await expectLater(
      ApkBlockmapPatcher.plan(base: baseFile, blockmap: oldMagic),
      throwsA(isA<BlockmapException>()),
    );
    final Uint8List bm = buildBlockmap(base);
    final File truncated = await write(
      "bad2.blockmap",
      bm.sublist(0, bm.length - 3),
    );
    await expectLater(
      ApkBlockmapPatcher.plan(base: baseFile, blockmap: truncated),
      throwsA(isA<BlockmapException>()),
    );
  });
}