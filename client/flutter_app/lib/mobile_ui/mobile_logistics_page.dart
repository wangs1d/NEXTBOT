import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_map/flutter_map.dart";
import "package:http/http.dart" as http;
import "package:latlong2/latlong.dart";
import "package:url_launcher/url_launcher.dart";

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";
import "../core/services/phone_dial_invoker.dart";
import "mobile_logistics_data.dart";
import "mobile_theme.dart";

/// 动态页「快递/物流」全页（2026-12-13，照设计稿图 2）。
///
/// 自上而下：
///   ① 地图卡：有派送中（或待取件）运单且有坐标时出现——图钉落在最新节点，
///      标「包裹当前位置」；有定位权限才算距离；卡上「联系快递员」拨号。
///      没有坐标 → 整张地图卡不出现（计划：算不出位置就不显示）。
///   ② 每个运单一张卡：角标（状态色）+ 运单号 + 最新动态 + 节点时间轴（首张）。
///   ③ 没有单号的取件通知/台账线索排在最后（只读）。
///
/// 不再复用邮件详情页（旧实现把物流线索当成一封封邮件列出来）。
class MobileLogisticsPage extends StatefulWidget {
  const MobileLogisticsPage({super.key, this.initial, this.client});

  /// 动态页已经拿到的数据（直接出、不再转圈）；null = 进页面自己拉
  final LogisticsData? initial;

  /// 注入 http client（测试用）
  final http.Client? client;

  @override
  State<MobileLogisticsPage> createState() => _MobileLogisticsPageState();
}

class _MobileLogisticsPageState extends State<MobileLogisticsPage> {
  LogisticsData? _data;
  String? _error;
  bool _loading = true;
  /// 正在标记已取件的单号（按钮转圈，防连点）
  final Set<String> _picking = <String>{};

  @override
  void initState() {
    super.initState();
    _data = widget.initial;
    unawaited(_refresh());
  }

  Future<void> _refresh() async {
    if (mounted) setState(() => _loading = _data == null);
    try {
      final LogisticsData? next = await fetchLogisticsData(client: widget.client);
      if (!mounted) return;
      setState(() {
        if (next != null) _data = next;
        _error = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = "快递动态获取失败（$e）";
        _loading = false;
      });
    }
  }

