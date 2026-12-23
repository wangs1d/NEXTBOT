import "dart:async";

import "package:flutter/material.dart";
import "package:webview_flutter/webview_flutter.dart";

/// HA OAuth 回调参数（`nextbot://home-auth?code=...&state=...`）
class HomeAuthCallback {
  const HomeAuthCallback({this.code, this.state, this.error});

  final String? code;
  final String? state;
  final String? error;

  @override
  String toString() => "HomeAuthCallback(code:${code != null}, state:${state ?? ""}, error:${error ?? ""})";
}

/// 解析 `nextbot://home-auth` 回调地址；不是回调地址返回 null。
HomeAuthCallback? parseHomeAuthCallbackUrl(String url) {
  final Uri? uri = Uri.tryParse(url);
  if (uri == null) return null;
  if (uri.scheme != "nextbot" || uri.host != "home-auth") return null;
  final Map<String, String> q = uri.queryParameters;
  return HomeAuthCallback(
    code: q["code"],
    state: q["state"],
    error: q["error_description"] ?? q["error"],
  );
}

/// App 内 HA 授权页（复用手机端已装好的 webview_flutter，和 `PlatformLoginWebViewPage` 同款）。
///
/// 两种用法：
///   1. `waitForCallback: true`（HA 登录授权）：打开 `/auth/authorize` → 用户输 HA 账号
///      并点「允许」→ HA 302 到 `nextbot://home-auth?code=...&state=...` → WebView 的
///      `onNavigationRequest` 拦下（不真跳系统）→ 把 code/state pop 回调用方；
///   2. `waitForCallback: false`（厂商配置向导，如小米 OAuth）：用户在页面里走完向导，
///      点底部「已完成，返回」pop(true)；此后服务端 `home.brand` 复查绑定状态。
class HomeOAuthWebViewPage extends StatefulWidget {
  const HomeOAuthWebViewPage({
    super.key,
    required this.initialUrl,
    this.title = "连接 Home Assistant",
    this.waitForCallback = true,
  });

  final String initialUrl;
  final String title;
  final bool waitForCallback;

  @override
  State<HomeOAuthWebViewPage> createState() => _HomeOAuthWebViewPageState();
}

class _HomeOAuthWebViewPageState extends State<HomeOAuthWebViewPage> {
  late final WebViewController _controller;
  double _progress = 0;
  bool _handled = false;
  String? _callbackError;

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFFFFFFFF))
      ..setNavigationDelegate(
        NavigationDelegate(
          onProgress: (int p) {
            if (!mounted) return;
            setState(() => _progress = p / 100);
          },
          onPageStarted: (String u) {
            _maybeFinish(u);
          },
          onUrlChange: (UrlChange change) {
            final String? u = change.url;
            if (u == null || u.isEmpty) return;
            _maybeFinish(u);
          },
          onNavigationRequest: (NavigationRequest request) {
            if (_maybeFinish(request.url)) {
              return NavigationDecision.prevent;
            }
            return NavigationDecision.navigate;
          },
        ),
      );
    final Uri? start = Uri.tryParse(widget.initialUrl);
    if (start != null) {
      unawaited(_controller.loadRequest(start));
    }
  }

  /// 命中 OAuth 回调就收尾：有 code → pop 结果；有 error → 页面内提示。
  /// 返回 true 表示这个 URL 是回调（调用方要阻止 WebView 真跳自定义 scheme）。
  bool _maybeFinish(String url) {
    if (!widget.waitForCallback || _handled) return false;
    final HomeAuthCallback? cb = parseHomeAuthCallbackUrl(url);
    if (cb == null) return false;
    _handled = true;
    if (cb.code != null && cb.code!.isNotEmpty) {
      scheduleMicrotask(() {
        if (mounted) Navigator.of(context).pop(cb);
      });
    } else {
      setState(() => _callbackError = cb.error ?? "授权未完成（没有拿到授权码）");
    }
    return true;
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Scaffold(
      backgroundColor: Colors.white,
      appBar: AppBar(
        title: Text(widget.title, maxLines: 1, overflow: TextOverflow.ellipsis),
        bottom: _progress > 0 && _progress < 1
            ? PreferredSize(
                preferredSize: const Size.fromHeight(2),
                child: LinearProgressIndicator(value: _progress, minHeight: 2),
              )
            : null,
      ),
      body: Column(
        children: <Widget>[
          Expanded(
            child: Stack(
              children: <Widget>[
                WebViewWidget(controller: _controller),
                if (_callbackError != null)
                  Container(
                    color: Colors.black.withValues(alpha: 0.55),
                    alignment: Alignment.center,
                    padding: const EdgeInsets.all(24),
                    child: Card(
                      child: Padding(
                        padding: const EdgeInsets.all(18),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Icon(Icons.error_outline, size: 36, color: cs.error),
                            const SizedBox(height: 10),
                            Text("授权没有完成：$_callbackError", textAlign: TextAlign.center),
                            const SizedBox(height: 12),
                            FilledButton(
                              onPressed: () => Navigator.of(context).pop(),
                              child: const Text("关闭，重新连接"),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          SafeArea(
            top: false,
            child: Container(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
              decoration: BoxDecoration(
                color: cs.surface,
                border: Border(top: BorderSide(color: cs.outlineVariant, width: 0.6)),
              ),
              child: widget.waitForCallback
                  ? Text(
                      "在页面里登录你自己的 Home Assistant 账号并点「允许」，完成后会自动回到 NextBot；密码只在 HA 页面输入，NextBot 不会接触。",
                      style: TextStyle(fontSize: 11.5, height: 1.45, color: cs.onSurfaceVariant),
                    )
                  : Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            "若出现 Home Assistant 登录页，用你的 HA 账号登录一次（保持登录状态会记住）；再按向导用厂商账号完成授权，完成后点右边「已完成，返回」。",
                            style: TextStyle(fontSize: 11.5, height: 1.45, color: cs.onSurfaceVariant),
                          ),
                        ),
                        const SizedBox(width: 10),
                        FilledButton(
                          onPressed: () => Navigator.of(context).pop(true),
                          child: const Text("已完成，返回"),
                        ),
                      ],
                    ),
            ),
          ),
        ],
      ),
    );
  }
}