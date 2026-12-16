import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart" show kIsWeb;
import "package:flutter/material.dart";
import "package:geolocator/geolocator.dart";
import "package:url_launcher/url_launcher.dart";
import "package:webview_flutter/webview_flutter.dart";

import "../../core/config/api_config.dart";
import "../../core/config/media_url.dart";
import "../../core/services/client_location_service.dart";
import "../../core/services/nav_voice_service.dart";
import "../../core/services/nb_http.dart";
import "../../core/utils/agent_result_parser.dart";
import "../../core/utils/coord_transform.dart";
import "ride_map_3d_view.dart";

/// 导航卡（cardType: travel_nav，2026-12-15 用户定稿改版）。
///
/// 形态对齐参考图（豆包/百度地图卡）：
///   3D 高德路线图（起/终标签 + 到达时刻 + 绿色路线）
///   → 出行方式 Tab（驾车 / 公共交通 / 骑行 / 步行）
///   → 「预估 X 分钟」+「HH:mm 抵达 · X 公里」
///   → 「路线详情」轻应用 + 「导航」底部弹窗（扫描本机地图 App + 轻应用导航）。
///
/// 数据契约（服务端 services/tool-card-registry.ts 的 travelNav，坐标 **WGS-84**）：
///   from/to   {latitude, longitude, name}
///   mode      driving/walking/transit/cycling
///   routePoints [[lng, lat], …]   真实路网；空数组 = 只标两端点
///   legUrl    高德网页导航（WebView 不可用时的兜底）
///   navPlanId 服务端导航会话 id（路线详情/页内逐段导航用）
///
/// 切 Tab 时按需向 /travel-route 取该出行方式的真实路网与耗时（带缓存）；
/// 公共交通暂未接入路网几何接口，Tab 如实提示用地图 App/轻应用查看（不伪造数据）。
class TravelNavData {
  const TravelNavData({
    required this.fromName,
    required this.toName,
    required this.fromLat,
    required this.fromLng,
    required this.toLat,
    required this.toLng,
    required this.mode,
    required this.routePoints,
    this.distanceKm,
    this.durationMin,
    this.legUrl,
    this.navPlanId,
  });

  final String fromName;
  final String toName;
  final double fromLat;
  final double fromLng;
  final double toLat;
  final double toLng;
  final String mode;
  final List<({double lat, double lng})> routePoints;
  final double? distanceKm;
  final int? durationMin;
  final String? legUrl;
  final String? navPlanId;

  TravelNavData copyWith({
    String? mode,
    double? distanceKm,
    int? durationMin,
    List<({double lat, double lng})>? routePoints,
  }) {
    return TravelNavData(
      fromName: fromName,
      toName: toName,
      fromLat: fromLat,
      fromLng: fromLng,
      toLat: toLat,
      toLng: toLng,
      mode: mode ?? this.mode,
      routePoints: routePoints ?? this.routePoints,
      distanceKm: distanceKm ?? this.distanceKm,
      durationMin: durationMin ?? this.durationMin,
      legUrl: legUrl,
      navPlanId: navPlanId,
    );
  }

  static double? _num(Object? v) {
    if (v is num) return v.toDouble();
    if (v is String) return double.tryParse(v);
    return null;
  }

  /// 地名兜底（2026-12-16）：历史消息 / 工具入参里可能把坐标串当成了地名
  /// （如「30.2500,120.1551」），卡面禁区是任何用户可见处都不出现经纬度——
  /// 坐标只进地图与导航入参。命中即清空，由下方回落到「起点 / 目的地」。
  static final RegExp _coordLike = RegExp(
    r"^\s*-?\d{1,3}\.\d{3,}\s*[,，]\s*-?\d{1,3}\.\d{3,}\s*$",
  );
  static String _cleanName(String raw) =>
      _coordLike.hasMatch(raw.trim()) ? "" : raw.trim();

  static ({double lat, double lng, String name})? _point(Object? raw) {
    if (raw is! Map) return null;
    final double? lat = _num(raw["latitude"]);
    final double? lng = _num(raw["longitude"]);
    if (lat == null || lng == null) return null;
    return (lat: lat, lng: lng, name: _cleanName(raw["name"]?.toString() ?? ""));
  }

  /// 解析卡片 travelNav；结构不完整返回 null（卡面回退通用列表卡）
  static TravelNavData? fromJson(Map<String, dynamic>? raw) {
    if (raw == null) return null;
    final ({double lat, double lng, String name})? from = _point(raw["from"]);
    final ({double lat, double lng, String name})? to = _point(raw["to"]);
    if (from == null || to == null) return null;

    final List<({double lat, double lng})> points = <({double lat, double lng})>[];
    final Object? rawPoints = raw["routePoints"];
    if (rawPoints is List) {
      for (final Object? p in rawPoints) {
        if (p is! List || p.length < 2) continue;
        final double? lng = _num(p[0]);
        final double? lat = _num(p[1]);
        if (lat == null || lng == null) continue;
        points.add((lat: lat, lng: lng));
      }
    }

    final double? durationRaw = _num(raw["durationMin"]);
    return TravelNavData(
      fromName: from.name.isEmpty ? "起点" : from.name,
      toName: to.name.isEmpty ? "目的地" : to.name,
      fromLat: from.lat,
      fromLng: from.lng,
      toLat: to.lat,
      toLng: to.lng,
      mode: raw["mode"]?.toString() ?? "driving",
      routePoints: points,
      distanceKm: _num(raw["distanceKm"]),
      durationMin: durationRaw?.round(),
      legUrl: raw["legUrl"]?.toString(),
      navPlanId: raw["navPlanId"]?.toString(),
    );
  }
}

const List<(String, String)> _kNavTabs = <(String, String)>[
  ("driving", "驾车"),
  ("transit", "公共交通"),
  ("cycling", "骑行"),
  ("walking", "步行"),
];

String _modeWordOf(String mode) {
  switch (mode) {
    case "walking":
      return "步行";
    case "transit":
      return "公交";
    case "cycling":
      return "骑行";
    default:
      return "驾车";
  }
}

String _durationText(int? minutes) {
  if (minutes == null) return "";
  if (minutes < 60) return "$minutes 分钟";
  final int h = minutes ~/ 60;
  final int rest = minutes % 60;
  return rest == 0 ? "$h 小时" : "$h 小时 $rest 分钟";
}

