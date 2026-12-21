import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart" show Factory, kIsWeb;
import "package:flutter/gestures.dart";
import "package:flutter/material.dart";
import "package:webview_flutter/webview_flutter.dart";

import "../../core/config/api_config.dart";
import "../../core/config/media_url.dart";
import "../../core/utils/coord_transform.dart";

/// 叫车卡 / 路线卡内嵌地图（WebView + 高德 JS API 2.0，2026-11-23）。
///
/// 2026-12-16 用户定稿：全站地图统一 **3D**（picker.html viewMode:"3D"、俯仰 45°、
/// 打开楼体），与路线详情 / 导航轻应用同一套观感。类名沿用 RideMap3dView 不改，
/// 避免大范围引用变动。坐标契约：输入/回调一律 **WGS-84**（服务端基准），
/// 只在进页面前转 GCJ、出页面后转回 WGS——高德 JS 全部是 GCJ-02。
///
/// 桥协议（页面 → Flutter，window.RideMapBridge）：
///   {type:"ready"}                                  页面地图首帧完成
///   {type:"select",lat,lng,index,name,address}      选点变化（拖图/点候选/回定位）
///   {type:"error",message}                          地图不可用
/// Flutter → 页面：window.__rideMap.setData(...) / focusCandidate(index)
///
/// 失败语义：非移动平台、页面 13s 未 ready、页面报错 → onFailed（父组件回退
/// flutter_map 平面地图），绝不把灰屏/空图留在卡上。
class RideMapCandidate {
  const RideMapCandidate({
    required this.name,
    required this.lat,
    required this.lng,
    this.address = "",
    this.distM,
  });

  final String name;
  final String address;
  final double lat;
  final double lng;
  final int? distM;
}

class RideMapPick {
  const RideMapPick({
    required this.lat,
    required this.lng,
    this.index = -1,
    this.name = "",
    this.address = "",
    this.reason = "",
  });

  final double lat;
  final double lng;
  final int index;
  final String name;
  final String address;
  final String reason;
}

/// 外部命令句柄（候选行点击等场景聚焦到某个候选）。
class RideMap3dController {
  _RideMap3dViewState? _state;

  void _attach(_RideMap3dViewState state) => _state = state;

  void _detach(_RideMap3dViewState state) {
    if (identical(_state, state)) _state = null;
  }

  void focusCandidate(int index) => _state?._focusCandidate(index);

  /// 只重算路线取景（不重画路线）：内层页拖动底部面板时，按面板高度实时
  /// 调整地图可见区，让整条路线始终露在面板上方。
  void refitRoute(List<double> avoid) => _state?._refitRoute(avoid);
}

/// 地图页只允许本站页面与高德资源（脚本/瓦片/图标）；其余导航一律拦掉，
/// 避免用户在地图里误触跳走。预热 WebView 与卡片 WebView 共用这一条规则。
bool _allowMapUrl(String raw) {
  if (raw == "about:blank" || raw.isEmpty) return true;
  final Uri? uri = Uri.tryParse(raw);
  if (uri == null) return false;
  if (uri.scheme == "data" || uri.scheme == "blob") return true;
  final String host = uri.host;
  if (host.endsWith("amap.com") || host.endsWith("autonavi.com")) return true;
  final Uri? base = Uri.tryParse(ApiConfig.httpBase);
  return base != null && uri.host == base.host;
}

/// 预热中的高德页面句柄：页面先在后 web 里加载完并等到 ready，卡片出现时
/// 直接把整只 WebViewController 交给 RideMap3dView，省掉「建 WebView → 重新
/// 载 HTML → 等 SDK → 等首帧」这几百毫秒到一两秒的冷启动。
class _RideMapWarmHandle {
  _RideMapWarmHandle() : controller = WebViewController() {
    controller
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFFF2F0EB))
      ..addJavaScriptChannel(
        "RideMapBridge",
        onMessageReceived: (JavaScriptMessage message) =>
            _onRaw(message.message),
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (NavigationRequest request) =>
              _allowMapUrl(request.url)
                  ? NavigationDecision.navigate
                  : NavigationDecision.prevent,
        ),
      )
      ..loadRequest(
        Uri.parse(MediaUrl.webViewPageUrl(
          "${ApiConfig.httpBase}/ride-map/picker",
          query: const <String, String>{"mode": "route"},
        )),
      );
  }

  final WebViewController controller;
  bool ready = false;
  bool failed = false;
  void Function(String raw)? _sink;

  void _onRaw(String raw) {
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is Map) {
        final Object? type = decoded["type"];
        if (type == "ready") ready = true;
        if (type == "error") failed = true;
      }
    } catch (_) {
      // 忽略非 JSON 消息
    }
    _sink?.call(raw);
  }

  /// 交给某个 RideMap3dView 接管；返回 true 表示页面已经 ready，可以直接
  /// 推送路线数据（调用方在下一帧补发一次 ready 事件即可）。
  bool adopt(void Function(String raw) sink) {
    _sink = sink;
    return ready && !failed;
  }

  void detach() {
    _sink = null;
  }
}

