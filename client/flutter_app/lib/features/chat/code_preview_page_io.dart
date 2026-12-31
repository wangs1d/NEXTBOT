import "dart:io" show Platform;

import "package:flutter/gestures.dart";
import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";
import "package:webview_windows/webview_windows.dart";

import "../../core/config/media_url.dart";
import "../../core/services/windows_webview_bootstrap_io.dart";
import "code_preview_lock_script.dart";
import "code_preview_page_mobile.dart";

/// 作品全屏真实效果页（2026-12-30 改版）。
///
/// 用 WebView 全屏加载服务端 `/api/code-artifacts/<id>/preview`：
/// - Windows：webview_windows（WebView2）；
/// - Android / iOS：webview_flutter（沉浸式全屏）。
/// 页面地址由调用方用 MediaUrl.webViewPageUrl 拼好（带 ?token=，服务端落同站
/// Cookie），HTML 里的外链脚本/CSS/图片照常加载，动画与交互真实运行。
///
/// 交互：普通滚轮/触摸上下滚动、Ctrl+滚轮缩放、拖动平移（文档/图片页）与
/// 双击/捏合放大；注入脚本会解除作品自带的 `overflow:hidden`，保证固定画布
/// 作品也能完整滚动查看。顶部只保留箭头返回、标题与下载，不显示缩放数值。
class CodePreviewPage extends StatefulWidget {
  const CodePreviewPage({
    super.key,
    required this.url,
    required this.title,
    this.downloadPath,
    this.imageUrl,
  });

  final String url;
  final String title;
  final String? downloadPath;

  /// 文档/PDF/PPTX/图片类作品：全屏显示服务端渲染的内容首页截图。
  final String? imageUrl;

  @override
  State<CodePreviewPage> createState() => _CodePreviewPageState();
}

class _CodePreviewPageState extends State<CodePreviewPage> {
  final ValueNotifier<double> _webZoom = ValueNotifier<double>(1.0);
  final TransformationController _imageTransform = TransformationController();

  bool get _isImage => (widget.imageUrl ?? "").trim().isNotEmpty;