String _clockAfter(int? minutes) {
  if (minutes == null) return "";
  final DateTime at = DateTime.now().add(Duration(minutes: minutes));
  final String hh = at.hour.toString().padLeft(2, "0");
  final String mm = at.minute.toString().padLeft(2, "0");
  return "$hh:$mm";
}

String _kmText(double? km) {
  if (km == null) return "";
  return km >= 100 ? km.toStringAsFixed(0) : km.toStringAsFixed(1);
}

/// 卡内预览折线抽稀（与手机导航页 thinNavPath 同口径）：长途中段一次能回
/// 数千点（兴义→重庆 7653 点），全量 JSON 传进 WebView 再建折线会拖慢首帧与拖动；
/// 等距抽到 ≤360 点（首尾必留），视觉仍贴合道路。
List<({double lat, double lng})> _thinRoute(
  List<({double lat, double lng})> pts, [
  int maxPoints = 360,
]) {
  if (pts.length <= maxPoints) return pts;
  final List<({double lat, double lng})> out = <({double lat, double lng})>[];
  final double step = (pts.length - 1) / (maxPoints - 1);
  int last = -1;
  for (int i = 0; i < maxPoints; i++) {
    final int idx = (i * step).round().clamp(0, pts.length - 1);
    if (idx == last) continue;
    last = idx;
    out.add(pts[idx]);
  }
  if (out.last != pts.last) out.add(pts.last);
  return out;
}

/// 某出行方式的路网方案（Tab 切到别的出行方式时按需拉取并缓存）。
class _RouteVariant {
  const _RouteVariant({
    this.distanceKm,
    this.durationMin,
    this.routePoints = const <({double lat, double lng})>[],
    this.loading = false,
    this.error,
  });

  final double? distanceKm;
  final int? durationMin;
  final List<({double lat, double lng})> routePoints;
  final bool loading;
  final String? error;
}

class TravelNavCard extends StatefulWidget {
  const TravelNavCard({super.key, required this.data, required this.cs});

  final AgentResultData data;
  final ColorScheme cs;

  @override
  State<TravelNavCard> createState() => _TravelNavCardState();
}

class _TravelNavCardState extends State<TravelNavCard> {
  String _mode = "driving";
  final Map<String, _RouteVariant> _variants = <String, _RouteVariant>{};
  int _fetchSeq = 0;
  _LightWebSession? _pre; // 轻应用路线详情预加载会话（切 Tab / 换方案时原地换 URL）
  String _preKey = "";

  TravelNavData? get _nav => TravelNavData.fromJson(widget.data.travelNav);

  @override
  void initState() {
    super.initState();
    final TravelNavData? nav = _nav;
    if (nav == null) return;
    _mode = _normalizeMode(nav.mode);
    _variants[_mode] = _RouteVariant(
      distanceKm: nav.distanceKm,
      durationMin: nav.durationMin,
      routePoints: nav.routePoints,
    );
    _schedulePreload();
  }

