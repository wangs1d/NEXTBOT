import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../core/services/phone_dial_invoker.dart";
import "../features/chat/parcel_tracking_card.dart";
import "mobile_logistics_data.dart";
import "mobile_theme.dart";

/// 快递详情页（2026-12-31 设计稿）：聊天卡 / 动态页运单卡点进来都落到这里。
///
/// 卡面只放「现在就要知道」的几件事，完整信息在这里：
///   ① 头卡：承运商字标（品牌色块 + 简写）+ 名称 + 状态角标 + 运单号（可复制）
///   ② 待取件：取件码块（大号取件码 + 取件点 + 保管期限 + 复制取件码）
///   ③ 运送动态：完整时间轴（倒序，最新一条加深）
///   ④ 快递员卡：姓名 + 脱敏号码（不放按钮）
///   ⑤ 底部操作条：只有一个「联系快递员」（有电话才出现）→ 号码进系统拨号盘
///
/// 不再提供「导航去取件」，也不画地图（轨迹接口只有文字，没有经纬度）。
class ParcelDetailPage extends StatelessWidget {
  const ParcelDetailPage({super.key, required this.parcel});

  final ParcelCardView parcel;

  bool get _awaiting =>
      parcel.status == "awaiting_pickup" && !parcel.pickedUp && (parcel.pickupCode ?? "").isNotEmpty;

