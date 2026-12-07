import "dart:async";
import "dart:io";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:path_provider/path_provider.dart";
import "package:photo_manager/photo_manager.dart";

import "../camera_guidance/photo_capture_ledger.dart";

/// 废片清理（定调：逐张确认才删，删除进系统回收站，30 天内可恢复）。
///
/// 候选 = 拍照台账里分数 <60 的条目（构图/稳定/曝光/水平不达标的引导
/// 拍摄产物）。台账条目通过文件名或拍摄时间对账到系统相册 AssetEntity；
/// 兜底进应用目录（appFolder）的照片直接按文件操作，移入 `.trash/`。
class AlbumCleanupPage extends StatefulWidget {
  const AlbumCleanupPage({super.key});

  static Future<void> show(BuildContext context) {
    return Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const AlbumCleanupPage()),
    );
  }

  @override
  State<AlbumCleanupPage> createState() => _AlbumCleanupPageState();
}

/// 一条清理候选：台账元数据 + 对账到的资产/文件。
class _Candidate {
  _Candidate({
    required this.entry,
    this.asset,
    this.file,
    this.thumbBytes,
  });

  final CaptureLedgerEntry entry;
  final AssetEntity? asset;
  final File? file;
  final Uint8List? thumbBytes;

  String get label =>
      entry.compositionTitle?.isNotEmpty == true
          ? entry.compositionTitle!
          : entry.fileName;
}

class _AlbumCleanupPageState extends State<AlbumCleanupPage> {
  final List<_Candidate> _candidates = <_Candidate>[];
  final Set<String> _selected = <String>{};
  bool _loading = true;
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _candidates.clear();
      _selected.clear();
    });
    try {
      final List<CaptureLedgerEntry> low =
          await CaptureLedger.lowScoreCandidates();
      if (low.isEmpty) {
        if (!mounted) return;
        setState(() => _loading = false);
        return;
      }
      final Map<String, AssetEntity> byTitle = <String, AssetEntity>{};
      final List<AssetEntity> recent = await _recentDeviceAssets();
      for (final AssetEntity a in recent) {
        final String title = await a.titleAsync;
        if (title.isNotEmpty) byTitle[title] = a;
      }
      final List<_Candidate> found = <_Candidate>[];
      for (final CaptureLedgerEntry e in low) {
        AssetEntity? asset = byTitle[e.fileName];
        asset ??= _matchByTime(recent, e);
        Uint8List? thumb;
        File? file;
        if (asset != null) {
          thumb = await asset.thumbnailDataWithSize(
            const ThumbnailSize(340, 340),
          );
        } else {
          file = await _locateAppFolderFile(e.fileName);
          if (file != null && await file.exists()) {
            thumb = await assetThumbFromFile(file);
          }
        }
        if (asset == null && file == null) continue;
        found.add(_Candidate(entry: e, asset: asset, file: file, thumbBytes: thumb));
      }
      if (!mounted) return;
      setState(() {
        _candidates.addAll(found);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = "$e";
      });
    }
  }

  /// 系统相册最近 500 张（对账池）。
  Future<List<AssetEntity>> _recentDeviceAssets() async {
    try {
      final PermissionState permission =
          await PhotoManager.requestPermissionExtend();
      if (!permission.hasAccess) return const <AssetEntity>[];
      final List<AssetPathEntity> paths = await PhotoManager.getAssetPathList(
        type: RequestType.image,
      );
      if (paths.isEmpty) return const <AssetEntity>[];
      return await paths.first.getAssetListRange(start: 0, end: 500);
    } catch (_) {
      return const <AssetEntity>[];
    }
  }

  /// iOS 落库文件名可能被系统改写，按拍摄时间 ±3 秒兜底对账。
  AssetEntity? _matchByTime(List<AssetEntity> recent, CaptureLedgerEntry e) {
    final DateTime taken = e.takenAt;
    for (final AssetEntity a in recent) {
      final DateTime created = a.createDateTime.toLocal();
      if (created.difference(taken).abs() <= const Duration(seconds: 3)) {
        return a;
      }
    }
    return null;
  }

  Future<File?> _locateAppFolderFile(String fileName) async {
    if (fileName.isEmpty) return null;
    try {
      final Directory root = await getApplicationDocumentsDirectory();
      final File file = File(
          "${root.path}${Platform.pathSeparator}NEXTBOT"
          "${Platform.pathSeparator}$fileName");
      return await file.exists() ? file : null;
    } catch (_) {
      return null;
    }
  }

  /// 应用目录兜底文件的缩略图（相册工作台无 photo_manager 时用）。
  Future<Uint8List?> assetThumbFromFile(File file) async {
    try {
      return await file.readAsBytes();
    } catch (_) {
      return null;
    }
  }

  Future<void> _delete(List<_Candidate> targets) async {
    if (_busy || targets.isEmpty) return;
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: Text(targets.length == 1 ? "删除这张？" : "删除选中的 ${targets.length} 张？"),
        content: const Text(
          "删除的照片进入系统回收站（应用目录照片移入 .trash 文件夹），"
          "可恢复。只清你确认过的，绝不批量误删。",
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text("取消"),
          ),
          TextButton(
            style: TextButton.styleFrom(
              foregroundColor: Theme.of(dialogContext).colorScheme.error,
            ),
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    setState(() => _busy = true);
    final List<String> forgotten = <String>[];
    try {
      final List<AssetEntity> assets = <AssetEntity>[
        for (final _Candidate c in targets)
          if (c.asset != null) c.asset!,
      ];
      if (assets.isNotEmpty) {
        await PhotoManager.editor
            .deleteWithIds(assets.map((AssetEntity a) => a.id).toList());
      }
      for (final _Candidate c in targets) {
        if (c.asset == null) {
          await _trashAppFolderFile(c.file);
        }
        forgotten.add(c.entry.fileName);
      }
      await CaptureLedger.forget(forgotten);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        SnackBar(
          duration: const Duration(seconds: 4),
          content: Text("已清理 ${targets.length} 张（回收站可恢复）"),
        ),
      );
      await _load();
    } catch (e) {
      messenger.showSnackBar(SnackBar(content: Text("清理失败：$e")));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// 应用目录文件移入 NEXTBOT/.trash/（桌面无系统回收站，可手动找回）。
  Future<void> _trashAppFolderFile(File? file) async {
    if (file == null || !await file.exists()) return;
    try {
      final Directory trash = Directory(
          "${file.parent.path}${Platform.pathSeparator}.trash");
      if (!await trash.exists()) await trash.create(recursive: true);
      final String target =
          "${trash.path}${Platform.pathSeparator}${file.uri.pathSegments.last}";
      await file.rename(target);
    } catch (_) {
      // 移动失败保留原文件：宁可不删。
    }
  }

  void _toggle(String fileName) {
    setState(() {
      if (!_selected.remove(fileName)) _selected.add(fileName);
    });
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: const Text("废片清理"),
        actions: <Widget>[
          if (_candidates.isNotEmpty && _selected.isEmpty)
            TextButton(
              onPressed: _busy
                  ? null
                  : () => setState(() => _selected
                      .addAll(_candidates.map((c) => c.entry.fileName))),
              child: const Text("全选"),
            ),
        ],
      ),
      body: _buildBody(cs),
      bottomNavigationBar: _selected.isEmpty
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: FilledButton.icon(
                  style: FilledButton.styleFrom(
                    backgroundColor: cs.errorContainer,
                    foregroundColor: cs.onErrorContainer,
                  ),
                  onPressed: _busy
                      ? null
                      : () => unawaited(_delete(_candidates
                          .where((c) => _selected.contains(c.entry.fileName))
                          .toList(growable: false))),
                  icon: const Icon(Icons.delete_outline_rounded),
                  label: Text("删除选中的 ${_selected.length} 张"),
                ),
              ),
            ),
    );
  }

  Widget _buildBody(ColorScheme cs) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return Center(child: Text("加载失败：$_error", textAlign: TextAlign.center));
    }
    if (_candidates.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.task_alt_rounded, size: 44, color: cs.primary),
            const SizedBox(height: 12),
            const Text("没有低分废片，很干净"),
          ],
        ),
      );
    }
    return GridView.builder(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 96),
      gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
        maxCrossAxisExtent: 120,
        mainAxisSpacing: 6,
        crossAxisSpacing: 6,
        childAspectRatio: 0.82,
      ),
      itemCount: _candidates.length,
      itemBuilder: (BuildContext context, int index) {
        final _Candidate c = _candidates[index];
        final bool selected = _selected.contains(c.entry.fileName);
        return _CleanupTile(
          candidate: c,
          selected: selected,
          onTap: () => _toggle(c.entry.fileName),
          onLongPress: () => unawaited(_delete(<_Candidate>[c])),
        );
      },
    );
  }
}