  @override
  void didUpdateWidget(covariant TravelNavCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.data.travelNav, widget.data.travelNav)) {
      _variants.clear();
      _fetchSeq++;
      final TravelNavData? nav = _nav;
      if (nav == null) return;
      _mode = _normalizeMode(nav.mode);
      _variants[_mode] = _RouteVariant(
        distanceKm: nav.distanceKm,
        durationMin: nav.durationMin,
        routePoints: nav.routePoints,
      );
      _schedulePreload();
    }
  }

  /// 后台预热路线详情页（同一 WebView 复用）：卡片出现即开始，点开免等
  void _schedulePreload() {
    final TravelNavData? nav = _nav;
    if (nav == null || !_lightSupported) return;
    if (_mode == "transit" || (nav.navPlanId ?? "").isEmpty) return;
    final String key = _lightPreloadKey(nav, _mode);
    if (_pre != null) {
      if (_pre!.failed) {
        _pre = null;
        _preKey = "";
      } else if (_preKey != key) {
        _preKey = key;
        _pre!.open(_lightUrl(nav, _mode, preview: true), key);
        return;
      } else {
        return;
      }
    }
    _preKey = key;
    final String url = _lightUrl(nav, _mode, preview: true);
    // 下一帧再建 WebView：不和卡片首帧抢主线程
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _pre != null || _preKey != key) return;
      _pre = _LightWebSession(url: url, key: key);
    });
  }

  /// 取出预热会话交给全屏页（取出后卡片不再持有）
  _LightWebSession? _takePreload() {
    final _LightWebSession? s = _pre;
    _pre = null;
    _preKey = "";
    if (s == null || s.failed) return null;
    return s;
  }

  /// 全屏页关闭：把同一 WebView 还回卡片并重新载回预览页（下次点开仍是秒开）
  void _giveBackPreload(_LightWebSession? s) {
    if (!mounted) return;
    if (s != null && !s.failed && _mode != "transit") {
      _pre = s;
      _preKey = "";
      _schedulePreload();
    } else {
      _pre = null;
      _preKey = "";
      _schedulePreload();
    }
  }

  String _normalizeMode(String raw) {
    for (final (String key, _) in _kNavTabs) {
      if (key == raw) return key;
    }
    return "driving";
  }

  void _selectMode(String mode) {
    if (mode == _mode) return;
    setState(() => _mode = mode);
    _schedulePreload();
    if (mode == "transit") return; // 公交暂未接入路网几何；卡面如实提示
    if (_variants.containsKey(mode) && _variants[mode]!.error == null) return;
    _fetchVariant(mode);
  }

  Future<void> _fetchVariant(String mode) async {
    final TravelNavData? nav = _nav;
    if (nav == null) return;
    final int seq = ++_fetchSeq;
    final String profile = mode == "walking"
        ? "walk"
        : (mode == "cycling" ? "bike" : "drive");
    setState(() {
      _variants[mode] = const _RouteVariant(loading: true);
    });
    try {
      final Uri uri = Uri.parse("${ApiConfig.httpBase}/travel-route").replace(
        queryParameters: <String, String>{
          "stops":
              "${nav.fromLat.toStringAsFixed(6)},${nav.fromLng.toStringAsFixed(6)};"
                  "${nav.toLat.toStringAsFixed(6)},${nav.toLng.toStringAsFixed(6)}",
          "profile": profile,
        },
      );
      final resp = await NbHttp.get(uri).timeout(const Duration(seconds: 12));
      if (!mounted || seq != _fetchSeq) return;
      if (resp.statusCode != 200) {
        setState(() {
          _variants[mode] = const _RouteVariant(error: "路线获取失败");
        });
        return;
      }
      final Object? decoded = jsonDecode(resp.body);
      final Object? rawLegs = decoded is Map<String, dynamic>
          ? decoded["legs"]
          : null;
      final Object? leg0 =
          rawLegs is List && rawLegs.isNotEmpty ? rawLegs.first : null;
      if (leg0 is! Map<String, dynamic>) {
        setState(() {
          _variants[mode] = const _RouteVariant(error: "未获取到该方式的路线");
        });
        return;
      }
      final List<({double lat, double lng})> points =
          <({double lat, double lng})>[];
      final Object? coords = leg0["coordinates"];
      if (coords is List) {
        for (final Object? c in coords) {
          if (c is! List || c.length < 2) continue;
          final double? lng = (c[0] as num?)?.toDouble();
          final double? lat = (c[1] as num?)?.toDouble();
          if (lat == null || lng == null) continue;
          points.add((lat: lat, lng: lng));
        }
      }
      setState(() {
        _variants[mode] = _RouteVariant(
          distanceKm: (leg0["distanceKm"] as num?)?.toDouble(),
          durationMin: (leg0["durationMin"] as num?)?.round(),
          routePoints: points,
        );
      });
    } catch (_) {
      if (!mounted || seq != _fetchSeq) return;
      setState(() {
        _variants[mode] = const _RouteVariant(error: "路线获取失败，请稍后重试");
      });
    }
  }

  _RouteVariant? get _variant => _variants[_mode];

  TravelNavData _navForMode() {
    final TravelNavData nav = _nav!;
    if (_mode == "transit") {
      return nav.copyWith(mode: "transit", routePoints: const <({double lat, double lng})>[]);
    }
    final _RouteVariant? v = _variant;
    return nav.copyWith(
      mode: _mode,
      distanceKm: v?.distanceKm,
      durationMin: v?.durationMin,
      routePoints: v?.routePoints ?? const <({double lat, double lng})>[],
    );
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = widget.cs;
    final TravelNavData? nav = _nav;
    if (nav == null) {
      // 结构化载荷缺失（旧服务端/历史消息）：退回通用列表卡，不空卡不炸
      return _fallbackCard(context, cs);
    }
    final bool transit = _mode == "transit";
    final _RouteVariant? v = _variant;
    final bool loading = _mode != "transit" && (v?.loading ?? false);
    // 只有「正在拉路网」时才短暂置灰：拉取失败只影响卡面数字，入口必须还能点
    // ——轻应用 / 地图 App 打开后会自己再规划一次。原先 error 也置灰按钮，
    // 真机表现就是「这张卡点都不能点」（2026-12-16 回归）。
    final bool blocked = loading;
    final int? durationMin = transit ? null : v?.durationMin;
    final double? distanceKm = transit ? null : v?.distanceKm;
    final String eta = _clockAfter(durationMin);
    final String durationLabel = loading
        ? "正在规划…"
        : (durationMin != null ? _durationText(durationMin) : "");
    final String subLine = transit
        ? "公交方案请用地图 App 查看"
        : (loading
            ? "正在获取${_modeWordOf(_mode)}真实路网"
            : (v?.error != null
                ? v!.error!
                : <String>[
                    if (eta.isNotEmpty) "$eta 抵达",
                    if (distanceKm != null) "${_kmText(distanceKm)} 公里",
                  ].join(" · ")));
    final List<({double lat, double lng})> mapPoints = transit
        ? const <({double lat, double lng})>[]
        : _thinRoute(v?.routePoints ?? const <({double lat, double lng})>[]);

    return Container(
      constraints: const BoxConstraints(maxWidth: 520),
      padding: const EdgeInsets.fromLTRB(12, 12, 12, 12),
      decoration: BoxDecoration(
        color: cs.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: cs.outlineVariant.withValues(alpha: 0.35)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          ClipRRect(
            borderRadius: BorderRadius.circular(14),
            child: SizedBox(
              height: 180,
              child: _NavPreviewMap(
                nav: nav,
                mode: _mode,
                routePoints: mapPoints,
                eta: eta.isEmpty ? null : "$eta 到达",
              ),
            ),
          ),
          const SizedBox(height: 6),
          _buildTabs(cs),
          const SizedBox(height: 10),
          Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Text(
                          loading || durationLabel.isEmpty
                              ? (transit ? "公交方案" : "预估")
                              : "预估 $durationLabel",
                          style: TextStyle(
                            fontSize: 19,
                            fontWeight: FontWeight.w700,
                            color: cs.onSurface,
                            height: 1.25,
                          ),
                        ),
                        if (!loading && durationLabel.isNotEmpty)
                          Icon(Icons.chevron_right_rounded,
                              size: 20, color: cs.onSurfaceVariant),
                      ],
                    ),
                    const SizedBox(height: 3),
                    Text(
                      subLine,
                      style: TextStyle(
                        fontSize: 12.5,
                        color: cs.onSurfaceVariant,
                        height: 1.35,
                      ),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              if (loading)
                SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2, color: cs.primary),
                ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              Expanded(
                child: OutlinedButton(
                  onPressed: blocked ? null : _onRouteDetail,
                  style: OutlinedButton.styleFrom(
                    backgroundColor: cs.primary.withValues(alpha: 0.08),
                    foregroundColor: cs.primary,
                    side: BorderSide.none,
                    minimumSize: const Size.fromHeight(44),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(12),
                    ),
                  ),
                  child: const Text(
                    "路线详情",
                    style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  onPressed: blocked ? null : _onNavigate,
                  style: FilledButton.styleFrom(
                    minimumSize: const Size.fromHeight(44),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(12),
                    ),
                  ),
                  child: const Text(
                    "导航",
                    style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildTabs(ColorScheme cs) {
    return Row(
      children: <Widget>[
        for (final (String key, String label) in _kNavTabs)
          Expanded(
            child: InkWell(
              key: ValueKey<String>("travelNavTab-$key"),
              borderRadius: BorderRadius.circular(8),
              onTap: () => _selectMode(key),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 6),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      label,
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: key == _mode ? FontWeight.w700 : FontWeight.w500,
                        color: key == _mode ? cs.primary : cs.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 5),
                    AnimatedContainer(
                      duration: const Duration(milliseconds: 180),
                      width: key == _mode ? 26 : 0,
                      height: 2.5,
                      decoration: BoxDecoration(
                        color: cs.primary,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
      ],
    );
  }

  /// 路线详情：进应用内轻应用（高德 3D 地图页，带完整路线与「开始导航」）。
  Future<void> _onRouteDetail() async {
    final TravelNavData nav = _navForMode();
    if (_mode == "transit" || (nav.navPlanId ?? "").isEmpty) {
      await _TravelNavPage.openWeb(
        context,
        title: _mode == "transit" ? "公交路线" : "路线详情",
        url: _amapWebUrl(nav, _mode),
        externalUrl: nav.legUrl,
      );
      return;
    }
    // 预热会话与当前 Tab 一致才复用；否则给新页面从头加载
    final _LightWebSession? pre =
        (_pre != null && _preKey == _lightPreloadKey(_nav!, _mode)) ? _takePreload() : null;
    await _TravelNavPage.openPreview(
      context,
      nav: nav,
      mode: _mode,
      preloaded: pre,
      onClosed: _giveBackPreload,
    );
  }

  /// 导航：弹底部选择面板（扫描本机地图 App + 轻应用导航）。
  Future<void> _onNavigate() async {
    final TravelNavData nav = _navForMode();
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (BuildContext sheetContext) => _NavAppSheet(
        cs: widget.cs,
        nav: nav,
        mode: _mode,
        onLightApp: () {
          Navigator.of(sheetContext).pop();
          if (_mode == "transit") {
            unawaited(_TravelNavPage.openWeb(
              context,
              title: "公交导航",
              url: _amapWebUrl(nav, _mode),
              externalUrl: nav.legUrl,
            ));
          } else {
            // 复用已预热的路线详情页，原地切到导航态（不重新加载页面）
            final _LightWebSession? pre =
                (_pre != null && _preKey == _lightPreloadKey(_nav!, _mode)) ? _takePreload() : null;
            unawaited(_TravelNavPage.openNav(
              context,
              nav: nav,
              mode: _mode,
              preloaded: pre,
              onClosed: _giveBackPreload,
            ));
          }
        },
      ),
    );
  }

  Widget _fallbackCard(BuildContext context, ColorScheme cs) {
    return Container(
      constraints: const BoxConstraints(maxWidth: 520),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: cs.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(widget.data.title,
              style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: cs.onSurface)),
          const SizedBox(height: 6),
          for (final AgentResultItem item in widget.data.items)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Text(item.text,
                  style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant)),
            ),
        ],
      ),
    );
  }
}

