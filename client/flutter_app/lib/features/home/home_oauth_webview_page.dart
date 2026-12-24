import "dart:async";

import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";
import "package:webview_flutter/webview_flutter.dart";

/// HA OAuth 回调参数（`nextbot://home-auth?code=...&state=...`）
class HomeAuthCallback {
  const HomeAuthCallback({this.code, this.state, this.error});

  final String? code;
  final String? state;
  final String? error;

  @override
  String toString() =>
      "HomeAuthCallback(code:${code != null}, state:${state ?? ""}, error:${error ?? ""})";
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

/// App 内 HA 授权/厂商向导页。OAuth 回调原地拦截，不把账号密码交给 NextBot。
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
  String? _pageError;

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
            if (!mounted || _handled) return;
            setState(() => _pageError = null);
          },
          onUrlChange: (UrlChange change) {
            final String? u = change.url;
            if (u == null || u.isEmpty) return;
            _maybeFinish(u);
          },
          onWebResourceError: (WebResourceError error) {
            if (error.isForMainFrame != true || _handled || !mounted) return;
            setState(() {
              _pageError =
                  "手机打不开这个 HA 页面（${error.errorCode}）。请确认手机与 HA 在同一 Wi-Fi、地址和端口正确；服务端能连接不代表手机也能连接。";
            });
          },
          onNavigationRequest: (NavigationRequest request) {
            if (_maybeFinish(request.url)) return NavigationDecision.prevent;
            return NavigationDecision.navigate;
          },
        ),
      );
    final Uri? start = Uri.tryParse(widget.initialUrl);
    if (start == null || (start.scheme != "http" && start.scheme != "https")) {
      _pageError = "授权地址无效，请返回重新连接";
    } else {
      unawaited(_controller.loadRequest(start));
    }
  }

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

  void _retry() {
    final Uri? start = Uri.tryParse(widget.initialUrl);
    if (start == null) return;
    setState(() {
      _handled = false;
      _callbackError = null;
      _pageError = null;
      _progress = 0;
    });
    unawaited(_controller.loadRequest(start));
  }

  Future<void> _openExternal() async {
    final Uri? uri = Uri.tryParse(widget.initialUrl);
    if (uri == null) return;
    final bool opened =
        await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!opened && mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text("没有可调用的系统浏览器")));
    }
  }

  Widget _errorCard(ColorScheme cs) {
    final String message =
        _callbackError != null ? "授权没有完成：$_callbackError" : _pageError!;
    return Container(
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
              Text(message, textAlign: TextAlign.center),
              const SizedBox(height: 14),
              Wrap(
                spacing: 10,
                runSpacing: 8,
                alignment: WrapAlignment.center,
                children: <Widget>[
                  FilledButton.icon(
                    onPressed: _retry,
                    icon: const Icon(Icons.refresh, size: 18),
                    label: const Text("重试"),
                  ),
                  if (!widget.waitForCallback)
                    OutlinedButton.icon(
                      onPressed: () => unawaited(_openExternal()),
                      icon: const Icon(Icons.open_in_browser, size: 18),
                      label: const Text("系统浏览器"),
                    ),
                  TextButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: const Text("返回"),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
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
                if (_callbackError != null || _pageError != null)
                  _errorCard(cs),
              ],
            ),
          ),
          SafeArea(
            top: false,
            child: Container(
              padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
              decoration: BoxDecoration(
                color: cs.surface,
                border: Border(
                    top: BorderSide(color: cs.outlineVariant, width: 0.6)),
              ),
              child: widget.waitForCallback
                  ? Text(
                      "登录你自己的 Home Assistant 并确认授权，完成后自动回到 NextBot；密码只在 HA 页面输入，NextBot 不会接触。",
                      style: TextStyle(
                          fontSize: 11.5,
                          height: 1.45,
                          color: cs.onSurfaceVariant),
                    )
                  : Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            "若出现 HA 登录页，用你的 HA 账号登录一次并保持登录；再按厂商向导授权。完成后直接返回，NextBot 会自动检测绑定状态。",
                            style: TextStyle(
                                fontSize: 11.5,
                                height: 1.45,
                                color: cs.onSurfaceVariant),
                          ),
                        ),
                        const SizedBox(width: 10),
                        FilledButton(
                          onPressed: () => Navigator.of(context).pop(true),
                          child: const Text("完成并返回"),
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
