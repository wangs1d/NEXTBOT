import "package:flutter/material.dart";

import "../../core/config/media_url.dart";
import "media_archive.dart";
import "media_disk_cache.dart";

/// 统一媒体缩略图：网络图 + 统一加载动画 + 统一错误占位 + 圆角裁剪。
///
/// 供图片网格（[agent_result_card.dart] 的 _GalleryImageTile / _SinglePhotoTile）
/// 与内联 markdown 图（content_summary_detail_formatter.dart 的 _InlineImage）共用，
/// 消除多份重复的 loading/error 占位实现，让图片在各处视觉风格完全一致。
///
/// 本组件只负责「图片渲染 + 占位 + 圆角」，不负责点击交互；各调用方按自己的
/// 预览/跳转逻辑用 GestureDetector / InkWell 包裹。
class MediaThumbnail extends StatelessWidget {
  const MediaThumbnail({
    super.key,
    required this.url,
    required this.cs,
    this.width,
    this.height,
    this.borderRadius = 8,
    this.fit = BoxFit.cover,
    this.alignment = Alignment.center,
    this.errorIcon = Icons.broken_image_outlined,
    this.loadingStrokeWidth = 2,
    this.qr = false,
  });

  /// 已 resolve 的网络图片地址（调用方在传入前做好代理地址解析）。
  final String url;
  final ColorScheme cs;
  final double? width;
  final double? height;
  final double borderRadius;
  final BoxFit fit;
  final AlignmentGeometry alignment;
  final IconData errorIcon;
  final double loadingStrokeWidth;

  /// 是否二维码（2026-12-13）：跳过 ?w=400 缩略，避免码被压糊扫不出。
  final bool qr;

  /// 卡片渲染用的缩略图地址（2026-12-13）。
  ///
  /// 根因：服务端 `search_images` 下发的 mediaUrl/thumbnailUrl 都是转存后的
  /// **原图**（1~3MB），聊天卡片直接下原图 → 首帧要等一整个大文件下载+解码，
  /// 表现为「照片在卡片里加载一下才好」。服务端 `image-files.ts` 早已支持
  /// `?w=400` 按需压 400px webp（1.5MB→19KB，首压一次后续命中），但聊天
  /// 卡片这条路径一直没用上——资料库格子用了，所以资料库秒开。
  ///
  /// 这里在渲染侧按需拼 `?w=400`：只作用于 /agent/images/ 与行程媒体，
  /// 且不改 [url] 本身——预览面板拿到的仍是原图地址，点开大图依然清晰。
  /// 二维码跳过（缩略会糊到扫不出）；已带 `w=` 的不重复拼。
  ///
  /// 2026-12-19：先补全相对路径（`/travel/media/assets/…`）。行程媒体在
  /// 载荷里是相对地址，磁盘缓存/归档只认 http——不补全就整批跳过缓存层，
  /// 直接掉进 `Image.network` 的裸加载（无凭证、无落盘，正是"看不到图"）。
  String _displayUrl() {
    final String absolute = MediaUrl.resolve(url);
    return qr ? absolute : MediaArchive.cardThumbUrl(absolute);
  }

  @override
  Widget build(BuildContext context) {
    // 骨架占位替代转圈（2026-12-13）：纯色块 + 底部浅色条，首帧不闪。
    // loadingStrokeWidth 保留为参数兼容既有调用方，骨架不再使用它。
    final Widget loadingBox = Container(
      color: cs.surfaceContainerHighest,
      alignment: Alignment.bottomLeft,
      padding: const EdgeInsets.all(10),
      child: Container(
        height: 6,
        width: 44,
        decoration: BoxDecoration(
          color: cs.onSurfaceVariant.withValues(alpha: 0.18),
          borderRadius: BorderRadius.circular(3),
        ),
      ),
    );
    final Widget errorBox = Container(
      color: cs.surfaceContainerHighest,
      alignment: Alignment.center,
      child: Icon(errorIcon, color: cs.onSurfaceVariant),
    );
    final String displayUrl = _displayUrl();

    // 解码宽度按「显示宽 × 屏幕密度」封顶（2026-11-12）：不设时 Flutter 按
    // 原图尺寸解码，一张 2048px 的生成图塞进 120px 缩略图要吃掉十几 MB 内存，
    // 一屏几张就会明显卡顿/掉帧。
    // width 可能是 double.infinity（铺满父级）——此时算不出目标像素，交给
    // 布局后的尺寸，绝不能拿 Infinity 去 round（会直接抛异常）。
    final double dpr = MediaQuery.devicePixelRatioOf(context);
    final double? w = width;
    final int? cacheWidth =
        (w == null || !w.isFinite) ? null : (w * dpr).round().clamp(64, 4096);

    return ClipRRect(
      borderRadius: BorderRadius.circular(borderRadius),
      child: SizedBox(
        width: width,
        height: height,
        // 磁盘缓存版（2026-10-12）：历史消息照片重启后直接命中本地落盘
        // 秒出，不再逐张重新下载（Image.network 只有进程内内存缓存）。
        child: CachedMediaImage(
          url: displayUrl,
          fit: fit,
          alignment: alignment,
          width: width,
          height: height,
          cacheWidth: cacheWidth,
          loadingBuilder: (BuildContext context) => loadingBox,
          errorBuilder:
              (BuildContext context, Object error, StackTrace? stackTrace) {
            return errorBox;
          },
        ),
      ),
    );
  }
}