  @override
  void dispose() {
    _webZoom.dispose();
    _imageTransform.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final String heading = widget.title.trim().isEmpty ? "真实效果" : widget.title.trim();
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Widget body = _isImage
        ? _CodePreviewImage(
            url: widget.imageUrl!,
            transform: _imageTransform,
          )
        : Platform.isWindows
            ? _CodePreviewWindows(url: widget.url, zoom: _webZoom)
            : CodePreviewMobile(url: widget.url);
    final bool hasDownload =
        widget.downloadPath != null && widget.downloadPath!.trim().isNotEmpty;

    return Scaffold(
      backgroundColor: cs.surface,
      body: Stack(
        children: <Widget>[
          Positioned.fill(child: body),
          Positioned(
            left: 0,
            right: 0,
            top: 0,
            child: SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(10, 8, 10, 0),
                child: Row(
                  children: <Widget>[
                    _GlassButton(
                      icon: Icons.arrow_back_rounded,
                      tooltip: "返回",
                      onTap: () => Navigator.of(context).maybePop(),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        heading,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: cs.onSurface,
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    if (hasDownload)
                      Padding(
                        padding: const EdgeInsets.only(left: 10),
                        child: _GlassButton(
                          icon: Icons.download_rounded,
                          tooltip: "下载源文件",
                          onTap: () => _download(context, widget.downloadPath!),
                        ),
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

  Future<void> _download(BuildContext context, String path) async {
    final Uri? uri = Uri.tryParse(MediaUrl.webViewPageUrl(path));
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
}

/// 悬浮在页面顶部的半透明圆钮（返回 / 下载）。
class _GlassButton extends StatelessWidget {
  const _GlassButton({
    required this.icon,
    required this.tooltip,
    required this.onTap,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: Material(
        color: cs.inverseSurface.withValues(alpha: 0.62),
        shape: const CircleBorder(),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          customBorder: const CircleBorder(),
          onTap: onTap,
          child: SizedBox(
            width: 40,
            height: 40,
            child: Icon(icon, size: 21, color: cs.onInverseSurface),
          ),
        ),
      ),
    );
  }
}

/// 深色全屏底上的加载/报错占位（与平台无关）。
class CodePreviewStatus extends StatelessWidget {
  const CodePreviewStatus({
    super.key,
    this.message,
    this.loading = false,
    this.onRetry,
  });

  final String? message;
  final bool loading;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (loading)
              SizedBox(
                width: 22,
                height: 22,
                child: CircularProgressIndicator(
                  strokeWidth: 2.2,
                  color: cs.primary,
                ),
              )
            else
              Icon(
                Icons.error_outline_rounded,
                color: cs.onSurfaceVariant,
                size: 28,
              ),
            if (message != null) ...<Widget>[
              const SizedBox(height: 12),
              Text(
                message!,
                textAlign: TextAlign.center,
                style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13),
              ),
            ],
            if (onRetry != null) ...<Widget>[
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: onRetry,
                style: OutlinedButton.styleFrom(
                  foregroundColor: cs.onSurface,
                  side: BorderSide(color: cs.outline),
                ),
                child: const Text("重试"),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _CodePreviewWindows extends StatefulWidget {
  const _CodePreviewWindows({required this.url, required this.zoom});

  final String url;
  final ValueNotifier<double> zoom;

  @override
  State<_CodePreviewWindows> createState() => _CodePreviewWindowsState();
}

class _CodePreviewWindowsState extends State<_CodePreviewWindows> {
  final WebviewController _controller = WebviewController();
  bool _initialized = false;
  bool _ready = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    widget.zoom.addListener(_onZoomChanged);
    _init();
  }

  Future<void> _onZoomChanged() async {
    if (!_initialized) return;
    try {
      await _controller.setZoomFactor(widget.zoom.value);
    } catch (_) {
      // 页面切换瞬间可能失败，下一次缩放会重新生效。
    }
  }

  Future<void> _init() async {
    try {
      await bootstrapWindowsWebView();
      if (!_initialized) {
        await _controller.initialize();
        await _controller.setPopupWindowPolicy(WebviewPopupWindowPolicy.deny);
        await _controller.setZoomFactor(widget.zoom.value);
        // 注入脚本：解除作品自带 overflow:hidden 并补允许缩放的 viewport。
        await _controller.addScriptToExecuteOnDocumentCreated(
          kCodePreviewViewportScript,
        );
        _initialized = true;
      }
      await _controller.loadUrl(widget.url);
      if (!mounted) return;
      setState(() {
        _ready = true;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = "$e");
    }
  }

  void _retry() {
    setState(() {
      _error = null;
      _ready = false;
    });
    _init();
  }

  @override
  void dispose() {
    widget.zoom.removeListener(_onZoomChanged);
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_error != null) {
      return CodePreviewStatus(
        message: "页面加载失败：$_error",
        onRetry: _retry,
      );
    }
    if (!_ready) {
      return const CodePreviewStatus(loading: true);
    }
    // onCtrlWheelZoom 必须接上：webview_windows 的 Ctrl+滚轮缩放由宿主回调
    // setZoomFactor 实现，不传则 Ctrl+滚轮完全无效。
    return Webview(
      _controller,
      onCtrlWheelZoom: (int step) {
        final double next = (widget.zoom.value + (step > 0 ? 0.15 : -0.15))
            .clamp(0.5, 4.0);
        widget.zoom.value = next;
      },
    );
  }
}

/// 文档/图片类作品的全屏内容页：支持上下滑动、拖动平移与滚轮/捏合/双击缩放。
class _CodePreviewImage extends StatelessWidget {
  const _CodePreviewImage({
    required this.url,
    required this.transform,
  });

  final String url;
  final TransformationController transform;

  @override
  Widget build(BuildContext context) {
    return Listener(
      onPointerSignal: (PointerSignalEvent event) {
        if (event is PointerScrollEvent) {
          final double cur = transform.value.getMaxScaleOnAxis();
          final double factor = event.scrollDelta.dy < 0 ? 1.15 : 1 / 1.15;
          final double next = (cur * factor).clamp(0.5, 6.0);
          transform.value = Matrix4.diagonal3Values(next, next, 1.0);
        }
      },
      child: InteractiveViewer(
        transformationController: transform,
        minScale: 0.5,
        maxScale: 6.0,
        boundaryMargin: const EdgeInsets.all(24),
        constrained: true,
        child: Center(
          child: Image.network(
            url,
            fit: BoxFit.contain,
            filterQuality: FilterQuality.high,
            loadingBuilder: (BuildContext context, Widget child, ImageChunkEvent? progress) {
              if (progress == null) return child;
              return const CodePreviewStatus(loading: true);
            },
            errorBuilder: (BuildContext context, Object error, StackTrace? stack) {
              return const CodePreviewStatus(message: "内容预览加载失败");
            },
          ),
        ),
      ),
    );
  }
}
