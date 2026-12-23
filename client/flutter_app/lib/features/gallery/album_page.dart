import "dart:async";
import "dart:io" show File;
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:video_player/video_player.dart";

import "../../core/config/api_config.dart";
import "../camera_guidance/photo_capture_ledger.dart";
import "../chat/media_disk_cache.dart";
import "album_bursts_page.dart";
import "album_cleanup_page.dart";
import "album_sources.dart";
import "device_album_cache.dart";
import "recrop_sheet.dart";

/// 相册（2026-12-08）。
///
/// 结构上只为两件事服务：
/// 1. **来源可插拔**——所有内容经 [albumSources] 注册表接入，当前只有
///    「手机相册」；后续加来源只改注册表（见 album_sources.dart 顶部注释）。
///    主网格恒按时间序，**不做按分排序**（定调）。
/// 2. **智能整理**——网格上方的整理区，入口卡只在有数据时出现：
///    废片清理（低分候选，逐张确认，删入系统回收站）、连拍聚组
///    （同一次引导拍摄 ≥2 张成组，组内按分排序选片）。
///
/// 主网格只负责浏览：点开大图（左右滑动、双指缩放、删除），
/// 长按多选留待后续扩展。
class AlbumPage extends StatefulWidget {
  const AlbumPage({super.key});

  static Future<void> show(BuildContext context) {
    return Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const AlbumPage()),
    );
  }

  @override
  State<AlbumPage> createState() => _AlbumPageState();
}

class _AlbumPageState extends State<AlbumPage> {
  int _sourceIndex = 0;
  final List<AlbumItem> _items = <AlbumItem>[];
  String? _nextPageToken;
  bool _loading = false;
  bool _loadingMore = false;
  String? _error;

  int _cleanupCount = 0;
  int _burstCount = 0;
  bool _organizerLoading = true;

  /// 上次成功加载的快照：再次进入先秒开，后台再刷新。
  static List<AlbumItem> _snapshot = const <AlbumItem>[];
  static String? _snapshotToken;