/// 3D 路线预览（RideMap3dView 同源引擎，mode=route，页面已切 3D）；不可用时给静态摘要。
class _NavPreviewMap extends StatefulWidget {
  const _NavPreviewMap({
    required this.nav,
    required this.mode,
    required this.routePoints,
    this.eta,
  });

  final TravelNavData nav;
  final String mode;
  final List<({double lat, double lng})> routePoints;
  final String? eta;

  @override
  State<_NavPreviewMap> createState() => _NavPreviewMapState();
}

class _NavPreviewMapState extends State<_NavPreviewMap> {
  bool _failed = false;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final TravelNavData nav = widget.nav;
    if (_failed) return _staticSummary(cs, nav);
    return RideMap3dView(
      mode: "route",
      origin: (lat: nav.fromLat, lng: nav.fromLng, label: nav.fromName),
      routePoints: widget.routePoints,
      routeFrom: (lat: nav.fromLat, lng: nav.fromLng),
      routeTo: (lat: nav.toLat, lng: nav.toLng),
      routeFromLabel: nav.fromName,
      routeToLabel: nav.toName,
      routeEta: widget.eta,
      routeColor: "#22b35a",
      onFailed: () {
        if (mounted) setState(() => _failed = true);
      },
    );
  }

  Widget _staticSummary(ColorScheme cs, TravelNavData nav) {
    return Container(
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[
            cs.primary.withValues(alpha: 0.16),
            cs.surfaceContainerHighest,
          ],
        ),
      ),
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.place_rounded, size: 22, color: cs.primary),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(nav.fromName,
                        style: TextStyle(
                            fontSize: 13, color: cs.onSurfaceVariant),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis),
                    const SizedBox(height: 3),
                    Text(nav.toName,
                        style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: cs.onSurface),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis),
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

// ══════════════════════════ 地图 App 扫描与跳转 ══════════════════════════

class _MapAppDef {
  const _MapAppDef({
    required this.name,
    required this.subtitle,
    required this.icon,
    required this.color,
    required this.canBuild,
    required this.build,
  });

  final String name;
  final String subtitle;
  final IconData icon;
  final Color color;
  final bool Function() canBuild;
  final Uri Function(TravelNavData nav, String mode) build;
}

String _safeName(String raw) {
  final String s = raw.replaceAll(RegExp(r"[,，\n\r]"), " ").trim();
  return s.isEmpty ? "目的地" : s;
}

String _fmtCoord(double v) => v.toStringAsFixed(6);

/// 轻应用（服务端 3D 地图页）是否可用
bool get _lightSupported =>
    !kIsWeb && (Platform.isAndroid || Platform.isIOS);

/// 轻应用页地址：路线详情（[preview]）或导航页。带上起终点提示，页面不等会话
/// 返回就能并行预取真实路网（少一次串行 RTT）；`v` 是页面版本戳，契约变更时 +1。
String _lightUrl(TravelNavData nav, String mode, {required bool preview}) {
  final String id = nav.navPlanId ?? "";
  return MediaUrl.webViewPageUrl(
    "${ApiConfig.httpBase}/travel-map/mobile",
    query: <String, String>{
      "navPlan": id,
      if (preview) "preview": "1",
      "mode": mode,
      "fromLat": nav.fromLat.toStringAsFixed(6),
      "fromLng": nav.fromLng.toStringAsFixed(6),
      "toLat": nav.toLat.toStringAsFixed(6),
      "toLng": nav.toLng.toStringAsFixed(6),
      "v": "3",
    },
  );
}

