import "package:flutter/material.dart";

import "../../core/utils/agent_result_parser.dart";
import "../../mobile_ui/mobile_theme.dart";

/// 快递追踪卡（`cardType = parcel_tracking`）—— 2026-12-13 建，2026-12-31 精简。
///
/// 一份数据源、三个出口：
///   1. 主对话：主动推送（done 帧 pushedCards）与工具结果（parcel.track/list）都落到这里；
///   2. 动态页「快递/物流」页：每个运单一张卡（同款精简版式）；
///   3. 历史回填：重开 App 后卡片从 WAL 的 pushedCards 还原，渲染路径与当轮完全一致。
///
/// 卡面只放**现在就要知道**的几件事（2026-12-31 用户定：卡要简洁，详细轨迹去详情页看）：
///   ① 抬头：承运商字标（品牌色圆角块 + 名称简写，纯客户端绘制）+ 名称 + 状态角标
///   ② 待取件：大号取件码 + 取件点（一行）+ 保管提醒
///      其他状态：最新一条动态（最多两行）+ 时间
///   ③ 待取件：「复制取件码」；其余：「联系快递员」「查看物流」
/// 整张卡可点 = 「查看物流」→ 打开快递详情页（`ParcelDetailPage`，经宿主 `local.viewParcel`）。
/// 运单号、完整时间轴、快递员卡一律在详情页，卡里不画；「导航去取件」已按用户要求去掉。
/// 「已取件」手动按钮已去掉（2026-12-31 用户定）：取件状态由数据源自动更新，不让用户手点。
///
/// 卡内动作全部是**本地动作**（`local.copy` / `local.viewParcel` / `local.call`），
/// 不产生消息、不依赖服务端。
/// 动作经 [onUserAction] 交回宿主（手机会话控制器拦截 local.*），
/// 本组件自己不直接发网络请求——预览/动态页可只读渲染。
class ParcelTrackingCard extends StatelessWidget {
  const ParcelTrackingCard({
    super.key,
    required this.data,
    this.onUserAction,
    this.compact = false,
  });

  final AgentResultData data;

