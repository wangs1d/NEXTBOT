import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../../core/utils/agent_result_parser.dart";
import "../../mobile_ui/mobile_theme.dart";

/// 快递追踪卡（`cardType = parcel_tracking`）—— 2026-12-13，照设计稿图 1。
///
/// 一份数据源、三个出口：
///   1. 主对话：主动推送（done 帧 pushedCards）与工具结果（parcel.track/list）都落到这里；
///   2. 动态页「快递/物流」页：每个运单一张卡 + 首张带节点时间轴；
///   3. 历史回填：重开 App 后卡片从 WAL 的 pushedCards 还原，渲染路径与当轮完全一致。
///
/// 结构（自上而下）：
///   承运商色块（色 + 简写，不引图片资源）+ 名称 + 状态角标
///   运单号 · 柜机/驿站 · 时间行
///   分割线
///   大号取件码（待取件时）
///   两个按钮：待取件「复制取件码 / 导航去取件」；其余「联系快递员 / 查看物流」
///
/// 卡内动作全部是**本地动作**（`local.copy` / `local.navigate` / `local.call`），
/// 不产生消息、不依赖服务端；「已取件」走 POST /api/dynamics/parcels/picked。
/// 动作经 [onUserAction] 交回宿主（手机会话控制器拦截 local.*），
/// 本组件自己不直接发网络请求——预览/动态页可只读渲染。
class ParcelTrackingCard extends StatelessWidget {
  const ParcelTrackingCard({
    super.key,
    required this.data,
    this.onUserAction,
    this.onPicked,
    this.showTimeline = true,
    this.compact = false,
  });

  final AgentResultData data;

  /// 卡内动作（payload 里带 `cardAction: local.*`）；为 null 时按钮只在可本地执行的动作上可用
  final void Function(AgentResultAction action, {required AgentResultData cardData})? onUserAction;

  /// 「已取件」回调（宿主负责 POST 并刷新）；为 null 时该按钮不出现
  final Future<void> Function(String trackingNo)? onPicked;

  /// 是否画节点时间轴（推送卡只画首张；动态页首张带时间轴）
  final bool showTimeline;

  /// 紧凑模式（列表内多张卡时收窄间距）
  final bool compact;

  /// 解析卡片载荷。形状见服务端 services/parcel-tracking/parcel-card.ts。
  static List<ParcelCardView> viewsOf(AgentResultData data) {
    final Object? rawExtra = data.extra;
    if (rawExtra is! Map) return const <ParcelCardView>[];
    final Object? raw = rawExtra["parcels"];
    if (raw is! List) return const <ParcelCardView>[];
    return raw
        .whereType<Map>()
        .map((Map m) => ParcelCardView.fromJson(Map<String, dynamic>.from(m)))
        .where((ParcelCardView v) => v.trackingNo.isNotEmpty)
        .toList(growable: false);
  }

  static bool isParcelCard(AgentResultData data) => data.cardType == "parcel_tracking";

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final List<ParcelCardView> views = viewsOf(data);
    if (views.isEmpty) {
      // 载荷缺失（旧服务端 / 历史脏数据）：给一张最小可读卡，不白屏
      return _Shell(
        p: p,
        child: Text(
          data.title.isNotEmpty ? data.title : "快递动态",
          style: TextStyle(color: p.textPrimary, fontSize: 14, fontWeight: FontWeight.w600),
        ),
      );
    }
    final Object? hintRaw = data.extra?["hint"];
    final String hintText = (hintRaw ?? "").toString();
    final String provider = (data.extra?["provider"] ?? "").toString();
    bool timelinePainted = false;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (int i = 0; i < views.length; i += 1)
          Builder(builder: (BuildContext context) {
            final ParcelCardView v = views[i];
            final bool withTimeline = showTimeline && !timelinePainted && v.timeline.isNotEmpty;
            if (withTimeline) timelinePainted = true;
            return Padding(
              padding: EdgeInsets.only(top: i == 0 || !compact ? 0 : 8),
              child: _ParcelCardBody(
                p: p,
                view: v,
                showTimeline: withTimeline,
                provider: provider,
                hint: i == 0 && hintText.isNotEmpty ? hintText : null,
                onTapAction: (AgentResultAction action) =>
                    onUserAction?.call(action, cardData: data),
                onPicked: onPicked,
              ),
            );
          }),
      ],
    );
  }
}