String _lightPreloadKey(TravelNavData nav, String mode) {
  return <String>[
    nav.navPlanId ?? "",
    mode,
    nav.fromLat.toStringAsFixed(5),
    nav.fromLng.toStringAsFixed(5),
    nav.toLat.toStringAsFixed(5),
    nav.toLng.toStringAsFixed(5),
  ].join("|");
}

/// 轻应用页 WebView 会话（预加载 / 复用）：
/// 卡片一出现就在后台 load 路线详情页（SDK、会话、真实路网都提前跑完），
/// 点开时直接把这份 WebView 交给 [_TravelNavPage]，首屏不再黑屏等加载；
/// 关闭页面后交还卡片，重新载回预览页继续预热（同一 WebView 复用，不重复建）。
/// 页面 → 宿主消息走 `TravelNavBridge`（lightReady/ready/mapReady/navStart/navEnd）。
class _LightWebSession {
  _LightWebSession({required String url, required this.key}) {
    web = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(const Color(0xFF0E1116))
      ..addJavaScriptChannel(
        "TravelNavBridge",
        onMessageReceived: (JavaScriptMessage m) => _onRaw(m.message),
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (NavigationRequest r) =>
              _allowUrl(r.url) ? NavigationDecision.navigate : NavigationDecision.prevent,
          onPageFinished: (String _) {
            pageFinished = true;
            onEvent?.call("pageFinished", const <String, dynamic>{});
          },
          onWebResourceError: (WebResourceError e) {
            if (e.isForMainFrame ?? true) {
              failed = true;
              onEvent?.call("error", <String, dynamic>{"desc": e.description});
            }
          },
        ),
      );
    open(url, key);
  }

  late final WebViewController web;
  String url = "";
  String key;
  void Function(String event, Map<String, dynamic> msg)? onEvent;
  bool lightReady = false;
  bool ready = false;
  bool mapReady = false;
  bool pageFinished = false;
  bool failed = false;

  /// 载入（或切到）指定页面：同一个 WebView 换 URL，预热状态归零
  void open(String nextUrl, String nextKey) {
    url = nextUrl;
    key = nextKey;
    lightReady = false;
    ready = false;
    mapReady = false;
    pageFinished = false;
    failed = false;
    unawaited(web.loadRequest(Uri.parse(nextUrl)).catchError((Object e) {
      failed = true;
      onEvent?.call("error", <String, dynamic>{"desc": "$e"});
    }));
  }

  /// 页面关闭交还卡片：清掉接管方监听，标记待重载（卡片会重新载回预览页）
  void resetForReuse() {
    onEvent = null;
    key = "";
    lightReady = false;
    ready = false;
    mapReady = false;
    pageFinished = false;
  }

  void js(String code) {
    unawaited(web.runJavaScript(code).catchError((Object e) {
      debugPrint("[TravelNav] JS 执行失败: $e");
    }));
  }

  void _onRaw(String raw) {
    Map<String, dynamic> msg;
    try {
      final Object? d = jsonDecode(raw);
      if (d is! Map) return;
      msg = <String, dynamic>{
        for (final MapEntry<Object?, Object?> e in d.entries)
          e.key.toString(): e.value,
      };
    } catch (_) {
      return;
    }
    final String ev = msg["event"]?.toString() ?? "";
    if (ev == "lightReady") {
      lightReady = true;
    } else if (ev == "ready") {
      ready = true;
    } else if (ev == "mapReady") {
      mapReady = true;
    }
    onEvent?.call(ev, msg);
  }

  bool _allowUrl(String raw) {
    if (raw == "about:blank" || raw.isEmpty) return true;
    final Uri? uri = Uri.tryParse(raw);
    if (uri == null) return false;
    if (uri.scheme == "data" || uri.scheme == "blob") return true;
    final String host = uri.host;
    if (host.endsWith("amap.com") || host.endsWith("autonavi.com")) return true;
    final Uri? base = Uri.tryParse(ApiConfig.httpBase);
    return base != null && uri.host == base.host;
  }
}

/// 高德 H5 导航（网页轻应用；callnative=0 不唤起 App），坐标 GCJ-02。
String _amapWebUrl(TravelNavData nav, String mode) {
  final ({double lat, double lng}) f = wgs84ToGcj02(nav.fromLat, nav.fromLng);
  final ({double lat, double lng}) t = wgs84ToGcj02(nav.toLat, nav.toLng);
  final String m = mode == "walking"
      ? "walk"
      : (mode == "cycling" ? "ride" : (mode == "transit" ? "bus" : "car"));
  final String from = Uri.encodeComponent(
      "${_fmtCoord(f.lng)},${_fmtCoord(f.lat)},${_safeName(nav.fromName)}");
  final String to = Uri.encodeComponent(
      "${_fmtCoord(t.lng)},${_fmtCoord(t.lat)},${_safeName(nav.toName)}");
  return "https://uri.amap.com/navigation?from=$from&to=$to&mode=$m&policy=&src=Nextbot&coordinate=gaode&callnative=0";
}