/// 卡片地图预热（2026-12-15，2026-12-20 升级为「整只 WebView 交接」）：
/// App 启动就把 picker.html + 高德 SDK + 3D 地图载进后台 WebView；叫车卡 /
/// 导航卡出现时优先接管这只已经 ready 的 WebView，地图随卡片一起出现即可用，
/// 不再经历灰底骨架屏。每被领走一只，延迟约 0.9s 在后台补一只（避开卡片
/// 入场动画与首次滑动，避免抢主线程）；当前平台不支持或预热失败时自动退回
/// 现场新建 WebView 的原路径。
class RideMapPrewarm {
  RideMapPrewarm._();

  static _RideMapWarmHandle? _spare;
  static bool _replenishScheduled = false;

  static bool get supported =>
      !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  /// 后台已有一只 ready 的预热地图（诊断/测试用）。
  static bool get isWarmReady =>
      _spare?.ready == true && _spare?.failed != true;

  static void warm() {
    if (!supported) return;
    final _RideMapWarmHandle? cur = _spare;
    if (cur != null && !cur.failed) return;
    try {
      _spare = _RideMapWarmHandle();
    } catch (e) {
      _spare = null;
      debugPrint("[RideMapPrewarm] ignored: $e");
    }
  }

  static _RideMapWarmHandle? _takeHandle() {
    if (!supported) return null;
    final _RideMapWarmHandle? h = _spare;
    _spare = null;
    // 等卡片入场/第一次交互结束再补下一只，避免和首帧渲染抢资源。
    if (!_replenishScheduled && h != null && !h.failed) {
      _replenishScheduled = true;
      Timer(const Duration(milliseconds: 900), () {
        _replenishScheduled = false;
        if (_spare == null) warm();
      });
    }
    if (h == null || h.failed) return null;
    return h;
  }
}

class RideMap3dView extends StatefulWidget {
  const RideMap3dView({
    super.key,
    this.controller,
    required this.mode,
    this.origin,
    this.center,
    this.candidates = const <RideMapCandidate>[],
    this.routePoints = const <({double lat, double lng})>[],
    this.routeFrom,
    this.routeTo,
    this.routeFromLabel,
    this.routeToLabel,
    this.routeEta,
    this.routeColor,
    this.routeFitAvoid = const <double>[34, 52, 28, 28],
    this.snapRadiusM = 150,
    this.onSelect,
    this.onFailed,
  });

  /// "pickup" = 选上车点（中心图钉 + 候选 + 回定位）；"route" = 驾车路线展示
  final String mode;
  final RideMap3dController? controller;
  final ({double lat, double lng, String label})? origin;

  /// 地图居中点（WGS-84）。不给则用 [origin]。
  /// 全屏选点页用它把地图落在「当前选中的点」，同时让 [origin] 继续画蓝点。
  final ({double lat, double lng})? center;
  final List<RideMapCandidate> candidates;
  final List<({double lat, double lng})> routePoints;

  /// 路线两端（WGS-84）。没有轨迹（算路失败）时页面只标两个端点，
  /// 但用户仍能看到「在哪上车、去哪」。
  final ({double lat, double lng})? routeFrom;
  final ({double lat, double lng})? routeTo;

  /// 路线两端文字标签（导航卡按参考图显示「起/终 + 名称 + 到达时刻」）；空则只画端点。
  final String? routeFromLabel;
  final String? routeToLabel;
  final String? routeEta;

  /// 路线主色（十六进制，如 #22b35a）；空则沿用叫车卡的深色路线。
  final String? routeColor;

  /// 路线自动取景留白，顺序同高德 `setFitView` 的 avoid：`[上, 下, 左, 右]`。
  /// 小卡地图要把底部玻璃路线条让出来；展开后的内层页要把底部 sheet 让出来，
  /// 保证整条路线始终落在可见区域。
  final List<double> routeFitAvoid;