  final ScrollController _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
    if (_snapshot.isNotEmpty) {
      _items.addAll(_snapshot);
      _nextPageToken = _snapshotToken;
      _loading = false;
    }
    _reload();
    _scroll.addListener(_onScroll);
  }

  @override
  void dispose() {
    _scroll.removeListener(_onScroll);
    _scroll.dispose();
    super.dispose();
  }

  void _onScroll() {
    if (!_scroll.hasClients) return;
    final double gap = _scroll.position.maxScrollExtent - _scroll.position.pixels;
    if (gap < 400 && !_loadingMore && _nextPageToken != null && !_loading) {
      _loadMore();
    }
  }

  AlbumSource get _source => albumSources[_sourceIndex];

  Future<void> _reload({bool force = false}) async {
    if (force) _source.invalidateCache();
    setState(() {
      _loading = _items.isEmpty;
      _error = null;
    });
    unawaited(_loadOrganizer());
    try {
      final AlbumSourcePage page = await _source.load();
      if (!mounted) return;
      setState(() {
        _items
          ..clear()
          ..addAll(page.items);
        _nextPageToken = page.nextPageToken;
        _snapshot = List<AlbumItem>.unmodifiable(page.items);
        _snapshotToken = page.nextPageToken;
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

  Future<void> _loadMore() async {
    if (_loadingMore || _nextPageToken == null) return;
    setState(() => _loadingMore = true);
    try {
      final AlbumSourcePage page = await _source.load(pageToken: _nextPageToken);
      if (!mounted) return;
      setState(() {
        _items.addAll(page.items);
        _nextPageToken = page.nextPageToken;
        _loadingMore = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _loadingMore = false);
    }
  }

  /// 缩略图统一走共享缓存：内存命中同步出图，未命中同图只请求一次。
  Future<Uint8List?>? _thumbFutureFor(AlbumItem item) {
    return item.thumbBytes?.call();
  }

  Future<void> _openViewer(int index) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => _AlbumViewer(
          source: _source,
          items: _items,
          initialIndex: index,
          onDeleted: (AlbumItem item) {
            if (!mounted) return;
            setState(() {
              _items.removeWhere((AlbumItem e) => e.id == item.id);
              // 设备相册下标整体前移，下一页 token 跟着当前条数走。
              if (_nextPageToken != null) {
                _nextPageToken = _items.length.toString();
              }
              _snapshot = List<AlbumItem>.unmodifiable(_items);
              _snapshotToken = _nextPageToken;
            });
            unawaited(_loadOrganizer());
          },
        ),
      ),
    );
  }

  /// 整理区计数（废片候选数 / 连拍组数）。来源切换不打断。
  Future<void> _loadOrganizer() async {
    try {
      final List<CaptureLedgerEntry> low = await CaptureLedger.lowScoreCandidates();
      final List<List<CaptureLedgerEntry>> groups = await CaptureLedger.burstGroups();
      if (!mounted) return;
      setState(() {
        _cleanupCount = low.length;
        _burstCount = groups.length;
        _organizerLoading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _organizerLoading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(title: const Text("相册")),
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          _buildSourceChips(cs),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () => _reload(force: true),
              child: _buildBody(cs),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSourceChips(ColorScheme cs) {
    // 只有一个来源时不显示切换条，直接呈现本地相册。
    if (albumSources.length < 2) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 6, 12, 4),
      child: Row(
        children: <Widget>[
          for (int i = 0; i < albumSources.length; i++) ...<Widget>[
            if (i > 0) const SizedBox(width: 8),
            ChoiceChip(
              label: Text(albumSources[i].label),
              avatar: Icon(
                albumSources[i].icon,
                size: 16,
                color: _sourceIndex == i ? cs.onPrimary : cs.onSurfaceVariant,
              ),
              selected: _sourceIndex == i,
              onSelected: (_) {
                if (_sourceIndex == i) return;
                setState(() => _sourceIndex = i);
                _reload();
              },
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildBody(ColorScheme cs) {
    if (_loading && _items.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null && _items.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 44, color: cs.outline),
              const SizedBox(height: 12),
              Text(_error!, textAlign: TextAlign.center, style: const TextStyle(fontSize: 13)),
              const SizedBox(height: 12),
              FilledButton.tonal(onPressed: _reload, child: const Text("重试")),
            ],
          ),
        ),
      );
    }
    return CustomScrollView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      slivers: <Widget>[
        if (!_organizerLoading && (_cleanupCount > 0 || _burstCount > 0))
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
            sliver: SliverToBoxAdapter(child: _buildOrganizer(cs)),
          ),
        if (_items.isEmpty)
          SliverFillRemaining(
            hasScrollBody: false,
            child: Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(Icons.photo_outlined, size: 44, color: cs.outline),
                  const SizedBox(height: 10),
                  Text(
                    "${_source.label}还没有照片",
                    style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13),
                  ),
                ],
              ),
            ),
          )
        else
          // SliverGrid 按视口懒构建：翻几页后也只创建可见格子的缩略图。
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
            sliver: SliverGrid(
              gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                maxCrossAxisExtent: 112,
                mainAxisSpacing: 4,
                crossAxisSpacing: 4,
              ),
              delegate: SliverChildBuilderDelegate(
                (BuildContext context, int index) {
                  final AlbumItem item = _items[index];
                  return _AlbumTile(
                    key: ValueKey<String>(item.id),
                    item: item,
                    thumbFuture: _thumbFutureFor(item),
                    onTap: () => unawaited(_openViewer(index)),
                  );
                },
                childCount: _items.length,
              ),
            ),
          ),
        if (_loadingMore)
          const SliverToBoxAdapter(
            child: Padding(
              padding: EdgeInsets.all(14),
              child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
            ),
          ),
      ],
    );
  }

  /// 智能整理区：两张入口卡。有候选才有卡，没数据不占地方。
  Widget _buildOrganizer(ColorScheme cs) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Row(
        children: <Widget>[
          if (_cleanupCount > 0)
            Expanded(
              child: _OrganizerCard(
                cs: cs,
                icon: Icons.auto_delete_outlined,
                title: "废片清理",
                subtitle: "$_cleanupCount 张建议清理",
                tone: _OrganizerTone.warning,
                onTap: _openCleanup,
              ),
            ),
          if (_cleanupCount > 0 && _burstCount > 0) const SizedBox(width: 10),
          if (_burstCount > 0)
            Expanded(
              child: _OrganizerCard(
                cs: cs,
                icon: Icons.auto_awesome_motion_outlined,
                title: "连拍聚组",
                subtitle: "$_burstCount 组 · 挑一张最好的",
                tone: _OrganizerTone.info,
                onTap: _openBursts,
              ),
            ),
        ],
      ),
    );
  }

  Future<void> _openCleanup() async {
    await AlbumCleanupPage.show(context);
    unawaited(_loadOrganizer());
  }

  Future<void> _openBursts() async {
    await AlbumBurstsPage.show(context);
    unawaited(_loadOrganizer());
  }
}