/// 卡片里一个运单的视图模型（与服务端 ParcelTrackedView 对齐，字段可缺省）。
class ParcelCardView {
  const ParcelCardView({
    required this.trackingNo,
    this.displayNo = "",
    this.carrierName,
    this.carrierShort = "",
    this.carrierColor,
    this.status = "in_transit",
    this.statusLabel = "",
    this.pickupCode,
    this.pickedUp = false,
    this.lockerName,
    this.lockerAddress,
    this.freeUntil,
    this.latestText,
    this.latestAt,
    this.lat,
    this.lng,
    this.courierName,
    this.courierPhone,
    this.timeline = const <ParcelTimelineItem>[],
    this.badgeProvider,
  });

  final String trackingNo;
  final String displayNo;
  final String? carrierName;
  final String carrierShort;
  final Color? carrierColor;
  final String status;
  final String statusLabel;
  final String? pickupCode;
  final bool pickedUp;
  final String? lockerName;
  final String? lockerAddress;
  final String? freeUntil;
  final String? latestText;
  final String? latestAt;
  final double? lat;
  final double? lng;
  final String? courierName;
  final String? courierPhone;
  final List<ParcelTimelineItem> timeline;

  bool get hasCoord => lat != null && lng != null;

  factory ParcelCardView.fromJson(Map<String, dynamic> json) {
    final Object? badge = json["badge"];
    final String badgeColor =
        (badge is Map ? badge["color"] : null)?.toString() ?? "";
    return ParcelCardView(
      trackingNo: (json["trackingNo"] ?? "").toString(),
      displayNo: (json["displayNo"] ?? json["trackingNo"] ?? "").toString(),
      carrierName: _optStr(json["carrierName"] ?? json["carrier"]),
      carrierShort: (badge is Map ? badge["short"] : null)?.toString() ??
          _shortOf(json["carrierName"]?.toString()),
      carrierColor: _parseColor(badgeColor),
      status: (json["status"] ?? "in_transit").toString(),
      statusLabel: (json["statusLabel"] ?? "").toString(),
      pickupCode: _optStr(json["pickupCode"]),
      pickedUp: json["pickedUp"] == true,
      lockerName: _optStr(json["lockerName"] ?? _nested(json["locker"], "name")),
      lockerAddress: _optStr(json["lockerAddress"] ?? _nested(json["locker"], "address")),
      freeUntil: _optStr(json["freeUntil"] ?? _nested(json["locker"], "freeUntil")),
      latestText: _optStr(json["latestText"]),
      latestAt: _optStr(json["latestAt"]),
      lat: _num(json["latestLat"]),
      lng: _num(json["latestLng"]),
      courierName:
          _optStr(json["courierName"] ?? _nested(json["courier"], "name")),
      courierPhone:
          _optStr(json["courierPhone"] ?? _nested(json["courier"], "phone")),
      timeline: (json["timeline"] is List
              ? json["timeline"] as List
              : const <dynamic>[])
          .whereType<Map>()
          .map((Map m) => ParcelTimelineItem(
                at: (m["at"] ?? "").toString(),
                text: (m["text"] ?? "").toString(),
                area: _optStr(m["area"]),
              ))
          .toList(growable: false),
    );
  }

  /// `provider` 只用于「演示数据」角标（fixture 模式验收时出现）。
  /// 由 [ParcelTrackingCard] 在渲染时从卡片 extra 统一补上，单个运单条目里没有。
  final String? badgeProvider;

  static String? _optStr(Object? v) {
    final String s = v?.toString().trim() ?? "";
    return s.isEmpty ? null : s;
  }

  static double? _num(Object? v) {
    if (v is num) return v.toDouble();
    if (v is String) return double.tryParse(v);
    return null;
  }

  static Object? _nested(Object? map, String key) =>
      map is Map ? map[key] : null;

  static Color? _parseColor(String hex) {
    final String h = hex.replaceAll("#", "").trim();
    if (h.length != 6 && h.length != 8) return null;
    final int? v = int.tryParse(h.length == 6 ? "FF$h" : h, radix: 16);
    return v == null ? null : Color(v);
  }

  static String _shortOf(String? name) {
    final String n = (name ?? "").trim();
    if (n.isEmpty) return "快递";
    return n.length <= 2 ? n : n.substring(0, 2);
  }
}

class ParcelTimelineItem {
  const ParcelTimelineItem({required this.at, required this.text, this.area});
  final String at;
  final String text;
  final String? area;
}

// ─────────────────────────── 渲染 ─────────────────────────── //

class _Shell extends StatelessWidget {
  const _Shell({required this.p, required this.child});
  final MobilePalette p;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: p.divider),
      ),
      child: child,
    );
  }
}