  /// 卡内动作（payload 里带 `cardAction: local.*`）；为 null 时按钮只在可本地执行的动作上可用
  final void Function(AgentResultAction action, {required AgentResultData cardData})? onUserAction;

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
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (int i = 0; i < views.length; i += 1)
          Builder(builder: (BuildContext context) {
            final ParcelCardView v = views[i];
            return Padding(
              padding: EdgeInsets.only(top: i == 0 || !compact ? 0 : 8),
              child: _ParcelCardBody(
                p: p,
                view: v,
                provider: provider,
                hint: i == 0 && hintText.isNotEmpty ? hintText : null,
                onTapAction: (AgentResultAction action) =>
                    onUserAction?.call(action, cardData: data),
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
    this.carrierLogo,
    this.currentCity,
    this.status = "in_transit",
    this.statusLabel = "",
    this.pickupCode,
    this.pickedUp = false,
    this.itemLabel,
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

  /// 承运商品牌 logo（菜鸟接口 cpLogUrl；2026-12-31 用户定：卡片统一用自绘字标，
  /// 不再加载外部图片——菜鸟给京东的是一张卡通图不是字标，各家的图风格也不统一）
  final String? carrierLogo;

  /// 包裹当前所在城市（菜鸟 currentAddress，城市级，如「黔西南州」）
  final String? currentCity;
  final String status;
  final String statusLabel;
  final String? pickupCode;
  final bool pickedUp;
  /// 商品名（2026-12-31）：卡面「买的是什么」小组件；服务端自动识别，拿不到为 null 不显示
  final String? itemLabel;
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
      carrierLogo: _optStr(json["carrierLogo"] ?? (badge is Map ? badge["logo"] : null)),
      currentCity: _optStr(json["currentCity"]),
      status: (json["status"] ?? "in_transit").toString(),
      statusLabel: (json["statusLabel"] ?? "").toString(),
      pickupCode: _optStr(json["pickupCode"]),
      itemLabel: _optStr(json["itemLabel"]),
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
                statusText: _optStr(m["statusText"]),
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
  const ParcelTimelineItem({required this.at, required this.text, this.area, this.statusText});
  final String at;
  final String text;
  final String? area;

  /// 节点状态中文（菜鸟 statusDesc，如「已揽件」「派送中」）
  final String? statusText;
}

// ─────────────────────────── 渲染 ─────────────────────────── //

/// 承运商字标：品牌色圆角块 + 名称简写（纯客户端绘制，不加载任何外部图片）。
///
/// 2026-12-31 用户定：卡片/详情页统一用「字标」——例如京东物流就是红底白字「京东」。
/// 之前接菜鸟 cpLogUrl 的问题：京东给的是一张卡通快递员图（不是字标），各家图片
/// 尺寸/风格也不统一，还依赖外网加载，离线会掉成破图，所以全部弃用。
///
/// 字色按底色亮度自适应（2026-12-31 修）：之前固定白字，一旦底色回落成浅色
/// （动态页老服务端没带 badge → 客户端回落 textPrimary，暗色主题下是白色）
/// 就白底白字看不见。底色亮就换深字。
class ParcelCarrierAvatar extends StatelessWidget {
  const ParcelCarrierAvatar({
    super.key,
    required this.p,
    required this.short,
    required this.color,
    this.size = 28,
  });

  final MobilePalette p;
  final String short;
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    final String label = short.trim().isEmpty ? "快递" : short.trim();
    // 相对亮度 > 0.6 视为浅底，换深色字，保证任何底色下字都看得见
    final bool lightBg = color.computeLuminance() > 0.6;
    final Color fg = lightBg ? const Color(0xFF20242B) : Colors.white;
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      padding: EdgeInsets.symmetric(horizontal: size * 0.1),
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(size <= 28 ? 8 : 10),
      ),
      // 两字简写（京东/顺丰）在 28dp 里也完整显示，不被裁掉半个字
      child: FittedBox(
        fit: BoxFit.scaleDown,
        child: Text(
          label,
          maxLines: 1,
          style: TextStyle(
            color: fg,
            fontSize: size * 0.42,
            fontWeight: FontWeight.w700,
            height: 1.1,
            letterSpacing: 0.2,
          ),
        ),
      ),
    );
  }
}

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
    required this.provider,
    required this.hint,
    required this.onTapAction,
  });

  final MobilePalette p;
  final ParcelCardView view;
  final String provider;
  final String? hint;
  final void Function(AgentResultAction action) onTapAction;

  /// 整卡可点 → 详情页（与「查看物流」按钮同一个本地动作）。
  AgentResultAction _detailAction() => AgentResultAction(
        id: "view_logistics",
        label: "查看物流",
        variant: "secondary",
        payload: <String, dynamic>{
          "cardAction": "local.viewParcel",
          "trackingNo": view.trackingNo,
        },
      );

  /// 「当前在 XX」只在还在路上/派送时显示；待取件看取件点、已签收看签收文案，重复显示城市没意义。
  bool _showCity(ParcelCardView v) {
    final String city = (v.currentCity ?? "").trim();
    if (city.isEmpty || v.pickedUp) return false;
    return v.status == "in_transit" ||
        v.status == "out_for_delivery" ||
        v.status == "collected" ||
        v.status == "pending" ||
        v.status == "exception";
  }

  @override
  Widget build(BuildContext context) {
    final bool awaiting = view.status == "awaiting_pickup" &&
        !view.pickedUp &&
        (view.pickupCode ?? "").isNotEmpty;
    // 品牌色缺失时的兜底：用服务端「未识别承运商」的中性深灰，而不是 textPrimary
    // （暗色主题下 textPrimary 是白色 → 白块白字，图标等于隐形，2026-12-31 修）
    final Color carrierColor = view.carrierColor ?? const Color(0xFF5B6472);
    final String pickupPoint = <String>[
      if ((view.lockerName ?? '').isNotEmpty) view.lockerName!,
      if ((view.lockerAddress ?? '').isNotEmpty) view.lockerAddress!,
    ].join(' · ');

    final Widget card = _Shell(
      p: p,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // 承运商色块 + 名称 + 状态角标
          Row(
            children: <Widget>[
              ParcelCarrierAvatar(
                p: p,
                short: view.carrierShort,
                color: carrierColor,
                size: 28,
              ),
              const SizedBox(width: 8),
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
          // 「买的是什么」小组件（2026-12-31）：自动识别出商品名才显示，绝不编造
          if ((view.itemLabel ?? "").isNotEmpty) ...<Widget>[
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
              decoration: BoxDecoration(
                color: p.innerFieldBackground,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Row(
                children: <Widget>[
                  Icon(Icons.shopping_bag_outlined, size: 13, color: p.textMuted),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      view.itemLabel!,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: p.textSecondary, fontSize: 12),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 8),
          ],
          if (awaiting) ...<Widget>[
            Text("取件码", style: TextStyle(color: p.textMuted, fontSize: 11)),
            const SizedBox(height: 2),
            Text(
              view.pickupCode!,
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 28,
                fontWeight: FontWeight.w700,
                letterSpacing: 1.5,
                height: 1.15,
                fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
              ),
            ),
            if (pickupPoint.isNotEmpty) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                pickupPoint,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: p.textSecondary, fontSize: 12),
              ),
            ],
            if ((view.freeUntil ?? "").isNotEmpty || (hint ?? "").isNotEmpty) ...<Widget>[
              const SizedBox(height: 2),
              Text(
                (hint ?? "").isNotEmpty
                    ? hint!
                    : "免费保管到 ${_dayLabel(view.freeUntil!)}，记得早点去取",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: p.textMuted, fontSize: 11),
              ),
            ],
          ] else ...<Widget>[
            if (_showCity(view)) ...<Widget>[
              Row(
                children: <Widget>[
                  Icon(Icons.location_on_outlined, size: 12, color: p.textMuted),
                  const SizedBox(width: 2),
                  Text(
                    "当前在 ${view.currentCity}",
                    style: TextStyle(color: p.textMuted, fontSize: 11),
                  ),
                ],
              ),
              const SizedBox(height: 4),
            ],
            if ((view.latestText ?? "").isNotEmpty)
              Text(
                view.latestText!,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.45),
              ),
            if ((view.latestAt ?? "").isNotEmpty) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                _timeLabel(view.latestAt!),
                style: TextStyle(color: p.textMuted, fontSize: 11),
              ),
            ],
          ],
          const SizedBox(height: 12),
          _Actions(
            p: p,
            view: view,
            awaiting: awaiting,
            onTapAction: onTapAction,
          ),
        ],
      ),
    );

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => onTapAction(_detailAction()),
      child: card,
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

class _Actions extends StatelessWidget {
  const _Actions({
    required this.p,
    required this.view,
    required this.awaiting,
    required this.onTapAction,
  });

  final MobilePalette p;
  final ParcelCardView view;
  final bool awaiting;
  final void Function(AgentResultAction action) onTapAction;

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
    } else {
      if ((view.courierPhone ?? "").isNotEmpty) {
        actions.add(_action("call_courier", "联系快递员", "primary", <String, dynamic>{
          "cardAction": "local.call",
          "phone": view.courierPhone,
          "name": view.courierName ?? "快递员",
        }));
      }
      actions.add(_action("view_logistics", "查看物流", actions.isEmpty ? "primary" : "secondary", <String, dynamic>{
        "cardAction": "local.viewParcel",
        "trackingNo": view.trackingNo,
      }));
    }
    return Row(
      children: <Widget>[
        for (int i = 0; i < actions.length; i += 1)
          Expanded(
            child: Padding(
              padding: EdgeInsets.only(left: i == 0 ? 0 : 8),
              child: _button(actions[i]),
            ),
          ),
      ],
    );
  }

  Widget _button(AgentResultAction action) {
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
          "carrierLogo": null,
          "currentCity": null,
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
