import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:photo_manager/photo_manager.dart";

import "../camera_guidance/photo_capture_ledger.dart";

/// 连拍聚组：同一次引导拍摄（防闭眼连拍 / 多步计划）≥2 张成组。
///
/// 组内按分数降序（选片视角：最好的排最前）——这只是组内的挑选顺序，
/// 相册主网格仍保持时间序，不做全局按分排序（定调）。
/// 删除与废片清理同一条安全链路：确认 → 系统回收站 → 台账遗忘。
class AlbumBurstsPage extends StatefulWidget {
  const AlbumBurstsPage({super.key});

  static Future<void> show(BuildContext context) {
    return Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const AlbumBurstsPage()),
    );
  }

  @override
  State<AlbumBurstsPage> createState() => _AlbumBurstsPageState();
}

class _BurstItem {
  _BurstItem({required this.entry, this.asset, this.thumbBytes});

  final CaptureLedgerEntry entry;
  final AssetEntity? asset;
  final Uint8List? thumbBytes;
}

class _BurstGroup {
  _BurstGroup(this.items);

  final List<_BurstItem> items;

  CaptureLedgerEntry get best => items.first.entry;
  DateTime get takenAt => best.takenAt;
}

class _AlbumBurstsPageState extends State<AlbumBurstsPage> {
  final List<_BurstGroup> _groups = <_BurstGroup>[];
  bool _loading = true;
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
      _groups.clear();
    });
    try {
      final List<List<CaptureLedgerEntry>> raw =
          await CaptureLedger.burstGroups();
      final List<AssetEntity> recent = await _recentDeviceAssets();
      final List<_BurstGroup> groups = <_BurstGroup>[];
      for (final List<CaptureLedgerEntry> entries in raw) {
        final List<_BurstItem> items = <_BurstItem>[];
        for (final CaptureLedgerEntry e in entries) {
          AssetEntity? asset;
          Uint8List? thumb;
          for (final AssetEntity a in recent) {
            final String title = await a.titleAsync;
            if (title == e.fileName ||
                a.createDateTime
                        .toLocal()
                        .difference(e.takenAt)
                        .abs() <=
                    const Duration(seconds: 3)) {
              asset = a;
              break;
            }
          }
          if (asset != null) {
            thumb = await asset.thumbnailDataWithSize(
              const ThumbnailSize(340, 340),
            );
          }
          items.add(_BurstItem(entry: e, asset: asset, thumbBytes: thumb));
        }
        groups.add(_BurstGroup(items));
      }
      if (!mounted) return;
      setState(() {
        _groups.addAll(groups);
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

  Future<void> _deleteOne(_BurstItem item) async {
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("删除这张？"),
        content: const Text("删除后进入系统回收站，30 天内可恢复。"),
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
    try {
      if (item.asset != null) {
        await PhotoManager.editor
            .deleteWithIds(<String>[item.asset!.id]);
      }
      await CaptureLedger.forget(<String>[item.entry.fileName]);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        const SnackBar(
          duration: Duration(seconds: 3),
          content: Text("已删除（回收站可恢复）"),
        ),
      );
      await _load();
    } catch (e) {
      messenger.showSnackBar(SnackBar(content: Text("删除失败：$e")));
    }
  }

  String _whenText(_BurstGroup group) {
    final DateTime t = group.takenAt;
    return "${t.year}/${t.month.toString().padLeft(2, "0")}/"
        "${t.day.toString().padLeft(2, "0")} "
        "${t.hour.toString().padLeft(2, "0")}:"
        "${t.minute.toString().padLeft(2, "0")}";
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text("连拍聚组")),
      body: _buildBody(cs),
    );
  }

  Widget _buildBody(ColorScheme cs) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return Center(child: Text("加载失败：$_error", textAlign: TextAlign.center));
    }
    if (_groups.isEmpty) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.auto_awesome_motion_outlined, size: 44, color: cs.outline),
            const SizedBox(height: 12),
            const Text(
              "还没有连拍组\n引导拍摄时连拍的几张会自动聚在这里",
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, height: 1.6),
            ),
          ],
        ),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
      itemCount: _groups.length,
      itemBuilder: (BuildContext context, int index) {
        final _BurstGroup group = _groups[index];
        return Padding(
          padding: const EdgeInsets.only(bottom: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 4, 6),
                child: Row(
                  children: <Widget>[
                    Text(
                      "${_whenText(group)} · ${group.items.length} 张",
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        color: cs.onSurface,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      group.best.verdict,
                      style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              SizedBox(
                height: 132,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  itemCount: group.items.length,
                  separatorBuilder: (_, __) => const SizedBox(width: 8),
                  itemBuilder: (BuildContext context, int i) {
                    final _BurstItem item = group.items[i];
                    return _BurstCard(
                      item: item,
                      rank: i,
                      onTap: () => unawaited(_deleteOne(item)),
                    );
                  },
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

class _BurstCard extends StatelessWidget {
  const _BurstCard({
    required this.item,
    required this.rank,
    required this.onTap,
  });

  final _BurstItem item;
  final int rank;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Uint8List? bytes = item.thumbBytes;
    final Color badge = item.entry.score >= 85
        ? const Color(0xFF56E39F)
        : item.entry.score >= 60
            ? const Color(0xFFE5A13C)
            : cs.error;
    return GestureDetector(
      onTap: onTap,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(12),
        child: SizedBox(
          width: 108,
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
              Positioned(
                left: 6,
                top: 6,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.55),
                    borderRadius: BorderRadius.circular(9),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Container(
                        width: 7,
                        height: 7,
                        decoration:
                            BoxDecoration(shape: BoxShape.circle, color: badge),
                      ),
                      const SizedBox(width: 4),
                      Text(
                        "${item.entry.score} 分",
                        style:
                            const TextStyle(color: Colors.white, fontSize: 11),
                      ),
                    ],
                  ),
                ),
              ),
              if (rank == 0)
                Positioned(
                  right: 6,
                  top: 6,
                  child: Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                    decoration: BoxDecoration(
                      color: const Color(0xFF56E39F),
                      borderRadius: BorderRadius.circular(9),
                    ),
                    child: const Text(
                      "最佳",
                      style: TextStyle(
                        color: Colors.black,
                        fontSize: 10.5,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
