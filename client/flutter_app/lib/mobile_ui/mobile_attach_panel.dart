import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:permission_handler/permission_handler.dart";
import "package:photo_manager/photo_manager.dart";

import "../core/vision/pick_gallery_vision.dart";
import "../core/vision/vision_user_limits.dart";
import "../core/vision/vision_wire_frame.dart";
import "../features/gallery/device_album_cache.dart";
import "mobile_theme.dart";

/// 手机端输入栏「+」展开的附件面板（2026-12-14 第四次定稿）。
///
/// 形态：就地展开在输入框下方，输入框始终可见在上方；不是模态弹窗。
///
/// 交互：
/// - 点照片**立刻**进输入框上方的待发送条：先用相册缓存里已解码的
///   240px 缩略图占位（零等待），随后后台换成 2048px 高清帧原地替换。
/// - 已加入的格子按点击顺序标 1/2/3…（数量上限与服务端 16 帧对齐，
///   不再限 4 张）；再点一次即撤回（连同待发送条里的那张一起移除），
///   序号自动重排。
/// - 九宫格滑到底自动续页（每次再取 60 张），可一直翻到更早的照片。
/// - 相册枚举与缩略图统一走 [DeviceAlbumCache]，与相册页/辅助拍照角标
///   共用缓存与并发控制，不重复请求平台通道。
class MobileAttachPanel extends StatefulWidget {
  const MobileAttachPanel({
    super.key,
    required this.onCall,
    required this.onFrame,
    required this.onRemoveFrame,
    required this.addedSourceIds,
  });

  /// 点「打电话」时回调，由外层处理（当前为「还未开放」提示）。
  final VoidCallback onCall;

  /// 点照片后回调（先占位帧、再高清帧，sourceId 相同，外层按 sourceId 替换）。
  final ValueChanged<VisionWireFrame> onFrame;

  /// 撤回一张（按 sourceId），外层从待发送条移除。
  final ValueChanged<String> onRemoveFrame;

  /// 待发送条里已有哪些图（sourceId，按顺序），用于序号角标与撤回判断。
  final List<String> addedSourceIds;

  @override
  State<MobileAttachPanel> createState() => _MobileAttachPanelState();
}

class _MobileAttachPanelState extends State<MobileAttachPanel> {
  final List<AssetEntity> _assets = <AssetEntity>[];
  final Set<String> _thumbRequested = <String>{};
  bool _loading = true;
  bool _loadingMore = false;
  bool _denied = false;

  /// 与 `_toFrame` 生成的 sourceId 规则保持一致。
  String _sourceIdFor(AssetEntity asset) =>
      "gallery:${asset.id}.${asset.title ?? 'jpg'}";

  @override
  void initState() {
    super.initState();
    unawaited(_loadGallery());
  }

  Future<void> _loadGallery() async {
    // 秒显：命中共享缓存先铺首屏，不等平台通道（2026-12-14 回归修复）。
    final List<AssetEntity> cached =
        DeviceAlbumCache.instance.cachedRange(0, 60);
    if (cached.isNotEmpty && mounted) {
      setState(() {
        _assets
          ..clear()
          ..addAll(cached);
        _loading = false;
      });
      unawaited(_warmThumbs(cached.take(12)));
    }

    // 后台静默刷新：path() 内部已做权限解析并缓存，不再每次开面板都
    // 额外走一次 requestPermissionExtend 平台通道。
    final AssetPathEntity? path = await DeviceAlbumCache.instance.path();
    if (path == null) {
      // 只有解析不到相册时才单独确认权限，给出明确的 denied 提示。
      PermissionState state;
      try {
        state = await PhotoManager.requestPermissionExtend();
      } catch (_) {
        state = PermissionState.denied;
      }
      if (!state.hasAccess && !state.isAuth) {
        if (mounted) setState(() => _denied = true);
        return;
      }
    }
    try {
      final List<AssetEntity> assets =
          await DeviceAlbumCache.instance.range(0, 60);
      if (!mounted) return;
      final bool changed = assets.length != _assets.length ||
          (assets.isNotEmpty &&
              _assets.isNotEmpty &&
              assets.first.id != _assets.first.id);
      if (changed) {
        setState(() {
          _assets
            ..clear()
            ..addAll(assets);
          _loading = false;
        });
        unawaited(_warmThumbs(assets.take(12)));
      } else if (_loading) {
        setState(() => _loading = false);
      }
    } catch (_) {
      if (mounted && _assets.isEmpty) setState(() => _loading = false);
    }
  }

