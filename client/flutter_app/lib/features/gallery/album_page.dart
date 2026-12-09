import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";

import "../../core/config/api_config.dart";
import "../camera_guidance/photo_capture_ledger.dart";
import "../chat/media_disk_cache.dart";
import "album_bursts_page.dart";
import "album_cleanup_page.dart";
import "album_sources.dart";
import "grading_sheet.dart";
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
      child: _buildImage(),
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
    return item!.fullBytes!();
  }

  Future<void> _openRecrop() async {
    if (_editing) return;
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

  Future<void> _openGrading() async {
    if (_editing) return;
    final AlbumItem? item = _current;
    final Uint8List? bytes = await _currentBytes();
    if (!mounted) return;
    if (bytes == null || item == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text("这张照片暂时无法读取")),
      );
      return;
    }
    setState(() => _editing = true);
    final bool changed = await GradingSheet.show(
      context,
      bytes: bytes,
      photoKey: item.id,
    );
    if (!mounted) return;
    setState(() => _editing = false);
    if (changed) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text("调色参数已保存，原图未修改")),
      );
    }
  }

  @override
  void initState() {
    super.initState();
    _index = widget.initialIndex;
    _controller = PageController(initialPage: _index);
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

  @override
  Widget build(BuildContext context) {
    final AlbumItem? current = widget.items.isEmpty
        ? null
        : widget.items[_index.clamp(0, widget.items.length - 1).toInt()];
    final DateTime? takenAt = current?.takenAt;
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        children: <Widget>[
          if (widget.items.isEmpty)
            const Center(
              child: Text("没有照片", style: TextStyle(color: Colors.white54)),
            )
          else
            PageView.builder(
              controller: _controller,
              // 放大后禁用翻页，把横向拖动手势留给图片平移。
              physics: _zoomed
                  ? const NeverScrollableScrollPhysics()
                  : const PageScrollPhysics(),
              itemCount: widget.items.length,
              onPageChanged: (int index) => setState(() {
                _index = index;
                _zoomed = false;
              }),
              itemBuilder: (BuildContext context, int index) {
                final AlbumItem item = widget.items[index];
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
                      if (current?.fullBytes != null) ...<Widget>[
                        IconButton(
                          tooltip: "重新构图",
                          onPressed: _editing ? null : _openRecrop,
                          icon: const Icon(
                            Icons.crop_rounded,
                            color: Colors.white,
                            size: 21,
                          ),
                        ),
                        IconButton(
                          tooltip: "七轴调色",
                          onPressed: _editing ? null : _openGrading,
                          icon: const Icon(
                            Icons.tune_rounded,
                            color: Colors.white,
                            size: 21,
                          ),
                        ),
                      ],
                      if (widget.source.canDelete)
                        _deleting
                            ? const Padding(
                                padding: EdgeInsets.all(12),
                                child: SizedBox(
                                  width: 20,
                                  height: 20,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                    color: Colors.white,
                                  ),
                                ),
                              )
                            : IconButton(
                                onPressed: _deleteCurrent,
                                icon: const Icon(
                                  Icons.delete_outline_rounded,
                                  color: Colors.white,
                                  size: 22,
                                ),
                              )
                      else
                        const SizedBox(width: 48),
                    ],
                  ),
                ),
              ),
            ),
          ),
          if (takenAt != null)
            Positioned(
              left: 0,
              right: 0,
              bottom: 0,
              child: Container(
                padding: const EdgeInsets.only(top: 24, bottom: 8),
                decoration: const BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.bottomCenter,
                    end: Alignment.topCenter,
                    colors: <Color>[Color(0x99000000), Color(0x00000000)],
                  ),
                ),
                child: SafeArea(
                  top: false,
                  child: Text(
                    _formatTakenAt(takenAt),
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: Colors.white70, fontSize: 12),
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

  @override
  void initState() {
    super.initState();
    _future = widget.item.fullBytes?.call();
  }

  @override
  void didUpdateWidget(covariant _FullPhoto oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.item.id != widget.item.id) {
      _future = widget.item.fullBytes?.call();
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
            return Image.memory(bytes, fit: BoxFit.contain, gaplessPlayback: true);
          }
          if (snapshot.hasError ||
              snapshot.connectionState == ConnectionState.done) {
            return _broken();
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