class _ParcelCardBody extends StatelessWidget {
  const _ParcelCardBody({
    required this.p,
    required this.view,
    required this.showTimeline,
    required this.provider,
    required this.hint,
    required this.onTapAction,
    required this.onPicked,
  });

  final MobilePalette p;
  final ParcelCardView view;
  final bool showTimeline;
  final String provider;
  final String? hint;
  final void Function(AgentResultAction action) onTapAction;
  final Future<void> Function(String trackingNo)? onPicked;

  @override
  Widget build(BuildContext context) {
    final bool awaiting = view.status == "awaiting_pickup" && !view.pickedUp;
    final Color carrierColor = view.carrierColor ?? p.textPrimary;
    return _Shell(
      p: p,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // 承运商色块 + 名称 + 状态角标
          Row(
            children: <Widget>[
              Container(
                width: 34,
                height: 34,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: carrierColor,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Text(
                  view.carrierShort,
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  view.carrierName ?? "快递",
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              if (provider == "fixture")
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: Text(
                    "演示数据",
                    style: TextStyle(color: p.textMuted, fontSize: 10),
                  ),
                ),
              _StatusBadge(p: p, status: view.status, label: view.statusLabel, pickedUp: view.pickedUp),
            ],
          ),
          const SizedBox(height: 10),
          // 运单号 · 柜机 · 时间
          _MetaLine(
            p: p,
            icon: Icons.confirmation_number_outlined,
            text: view.displayNo.isEmpty ? view.trackingNo : view.displayNo,
            onCopy: () => _copy(context, view.displayNo.isEmpty ? view.trackingNo : view.displayNo),
          ),
          if ((view.lockerName ?? "").isNotEmpty)
            _MetaLine(
              p: p,
              icon: Icons.inventory_2_outlined,
              text: <String>[
                view.lockerName!,
                if ((view.lockerAddress ?? "").isNotEmpty) "（${view.lockerAddress}）",
              ].join(),
            ),
          if ((view.latestAt ?? "").isNotEmpty)
            _MetaLine(
              p: p,
              icon: Icons.schedule,
              text: _timeLabel(view.latestAt!),
            ),
          const SizedBox(height: 10),
          Divider(height: 1, thickness: 0.6, color: p.divider),
          // 大号取件码（待取件）
          if (awaiting && (view.pickupCode ?? "").isNotEmpty) ...<Widget>[
            const SizedBox(height: 12),
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: <Widget>[
                Text(
                  "取件码",
                  style: TextStyle(color: p.textMuted, fontSize: 12),
                ),
                const SizedBox(width: 10),
                Text(
                  view.pickupCode!,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 26,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 1.5,
                    fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                  ),
                ),
              ],
            ),
            if ((hint ?? "").isNotEmpty || (view.freeUntil ?? "").isNotEmpty) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                hint ?? "免费保管到 ${_dayLabel(view.freeUntil!)}，记得早点去取",
                style: TextStyle(color: p.textMuted, fontSize: 11),
              ),
            ],
          ] else if ((view.latestText ?? "").isNotEmpty) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              view.latestText!,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.4),
            ),
          ],
          // 时间轴（首张）
          if (showTimeline) ...<Widget>[
            const SizedBox(height: 10),
            _Timeline(p: p, items: view.timeline.take(5).toList(growable: false)),
          ],
          const SizedBox(height: 12),
          _Actions(
            p: p,
            view: view,
            awaiting: awaiting,
            onTapAction: onTapAction,
            onPicked: onPicked,
          ),
        ],
      ),
    );
  }

  Future<void> _copy(BuildContext context, String value) async {
    await Clipboard.setData(ClipboardData(text: value));
    if (!context.mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text("已复制 $value"), duration: const Duration(seconds: 2)),
    );
  }
}

class _StatusBadge extends StatelessWidget {
  const _StatusBadge({
    required this.p,
    required this.status,
    required this.label,
    required this.pickedUp,
  });

  final MobilePalette p;
  final String status;
  final String label;
  final bool pickedUp;