  /// 吸附半径（米）：页面把「定位点 → 最近候选」的吸附阈值跟它走，与 Flutter
  /// 卡片（受定位精度约束，50~120m）保持一致，避免两边判定不同步。
  final double snapRadiusM;
  final void Function(RideMapPick pick)? onSelect;
  final VoidCallback? onFailed;

  @override
  State<RideMap3dView> createState() => _RideMap3dViewState();
}

class _RideMap3dViewState extends State<RideMap3dView> {
  /// 页面 ready 的等待上限。高德 JS（约 1MB）+ 首批瓦片在 4G 弱网下可能
  /// 8~15s，13s 会把「慢但能成」的页面误判为失败并回退成平面图（2026-11-24）。
  static const Duration _readyTimeout = Duration(seconds: 18);

  WebViewController? _web;
  _RideMapWarmHandle? _adoptedWarm;
  Timer? _watchdog;
  bool _ready = false;
  bool _failed = false;

  static bool _sameAvoid(List<double> a, List<double> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    for (int i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  bool get _supported => !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  @override
  void initState() {
    super.initState();
    widget.controller?._attach(this);
    if (!_supported) {
      // 桌面/测试环境没有 webview_flutter 实现：直接走 2D 回退
      debugPrint("[RideMap3d] 当前平台无 WebView 实现，回退平面地图");
      WidgetsBinding.instance.addPostFrameCallback((_) => _fail());
      return;
    }
    _start();
  }

  @override
  void didUpdateWidget(covariant RideMap3dView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.controller, widget.controller)) {
      oldWidget.controller?._detach(this);
      widget.controller?._attach(this);
    }
    if (_ready &&
        (oldWidget.candidates != widget.candidates ||
            oldWidget.origin != widget.origin ||
            oldWidget.routePoints != widget.routePoints ||
            oldWidget.routeFrom != widget.routeFrom ||
            oldWidget.routeTo != widget.routeTo ||
            oldWidget.routeFromLabel != widget.routeFromLabel ||
            oldWidget.routeToLabel != widget.routeToLabel ||
            oldWidget.routeEta != widget.routeEta ||
            oldWidget.routeColor != widget.routeColor ||
            !_sameAvoid(oldWidget.routeFitAvoid, widget.routeFitAvoid) ||
            oldWidget.mode != widget.mode)) {
      _pushData();
    }
  }

  @override
  void dispose() {
    _watchdog?.cancel();
    _adoptedWarm?.detach();
    _adoptedWarm = null;
    widget.controller?._detach(this);
    super.dispose();
  }

  void _fail() {
    if (_failed || !mounted) return;
    _failed = true;
    _watchdog?.cancel();
    widget.onFailed?.call();
  }