  String get _phone => (parcel.courierPhone ?? "").trim();

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool canCall = _phone.isNotEmpty;
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        backgroundColor: p.background,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        leading: IconButton(
          icon: Icon(Icons.arrow_back_ios_new_rounded, size: 18, color: p.textPrimary),
          onPressed: () => Navigator.of(context).maybePop(),
        ),
        title: Text(
          "快递详情",
          style: TextStyle(color: p.textPrimary, fontSize: 16, fontWeight: FontWeight.w600),
        ),
        centerTitle: true,
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: <Widget>[
          _card(
            p: p,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    ParcelCarrierAvatar(
                      p: p,
                      short: parcel.carrierShort.isEmpty ? "快递" : parcel.carrierShort,
                      // 兜底用中性深灰（暗色主题下 textPrimary 是白色 → 白块白字）
                      color: parcel.carrierColor ?? const Color(0xFF5B6472),
                      size: 36,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            parcel.carrierName ?? "快递",
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(color: p.textPrimary, fontSize: 14, fontWeight: FontWeight.w600),
                          ),
                          const SizedBox(height: 2),
                          GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () => unawaited(_copy(context, parcel.displayNo.isEmpty ? parcel.trackingNo : parcel.displayNo, "已复制单号")),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: <Widget>[
                                Flexible(
                                  child: Text(
                                    parcel.displayNo.isEmpty ? parcel.trackingNo : parcel.displayNo,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(color: p.textMuted, fontSize: 11),
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Icon(Icons.copy_rounded, size: 12, color: p.textMuted),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                    _StatusBadge(p: p, status: parcel.status, label: parcel.statusLabel, pickedUp: parcel.pickedUp),
                  ],
                ),
                // 「买的是什么」（2026-12-31）：自动识别出商品名才显示
                if ((parcel.itemLabel ?? "").isNotEmpty) ...<Widget>[
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    decoration: BoxDecoration(
                      color: p.innerFieldBackground,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Row(
                      children: <Widget>[
                        Icon(Icons.shopping_bag_outlined, size: 14, color: p.textMuted),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            parcel.itemLabel!,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(color: p.textSecondary, fontSize: 13),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                if (_awaiting) ...<Widget>[
                  const SizedBox(height: 12),
                  Container(
                    padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
                    decoration: BoxDecoration(
                      color: p.innerFieldBackground,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text("取件码", style: TextStyle(color: p.textMuted, fontSize: 11)),
                            const SizedBox(height: 2),
                            Text(
                              parcel.pickupCode ?? "",
                              style: TextStyle(
                                color: p.textPrimary,
                                fontSize: 26,
                                fontWeight: FontWeight.w700,
                                letterSpacing: 1.2,
                                height: 1.15,
                                fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                              ),
                            ),
                            const SizedBox(height: 2),
                            GestureDetector(
                              behavior: HitTestBehavior.opaque,
                              onTap: () => unawaited(_copy(context, parcel.pickupCode ?? "", "已复制取件码")),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(vertical: 4),
                                child: Text(
                                  "复制取件码",
                                  style: TextStyle(color: p.link, fontSize: 12, fontWeight: FontWeight.w600),
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Padding(
                            padding: const EdgeInsets.only(top: 2),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  parcel.lockerName ?? "",
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(color: p.textPrimary, fontSize: 12, fontWeight: FontWeight.w600, height: 1.4),
                                ),
                                if ((parcel.lockerAddress ?? "").isNotEmpty)
                                  Text(
                                    parcel.lockerAddress!,
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(color: p.textMuted, fontSize: 11, height: 1.4),
                                  ),
                                if ((parcel.freeUntil ?? "").isNotEmpty)
                                  Padding(
                                    padding: const EdgeInsets.only(top: 2),
                                    child: Text(
                                      "免费保管到 ${_dayLabel(parcel.freeUntil!)}",
                                      style: TextStyle(color: p.textMuted, fontSize: 11),
                                    ),
                                  ),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 12),
          _card(
            p: p,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Text("运送动态", style: TextStyle(color: p.textPrimary, fontSize: 13, fontWeight: FontWeight.w600)),
                    const Spacer(),
                    if ((parcel.currentCity ?? "").isNotEmpty && !parcel.pickedUp)
                      Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Icon(Icons.location_on_outlined, size: 12, color: p.textMuted),
                          const SizedBox(width: 2),
                          Text(
                            "当前在 ${parcel.currentCity}",
                            style: TextStyle(color: p.textMuted, fontSize: 11),
                          ),
                        ],
                      ),
                  ],
                ),
                const SizedBox(height: 10),
                if (parcel.timeline.isEmpty)
                  Text(
                    (parcel.latestText ?? "").isNotEmpty ? parcel.latestText! : "暂时没有物流动态",
                    style: TextStyle(color: p.textSecondary, fontSize: 12, height: 1.4),
                  )
                else
                  _Timeline(p: p, items: parcel.timeline),
              ],
            ),
          ),
          if ((parcel.courierName ?? "").isNotEmpty || _phone.isNotEmpty) ...<Widget>[
            const SizedBox(height: 12),
            _card(
              p: p,
              child: Row(
                children: <Widget>[
                  Container(
                    width: 32,
                    height: 32,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: p.innerFieldBackground,
                      shape: BoxShape.circle,
                    ),
                    child: Text(
                      _initial(parcel.courierName),
                      style: TextStyle(color: p.textPrimary, fontSize: 12, fontWeight: FontWeight.w600),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          parcel.courierName ?? "快递员",
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(color: p.textPrimary, fontSize: 13, fontWeight: FontWeight.w600),
                        ),
                        if (_phone.isNotEmpty)
                          Text(
                            _maskPhone(_phone),
                            style: TextStyle(color: p.textMuted, fontSize: 11),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
      bottomNavigationBar: canCall
          ? SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
                child: SizedBox(
                  height: 44,
                  child: FilledButton(
                    onPressed: () => unawaited(_call(context)),
                    style: FilledButton.styleFrom(
                      backgroundColor: p.textPrimary,
                      foregroundColor: p.background,
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
                    ),
                    child: const Text(
                      "联系快递员",
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                    ),
                  ),
                ),
              ),
            )
          : null,
    );
  }

  Future<void> _call(BuildContext context) async {
    final String name = parcel.courierName ?? "快递员";
    final bool ok = await PhoneDialInvoker.openDialPad(number: _phone, contactName: name);
    if (ok || !context.mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text("这台设备没法拨号，号码是 $_phone")),
    );
  }

  Future<void> _copy(BuildContext context, String value, String notice) async {
    if (value.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: value));
    if (!context.mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text(notice), duration: const Duration(seconds: 2)),
    );
  }
}

/// 动态页 [TrackedParcel] → 卡片视图模型（详情页与聊天卡共用同一套字段）。
ParcelCardView parcelViewFromTracked(TrackedParcel t) {
  return ParcelCardView(
    trackingNo: t.trackingNo,
    displayNo: t.displayNo,
    carrierName: t.carrierName,
    carrierShort: t.badgeShort.isEmpty ? _shortOfName(t.carrierName) : t.badgeShort,
    carrierColor: t.badgeColor,
    carrierLogo: t.carrierLogo,
    currentCity: t.currentCity,
    status: t.status,
    statusLabel: t.statusLabel,
    pickupCode: t.pickupCode,
    pickedUp: t.pickedUp,
    itemLabel: t.itemLabel,
    lockerName: t.lockerName,
    lockerAddress: t.lockerAddress,
    freeUntil: t.freeUntil,
    latestText: t.latestText,
    latestAt: t.latestAt,
    lat: t.latestLat,
    lng: t.latestLng,
    courierName: t.courierName,
    courierPhone: t.courierPhone,
    timeline: t.timeline
        .map((TrackedNode n) => ParcelTimelineItem(at: n.at, text: n.text, area: n.area, statusText: n.statusText))
        .toList(growable: false),
  );
}

String _shortOfName(String? name) {
  final String n = (name ?? "").trim();
  if (n.isEmpty) return "快递";
  return n.length <= 2 ? n : n.substring(0, 2);
}

Widget _card({required MobilePalette p, required Widget child}) {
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
                  if (i != items.length - 1) Container(width: 1, height: 24, color: p.divider),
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
                        items[i].text,
                        style: TextStyle(
                          color: i == 0 ? p.textPrimary : p.textSecondary,
                          fontSize: 12,
                          height: 1.4,
                        ),
                      ),
                      Row(
                        children: <Widget>[
                          if ((items[i].statusText ?? "").isNotEmpty) ...<Widget>[
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                              decoration: BoxDecoration(
                                color: i == 0 ? p.innerFieldBackground : p.innerFieldBackground,
                                borderRadius: BorderRadius.circular(4),
                              ),
                              child: Text(
                                items[i].statusText!,
                                style: TextStyle(
                                  color: i == 0 ? p.textPrimary : p.textMuted,
                                  fontSize: 10,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            const SizedBox(width: 6),
                          ],
                          Text(
                            _timeLabel(items[i].at),
                            style: TextStyle(color: p.textMuted, fontSize: 11),
                          ),
                        ],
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

  @override
  Widget build(BuildContext context) {
    const Color green = Color(0xFF1E9E5A);
    const Color blue = Color(0xFF1F6FE0);
    const Color orange = Color(0xFFE08600);
    const Color red = Color(0xFFD93025);
    Color fg = Colors.white;
    Color bg = blue;
    Color border = blue;
    if (pickedUp || status == "delivered") {
      fg = p.textMuted;
      bg = p.innerFieldBackground;
      border = p.divider;
    } else if (status == "awaiting_pickup") {
      fg = green;
      bg = Colors.transparent;
      border = green;
    } else if (status == "out_for_delivery") {
      bg = green;
      border = green;
    } else if (status == "exception") {
      fg = orange;
      bg = orange.withValues(alpha: 0.12);
      border = orange.withValues(alpha: 0.4);
    } else if (status == "returned") {
      fg = red;
      bg = red.withValues(alpha: 0.12);
      border = red.withValues(alpha: 0.4);
    }
    final String text = pickedUp ? "已取件" : (label.isNotEmpty ? label : _defaultLabel(status));
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: border),
      ),
      child: Text(text, style: TextStyle(color: fg, fontSize: 11, fontWeight: FontWeight.w600)),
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

String _initial(String? name) {
  final String n = (name ?? "").trim();
  if (n.isEmpty) return "递";
  return n.substring(0, 1);
}

String _maskPhone(String phone) {
  final String digits = phone.replaceAll(RegExp(r"\D"), "");
  if (digits.length == 11) {
    return "${digits.substring(0, 3)}****${digits.substring(7)}";
  }
  return phone;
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

String _dayLabel(String iso) {
  final DateTime? t = DateTime.tryParse(iso)?.toLocal();
  if (t == null) return iso;
  return "${t.month}月${t.day}日";
}
