import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";

import "../../core/config/media_url.dart";
import "../../core/utils/agent_result_parser.dart";
import "../../core/utils/link_utils.dart";
import "code_preview_page.dart";
import "media_thumbnail.dart";

/// 用系统浏览器打开作品下载地址（带鉴权 token；服务端在 HTML_PAGE_PATHS 白名单内
/// 把 `?token=` 落成同站 Cookie 后回真实文件）。
Future<void> openArtifactDownload(
  BuildContext context,
  String downloadPath,
) async {
  if (downloadPath.isEmpty) return;
  final Uri? uri = Uri.tryParse(MediaUrl.webViewPageUrl(downloadPath));
  if (uri == null) return;
  bool ok = false;
  try {
    ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {
    ok = false;
  }
  if (!ok && context.mounted) {
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      const SnackBar(content: Text("无法打开系统浏览器下载，请稍后重试")),
    );
  }
}

/// 打开作品全屏页：
///   - 代码作品（html/svg）：WebView 真实运行同一份 HTML；
///   - 文档/PDF/PPTX/图片：全屏显示内容首页截图（同一锁定视口、悬浮关闭/下载）；
///   - 无预览内容时退化为直接下载。
void _openArtifactFullscreen(
  BuildContext context, {
  required String title,
  required String previewPath,
  required String screenshotUrl,
  String downloadPath = "",
}) {
  if (previewPath.isNotEmpty || screenshotUrl.isNotEmpty) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => CodePreviewPage(
          url: previewPath.isEmpty ? "" : MediaUrl.webViewPageUrl(previewPath),
          title: title,
          downloadPath: downloadPath.isEmpty ? null : downloadPath,
          imageUrl: previewPath.isNotEmpty
              ? null
              : LinkUtils.resolveMediaUrlForHeaders(screenshotUrl),
        ),
      ),
    );
    return;
  }
  if (downloadPath.isNotEmpty) openArtifactDownload(context, downloadPath);
}

/// 统一作品卡（cardType: artifact，2026-12-30）。
///
/// 载荷（服务端 `buildArtifactCard`）：
///   extra.artifact = {
///     artifactId, title, kind, fileName, mime, size,
///     previewUrl（html/svg 才有真实运行环境）, downloadUrl, screenshotUrl, width, height
///   }
///
/// 设计原则：**所有内容同一种卡片**：横幅 16:10 画面居中展示作品/文档首页的真实内容
/// 截图（不裁切），点画面或标题进入锁定视口的全屏页；代码作品跑 WebView 真实效果，
/// 文档看内容大图；底栏统一为标题 + 提示 + 下载图标。
class ArtifactCard extends StatelessWidget {
  const ArtifactCard({super.key, required this.data, required this.cs});

  final AgentResultData data;
  final ColorScheme cs;

  Map<String, dynamic> _payload() {
    final Object? raw = data.extra?["artifact"];
    if (raw is Map) {
      return <String, dynamic>{
        for (final MapEntry<Object?, Object?> e in raw.entries)
          e.key.toString(): e.value,
      };
    }
    return const <String, dynamic>{};
  }

  static String _kindOf(Map<String, dynamic> p) {
    final String k = (p["kind"] ?? "").toString().trim().toLowerCase();
    if (k.isNotEmpty) return k;
    final String name = (p["fileName"] ?? "").toString();
    final int dot = name.lastIndexOf(".");
    return dot > 0 ? name.substring(dot + 1).toLowerCase() : "other";
  }

  static int? _intOf(Object? raw) {
    if (raw is num) return raw.toInt();
    return int.tryParse(raw?.toString() ?? "");
  }

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic> p = _payload();
    final String kind = _kindOf(p);
    final String rawTitle = ((p["title"] ?? data.title) as Object?).toString().trim();
    final String title = rawTitle.isEmpty ? "作品" : rawTitle;
    final String previewPath = (p["previewUrl"] ?? "").toString().trim();
    final String downloadPath = (p["downloadUrl"] ?? "").toString().trim();
    final String shotPath = (p["screenshotUrl"] ?? "").toString().trim();

    return ArtifactPreviewCard(
      cs: cs,
      title: title,
      screenshotUrl: shotPath,
      screenshotLightUrl: (p["screenshotLightUrl"] ?? "").toString().trim(),
      previewPath: previewPath,
      downloadPath: downloadPath,
      width: _intOf(p["width"]),
      height: _intOf(p["height"]),
      kind: kind,
      size: _intOf(p["size"]) ?? 0,
    );
  }
}