List<_MapAppDef> _mapAppDefs(bool isIOS) {
  final bool android = !kIsWeb && Platform.isAndroid;
  return <_MapAppDef>[
    _MapAppDef(
      name: "高德地图",
      subtitle: "高德导航",
      icon: Icons.navigation_rounded,
      color: const Color(0xFF1E9BFF),
      canBuild: () => isIOS || android,
      build: (TravelNavData nav, String mode) {
        final ({double lat, double lng}) f = wgs84ToGcj02(nav.fromLat, nav.fromLng);
        final ({double lat, double lng}) t = wgs84ToGcj02(nav.toLat, nav.toLng);
        final int type = mode == "transit"
            ? 1
            : (mode == "walking" ? 2 : (mode == "cycling" ? 3 : 0));
        final String q = "sourceApplication=nextbot"
            "&slat=${_fmtCoord(f.lat)}&slon=${_fmtCoord(f.lng)}&sname=${Uri.encodeComponent(_safeName(nav.fromName))}"
            "&dlat=${_fmtCoord(t.lat)}&dlon=${_fmtCoord(t.lng)}&dname=${Uri.encodeComponent(_safeName(nav.toName))}"
            "&dev=0&t=$type";
        return Uri.parse(isIOS ? "iosamap://path?$q" : "androidamap://route/plan/?$q");
      },
    ),
    _MapAppDef(
      name: "百度地图",
      subtitle: "百度路线规划",
      icon: Icons.map_rounded,
      color: const Color(0xFF2B6FF6),
      canBuild: () => isIOS || android,
      build: (TravelNavData nav, String mode) {
        final ({double lat, double lng}) f = wgs84ToGcj02(nav.fromLat, nav.fromLng);
        final ({double lat, double lng}) t = wgs84ToGcj02(nav.toLat, nav.toLng);
        final String bMode = mode == "transit"
            ? "transit"
            : (mode == "walking"
                ? "walking"
                : (mode == "cycling" ? "riding" : "driving"));
        final String origin = Uri.encodeComponent(
            "${_safeName(nav.fromName)}|${_fmtCoord(f.lat)},${_fmtCoord(f.lng)}");
        final String dest = Uri.encodeComponent(
            "${_safeName(nav.toName)}|${_fmtCoord(t.lat)},${_fmtCoord(t.lng)}");
        return Uri.parse(
            "baidumap://map/direction?origin=$origin&destination=$dest&coord_type=gcj02&mode=$bMode&src=nextbot");
      },
    ),
    _MapAppDef(
      name: "腾讯地图",
      subtitle: "腾讯路线规划",
      icon: Icons.explore_rounded,
      color: const Color(0xFF2DBE8C),
      canBuild: () => isIOS || android,
      build: (TravelNavData nav, String mode) {
        final ({double lat, double lng}) f = wgs84ToGcj02(nav.fromLat, nav.fromLng);
        final ({double lat, double lng}) t = wgs84ToGcj02(nav.toLat, nav.toLng);
        final String qType = mode == "transit"
            ? "bus"
            : (mode == "walking" ? "walk" : (mode == "cycling" ? "bike" : "drive"));
        return Uri.parse(
          "qqmap://map/routeplan?type=$qType"
          "&from=${Uri.encodeComponent(_safeName(nav.fromName))}&fromcoord=${_fmtCoord(f.lat)},${_fmtCoord(f.lng)}"
          "&to=${Uri.encodeComponent(_safeName(nav.toName))}&tocoord=${_fmtCoord(t.lat)},${_fmtCoord(t.lng)}"
          "&referer=nextbot",
        );
      },
    ),
  ];
}

class _InstalledMapApp {
  const _InstalledMapApp(this.def, this.uri);

  final _MapAppDef def;
  final Uri uri;
}

/// 底部弹窗：扫描本机已安装的地图 App（url_launcher canLaunchUrl + Android queries），
/// 同时提供「轻应用导航」——不跳转任何 App，直接用应用内页面导航。
class _NavAppSheet extends StatefulWidget {
  const _NavAppSheet({
    required this.cs,
    required this.nav,
    required this.mode,
    required this.onLightApp,
  });

  final ColorScheme cs;
  final TravelNavData nav;
  final String mode;
  final VoidCallback onLightApp;

  @override
  State<_NavAppSheet> createState() => _NavAppSheetState();
}

class _NavAppSheetState extends State<_NavAppSheet> {
  bool _scanning = true;
  List<_InstalledMapApp> _apps = const <_InstalledMapApp>[];

  @override
  void initState() {
    super.initState();
    _scan();
  }

  Future<void> _scan() async {
    final List<_InstalledMapApp> found = <_InstalledMapApp>[];
    final bool isIOS = !kIsWeb && Platform.isIOS;
    for (final _MapAppDef def in _mapAppDefs(isIOS)) {
      if (!def.canBuild()) continue;
      try {
        final Uri uri = def.build(widget.nav, widget.mode);
        if (await canLaunchUrl(uri)) {
          found.add(_InstalledMapApp(def, uri));
        }
      } catch (_) {
        // 单个 App 探测失败不影响其余项
      }
    }
    if (!mounted) return;
    setState(() {
      _apps = found;
      _scanning = false;
    });
  }

  Future<void> _openApp(_InstalledMapApp app) async {
    final NavigatorState nav = Navigator.of(context);
    final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
    nav.pop();
    try {
      final bool ok = await launchUrl(app.uri, mode: LaunchMode.externalApplication);
      if (!ok) throw StateError("launch failed");
    } catch (_) {
      messenger?.showSnackBar(
        const SnackBar(content: Text("无法打开该地图应用，请改用轻应用导航")),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = widget.cs;
    final double bottomPad = MediaQuery.of(context).padding.bottom;
    return Container(
      decoration: BoxDecoration(
        color: cs.surface,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(22)),
      ),
      padding: EdgeInsets.fromLTRB(16, 10, 16, 14 + bottomPad),
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: cs.outlineVariant,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              "使用地图应用打开",
              style: TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w700,
                color: cs.onSurface,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              _scanning
                  ? "正在检测手机中已安装的地图应用…"
                  : (_apps.isEmpty
                      ? "未检测到已安装的地图应用，可直接使用轻应用导航"
                      : "已检测到 ${_apps.length} 个地图应用"),
              style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
            ),
            const SizedBox(height: 12),
            if (_scanning)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 18),
                child: Center(
                  child: SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2, color: cs.primary),
                  ),
                ),
              )
            else
              for (final _InstalledMapApp app in _apps)
                _sheetRow(
                  cs,
                  icon: app.def.icon,
                  iconBg: app.def.color.withValues(alpha: 0.16),
                  iconColor: app.def.color,
                  title: app.def.name,
                  subtitle: app.def.subtitle,
                  onTap: () => _openApp(app),
                ),
            if (!_scanning && _apps.isNotEmpty) const SizedBox(height: 4),
            Container(
              margin: const EdgeInsets.only(top: 6),
              decoration: BoxDecoration(
                color: cs.primary.withValues(alpha: 0.08),
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: cs.primary.withValues(alpha: 0.28)),
              ),
              child: _sheetRow(
                cs,
                icon: Icons.near_me_rounded,
                iconBg: cs.primary.withValues(alpha: 0.16),
                iconColor: cs.primary,
                title: "轻应用导航",
                subtitle: "不跳转地图 App，直接在应用内导航",
                onTap: widget.onLightApp,
                transparent: true,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _sheetRow(
    ColorScheme cs, {
    required IconData icon,
    required Color iconBg,
    required Color iconColor,
    required String title,
    required String subtitle,
    required VoidCallback onTap,
    bool transparent = false,
  }) {
    return Material(
      color: transparent ? Colors.transparent : cs.surface,
      child: InkWell(
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 11),
          child: Row(
            children: <Widget>[
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: iconBg,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(icon, size: 21, color: iconColor),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      title,
                      style: TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: cs.onSurface,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                    ),
                  ],
                ),
              ),
              Icon(Icons.chevron_right_rounded, size: 20, color: cs.onSurfaceVariant),
            ],
          ),
        ),
      ),
    );
  }
}