  /// 滑到快见底时续页：每次再取 60 张，命中 [DeviceAlbumCache] 区间缓存。
  Future<void> _loadMore() async {
    if (_loadingMore || _loading) return;
    _loadingMore = true;
    try {
      final int start = _assets.length;
      final List<AssetEntity> page =
          await DeviceAlbumCache.instance.range(start, start + 60);
      if (!mounted) return;
      if (page.isEmpty) {
        _loadingMore = false;
        return;
      }
      setState(() {
        _assets.addAll(page);
        _loadingMore = false;
      });
    } catch (_) {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  /// 缩略图预热统一走共享缓存的 4 路并发（尺寸与面板格子一致），
  /// 全部完成后只刷新一次；此前每批 setState 会和网格的按需请求抢通道。
  Future<void> _warmThumbs(Iterable<AssetEntity> assets) async {
    await DeviceAlbumCache.instance.warm(
      assets,
      size: DeviceAlbumCache.cellThumbSize,
    );
    if (mounted) setState(() {});
  }

  bool _thumbRefreshScheduled = false;

  /// 同一帧内回来的多张缩略图合并成一次重建。
  void _scheduleThumbRefresh() {
    if (_thumbRefreshScheduled || !mounted) return;
    _thumbRefreshScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _thumbRefreshScheduled = false;
      if (mounted) setState(() {});
    });
  }

  /// 预热范围之外的格子按需补缩略图（同图只请求一次）。
  void _ensureThumb(AssetEntity asset) {
    if (DeviceAlbumCache.instance.peek(asset.id,
            size: DeviceAlbumCache.cellThumbSize) !=
        null) {
      return;
    }
    if (!_thumbRequested.add(asset.id)) return;
    DeviceAlbumCache.instance
        .thumbFor(asset, size: DeviceAlbumCache.cellThumbSize)
        .then((_) => _scheduleThumbRefresh())
        .catchError((Object _) {});
  }