/// 统一作品卡主体：与「明日速览」卡同尺寸口径（桌面最大 440 宽，手机跟随
/// 消息列宽度）；画面只截取真实内容的一小部分作预览，不把整份内容压进小卡。
/// 点击画面或标题进入可缩放、可上下滑动的全屏页看完整内容。
/// 旧的 `code_preview` 卡复用同一套视觉。
class ArtifactPreviewCard extends StatelessWidget {
  const ArtifactPreviewCard({
    super.key,
    required this.cs,
    required this.title,
    required this.screenshotUrl,
    required this.previewPath,
    this.screenshotLightUrl = "",
    this.downloadPath = "",
    this.width,
    this.height,
    this.kind,
    this.size,
  });

  final ColorScheme cs;
  final String title;
  final String screenshotUrl;
  final String screenshotLightUrl;
  final String previewPath;
  final String downloadPath;
  final int? width;
  final int? height;
  final String? kind;
  final int? size;

  /// 与明日速览卡同宽（桌面 440，手机因父约束更窄则自然满宽）。
  static const double _cardMaxWidth = 440;

  /// 矮横幅预览：只展示内容顶部的一小部分，不做整份内容缩放。
  static const double _cardAspect = 2.2;

  @override
  Widget build(BuildContext context) {
    // 卡片内底色与合成文档预览截图都跟随主题：深色/浅色主题各取对应资源。
    final bool isLight = Theme.of(context).brightness == Brightness.light;
    final String shotUrl = isLight && screenshotLightUrl.isNotEmpty
        ? screenshotLightUrl
        : screenshotUrl;
    final bool hasShot = shotUrl.isNotEmpty;
    final bool hasPreview = previewPath.isNotEmpty;
    // 卡片现在铺满消息列宽度，缩略图不能再用默认 400px（会糊），按需取 960px。
    final String cardShotUrl = shotUrl.contains("/agent/images/")
        ? MediaUrl.resolve(shotUrl, query: const <String, String>{"w": "960"})
        : shotUrl;

    void open() => _openArtifactFullscreen(
          context,
          title: title,
          previewPath: previewPath,
          screenshotUrl: shotUrl,
          downloadPath: downloadPath,
        );

    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: _cardMaxWidth),
      child: SizedBox(
        width: double.infinity,
        child: Container(
        decoration: BoxDecoration(
          color: cs.surfaceContainerLow,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: cs.outlineVariant.withValues(alpha: 0.45)),
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            // 作品/文档预览画面：只截取内容顶部的一小块（cover + topCenter），
            // 不把整份内容压进小卡；完整内容点开全屏页看。
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: open,
              child: AspectRatio(
                aspectRatio: _cardAspect,
                child: Stack(
                  fit: StackFit.expand,
                  children: <Widget>[
                    ColoredBox(color: cs.surfaceContainer),
                    if (hasShot)
                      MediaThumbnail(
                        url: cardShotUrl,
                        cs: cs,
                        width: double.infinity,
                        height: double.infinity,
                        borderRadius: 0,
                        fit: BoxFit.cover,
                        alignment: Alignment.topCenter,
                      )
                    else
                      Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Icon(
                              Icons.auto_awesome_rounded,
                              color: cs.onSurfaceVariant,
                              size: 28,
                            ),
                            const SizedBox(height: 8),
                            Text(
                              hasPreview ? "点开查看真实效果" : "暂无预览图",
                              style: TextStyle(
                                color: cs.onSurfaceVariant,
                                fontSize: 12,
                              ),
                            ),
                          ],
                        ),
                      ),
                    if (hasPreview || hasShot)
                      Positioned(
                        right: 10,
                        bottom: 10,
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 9,
                            vertical: 5,
                          ),
                          decoration: BoxDecoration(
                            color: cs.inverseSurface.withValues(alpha: 0.68),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: <Widget>[
                              Icon(
                                hasPreview
                                    ? Icons.fullscreen_rounded
                                    : Icons.open_in_full_rounded,
                                size: 13,
                                color: cs.onInverseSurface,
                              ),
                              const SizedBox(width: 4),
                              Text(
                                hasPreview ? "全屏查看" : "看内容",
                                style: TextStyle(
                                  color: cs.onInverseSurface,
                                  fontSize: 11,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
            // 底栏：标题 + 交互提示 + 下载源文件（所有卡片统一）。
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 7, 4, 7),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: open,
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: cs.onSurface,
                              fontSize: 13.5,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            hasPreview || hasShot
                                ? "点击查看全屏效果"
                                : "点击下载文件",
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: cs.onSurfaceVariant,
                              fontSize: 11.5,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  if (downloadPath.isNotEmpty)
                    IconButton(
                      tooltip: "下载文件",
                      visualDensity: VisualDensity.compact,
                      icon: Icon(
                        Icons.download_rounded,
                        size: 20,
                        color: cs.onSurfaceVariant,
                      ),
                      onPressed: () => openArtifactDownload(context, downloadPath),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
      ),
    );
  }
}