enum _OrganizerTone { warning, info }

class _OrganizerCard extends StatelessWidget {
  const _OrganizerCard({
    required this.cs,
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.tone,
    required this.onTap,
  });

  final ColorScheme cs;
  final IconData icon;
  final String title;
  final String subtitle;
  final _OrganizerTone tone;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final Color accent = tone == _OrganizerTone.warning
        ? const Color(0xFFE5A13C)
        : cs.primary;
    return Material(
      color: cs.surfaceContainerHighest.withValues(alpha: 0.55),
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 12, 12, 10),
          child: Row(
            children: <Widget>[
              Icon(icon, size: 22, color: accent),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(title, style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600)),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              Icon(Icons.chevron_right_rounded, size: 18, color: cs.onSurfaceVariant),
            ],
          ),
        ),
      ),
    );
  }
}

class _AlbumTile extends StatelessWidget {
  const _AlbumTile({
    super.key,
    required this.item,
    this.thumbFuture,
    this.onTap,
  });

  final AlbumItem item;
  final Future<Uint8List?>? thumbFuture;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          _buildImage(),
          if (item.isVideo) ...<Widget>[
            const Center(
              child: Icon(
                Icons.play_circle_fill_rounded,
                color: Colors.white70,
                size: 28,
              ),
            ),
            if (item.duration != null)
              Positioned(
                right: 4,
                bottom: 4,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.55),
                    borderRadius: BorderRadius.circular(4),
                  ),
                  child: Text(
                    formatVideoDuration(item.duration!),
                    style: const TextStyle(color: Colors.white, fontSize: 9.5),
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }

  Widget _buildImage() {
    final Future<Uint8List?>? future = thumbFuture;
    if (future != null) {
      return FutureBuilder<Uint8List?>(
        future: future,
        builder: (BuildContext context, AsyncSnapshot<Uint8List?> snapshot) {
          final Uint8List? bytes = snapshot.data;
          if (bytes == null) {
            return const ColoredBox(
              color: Color(0x11800000),
              child: Center(
                child: SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 1.6),
                ),
              ),
            );
          }
          return Image.memory(bytes, fit: BoxFit.cover, gaplessPlayback: true);
        },
      );
    }
    final String url = _absoluteUrl(item.thumbUrl ?? "");
    if (url.isEmpty) {
      return const ColoredBox(
        color: Color(0x22800000),
        child: Center(child: Icon(Icons.broken_image_outlined)),
      );
    }
    return CachedMediaImage(
      url: url,
      fit: BoxFit.cover,
      cacheWidth: 340,
      errorBuilder: (_, Object error, StackTrace? stack) => const ColoredBox(
        color: Color(0x22800000),
        child: Center(child: Icon(Icons.broken_image_outlined)),
      ),
    );
  }
}

String _absoluteUrl(String url) {
  if (url.isEmpty || url.startsWith("http")) return url;
  return "${ApiConfig.httpBase}$url";
}