  /// 角标配色（计划 §7）：已入柜绿描边 / 派送中绿实底 / 运输中·已揽收蓝实底 /
  /// 已签收·已取件灰 / 异常橙 / 退回红。已取件优先。
  @override
  Widget build(BuildContext context) {
    final ({Color fg, Color bg, Color border}) tone = _tone();
    final String text = label.isNotEmpty ? label : _defaultLabel();
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: tone.bg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: tone.border),
      ),
      child: Text(
        pickedUp ? "已取件" : text,
        style: TextStyle(color: tone.fg, fontSize: 11, fontWeight: FontWeight.w600),
      ),
    );
  }

  String _defaultLabel() {
    switch (status) {
      case "awaiting_pickup":
        return "待取件";
      case "out_for_delivery":
        return "派送中";
      case "delivered":
        return "已签收";
      case "collected":
        return "已揽收";
      case "in_transit":
        return "运输中";
      case "returned":
        return "退回";
      case "exception":
        return "异常";
      default:
        return "待揽收";
    }
  }

  ({Color fg, Color bg, Color border}) _tone() {
    const Color green = Color(0xFF1E9E5A);
    const Color blue = Color(0xFF1F6FE0);
    const Color orange = Color(0xFFE08600);
    const Color red = Color(0xFFD93025);
    if (pickedUp || status == "delivered") {
      return (fg: p.textMuted, bg: p.innerFieldBackground, border: p.divider);
    }
    switch (status) {
      case "awaiting_pickup":
        // 绿描边、透明底
        return (fg: green, bg: Colors.transparent, border: green);
      case "out_for_delivery":
        return (fg: Colors.white, bg: green, border: green);
      case "exception":
        return (fg: orange, bg: orange.withValues(alpha: 0.12), border: orange.withValues(alpha: 0.4));
      case "returned":
        return (fg: red, bg: red.withValues(alpha: 0.12), border: red.withValues(alpha: 0.4));
      default:
        return (fg: Colors.white, bg: blue, border: blue);
    }
  }
}

class _MetaLine extends StatelessWidget {
  const _MetaLine({
    required this.p,
    required this.icon,
    required this.text,
    this.onCopy,
  });

  final MobilePalette p;
  final IconData icon;
  final String text;
  final VoidCallback? onCopy;

  @override
  Widget build(BuildContext context) {
    final Widget line = Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Row(
        children: <Widget>[
          Icon(icon, size: 13, color: p.textMuted),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              text,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: p.textSecondary, fontSize: 12),
            ),
          ),
          if (onCopy != null)
            GestureDetector(
              onTap: onCopy,
              behavior: HitTestBehavior.opaque,
              child: Icon(Icons.copy_rounded, size: 13, color: p.textMuted),
            ),
        ],
      ),
    );
    return line;
  }
}

class _Timeline extends StatelessWidget {
  const _Timeline({required this.p, required this.items});
  final MobilePalette p;
  final List<ParcelTimelineItem> items;