  /// 相册资源 → VisionWireFrame（2048px 平台缩略图）。
  ///
  /// 绝大多数落在服务端单帧上限（3MiB）内直接当发送帧用；只有超限的
  /// 少数巨图才走 [frameFromGalleryBytes] 兜底压缩。
  Future<VisionWireFrame?> _toFrame(AssetEntity asset) async {
    try {
      final Uint8List? bytes = await asset.thumbnailDataWithSize(
        const ThumbnailSize(
          kAgentUserVisionMaxEdgePx,
          kAgentUserVisionMaxEdgePx,
        ),
        quality: 88,
      );
      if (bytes == null || bytes.isEmpty) return null;
      final String name = "${asset.id}.${asset.title ?? 'jpg'}";
      if (bytes.length > kAgentUserVisionMaxBytesPerFrame) {
        return await frameFromGalleryBytes(bytes, name: name);
      }
      return VisionWireFrame(
        sourceKind: "agent_attachment",
        sourceId: "gallery:$name",
        mimeType: sniffImageMimeType(bytes, pathHint: asset.title ?? name),
        bytes: bytes,
        capturedAt: DateTime.now().toUtc().toIso8601String(),
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> _takePhoto() async {
    final VisionWireFrame? frame = await pickCameraVisionWireFrame();
    if (!mounted || frame == null) return;
    widget.onFrame(frame);
  }

  Future<void> _pickFromSystemGallery() async {
    final List<VisionWireFrame> frames = await pickGalleryVisionWireFrames();
    if (!mounted) return;
    for (final VisionWireFrame frame in frames) {
      widget.onFrame(frame);
    }
  }

  /// 「本地文件」：走系统文件管理器（非相册），从任意目录选图片文件。
  Future<void> _pickLocalFile() async {
    final VisionWireFrame? frame = await pickLocalFileVisionWireFrame();
    if (!mounted || frame == null) return;
    widget.onFrame(frame);
  }

  /// 点格子：已加入的再点一次即撤回；未加入的先占位秒出、后台换高清。
  void _onTapTile(AssetEntity asset) {
    final String sourceId = _sourceIdFor(asset);
    if (widget.addedSourceIds.contains(sourceId)) {
      widget.onRemoveFrame(sourceId);
      return;
    }
    if (widget.addedSourceIds.length >= kAgentUserVisionMaxFrames) return;
    unawaited(_addAsset(asset, sourceId));
  }

  Future<void> _addAsset(AssetEntity asset, String sourceId) async {
    // 秒出：缓存里的 240 缩略图已解码在内存，直接当占位帧交给外层。
    final Uint8List? thumb = DeviceAlbumCache.instance.peek(
      asset.id,
      size: DeviceAlbumCache.cellThumbSize,
    );
    if (thumb != null) {
      widget.onFrame(VisionWireFrame(
        sourceKind: "agent_attachment",
        sourceId: sourceId,
        mimeType: sniffImageMimeType(thumb, pathHint: asset.title ?? sourceId),
        bytes: thumb,
        capturedAt: DateTime.now().toUtc().toIso8601String(),
      ));
    }
    final VisionWireFrame? full = await _toFrame(asset);
    if (full != null) {
      // 同 sourceId，外层原地替换占位帧。
      widget.onFrame(full);
    } else if (thumb == null) {
      // 占位帧也没交出去：什么都不做，用户可再点一次。
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color panelBg = dark ? const Color(0xFF151515) : p.surface;
    final Color iconColor = dark ? const Color(0xFFE6E6E6) : p.textPrimary;
    final Color labelColor = dark ? const Color(0xFF9A9A9A) : p.textSecondary;

    return Container(
      decoration: BoxDecoration(
        color: panelBg,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
      ),
      child: SafeArea(
        top: false,
        // 底部让位由聊天页负责（面板在 body 内、需避开玻璃 tab 栏），
        // 这里再加一次会把间距叠成两倍。
        bottom: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 36,
              height: 4,
              margin: const EdgeInsets.only(top: 10, bottom: 6),
              decoration: BoxDecoration(
                color: dark ? const Color(0xFF4A4A4A) : p.divider,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
              child: Row(
                children: <Widget>[
                  _actionTile(
                    icon: Icons.photo_camera_outlined,
                    label: "拍照",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _takePhoto,
                  ),
                  _actionTile(
                    icon: Icons.photo_library_outlined,
                    label: "相册",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _pickFromSystemGallery,
                  ),
                  _actionTile(
                    icon: Icons.folder_outlined,
                    label: "本地文件",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _pickLocalFile,
                  ),
                  _actionTile(
                    icon: Icons.phone_outlined,
                    label: "打电话",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: widget.onCall,
                  ),
                ],
              ),
            ),
            Divider(height: 1, color: dark ? const Color(0xFF262626) : p.divider),
            _buildGrid(p, dark, labelColor),
          ],
        ),
      ),
    );
  }

  Widget _actionTile({
    required IconData icon,
    required String label,
    required Color color,
    required Color labelColor,
    required VoidCallback onTap,
  }) {
    return Expanded(
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 46,
              height: 46,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: color.withValues(alpha: 0.08),
              ),
              child: Icon(icon, size: 23, color: color),
            ),
            const SizedBox(height: 7),
            Text(label, style: TextStyle(fontSize: 11, color: labelColor)),
          ],
        ),
      ),
    );
  }

  Widget _buildGrid(MobilePalette p, bool dark, Color labelColor) {
    const double tileH = 92;
    // 所有状态同高：加载完成换成网格时面板高度不变，避免 AnimatedSize
    // 二次伸缩造成的跳动感。
    const double gridH = tileH * 2 + 8 + 12;
    if (_denied) {
      return SizedBox(
        height: gridH,
        child: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.photo_library_outlined,
                  size: 30, color: labelColor),
              const SizedBox(height: 10),
              Text("需要相册权限才能显示照片",
                  style: TextStyle(fontSize: 12, color: labelColor)),
              const SizedBox(height: 10),
              TextButton(
                onPressed: () => unawaited(openAppSettings()),
                child: const Text("去设置"),
              ),
            ],
          ),
        ),
      );
    }
    if (_loading) {
      return const SizedBox(
        height: gridH,
        child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
      );
    }
    if (_assets.isEmpty) {
      return SizedBox(
        height: gridH,
        child: Center(
          child: Text("相册还没有照片",
              style: TextStyle(fontSize: 12, color: labelColor)),
        ),
      );
    }
    return SizedBox(
      height: gridH,
      child: GridView.builder(
        padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
        physics: const BouncingScrollPhysics(),
        gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: 4,
          mainAxisSpacing: 4,
          crossAxisSpacing: 4,
          childAspectRatio: 1,
        ),
        itemCount: _assets.length,
        itemBuilder: (BuildContext context, int index) {
          if (index >= _assets.length - 8) _loadMore();
          final AssetEntity asset = _assets[index];
          final Uint8List? thumb = DeviceAlbumCache.instance.peek(
            asset.id,
            size: DeviceAlbumCache.cellThumbSize,
          );
          final int order =
              widget.addedSourceIds.indexOf(_sourceIdFor(asset));
          final bool added = order >= 0;
          if (thumb == null) _ensureThumb(asset);
          return GestureDetector(
            onTap: () => _onTapTile(asset),
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: thumb == null
                      ? Container(color: dark ? const Color(0xFF232323) : p.divider)
                      : Image.memory(
                          thumb,
                          fit: BoxFit.cover,
                          gaplessPlayback: true,
                          filterQuality: FilterQuality.low,
                        ),
                ),
                if (added)
                  DecoratedBox(
                    decoration: BoxDecoration(
                      color: Colors.black.withValues(alpha: 0.25),
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ),
                Positioned(
                  right: 4,
                  bottom: 4,
                  child: Container(
                    width: 20,
                    height: 20,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: added
                          ? Colors.white
                          : Colors.black.withValues(alpha: 0.35),
                      border: Border.all(color: Colors.white, width: 2),
                    ),
                    child: added
                        ? Text(
                            "${order + 1}",
                            style: const TextStyle(
                              fontSize: 10,
                              height: 1.0,
                              fontWeight: FontWeight.w600,
                              color: Colors.black,
                            ),
                          )
                        : null,
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}