String _formatTakenAt(DateTime time) {
  final DateTime t = time.toLocal();
  String two(int value) => value.toString().padLeft(2, "0");
  return "${t.year}/${two(t.month)}/${two(t.day)} ${two(t.hour)}:${two(t.minute)}";
}

/// 视频时长角标文案：`0:32` / `1:05:09`。
String formatVideoDuration(Duration duration) {
  final int total = duration.inSeconds;
  final int h = total ~/ 3600;
  final int m = (total % 3600) ~/ 60;
  final int s = total % 60;
  String two(int v) => v.toString().padLeft(2, "0");
  return h > 0 ? "$h:${two(m)}:${two(s)}" : "$m:${two(s)}";
}

// ── 大图预览 LRU（流畅度，2026-12-20） ──────────────────────────────────
// 查看器当前页 + 相邻页的 2048px 预览字节缓存（按 item.id）。作用：
// 1. 相邻预取：翻页前邻图已从平台通道取回，左右滑过去直接出图不转圈；
// 2. 回翻/从大图进调色重裁：同一张不再重复向系统相册要一次全尺寸预览。
const int _albumPreviewCacheCap = 6;
final Map<String, Future<Uint8List?>> _albumPreviewFutures =
    <String, Future<Uint8List?>>{};
final List<String> _albumPreviewOrder = <String>[];

Future<Uint8List?> _loadAlbumPreview(AlbumItem item) {
  final Future<Uint8List?>? running = _albumPreviewFutures[item.id];
  if (running != null) return running;
  final Future<Uint8List?>? fetch = item.fullBytes?.call();
  if (fetch == null) return Future<Uint8List?>.value(null);
  final Future<Uint8List?> fut = fetch.then<Uint8List?>(
    (Uint8List? bytes) {
      if (bytes == null) _albumPreviewFutures.remove(item.id);
      return bytes;
    },
    onError: (Object e, StackTrace s) {
      _albumPreviewFutures.remove(item.id);
      return null;
    },
  );
  _albumPreviewFutures[item.id] = fut;
  _albumPreviewOrder.remove(item.id);
  _albumPreviewOrder.add(item.id);
  while (_albumPreviewOrder.length > _albumPreviewCacheCap) {
    final String oldest = _albumPreviewOrder.removeAt(0);
    _albumPreviewFutures.remove(oldest);
  }
  return fut;
}

/// 打开相册大图查看器（左右滑切换、双指缩放、删除进系统回收站）。
/// 与相册页共用同一实现；资料库「图库」chip 等入口直接复用，不再另造查看器。
/// [items] 传入可写列表：查看器删除后会从该列表移除元素，调用方在
/// [onDeleted] 里同步自己的状态即可。
Future<void> showAlbumViewer(
  BuildContext context, {
  required AlbumSource source,
  required List<AlbumItem> items,
  int initialIndex = 0,
  ValueChanged<AlbumItem>? onDeleted,
}) {
  return Navigator.of(context).push<void>(
    MaterialPageRoute<void>(
      builder: (_) => _AlbumViewer(
        source: source,
        items: items,
        initialIndex: initialIndex,
        onDeleted: onDeleted ?? (AlbumItem _) {},
      ),
    ),
  );
}

/// 全屏看图：左右滑动切换、双指缩放；手机相册来源支持删除（系统回收站）。
class _AlbumViewer extends StatefulWidget {
  const _AlbumViewer({
    required this.source,
    required this.items,
    required this.initialIndex,
    required this.onDeleted,
  });

  final AlbumSource source;
  final List<AlbumItem> items;
  final int initialIndex;
  final ValueChanged<AlbumItem> onDeleted;

  @override
  State<_AlbumViewer> createState() => _AlbumViewerState();
}

class _AlbumViewerState extends State<_AlbumViewer> {
  late final PageController _controller;
  late int _index;
  bool _zoomed = false;
  bool _deleting = false;
  bool _editing = false;