  @override
  Widget build(BuildContext context) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = 0; i < items.length; i += 1)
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
                  if (i != items.length - 1)
                    Container(width: 1, height: 22, color: p.divider),
                ],
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        items[i].text,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: i == 0 ? p.textPrimary : p.textSecondary,
                          fontSize: 12,
                          height: 1.35,
                        ),
                      ),
                      Text(
                        _timeLabel(items[i].at),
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

class _Actions extends StatelessWidget {
  const _Actions({
    required this.p,
    required this.view,
    required this.awaiting,
    required this.onTapAction,
    required this.onPicked,
  });

  final MobilePalette p;
  final ParcelCardView view;
  final bool awaiting;
  final void Function(AgentResultAction action) onTapAction;
  final Future<void> Function(String trackingNo)? onPicked;

  AgentResultAction _action(String id, String label, String variant, Map<String, dynamic> payload) {
    return AgentResultAction(
      id: id,
      label: label,
      variant: variant,
      payload: <String, dynamic>{"cardAction": payload.remove("cardAction"), ...payload},
    );
  }

  @override
  Widget build(BuildContext context) {
    final List<AgentResultAction> actions = <AgentResultAction>[];
    if (awaiting) {
      if ((view.pickupCode ?? "").isNotEmpty) {
        actions.add(_action("copy_pickup_code", "复制取件码", "primary", <String, dynamic>{
          "cardAction": "local.copy",
          "value": view.pickupCode,
          "label": "取件码",
        }));
      }
      actions.add(_action("navigate_pickup", "导航去取件", actions.isEmpty ? "primary" : "secondary", <String, dynamic>{
        "cardAction": "local.navigate",
        if (view.hasCoord) "lat": view.lat,
        if (view.hasCoord) "lng": view.lng,
        "label": view.lockerName ?? view.lockerAddress ?? "取件点",
      }));
    } else {
      if ((view.courierPhone ?? "").isNotEmpty) {
        actions.add(_action("call_courier", "联系快递员", "primary", <String, dynamic>{
          "cardAction": "local.call",
          "phone": view.courierPhone,
          "name": view.courierName ?? "快递员",
        }));
      }
      actions.add(_action("view_logistics", "查看物流", actions.isEmpty ? "primary" : "secondary", <String, dynamic>{
        "cardAction": "local.navigate",
        if (view.hasCoord) "lat": view.lat,
        if (view.hasCoord) "lng": view.lng,
        "label": view.lockerName ?? view.lockerAddress ?? "取件点",
        "openLogistics": true,
      }));
    }
    return Row(
      children: <Widget>[
        for (int i = 0; i < actions.length; i += 1)
          Expanded(
            child: Padding(
              padding: EdgeInsets.only(left: i == 0 ? 0 : 8),
              child: _button(context, actions[i]),
            ),
          ),
        if (awaiting && onPicked != null)
          Padding(
            padding: const EdgeInsets.only(left: 8),
            child: TextButton(
              onPressed: () => unawaited(onPicked!(view.trackingNo)),
              style: TextButton.styleFrom(
                foregroundColor: p.textSecondary,
                padding: const EdgeInsets.symmetric(horizontal: 8),
                minimumSize: const Size(0, 38),
              ),
              child: const Text("已取件", style: TextStyle(fontSize: 12)),
            ),
          ),
      ],
    );
  }

  Widget _button(BuildContext context, AgentResultAction action) {
    final bool primary = action.variant == "primary";
    void onTap() => onTapAction(action);
    return SizedBox(
      height: 38,
      child: primary
          ? FilledButton(
              onPressed: onTap,
              style: FilledButton.styleFrom(
                backgroundColor: p.textPrimary,
                foregroundColor: p.background,
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
                padding: EdgeInsets.zero,
              ),
              child: Text(action.label, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
            )
          : OutlinedButton(
              onPressed: onTap,
              style: OutlinedButton.styleFrom(
                foregroundColor: p.textPrimary,
                side: BorderSide(color: p.divider),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
                padding: EdgeInsets.zero,
              ),
              child: Text(action.label, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
            ),
    );
  }
}

/// ISO 时间 → `今天 15:04` / `昨天 15:04` / `12月11日 15:04`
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

String _dayLabel(String iso) {
  final DateTime? t = DateTime.tryParse(iso)?.toLocal();
  if (t == null) return iso;
  return "${t.month}月${t.day}日";
}

/// 调试/预览用的最小构建参数（测试与设计稿验收页用）。
@visibleForTesting
Map<String, dynamic> parcelCardPayloadFor({
  required String trackingNo,
  String status = "awaiting_pickup",
  String carrierName = "顺丰速运",
  String? pickupCode = "8-2-3010",
}) {
  return <String, dynamic>{
    "cardType": "parcel_tracking",
    "cardId": "parcel_$trackingNo",
    "title": "$carrierName 到了",
    "extra": <String, dynamic>{
      "provider": "fixture",
      "hint": "免费保管到 12月15日，记得早点去取",
      "timeline": true,
      "parcels": <Map<String, dynamic>>[
        <String, dynamic>{
          "trackingNo": trackingNo,
          "displayNo": trackingNo,
          "carrierName": carrierName,
          "status": status,
          "statusLabel": "",
          "pickupCode": pickupCode,
          "locker": <String, dynamic>{"name": "丰巢快递柜（西溪谷店）"},
          "badge": <String, dynamic>{"short": "顺丰", "color": "#1F2B45"},
          "courier": <String, dynamic>{"name": "李师傅", "phone": "13800006688"},
          "latestText": "快件已投递至丰巢快递柜",
          "latestAt": DateTime.now().toIso8601String(),
          "latestLat": 30.2712,
          "latestLng": 120.1288,
          "timeline": <Map<String, dynamic>>[
            <String, dynamic>{"at": DateTime.now().toIso8601String(), "text": "快件已投递至丰巢快递柜"},
            <String, dynamic>{"at": DateTime.now().subtract(const Duration(hours: 3)).toIso8601String(), "text": "快件正在派送中"},
          ],
        },
      ],
    },
  };
}

/// 颜色解析工具（与 [ParcelCardView] 同一规则，供动态页/其它卡片复用）。
Color? parcelColorFromHex(String? hex) {
  final String h = (hex ?? "").replaceAll("#", "").trim();
  if (h.length != 6 && h.length != 8) return null;
  final int? v = int.tryParse(h.length == 6 ? "FF$h" : h, radix: 16);
  return v == null ? null : Color(v);
}