  void _start() {
    _watchdog = Timer(_readyTimeout, () {
      if (!_ready) {
        debugPrint("[RideMap3d] ${_readyTimeout.inSeconds}s 内未收到 ready，回退平面地图");
        _fail();
      }
    });
    // 优先接管后台预热好的整只 WebView：地图随卡片直接出现，无需重新加载。
    final _RideMapWarmHandle? warm = RideMapPrewarm._takeHandle();
    if (warm != null) {
      _adoptedWarm = warm;
      _web = warm.controller;
      final bool alreadyReady = warm.adopt(_onBridge);
      if (alreadyReady) {
        // ready 事件异步投递：避免在 initState 里同步 setState。
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _web != null && !_ready) {
            _onBridge('{"type":"ready"}');
          }
        });
      }
      return;
    }
    final String url = MediaUrl.webViewPageUrl(
      "${ApiConfig.httpBase}/ride-map/picker",
      query: <String, String>{"mode": widget.mode},
    );
    final WebViewController web = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFFF2F0EB))
      ..addJavaScriptChannel(
        "RideMapBridge",
        onMessageReceived: (JavaScriptMessage message) =>
            _onBridge(message.message),
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (NavigationRequest request) =>
              _allowMapUrl(request.url)
                  ? NavigationDecision.navigate
                  : NavigationDecision.prevent,
        ),
      )
      ..loadRequest(Uri.parse(url));
    _web = web;
  }

  void _onBridge(String raw) {
    if (!mounted) return;
    Map<String, dynamic> msg;
    try {
      final Object? decoded = jsonDecode(raw);
      if (decoded is! Map) return;
      msg = <String, dynamic>{
        for (final MapEntry<Object?, Object?> e in decoded.entries)
          e.key.toString(): e.value,
      };
    } catch (_) {
      return;
    }
    switch (msg["type"]) {
      case "ready":
        // 必须走 setState：build 里用 _ready 控制 opacity 淡入与骨架屏，
        // 只改字段不重建的话地图永远藏在骨架下面，直到某次父级重建才带出来
        // （2026-12-15 真机实证：导航卡地图要点一下出行方式 Tab 才出现）。
        setState(() => _ready = true);
        _watchdog?.cancel();
        _pushData();
        break;
      case "select":
        _onSelect(msg);
        break;
      case "diag":
        // 真机 3D 是否成立只看这一行：pitch 应为 50±、webgl 应为 true。
        // pitch 正常但画面平 = 渲染层降级；pitch=0 = 没收到 center（没定位）。
        debugPrint(
          "[RideMap3d] diag stage=${msg["stage"]} pitch=${msg["pitch"]} "
          "zoom=${msg["zoom"]} rot=${msg["rotation"]} webgl=${msg["webgl"]} "
          "hasCenter=${msg["hasCenter"]}",
        );
        break;
      case "error":
        // 页面侧把高德的真实报错（key 无效/安全密钥缺失/脚本未加载）原样带回来，
        // 否则「3D 变平面」永远只能靠猜（2026-11-24）。
        debugPrint("[RideMap3d] 页面报错: ${msg["message"] ?? "未知"}");
        _fail();
        break;
    }
  }

  void _onSelect(Map<String, dynamic> msg) {
    final double? lat = _num(msg["lat"]);
    final double? lng = _num(msg["lng"]);
    if (lat == null || lng == null) return;
    // 页面坐标是 GCJ-02 → 服务端基准 WGS-84
    final ({double lat, double lng}) wgs = gcj02ToWgs84(lat, lng);
    widget.onSelect?.call(
      RideMapPick(
        lat: wgs.lat,
        lng: wgs.lng,
        index: (msg["index"] is num) ? (msg["index"] as num).toInt() : -1,
        name: msg["name"] is String ? msg["name"] as String : "",
        address: msg["address"] is String ? msg["address"] as String : "",
        reason: msg["reason"] is String ? msg["reason"] as String : "",
      ),
    );
  }

  double? _num(Object? v) =>
      v is num ? v.toDouble() : (v is String ? double.tryParse(v) : null);

  void _pushData() {
    final WebViewController? web = _web;
    if (web == null || !_ready) return;
    final Map<String, dynamic> payload = <String, dynamic>{"mode": widget.mode};
    payload["snapM"] = widget.snapRadiusM;

    final ({double lat, double lng, String label})? origin = widget.origin;
    ({double lat, double lng})? originGcj;
    if (origin != null) {
      final ({double lat, double lng}) gcj =
          wgs84ToGcj02(origin.lat, origin.lng);
      originGcj = gcj;
      payload["origin"] = <String, dynamic>{"lat": gcj.lat, "lng": gcj.lng};
    }

    final List<Map<String, dynamic>> candidates = <Map<String, dynamic>>[];
    for (final RideMapCandidate c in widget.candidates) {
      final ({double lat, double lng}) gcj = wgs84ToGcj02(c.lat, c.lng);
      candidates.add(<String, dynamic>{
        "name": c.name,
        "address": c.address,
        "lat": gcj.lat,
        "lng": gcj.lng,
        if (c.distM != null) "distM": c.distM,
      });
    }
    if (candidates.isNotEmpty) payload["candidates"] = candidates;

    // 地图中心：显式 center（全屏选点页）优先，其次实时定位，最后最近候选
    ({double lat, double lng})? centerGcj;
    final ({double lat, double lng})? forcedCenter = widget.center;
    if (forcedCenter != null) {
      final ({double lat, double lng}) gcj =
          wgs84ToGcj02(forcedCenter.lat, forcedCenter.lng);
      centerGcj = gcj;
      payload["center"] = <String, dynamic>{"lat": gcj.lat, "lng": gcj.lng};
    } else {
      centerGcj = originGcj;
    }
    if (centerGcj == null && candidates.isNotEmpty) {
      centerGcj = (
        lat: (candidates.first["lat"] as num).toDouble(),
        lng: (candidates.first["lng"] as num).toDouble(),
      );
    }

    final List<List<double>> route = <List<double>>[];
    for (final ({double lat, double lng}) p in widget.routePoints) {
      final ({double lat, double lng}) gcj = wgs84ToGcj02(p.lat, p.lng);
      route.add(<double>[gcj.lat, gcj.lng]);
    }
    if (route.isNotEmpty) {
      payload["route"] = route;
      centerGcj ??= (lat: route.first[0], lng: route.first[1]);
    }
    final ({double lat, double lng})? from = widget.routeFrom;
    if (from != null) {
      final ({double lat, double lng}) gcj = wgs84ToGcj02(from.lat, from.lng);
      payload["from"] = <String, dynamic>{"lat": gcj.lat, "lng": gcj.lng};
      centerGcj ??= gcj;
    }
    final ({double lat, double lng})? to = widget.routeTo;
    if (to != null) {
      final ({double lat, double lng}) gcj = wgs84ToGcj02(to.lat, to.lng);
      payload["to"] = <String, dynamic>{"lat": gcj.lat, "lng": gcj.lng};
    }
    if ((widget.routeFromLabel ?? "").isNotEmpty) {
      payload["fromName"] = widget.routeFromLabel;
    }
    if ((widget.routeToLabel ?? "").isNotEmpty) {
      payload["toName"] = widget.routeToLabel;
    }
    if ((widget.routeEta ?? "").isNotEmpty) {
      payload["eta"] = widget.routeEta;
    }
    if ((widget.routeColor ?? "").isNotEmpty) {
      payload["routeColor"] = widget.routeColor;
    }
    payload["fitAvoid"] = widget.routeFitAvoid;

    if (centerGcj != null) {
      payload["center"] = <String, dynamic>{
        "lat": centerGcj.lat,
        "lng": centerGcj.lng,
      };
    }
    final String script =
        "window.__rideMap && window.__rideMap.setData(${jsonEncode(payload)})";
    unawaited(web.runJavaScript(script));
  }

  void _focusCandidate(int index) {
    final WebViewController? web = _web;
    if (web == null || !_ready) return;
    unawaited(web.runJavaScript(
      "window.__rideMap && window.__rideMap.focusCandidate($index)",
    ));
  }

  void _refitRoute(List<double> avoid) {
    final WebViewController? web = _web;
    if (web == null || !_ready) return;
    unawaited(web.runJavaScript(
      "window.__rideMap && window.__rideMap.fitRoute(${jsonEncode(avoid)})",
    ));
  }

  @override
  Widget build(BuildContext context) {
    final WebViewController? web = _web;
    if (web == null || _failed) {
      // 父组件会在 onFailed 后切回平面地图；这里只占位一帧
      return const ColoredBox(color: Color(0xFFF2F0EB));
    }
    return Stack(
      fit: StackFit.expand,
      children: <Widget>[
        // ready 前 opacity 0：WebView 照常加载（瓦片/脚本在后台跑），
        // 就绪后 220ms 淡入，避免「白块 → 突然一张地图」的跳变（流畅度）。
        AnimatedOpacity(
          opacity: _ready ? 1 : 0,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
          child: WebViewWidget(
            controller: web,
            // EagerGestureRecognizer：卡片在聊天列表里，WebView 不抢手势时垂直拖动
            // 会被外层 ScrollView 接管，地图「拖不动」。让 WebView 优先吃手势，
            // 地图区域内的拖动/缩放全归页面处理（2026-11-24 用户反馈）。
            gestureRecognizers: <Factory<OneSequenceGestureRecognizer>>{
              Factory<OneSequenceGestureRecognizer>(
                  () => EagerGestureRecognizer()),
            },
          ),
        ),
        if (!_ready) const _RideMapSkeleton(),
      ],
    );
  }
}

/// 3D 地图首帧骨架：与地图底色同色，中心一枚淡图钉 + 一行状态字。
/// 只做「加载中有东西在」的观感，不画假地图（避免和真实瓦片叠加闪一下）。
class _RideMapSkeleton extends StatelessWidget {
  const _RideMapSkeleton();

  @override
  Widget build(BuildContext context) {
    return ColoredBox(
      color: const Color(0xFFF2F0EB),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              Icons.location_on,
              size: 30,
              color: Colors.black.withValues(alpha: 0.28),
            ),
            const SizedBox(height: 6),
            Text(
              "正在加载地图…",
              style: TextStyle(
                fontSize: 10,
                color: Colors.black.withValues(alpha: 0.45),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