  AlbumItem? get _current => widget.items.isEmpty
      ? null
      : widget.items[_index.clamp(0, widget.items.length - 1).toInt()];

  /// Reads the current photo once for an editing sheet. The viewer usually
  /// holds a 2048px preview, which is the right size for both re-crop and
  /// grading previews.
  Future<Uint8List?> _currentBytes() async {
    final AlbumItem? item = _current;
    if (item?.fullBytes == null) return null;
    return _loadAlbumPreview(item!);
  }

  /// 相邻页预取：先等当前页的 2048px 预览回来（不和当前图抢平台通道），
/// 再后台取左右各一张放进预览 LRU；用户滑过去时直接命中，不再转圈。
  void _scheduleNeighborPrefetch() {
    final int baseIndex = _index;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      final AlbumItem? cur = baseIndex >= 0 && baseIndex < widget.items.length
          ? widget.items[baseIndex]
          : null;
      if (cur?.fullBytes != null) {
        try {
          await _loadAlbumPreview(cur!);
        } catch (_) {
          // 当前页失败不影响邻图预取。
        }
      }
      if (!mounted || _index != baseIndex) return;
      await Future<void>.delayed(const Duration(milliseconds: 80));
      if (!mounted || _index != baseIndex) return;
      for (final int i in <int>[baseIndex - 1, baseIndex + 1]) {
        if (i < 0 || i >= widget.items.length) continue;
        final AlbumItem item = widget.items[i];
        if (item.fullBytes != null) unawaited(_loadAlbumPreview(item));
      }
    });
  }

  Future<void> _openRecrop() async {
    if (_editing || (_current?.isVideo ?? false)) return;
    final Uint8List? bytes = await _currentBytes();
    if (!mounted) return;
    if (bytes == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text("这张照片暂时无法读取")),
      );
      return;
    }
    setState(() => _editing = true);
    await RecropSheet.show(context, bytes: bytes);
    if (mounted) setState(() => _editing = false);
  }

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex;
    _controller = PageController(initialPage: _index);
    _scheduleNeighborPrefetch();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _deleteCurrent() async {
    if (_deleting || widget.items.isEmpty) return;
    final int index = _index.clamp(0, widget.items.length - 1).toInt();
    final AlbumItem item = widget.items[index];
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("删除这张照片？"),
        content: Text(widget.source.deleteHint),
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
    if (confirmed != true || !mounted) return;
    setState(() => _deleting = true);
    try {
      await widget.source.delete(item);
      if (!mounted) return;
      widget.onDeleted(item);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(
        const SnackBar(
          duration: Duration(seconds: 3),
          content: Text("已删除，可在系统回收站恢复"),
        ),
      );
      if (widget.items.isEmpty) {
        Navigator.of(context).pop();
        return;
      }
      final int next = _index.clamp(0, widget.items.length - 1).toInt();
      setState(() {
        _index = next;
        _zoomed = false;
        _deleting = false;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !_controller.hasClients) return;
        if (_controller.page?.round() != next) {
          _controller.jumpToPage(next);
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _deleting = false);
      messenger.hideCurrentSnackBar();
      messenger.showSnackBar(SnackBar(content: Text("删除失败：$e")));
    }
  }

  /// 底部工具条的单个动作（主流相册样式：图标在上、小字在下）。
  Widget _actionButton({
    required IconData icon,
    required String label,
    required VoidCallback? onTap,
    Color color = Colors.white,
  }) {
    final bool disabled = onTap == null;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              icon,
              size: 23,
              color: color.withValues(alpha: disabled ? 0.35 : 1),
            ),
            const SizedBox(height: 5),
            Text(
              label,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w500,
                color: color.withValues(alpha: disabled ? 0.35 : 0.86),
              ),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final AlbumItem? current = widget.items.isEmpty
        ? null
        : widget.items[_index.clamp(0, widget.items.length - 1).toInt()];
    final DateTime? takenAt = current?.takenAt;
    // 构图（手动裁剪）只对图片开放；视频不提供裁剪入口。
    final bool hasTools =
        current?.fullBytes != null && current?.isVideo != true;
    return Scaffold(
      backgroundColor: Colors.black,
      // 2026-12-20 布局调整（对齐主流相册）：
      // - 顶部只留返回 + 页码，不再把重新构图/调色/删除挤在右上角；
      // - 操作按钮放到底部图片下方（图标 + 文字），删除标红；
      // - 图片区只占底部工具条以上的空间（Column + Expanded），画面重心整体
      //   上移，不再被底部信息压在画面里。
      body: Column(
        children: <Widget>[
          Expanded(
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                if (widget.items.isEmpty)
                  const Center(
                    child: Text("没有照片",
                        style: TextStyle(color: Colors.white54)),
                  )
                else
                  PageView.builder(
                    controller: _controller,
                    // 放大后禁用翻页，把横向拖动手势留给图片平移。
                    physics: _zoomed
                        ? const NeverScrollableScrollPhysics()
                        : const PageScrollPhysics(),
                    itemCount: widget.items.length,
                    onPageChanged: (int index) {
                      setState(() {
                        _index = index;
                        _zoomed = false;
                      });
                      _scheduleNeighborPrefetch();
                    },
                    itemBuilder: (BuildContext context, int index) {
                      final AlbumItem item = widget.items[index];
                      if (item.isVideo) {
                        return _VideoPhoto(
                          key: ValueKey<String>("video:${item.id}"),
                          item: item,
                        );
                      }
                      return _ZoomablePhoto(
                        key: ValueKey<String>(item.id),
                        item: item,
                        onZoomChanged: (bool zoomed) {
                          if (!mounted || _zoomed == zoomed) return;
                          setState(() => _zoomed = zoomed);
                        },
                      );
                    },
                  ),
                // 顶部渐变：返回 + 页码（右侧占位与返回等宽，页码真正居中）。
                Positioned(
                  left: 0,
                  right: 0,
                  top: 0,
                  child: Container(
                    decoration: const BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: <Color>[Color(0x99000000), Color(0x00000000)],
                      ),
                    ),
                    child: SafeArea(
                      bottom: false,
                      child: SizedBox(
                        height: 48,
                        child: Row(
                          children: <Widget>[
                            IconButton(
                              onPressed: () => Navigator.of(context).maybePop(),
                              icon: const Icon(
                                Icons.arrow_back_ios_new_rounded,
                                color: Colors.white,
                                size: 20,
                              ),
                            ),
                            Expanded(
                              child: Text(
                                "${_index + 1} / ${widget.items.length}",
                                textAlign: TextAlign.center,
                                style: const TextStyle(
                                  color: Colors.white,
                                  fontSize: 13,
                                ),
                              ),
                            ),
                            const SizedBox(width: 48),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          // 底部：拍摄时间 + 操作按钮（图片下方，独立黑底条不遮图）。
          Container(
            color: Colors.black,
            child: SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.only(top: 8, bottom: 6),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    if (takenAt != null)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 6),
                        child: Text(
                          _formatTakenAt(takenAt),
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: Colors.white60,
                            fontSize: 12,
                          ),
                        ),
                      ),
                    // 操作按钮收拢进一枚横向长胶囊（深色玻璃底 + 细描边），居中放在
                    // 图片下方；拍摄时间在胶囊上方一行。
                    Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: <Widget>[
                        if (hasTools || widget.source.canDelete)
                          Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 4, vertical: 4),
                            decoration: BoxDecoration(
                              color: const Color(0xFF1C1C1E),
                              borderRadius: BorderRadius.circular(36),
                              border: Border.all(
                                color: Colors.white.withValues(alpha: 0.08),
                              ),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: <Widget>[
                                if (hasTools) ...<Widget>[
                                  _actionButton(
                                    icon: Icons.crop_rounded,
                                    label: "构图",
                                    onTap: _editing ? null : _openRecrop,
                                  ),
                                ],
                                if (widget.source.canDelete)
                                  _actionButton(
                                    icon: Icons.delete_outline_rounded,
                                    label: _deleting ? "删除中…" : "删除",
                                    color: const Color(0xFFFF5A5F),
                                    onTap: (_deleting || _editing)
                                        ? null
                                        : _deleteCurrent,
                                  ),
                              ],
                            ),
                          )
                        else
                          const SizedBox(height: 44),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// 单页可缩放图片：缩放后通知外层禁用 PageView 翻页。
class _ZoomablePhoto extends StatefulWidget {
  const _ZoomablePhoto({
    super.key,
    required this.item,
    required this.onZoomChanged,
  });

  final AlbumItem item;
  final ValueChanged<bool> onZoomChanged;

  @override
  State<_ZoomablePhoto> createState() => _ZoomablePhotoState();
}

class _ZoomablePhotoState extends State<_ZoomablePhoto> {
  final TransformationController _controller = TransformationController();
  bool _zoomed = false;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  void _onInteractionEnd(ScaleEndDetails details) {
    final bool zoomed = _controller.value.getMaxScaleOnAxis() > 1.01;
    if (zoomed == _zoomed) return;
    _zoomed = zoomed;
    widget.onZoomChanged(zoomed);
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    return InteractiveViewer(
      transformationController: _controller,
      minScale: 1,
      maxScale: 4,
      panEnabled: _zoomed,
      onInteractionEnd: _onInteractionEnd,
      child: Center(child: _FullPhoto(item: widget.item)),
    );
  }
}

/// 大图：设备来源取 2048 预览字节，云端来源走磁盘缓存 URL。
class _FullPhoto extends StatefulWidget {
  const _FullPhoto({required this.item});

  final AlbumItem item;

  @override
  State<_FullPhoto> createState() => _FullPhotoState();
}

class _FullPhotoState extends State<_FullPhoto> {
  Future<Uint8List?>? _future;

  /// 相册网格已解码在内存里的 340px 缩略图：作为大图就绪前的占位，
  /// 点开瞬间先看到照片本身（低清）而不是转圈，2048px 回来后原地换高清。
  Uint8List? _placeholder;

  @override
  void initState() {
    super.initState();
    _placeholder = DeviceAlbumCache.instance
        .peek(widget.item.id, size: DeviceAlbumCache.gridThumbSize);
    _future = widget.item.fullBytes == null
        ? null
        : _loadAlbumPreview(widget.item);
  }

  @override
  void didUpdateWidget(covariant _FullPhoto oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.item.id != widget.item.id) {
      _placeholder = DeviceAlbumCache.instance
          .peek(widget.item.id, size: DeviceAlbumCache.gridThumbSize);
      _future = widget.item.fullBytes == null
          ? null
          : _loadAlbumPreview(widget.item);
    }
  }

  @override
  Widget build(BuildContext context) {
    final Future<Uint8List?>? future = _future;
    if (future != null) {
      return FutureBuilder<Uint8List?>(
        future: future,
        builder: (BuildContext context, AsyncSnapshot<Uint8List?> snapshot) {
          final Uint8List? bytes = snapshot.data;
          if (bytes != null) {
            return Image.memory(bytes,
                fit: BoxFit.contain, gaplessPlayback: true);
          }
          if (snapshot.hasError ||
              snapshot.connectionState == ConnectionState.done) {
            return _broken();
          }
          final Uint8List? placeholder = _placeholder;
          if (placeholder != null) {
            return Image.memory(
              placeholder,
              fit: BoxFit.contain,
              gaplessPlayback: true,
              filterQuality: FilterQuality.low,
            );
          }
          return _spinner();
        },
      );
    }
    final String url = _absoluteUrl(widget.item.fullUrl ?? "");
    if (url.isEmpty) return _broken();
    return CachedMediaImage(
      url: url,
      fit: BoxFit.contain,
      errorBuilder: (_, Object error, StackTrace? stack) => _broken(),
      loadingBuilder: (BuildContext context) => _spinner(),
    );
  }

  Widget _spinner() => const Center(
        child: SizedBox(
          width: 26,
          height: 26,
          child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white70),
        ),
      );

  Widget _broken() => const Center(
        child: Icon(Icons.broken_image_outlined, color: Colors.white38, size: 40),
      );
}

/// 视频页：封面帧占位 → 本地文件就绪后播放；点画面暂停 / 继续。
class _VideoPhoto extends StatefulWidget {
  const _VideoPhoto({super.key, required this.item});

  final AlbumItem item;

  @override
  State<_VideoPhoto> createState() => _VideoPhotoState();
}

class _VideoPhotoState extends State<_VideoPhoto> {
  VideoPlayerController? _controller;
  bool _failed = false;
  bool _initializing = true;

  @override
  void initState() {
    super.initState();
    unawaited(_init());
  }

  Future<void> _init() async {
    final Future<String?> Function()? pathFn = widget.item.videoPath;
    if (pathFn == null) {
      if (mounted) {
        setState(() {
          _initializing = false;
          _failed = true;
        });
      }
      return;
    }
    try {
      final String? path = await pathFn();
      if (!mounted) return;
      if (path == null || path.isEmpty) {
        setState(() {
          _initializing = false;
          _failed = true;
        });
        return;
      }
      final VideoPlayerController controller =
          VideoPlayerController.file(File(path));
      await controller.initialize();
      await controller.setLooping(true);
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() {
        _controller = controller;
        _initializing = false;
      });
      unawaited(controller.play());
    } catch (_) {
      if (mounted) {
        setState(() {
          _initializing = false;
          _failed = true;
        });
      }
    }
  }

  @override
  void dispose() {
    unawaited(_controller?.dispose());
    super.dispose();
  }

  void _togglePlay() {
    final VideoPlayerController? c = _controller;
    if (c == null) return;
    if (c.value.isPlaying) {
      unawaited(c.pause());
    } else {
      unawaited(c.play());
    }
  }

  @override
  Widget build(BuildContext context) {
    final VideoPlayerController? controller = _controller;
    if (controller == null) {
      return Stack(
        fit: StackFit.expand,
        children: <Widget>[
          _FullPhoto(item: widget.item),
          Center(
            child: _failed
                ? const Text(
                    "这个视频暂时无法播放",
                    style: TextStyle(color: Colors.white70, fontSize: 13),
                  )
                : _initializing
                    ? const SizedBox(
                        width: 26,
                        height: 26,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Colors.white70,
                        ),
                      )
                    : const SizedBox.shrink(),
          ),
        ],
      );
    }
    return ValueListenableBuilder<VideoPlayerValue>(
      valueListenable: controller,
      builder: (BuildContext context, VideoPlayerValue value, Widget? _) {
        final double aspect = value.aspectRatio > 0 ? value.aspectRatio : 16 / 9;
        final double progress = value.duration.inMilliseconds > 0
            ? (value.position.inMilliseconds / value.duration.inMilliseconds)
                .clamp(0.0, 1.0)
                .toDouble()
            : 0;
        return GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: _togglePlay,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              Center(
                child: AspectRatio(
                  aspectRatio: aspect,
                  child: VideoPlayer(controller),
                ),
              ),
              if (!value.isPlaying)
                const Center(
                  child: Icon(
                    Icons.play_circle_fill_rounded,
                    color: Colors.white70,
                    size: 64,
                  ),
                ),
              Positioned(
                left: 24,
                right: 24,
                bottom: 16,
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(2),
                        child: LinearProgressIndicator(
                          value: progress,
                          minHeight: 3,
                          backgroundColor:
                              Colors.white.withValues(alpha: 0.24),
                          valueColor: const AlwaysStoppedAnimation<Color>(
                              Colors.white),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Text(
                      "${formatVideoDuration(value.position)} / "
                      "${formatVideoDuration(value.duration)}",
                      style:
                          const TextStyle(color: Colors.white70, fontSize: 11),
                    ),
                  ],
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