  /// 「已取件」：POST 后本地立即生效（不必等重拉），再静默刷新一次对账。
  Future<void> _markPicked(TrackedParcel parcel) async {
    if (_picking.contains(parcel.trackingNo)) return;
    setState(() => _picking.add(parcel.trackingNo));
    try {
      final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/dynamics/parcels/picked");
      final http.Response res = widget.client != null
          ? await widget.client!.post(
              uri,
              headers: const <String, String>{"content-type": "application/json"},
              body: jsonEncode(<String, dynamic>{"trackingNo": parcel.trackingNo}),
            )
          : await NbHttp.post(
              uri,
              headers: const <String, String>{"content-type": "application/json"},
              body: jsonEncode(<String, dynamic>{"trackingNo": parcel.trackingNo}),
            );
      if (res.statusCode != 200) {
        throw StateError(res.statusCode == 403 ? "这个快递不在你的列表里" : "服务端返回 ${res.statusCode}");
      }
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(content: Text("好，${parcel.displayNo} 标成已取件，不再提醒")),
        );
      }
      unawaited(_refresh());
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(content: Text("没划掉：$e")),
        );
      }
    } finally {
      if (mounted) setState(() => _picking.remove(parcel.trackingNo));
    }
  }

  Future<void> _dial(String phone, String name) async {
    final Map<String, dynamic> r = await PhoneDialInvoker.dial(number: phone, contactName: name, reason: "快递员联系");
    if (r["ok"] == true) return;
    try {
      if (await launchUrl(Uri.parse("tel:$phone"), mode: LaunchMode.externalApplication)) return;
    } catch (_) {
      /* 落到底部提示 */
    }
    if (mounted) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text("这台设备没法拨号，号码是 $phone")));
    }
  }

  Future<void> _navigateTo(TrackedParcel parcel) async {
    final List<Uri> candidates = <Uri>[];
    final String name = parcel.lockerName ?? parcel.lockerAddress ?? "取件点";
    if (parcel.hasCoord) {
      candidates.add(Uri.parse(
          "androidamap://viewMap?sourceApplication=nextbot&poiname=${Uri.encodeComponent(name)}&lat=${parcel.latestLat}&lon=${parcel.latestLng}&dev=0"));
      candidates.add(Uri.parse(
          "https://uri.amap.com/marker?position=${parcel.latestLng},${parcel.latestLat}&name=${Uri.encodeComponent(name)}&callnative=1"));
    } else {
      candidates.add(Uri.parse(
          "https://uri.amap.com/search?keyword=${Uri.encodeComponent(name)}&callnative=1"));
    }
    for (final Uri uri in candidates) {
      try {
        if (await launchUrl(uri, mode: LaunchMode.externalApplication)) return;
      } catch (_) {
        /* 试下一个 */
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final LogisticsData? data = _data;
    final TrackedParcel? mapParcel = data?.outForDelivery?.hasCoord == true
        ? data!.outForDelivery
        : (data?.awaitingPickup?.hasCoord == true ? data!.awaitingPickup : null);
    final bool hasAny = (data?.tracked.isNotEmpty ?? false) || (data?.notices.isNotEmpty ?? false);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        backgroundColor: p.background,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        title: const Text("快递/物流", style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
        centerTitle: true,
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 32),
          children: <Widget>[
            if (data != null && data.provider == "fixture")
              _Banner(
                p: p,
                text: "演示数据（未配置快递100 查询，先按样例展示）",
              ),
            if (data != null && !data.trackingEnabled)
              _Banner(
                p: p,
                text: "快递查询还没配置，目前只显示短信/通知里识别到的快递",
              ),
            if (_loading)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 60),
                child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
              ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 12),
                child: Text(_error!, style: TextStyle(color: p.textMuted, fontSize: 12)),
              ),
            if (mapParcel != null) ...<Widget>[
              _ParcelMapCard(
                parcel: mapParcel,
                onCall: (mapParcel.courierPhone ?? "").isEmpty
                    ? null
                    : () => _dial(mapParcel.courierPhone!, mapParcel.courierName ?? "快递员"),
              ),
              const SizedBox(height: 12),
            ],
            if (data != null && !_loading) ...<Widget>[
              for (int i = 0; i < data.tracked.length; i += 1)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: _TrackedParcelCard(
                    p: p,
                    parcel: data.tracked[i],
                    showTimeline: i == 0,
                    picking: _picking.contains(data.tracked[i].trackingNo),
                    onPicked: () => _markPicked(data.tracked[i]),
                    onCall: (data.tracked[i].courierPhone ?? "").isEmpty
                        ? null
                        : () => _dial(data.tracked[i].courierPhone!, data.tracked[i].courierName ?? "快递员"),
                    onNavigate: () => _navigateTo(data.tracked[i]),
                  ),
                ),
              if (data.notices.isNotEmpty) ...<Widget>[
                Padding(
                  padding: const EdgeInsets.fromLTRB(2, 8, 2, 8),
                  child: Text("取件通知", style: TextStyle(color: p.textMuted, fontSize: 12, fontWeight: FontWeight.w600)),
                ),
                for (final LogisticsNotice n in data.notices.take(20))
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: _NoticeCard(p: p, notice: n),
                  ),
              ],
              if (!hasAny)
                _EmptyBlock(p: p),
            ],
          ],
        ),
      ),
    );
  }
}

class _Banner extends StatelessWidget {
  const _Banner({required this.p, required this.text});
  final MobilePalette p;
  final String text;
  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: p.innerFieldBackground,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Text(text, style: TextStyle(color: p.textSecondary, fontSize: 12)),
    );
  }
}

