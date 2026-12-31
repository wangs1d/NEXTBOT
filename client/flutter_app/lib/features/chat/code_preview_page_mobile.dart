import "dart:io" show Platform;

import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:webview_flutter/webview_flutter.dart";
// ignore: depend_on_referenced_packages
import "package:webview_flutter_android/webview_flutter_android.dart";
// ignore: depend_on_referenced_packages
import "package:webview_flutter_wkwebview/webview_flutter_wkwebview.dart";

import "code_preview_lock_script.dart";

/// 代码作品全屏真实效果页（Android / iOS：webview_flutter）。
///
/// 沉浸式：进入时隐藏系统栏，退出恢复；页面铺满整屏，顶部悬浮控件由
/// [CodePreviewPage] 负责叠放。原生层开启缩放 + 页面注入允许缩放的 viewport，
/// 支持上下滚动、双指捏合与双击放大查看完整内容。
class CodePreviewMobile extends StatefulWidget {
  const CodePreviewMobile({super.key, required this.url});

  final String url;

  @override
  State<CodePreviewMobile> createState() => _CodePreviewMobileState();
}

class _CodePreviewMobileState extends State<CodePreviewMobile> {
  WebViewController? _controller;
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _setImmersive(true);
    _load();
  }

  @override
  void dispose() {
    _setImmersive(false);
    super.dispose();
  }

  void _setImmersive(bool on) {
    try {
      if (on) {
        SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
      } else {
        SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
      }
    } catch (_) {
      // 个别平台不支持沉浸模式时忽略，不影响页面本身。
    }
  }

  Future<void> _enableNativeZoom(WebViewController controller) async {
    try {
      if (Platform.isAndroid) {
        await (controller.platform as AndroidWebViewController).enableZoom(true);
      } else if (Platform.isIOS) {
        await (controller.platform as WebKitWebViewController).enableZoom(true);
      }
    } catch (_) {
      // 平台实现不支持时仍有页面 viewport 兜底。
    }
  }

  void _load() {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final WebViewController controller = WebViewController();
      controller
        ..setJavaScriptMode(JavaScriptMode.unrestricted)
        ..setBackgroundColor(Theme.of(context).colorScheme.surface)
        ..setNavigationDelegate(
          NavigationDelegate(
            onPageFinished: (_) {
              controller.runJavaScript(kCodePreviewViewportScript);
              if (mounted) setState(() => _loading = false);
            },
            onWebResourceError: (WebResourceError error) {
              // 子资源（CDN 字体/图片）失败不应当把整页打成错误：只有主文档失败才报错
              if (error.isForMainFrame == true && mounted) {
                setState(() {
                  _loading = false;
                  _error = error.description;
                });
              }
            },
          ),
        )
        ..loadRequest(Uri.parse(widget.url));
      _controller = controller;
      _enableNativeZoom(controller);
    } catch (e) {
      _error = "$e";
      _loading = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final WebViewController? controller = _controller;
    if (_error != null || controller == null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(
                Icons.error_outline_rounded,
                color: cs.onSurfaceVariant,
                size: 28,
              ),
              const SizedBox(height: 12),
              Text(
                _error == null ? "页面加载失败" : "页面加载失败：$_error",
                textAlign: TextAlign.center,
                style: TextStyle(color: cs.onSurfaceVariant, fontSize: 13),
              ),
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: _load,
                style: OutlinedButton.styleFrom(
                  foregroundColor: cs.onSurface,
                  side: BorderSide(color: cs.outline),
                ),
                child: const Text("重试"),
              ),
            ],
          ),
        ),
      );
    }
    return Stack(
      children: <Widget>[
        WebViewWidget(controller: controller),
        if (_loading)
          Positioned(
            top: 72,
            left: 0,
            right: 0,
            child: Center(
              child: SizedBox(
                width: 20,
                height: 20,
                child: CircularProgressIndicator(
                  strokeWidth: 2.2,
                  color: cs.primary,
                ),
              ),
            ),
          ),
      ],
    );
  }
}