// ══════════════════════════ 应用内轻应用页面 ══════════════════════════

/// 应用内轻应用 WebView 页：承载服务端 3D 地图页
/// （路线详情 `?preview=1`、导航 `?navPlan=`）或高德 H5 公交方案。
///
/// 真实导航：页面内的 GPS 由本页原生定位流经 `window.__navGPS` 注入（WebView 自带
/// geolocation 不可靠），导航态切换由页面经 `TravelNavBridge` 的 navStart/navEnd 通知。
class _TravelNavPage extends StatefulWidget {
  const _TravelNavPage({
    required this.title,
    required this.url,
    this.externalUrl,
    this.fallbackHint = "可以用地图应用继续导航，路线与目的地都已带上",
    this.session,
    this.enterNav = false,
    this.onClosed,
  });

  final String title;
  final String url;
  final String? externalUrl;
  final String fallbackHint;

  /// 卡片预加载好的 WebView 会话（为空则本页自己新建）
  final _LightWebSession? session;

  /// 复用预热好的路线详情页时：载入后原地切到导航态（不重新加载页面）
  final bool enterNav;

  /// 页面关闭时归还会话（卡片拿回去继续预热预览页）
  final void Function(_LightWebSession? session)? onClosed;

  /// 路线详情（轻应用）：3D 地图看完整路线，页内可点「开始导航」。
  static Future<void> openPreview(
    BuildContext context, {
    required TravelNavData nav,
    required String mode,
    _LightWebSession? preloaded,
    void Function(_LightWebSession? session)? onClosed,
  }) {
    final String url = _lightUrl(nav, mode, preview: true);
    return Navigator.of(context, rootNavigator: true).push<void>(
      MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (BuildContext _) => _TravelNavPage(
          title: "路线详情 · 到 ${nav.toName}",
          url: url,
          externalUrl: nav.legUrl,
          session: preloaded,
          onClosed: onClosed,
        ),
      ),
    );
  }

  /// 页内逐段导航（轻应用）：服务端导航会话 + GPS 跟随，不跳外部 App。
  static Future<void> openNav(
    BuildContext context, {
    required TravelNavData nav,
    required String mode,
    _LightWebSession? preloaded,
    void Function(_LightWebSession? session)? onClosed,
  }) {
    final String url = _lightUrl(nav, mode, preview: false);
    return Navigator.of(context, rootNavigator: true).push<void>(
      MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (BuildContext _) => _TravelNavPage(
          title: "导航 · 到 ${nav.toName}",
          url: url,
          externalUrl: nav.legUrl,
          session: preloaded,
          enterNav: preloaded != null,
          onClosed: onClosed,
        ),
      ),
    );
  }

  /// 外部网页轻应用（如高德 H5 公交方案）。
  static Future<void> openWeb(
    BuildContext context, {
    required String title,
    required String url,
    String? externalUrl,
  }) {
    return Navigator.of(context, rootNavigator: true).push<void>(
      MaterialPageRoute<void>(
        fullscreenDialog: true,
        builder: (BuildContext _) => _TravelNavPage(
          title: title,
          url: url,
          externalUrl: externalUrl,
          fallbackHint: "可以在地图应用或浏览器里继续查看",
        ),
      ),
    );
  }

  @override
  State<_TravelNavPage> createState() => _TravelNavPageState();
}

class _TravelNavPageState extends State<_TravelNavPage> {
  _LightWebSession? _s;
  bool _own = false;       // 会话是否本页新建（非卡片预加载）
  bool _failed = false;
  bool _visible = false;   // 首帧是否已就绪（就绪后撤掉加载遮罩）
  bool _enterSent = false;
  Timer? _watchdog;
  StreamSubscription<Position>? _gpsSub;
  bool _gpsStarting = false;

