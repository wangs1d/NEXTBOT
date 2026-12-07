import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";

import "../../core/config/api_config.dart";
import "../camera_guidance/photo_capture_ledger.dart";
import "../chat/media_disk_cache.dart";
import "album_bursts_page.dart";
import "album_cleanup_page.dart";
import "album_sources.dart";

/// 相册（2026-12-06 重设计）。
///
/// 结构上只为两件事服务：
/// 1. **来源可插拔**——所有内容经 [albumSources] 注册表接入，v1 是
///    「手机相册」「云端图库」，后续加来源只改注册表（见 album_sources.dart
///    顶部注释）。主网格恒按时间序，**不做按分排序**（定调）。
/// 2. **智能整理**——网格上方的整理区，入口卡只在有数据时出现：
///    废片清理（低分候选，逐张确认，删入系统回收站）、连拍聚组
///    （同一次引导拍摄 ≥2 张成组，组内按分排序选片）。
///
/// 主网格不承载任何操作按钮：浏览为点开大图，长按进入多选（后续扩展）。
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

  final ScrollController _scroll = ScrollController();

  @override
  void initState() {
    super.initState();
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

  Future<void> _reload() async {
    setState(() {
      _loading = true;
      _error = null;
      _items.clear();
      _nextPageToken = null;
    });
    unawaited(_loadOrganizer());
    try {
      final AlbumSourcePage page = await _source.load();
      if (!mounted) return;
      setState(() {
        _items.addAll(page.items);
        _nextPageToken = page.nextPageToken;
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
              onRefresh: _reload,
              child: _buildBody(cs),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSourceChips(ColorScheme cs) {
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
    return ListView(
      controller: _scroll,
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 24),
      children: <Widget>[
        if (!_organizerLoading && (_cleanupCount > 0 || _burstCount > 0))
          _buildOrganizer(cs),
        const SizedBox(height: 4),
        _buildGrid(cs),
        if (_loadingMore)
          const Padding(
            padding: EdgeInsets.all(14),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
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

  Widget _buildGrid(ColorScheme cs) {
    if (_items.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 56),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.photo_outlined, size: 44, color: cs.outline),
            const SizedBox(height: 10),
            Text("${_source.label}还没有照片", style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13)),
          ],
        ),
      );
    }
    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
        maxCrossAxisExtent: 112,
        mainAxisSpacing: 4,
        crossAxisSpacing: 4,
      ),
      itemCount: _items.length,
      itemBuilder: (BuildContext context, int index) =>
          _AlbumTile(item: _items[index]),
    );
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
  const _AlbumTile({required this.item});

  final AlbumItem item;

  /// 服务端相对路径补 httpBase；绝对 URL 原样。
  String get _thumbUrl {
    final String url = item.thumbUrl ?? "";
    if (url.isEmpty) return url;
    return url.startsWith("http") ? url : "${ApiConfig.httpBase}$url";
  }

  @override
  Widget build(BuildContext context) {
    final Future<Uint8List?> Function()? loader = item.thumbBytes;
    if (loader != null) {
      return FutureBuilder<Uint8List?>(
        future: loader(),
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
    final String url = _thumbUrl;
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