class _CleanupTile extends StatelessWidget {
  const _CleanupTile({
    required this.candidate,
    required this.selected,
    required this.onTap,
    required this.onLongPress,
  });

  final _Candidate candidate;
  final bool selected;
  final VoidCallback onTap;
  final VoidCallback onLongPress;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Uint8List? bytes = candidate.thumbBytes;
    return GestureDetector(
      onTap: onTap,
      onLongPress: onLongPress,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(10),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            if (bytes != null)
              Image.memory(bytes, fit: BoxFit.cover, gaplessPlayback: true)
            else
              const ColoredBox(
                color: Color(0x22800000),
                child: Center(child: Icon(Icons.broken_image_outlined)),
              ),
            if (selected)
              ColoredBox(color: cs.onSurface.withValues(alpha: 0.35)),
            Positioned(
              right: 5,
              top: 5,
              child: Container(
                width: 20,
                height: 20,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: selected ? cs.error : cs.surface.withValues(alpha: 0.85),
                  border: Border.all(
                    color: selected ? cs.error : cs.outline,
                    width: 1.4,
                  ),
                ),
                child: selected
                    ? Icon(Icons.check_rounded, size: 14, color: cs.onError)
                    : null,
              ),
            ),
            Positioned(
              left: 6,
              bottom: 6,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: Colors.black.withValues(alpha: 0.55),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text(
                  "${candidate.entry.score} 分",
                  style: const TextStyle(color: Colors.white, fontSize: 10.5),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