class _EmptyBlock extends StatelessWidget {
  const _EmptyBlock({required this.p});
  final MobilePalette p;
  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 60),
      child: Column(
        children: <Widget>[
          Icon(Icons.local_shipping_outlined, size: 34, color: p.textMuted),
          const SizedBox(height: 10),
          Text("还没有在盯的快递", style: TextStyle(color: p.textPrimary, fontSize: 14, fontWeight: FontWeight.w600)),
          const SizedBox(height: 4),
          Text(
            "在对话里贴一个快递单号，例如「帮我盯着 SF1234567890」",
            textAlign: TextAlign.center,
            style: TextStyle(color: p.textMuted, fontSize: 12, height: 1.4),
          ),
        ],
      ),
    );
  }
}

// ───────────────────────── 地图卡 ───────────────────────── //

/// 派送中地图卡：图钉落在最新物流节点，标「包裹当前位置」。
/// 「有定位权限才算距离」——这里不主动要权限；能拿到当前位置（_devicePosition 由
/// 手机端定位服务缓存下来时才有）才画距离，拿不到就只显示位置，不编造。
class _ParcelMapCard extends StatelessWidget {
  const _ParcelMapCard({required this.parcel, this.onCall});

  final TrackedParcel parcel;
  final VoidCallback? onCall;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final double lat = parcel.latestLat!;
    final double lng = parcel.latestLng!;
    final LatLng point = LatLng(lat, lng);
    return ClipRRect(
      borderRadius: BorderRadius.circular(16),
      child: SizedBox(
        height: 190,
        child: Stack(
          children: <Widget>[
            Positioned.fill(
              child: FlutterMap(
                options: MapOptions(
                  initialCenter: point,
                  initialZoom: 15,
                  interactionOptions: const InteractionOptions(
                    flags: InteractiveFlag.pinchZoom | InteractiveFlag.drag,
                  ),
                ),
                children: <Widget>[
                  TileLayer(
                    // 与叫车卡同一套高德瓦片模板（{s} 子域占位）
                    urlTemplate:
                        "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
                    subdomains: const <String>["1", "2", "3", "4"],
                    userAgentPackageName: "app.nextbot.client",
                  ),
                  MarkerLayer(
                    markers: <Marker>[
                      Marker(
                        point: point,
                        width: 130,
                        height: 64,
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                              decoration: BoxDecoration(
                                color: p.textPrimary,
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: Text(
                                "包裹当前位置",
                                style: TextStyle(color: p.background, fontSize: 11, fontWeight: FontWeight.w600),
                              ),
                            ),
                            Icon(Icons.location_on, color: p.textPrimary, size: 26),
                          ],
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            // 底部信息条：状态 + 柜机/驿站 + 联系快递员
            Positioned(
              left: 10,
              right: 10,
              bottom: 10,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: p.divider),
                ),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            parcel.statusLabel.isEmpty ? "派送中" : parcel.statusLabel,
                            style: TextStyle(color: p.textPrimary, fontSize: 13, fontWeight: FontWeight.w600),
                          ),
                          if ((parcel.latestText ?? "").isNotEmpty)
                            Text(
                              parcel.latestText!,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(color: p.textMuted, fontSize: 11),
                            ),
                        ],
                      ),
                    ),
                    if (onCall != null)
                      TextButton(
                        onPressed: onCall,
                        style: TextButton.styleFrom(foregroundColor: p.textPrimary),
                        child: const Text("联系快递员", style: TextStyle(fontSize: 12)),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

// ───────────────────────── 运单卡 ───────────────────────── //

class _TrackedParcelCard extends StatelessWidget {
  const _TrackedParcelCard({
    required this.p,
    required this.parcel,
    required this.showTimeline,
    required this.picking,
    required this.onPicked,
    this.onCall,
    required this.onNavigate,
  });

  final MobilePalette p;
  final TrackedParcel parcel;
  final bool showTimeline;
  final bool picking;
  final VoidCallback onPicked;
  final VoidCallback? onCall;
  final VoidCallback onNavigate;

  @override
  Widget build(BuildContext context) {
    final Color carrier = parcel.badgeColor ?? p.textPrimary;
    final bool awaiting = parcel.status == "awaiting_pickup" && !parcel.pickedUp;
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: p.divider),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                alignment: Alignment.center,
                decoration: BoxDecoration(color: carrier, borderRadius: BorderRadius.circular(10)),
                child: Text(
                  parcel.badgeShort.isEmpty ? (parcel.carrierName ?? "快递").substring(0, 1) : parcel.badgeShort,
                  style: const TextStyle(color: Colors.white, fontSize: 12, fontWeight: FontWeight.w700),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      parcel.carrierName ?? "快递",
                      style: TextStyle(color: p.textPrimary, fontSize: 14, fontWeight: FontWeight.w600),
                    ),
                    Text(
                      parcel.displayNo,
                      style: TextStyle(color: p.textMuted, fontSize: 11),
                    ),
                  ],
                ),
              ),
              _StatusChip(p: p, parcel: parcel),
            ],
          ),
          if ((parcel.latestText ?? "").isNotEmpty) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              parcel.latestText!,
              style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.4),
            ),
          ],
          if (awaiting && (parcel.pickupCode ?? "").isNotEmpty) ...<Widget>[
            const SizedBox(height: 10),
            Row(
              children: <Widget>[
                Text(parcel.pickupCode!,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 24,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 1.2,
                      fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                    )),
                const SizedBox(width: 10),
                Text("取件码", style: TextStyle(color: p.textMuted, fontSize: 11)),
              ],
            ),
          ],
          if (showTimeline && parcel.timeline.isNotEmpty) ...<Widget>[
            const SizedBox(height: 12),
            Divider(height: 1, thickness: 0.6, color: p.divider),
            const SizedBox(height: 10),
            _Timeline(p: p, nodes: parcel.timeline.take(6).toList(growable: false)),
          ],
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              if (onCall != null)
                Expanded(
                  child: OutlinedButton(
                    onPressed: onCall,
                    style: OutlinedButton.styleFrom(foregroundColor: p.textPrimary, side: BorderSide(color: p.divider)),
                    child: const Text("联系快递员", style: TextStyle(fontSize: 12)),
                  ),
                ),
              if (onCall != null) const SizedBox(width: 8),
              Expanded(
                child: OutlinedButton(
                  onPressed: onNavigate,
                  style: OutlinedButton.styleFrom(foregroundColor: p.textPrimary, side: BorderSide(color: p.divider)),
                  child: Text(awaiting ? "导航去取件" : "查看物流", style: const TextStyle(fontSize: 12)),
                ),
              ),
              if (!parcel.pickedUp && (awaiting || parcel.status == "delivered")) ...<Widget>[
                const SizedBox(width: 8),
                Expanded(
                  child: SizedBox(
                    height: 38,
                    child: FilledButton(
                      onPressed: picking ? null : onPicked,
                      style: FilledButton.styleFrom(
                        backgroundColor: p.textPrimary,
                        foregroundColor: p.background,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
                      ),
                      child: picking
                          ? const SizedBox(
                              width: 14,
                              height: 14,
                              child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                            )
                          : const Text("已取件", style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _StatusChip extends StatelessWidget {
  const _StatusChip({required this.p, required this.parcel});
  final MobilePalette p;
  final TrackedParcel parcel;

  @override
  Widget build(BuildContext context) {
    const Color green = Color(0xFF1E9E5A);
    const Color blue = Color(0xFF1F6FE0);
    const Color orange = Color(0xFFE08600);
    const Color red = Color(0xFFD93025);
    Color fg = Colors.white;
    Color bg = blue;
    Color border = blue;
    if (parcel.pickedUp || parcel.status == "delivered") {
      fg = p.textMuted;
      bg = p.innerFieldBackground;
      border = p.divider;
    } else if (parcel.status == "awaiting_pickup") {
      fg = green;
      bg = Colors.transparent;
      border = green;
    } else if (parcel.status == "out_for_delivery") {
      bg = green;
      border = green;
    } else if (parcel.status == "exception") {
      fg = orange;
      bg = orange.withValues(alpha: 0.12);
      border = orange.withValues(alpha: 0.4);
    } else if (parcel.status == "returned") {
      fg = red;
      bg = red.withValues(alpha: 0.12);
      border = red.withValues(alpha: 0.4);
    }
    final String label = parcel.pickedUp
        ? "已取件"
        : (parcel.statusLabel.isNotEmpty ? parcel.statusLabel : _defaultLabel(parcel.status));
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: border),
      ),
      child: Text(label, style: TextStyle(color: fg, fontSize: 11, fontWeight: FontWeight.w600)),
    );
  }

  static String _defaultLabel(String status) {
    switch (status) {
      case "awaiting_pickup":
        return "待取件";
      case "out_for_delivery":
        return "派送中";
      case "delivered":
        return "已签收";
      case "collected":
        return "已揽收";
      case "returned":
        return "退回";
      case "exception":
        return "异常";
      case "in_transit":
        return "运输中";
      default:
        return "待揽收";
    }
  }
}

class _Timeline extends StatelessWidget {
  const _Timeline({required this.p, required this.nodes});
  final MobilePalette p;
  final List<TrackedNode> nodes;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < nodes.length; i += 1)
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Column(
                children: <Widget>[
                  Container(
                    margin: const EdgeInsets.only(top: 5),
                    width: 7,
                    height: 7,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: i == 0 ? p.textPrimary : p.divider,
                    ),
                  ),
                  if (i != nodes.length - 1) Container(width: 1, height: 24, color: p.divider),
                ],
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        nodes[i].text,
                        style: TextStyle(
                          color: i == 0 ? p.textPrimary : p.textSecondary,
                          fontSize: 12,
                          height: 1.35,
                        ),
                      ),
                      Text(
                        _timeLabel(nodes[i].at),
                        style: TextStyle(color: p.textMuted, fontSize: 10),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
      ],
    );
  }
}