  bool get _webSupported =>
      !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  @override
  void initState() {
    super.initState();
    if (!_webSupported || (widget.url.trim().isEmpty && widget.session == null)) {
      _failed = true;
      return;
    }
    final _LightWebSession? given = widget.session;
    if (given != null && !given.failed) {
      _s = given;
    } else {
      _own = true;
      _s = _LightWebSession(url: widget.url, key: "");
    }
    _s!.onEvent = _onSessionEvent;
    // 预热页早已就绪：直接挂上即见，不用再等一手 ready
    if (_s!.lightReady || _s!.pageFinished) _visible = true;
    // 预加载期间已经发生过的事件补放一遍（监听是此刻才接管的）
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _failed) return;
      final _LightWebSession s = _s!;
      if (s.failed) {
        _onSessionEvent("error", const <String, dynamic>{});
        return;
      }
      if (s.lightReady) _onSessionEvent("lightReady", const <String, dynamic>{});
      if (s.pageFinished) _onSessionEvent("pageFinished", const <String, dynamic>{});
      if (s.ready) _onSessionEvent("ready", const <String, dynamic>{});
      if (s.mapReady) _onSessionEvent("mapReady", const <String, dynamic>{});
    });
    // 兜底：超时仍无任何就绪信号也把页面亮出来（页面自身有加载态）
    _watchdog = Timer(const Duration(seconds: 8), () {
      if (mounted && !_visible && !_failed) setState(() => _visible = true);
    });
  }

  void _onSessionEvent(String event, Map<String, dynamic> msg) {
    if (!mounted) return;
    switch (event) {
      case "lightReady":
        _reveal();
        // 声明由原生推 GPS：页面不再等 2.5s 回落浏览器定位
        _s?.js("window.__navHostEnable && window.__navHostEnable();");
        _enterNavInline();
      case "pageFinished":
        _reveal();
        _enterNavInline();
      case "ready":
      case "mapReady":
        _reveal();
      case "navStart":
        unawaited(_startGps());
      case "navEnd":
        unawaited(_stopGps());
      // 页面 → 宿主的后台播报（2026-12-16）：Android System WebView 没有
      // speechSynthesis，句子由宿主的系统 TTS 念（页面上不放语音控件）。
      case "speak":
        unawaited(_speak(msg["text"]?.toString() ?? ""));
      // 页面「× 结束导航 / 到达收尾」= 退出这个全屏页（高德同款：不留在完成态）
      case "close":
        unawaited(NavVoiceService.stop());
        if (mounted) {
          final NavigatorState nav = Navigator.of(context);
          if (nav.canPop()) nav.pop();
        }
      case "error":
        if (!_visible && !_failed) {
          _watchdog?.cancel();
          setState(() {
            _failed = true;
            _visible = false;
          });
        }
    }
  }

  /// 播报一句（宿主系统 TTS；导航语音提醒由页面自算引导决定说什么）
  Future<void> _speak(String text) async {
    final String s = text.trim();
    if (s.isEmpty) return;
    await NavVoiceService.speak(s);
  }

  void _reveal() {
    if (_visible || _failed || !mounted) return;
    _watchdog?.cancel();
    setState(() => _visible = true);
  }

  /// 复用预热页进导航：让已加载的路线详情页原地切到导航态（不重新加载）
  void _enterNavInline() {
    if (!widget.enterNav || _enterSent || _failed) return;
    final _LightWebSession? s = _s;
    if (s == null || !(s.lightReady || s.pageFinished)) return;
    _enterSent = true;
    s.js("window.__travelNavEnter && window.__travelNavEnter();");
  }

  /// 启动原生定位流，经 window.__navGPS 喂给页面（导航态才开，省电）
  Future<void> _startGps() async {
    if (_gpsSub != null || _gpsStarting) return;
    _gpsStarting = true;
    try {
      final bool? ok = await ClientLocationService.requestSystemLocationPermission();
      if (ok != true || !mounted) return;
      try {
        final Position? last = await Geolocator.getLastKnownPosition();
        if (last != null && mounted) _pushFix(last);
      } catch (_) {
        // 没有 last-known 就直接等定位流首点
      }
      if (!mounted || _gpsSub != null) return;
      final bool android = !kIsWeb && Platform.isAndroid;
      final LocationSettings settings = android
          ? AndroidSettings(
              accuracy: LocationAccuracy.high,
              distanceFilter: 2,
              intervalDuration: const Duration(milliseconds: 1000),
            )
          : const LocationSettings(
              accuracy: LocationAccuracy.high,
              distanceFilter: 2,
            );
      _gpsSub = Geolocator.getPositionStream(locationSettings: settings).listen(
        _pushFix,
        onError: (Object e) => debugPrint("[TravelNav] GPS 流出错: $e"),
      );
    } catch (e) {
      debugPrint("[TravelNav] 启动 GPS 失败: $e");
    } finally {
      _gpsStarting = false;
    }
  }

  Future<void> _stopGps() async {
    final StreamSubscription<Position>? sub = _gpsSub;
    _gpsSub = null;
    if (sub != null) {
      try {
        await sub.cancel();
      } catch (_) {
        // 忽略取消失败
      }
    }
  }

  void _pushFix(Position p) {
    if (!mounted) return;
    if (p.latitude == 0 && p.longitude == 0) return;
    final double acc = p.accuracy > 0 ? p.accuracy : 0;
    final double speed = p.speed >= 0 ? p.speed : 0;
    final double hdg =
        (speed > 0.6 && p.heading >= 0 && p.heading.isFinite) ? p.heading : -1;
    _s?.js(
      "window.__navGPS && window.__navGPS("
      "${p.latitude.toStringAsFixed(7)},${p.longitude.toStringAsFixed(7)},"
      "${acc.toStringAsFixed(1)},${hdg.toStringAsFixed(1)},${speed.toStringAsFixed(2)});",
    );
  }

  @override
  void dispose() {
    _watchdog?.cancel();
    unawaited(_stopGps());
    unawaited(NavVoiceService.stop());
    final _LightWebSession? s = _s;
    if (s != null) {
      s.onEvent = null;
      if (!_own) {
        final bool ok = !s.failed;
        if (ok) s.resetForReuse();
        widget.onClosed?.call(ok ? s : null);
      }
    }
    super.dispose();
  }

  Future<void> _openExternal() async {
    final String? url = widget.externalUrl;
    if (url == null || url.isEmpty) return;
    final Uri? uri = Uri.tryParse(url);
    if (uri == null) return;
    await launchUrl(uri, mode: LaunchMode.externalApplication);
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Widget body;
    if (_failed || _s == null) {
      body = Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.navigation_outlined, size: 36, color: cs.onSurfaceVariant),
              const SizedBox(height: 12),
              Text(
                "页内轻应用暂不可用",
                style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: cs.onSurface),
              ),
              const SizedBox(height: 6),
              Text(
                widget.fallbackHint,
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12.5, color: cs.onSurfaceVariant),
              ),
              const SizedBox(height: 16),
              if ((widget.externalUrl ?? "").isNotEmpty)
                FilledButton(
                  onPressed: _openExternal,
                  child: const Text("用地图应用打开"),
                ),
            ],
          ),
        ),
      );
    } else {
      body = Stack(
        fit: StackFit.expand,
        children: <Widget>[
          WebViewWidget(controller: _s!.web),
          if (!_visible)
            ColoredBox(
              color: const Color(0xFF0E1116),
              child: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    const SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: Color(0xFF7FB3FF),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      "正在打开地图…",
                      style: TextStyle(
                        fontSize: 12.5,
                        color: Colors.white.withValues(alpha: 0.72),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      );
    }
    return Scaffold(
      backgroundColor: const Color(0xFF0E1116),
      appBar: AppBar(
        backgroundColor: const Color(0xFF0E1116),
        foregroundColor: Colors.white,
        titleSpacing: 4,
        title: Text(
          widget.title,
          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
        actions: <Widget>[
          if ((widget.externalUrl ?? "").isNotEmpty)
            IconButton(
              tooltip: "用地图应用打开",
              onPressed: _openExternal,
              icon: const Icon(Icons.open_in_new, size: 20),
            ),
        ],
      ),
      body: body,
    );
  }
}