class _NoticeCard extends StatelessWidget {
  const _NoticeCard({required this.p, required this.notice});
  final MobilePalette p;
  final LogisticsNotice notice;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: p.innerFieldBackground,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: <Widget>[
          Icon(Icons.notifications_none, size: 16, color: p.textMuted),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  notice.title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: p.textPrimary, fontSize: 13),
                ),
                Text(
                  <String>[
                    if ((notice.carrier ?? "").isNotEmpty) notice.carrier!,
                    if ((notice.trackingNo ?? "").isNotEmpty) "单号 ${notice.trackingNo}",
                    if (notice.atMs != null) _timeLabel(DateTime.fromMillisecondsSinceEpoch(notice.atMs!).toIso8601String()),
                  ].join(" · "),
                  style: TextStyle(color: p.textMuted, fontSize: 10),
                ),
              ],
            ),
          ),
          if ((notice.pickupCode ?? "").isNotEmpty)
            Text(
              notice.pickupCode!,
              style: TextStyle(
                color: notice.resolved ? p.textMuted : p.textPrimary,
                fontSize: 15,
                fontWeight: FontWeight.w700,
                decoration: notice.resolved ? TextDecoration.lineThrough : null,
              ),
            ),
        ],
      ),
    );
  }
}

String _timeLabel(String iso) {
  final DateTime? t = DateTime.tryParse(iso)?.toLocal();
  if (t == null) return iso;
  final DateTime now = DateTime.now();
  final String hm = "${t.hour.toString().padLeft(2, "0")}:${t.minute.toString().padLeft(2, "0")}";
  final DateTime day = DateTime(t.year, t.month, t.day);
  final DateTime today = DateTime(now.year, now.month, now.day);
  final int diff = today.difference(day).inDays;
  if (diff == 0) return "今天 $hm";
  if (diff == 1) return "昨天 $hm";
  return "${t.month}月${t.day}日 $hm";
}
