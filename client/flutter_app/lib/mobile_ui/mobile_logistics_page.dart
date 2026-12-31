import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:http/http.dart" as http;

import "../core/services/phone_dial_invoker.dart";
import "../features/chat/parcel_tracking_card.dart";
import "mobile_logistics_data.dart";
import "mobile_theme.dart";
import "parcel_detail_page.dart";

/// 动态页「快递/物流」全页（2026-12-13 建，2026-12-31 按精简设计稿改）。
///
/// 自上而下：
///   ① 每个运单一张精简卡（与聊天里的快递卡同一版式：承运商 + 状态 + 取件码或最新动态），
///      点卡片进「快递详情」页看运单号、完整时间轴、快递员；
///   ② 没有单号的取件通知/台账线索排在最后（只读）。
///
/// 不画地图卡（轨迹接口只有文字没有经纬度，画不了真实点位）；不再复用邮件详情页。
/// 「已取件」手动按钮不给（2026-12-31 用户定）：取件状态由数据源自动更新，不靠用户点。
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

  /// 联系快递员：号码直接放进系统拨号盘（用户自己点拨打）。
  Future<void> _dial(String phone, String name) async {
    final bool ok = await PhoneDialInvoker.openDialPad(number: phone, contactName: name);
    if (ok) return;
    if (mounted) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text("这台设备没法拨号，号码是 $phone")));
    }
  }

  /// 点运单卡 / 「查看物流」→ 快递详情页。
  void _openDetail(TrackedParcel parcel) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => ParcelDetailPage(parcel: parcelViewFromTracked(parcel)),
        ),
      ),
    );
  }

  Future<void> _openAddParcel(MobilePalette p) async {
    final String? msg = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      backgroundColor: p.surface,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(16))),
      builder: (BuildContext ctx) => _AddParcelSheet(p: p, client: widget.client),
    );
    if (msg == null || !mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(msg)));
    unawaited(_refresh());
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final LogisticsData? data = _data;
    final bool hasAny = (data?.tracked.isNotEmpty ?? false) || (data?.notices.isNotEmpty ?? false);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        backgroundColor: p.background,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        title: const Text("快递/物流", style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600)),
        centerTitle: true,
        actions: <Widget>[
          TextButton.icon(
            onPressed: () => _openAddParcel(p),
            icon: const Icon(Icons.add, size: 18),
            label: const Text("添加单号", style: TextStyle(fontSize: 13)),
            style: TextButton.styleFrom(foregroundColor: p.textPrimary),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 32),
          children: <Widget>[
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
            if (data != null && !_loading) ...<Widget>[
              for (int i = 0; i < data.tracked.length; i += 1)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: _TrackedParcelCard(
                    p: p,
                    parcel: data.tracked[i],
                    onCall: (data.tracked[i].courierPhone ?? "").isEmpty
                        ? null
                        : () => _dial(data.tracked[i].courierPhone!, data.tracked[i].courierName ?? "快递员"),
                    onOpen: () => _openDetail(data.tracked[i]),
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

class _AddParcelSheet extends StatefulWidget {
  const _AddParcelSheet({required this.p, this.client});
  final MobilePalette p;
  final http.Client? client;

  @override
  State<_AddParcelSheet> createState() => _AddParcelSheetState();
}

class _AddParcelSheetState extends State<_AddParcelSheet> {
  final TextEditingController _noController = TextEditingController();
  /// 手机后四位只在服务端返回 need_phone（顺丰/中通）时按需出现，平时不占版面
  final TextEditingController _tailController = TextEditingController();
  bool _busy = false;
  String? _error;
  bool _needPhoneTail = false;

  @override
  void dispose() {
    _noController.dispose();
    _tailController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    final String no = _noController.text.trim();
    if (no.isEmpty) {
      setState(() => _error = "请输入快递单号");
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final ParcelTrackResult result = await trackParcel(
        trackingNo: no,
        // 只做手动输入（2026-12-31 用户定）：快递公司不填、交给服务端自动识别；
        // 手机后四位只在被要求时才带上；商品名不做手填，只走服务端自动识别
        phoneTail: _needPhoneTail ? _tailController.text.trim() : null,
        client: widget.client,
      );
      if (!mounted) return;
      if (result.ok) {
        Navigator.of(context).pop("已添加，开始帮你盯着这个快递");
        return;
      }
      if (result.error == "no_track") {
        // 单号已登记（暂无轨迹，可能还没揽收），后台会继续盯着
        Navigator.of(context).pop(result.displayMessage);
        return;
      }
      setState(() {
        _busy = false;
        _needPhoneTail = result.needsPhoneTail;
        _error = result.displayMessage;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = "添加失败：$e";
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = widget.p;
    final TextStyle inputStyle = TextStyle(color: p.textPrimary, fontSize: 14);
    InputDecoration deco(String hint) => InputDecoration(
          hintText: hint,
          hintStyle: TextStyle(color: p.textMuted, fontSize: 13),
          isDense: true,
          filled: true,
          fillColor: p.innerFieldBackground,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(10),
            borderSide: BorderSide(color: p.divider),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(10),
            borderSide: BorderSide(color: p.divider),
          ),
        );
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.of(context).viewInsets.bottom),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text("添加快递单号", style: TextStyle(color: p.textPrimary, fontSize: 16, fontWeight: FontWeight.w600)),
              const SizedBox(height: 12),
              TextField(
                controller: _noController,
                autofocus: true,
                style: inputStyle,
                textCapitalization: TextCapitalization.characters,
                decoration: deco("快递单号，如 SF1234567890"),
                onSubmitted: (_) => _submit(),
              ),
              const SizedBox(height: 10),
              if (_needPhoneTail) ...<Widget>[
                const SizedBox(height: 10),
                TextField(
                  controller: _tailController,
                  autofocus: true,
                  style: inputStyle,
                  keyboardType: TextInputType.number,
                  maxLength: 4,
                  decoration: deco("手机号后四位（顺丰/中通需要）").copyWith(counterText: ""),
                  onSubmitted: (_) => _submit(),
                ),
              ],
              if (_error != null) ...<Widget>[
                const SizedBox(height: 10),
                Text(_error!, style: TextStyle(color: const Color(0xFFD93025), fontSize: 12)),
              ],
              if (_needPhoneTail) ...<Widget>[
                const SizedBox(height: 6),
                Text(
                  "填上收/寄件人手机号后四位再点一次即可",
                  style: TextStyle(color: p.textMuted, fontSize: 11),
                ),
              ],
              const SizedBox(height: 14),
              SizedBox(
                width: double.infinity,
                height: 44,
                child: FilledButton(
                  onPressed: _busy ? null : _submit,
                  style: FilledButton.styleFrom(
                    backgroundColor: p.textPrimary,
                    foregroundColor: p.background,
                    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
                  ),
                  child: _busy
                      ? SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2, color: p.background),
                        )
                      : const Text("查询并追踪", style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
                ),
              ),
            ],
          ),
        ),
      ),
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
            "点右上角「添加单号」录入，或在对话里贴一个快递单号，例如「帮我盯着 SF1234567890」",
            textAlign: TextAlign.center,
            style: TextStyle(color: p.textMuted, fontSize: 12, height: 1.4),
          ),
        ],
      ),
    );
  }
}

// ───────────────────────── 运单卡 ───────────────────────── //

/// 精简运单卡（2026-12-31）：与聊天里的快递卡同一版式——承运商 + 状态角标 +
/// 待取件给取件码/取件点，其余给最新动态；点卡片或「查看物流」进快递详情页。
class _TrackedParcelCard extends StatelessWidget {
  const _TrackedParcelCard({
    required this.p,
    required this.parcel,
    required this.onOpen,
    this.onCall,
  });

  final MobilePalette p;
  final TrackedParcel parcel;
  final VoidCallback onOpen;
  final VoidCallback? onCall;

  Future<void> _copyCode(BuildContext context) async {
    final String code = parcel.pickupCode ?? "";
    if (code.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: code));
    if (!context.mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      const SnackBar(content: Text("取件码已复制"), duration: Duration(seconds: 2)),
    );
  }

  @override
  Widget build(BuildContext context) {
    // 品牌色缺失时的兜底：用服务端「未识别承运商」的中性深灰，而不是 textPrimary
    // （暗色主题下 textPrimary 是白色 → 白块白字，图标等于隐形，2026-12-31 修）
    final Color carrier = parcel.badgeColor ?? const Color(0xFF5B6472);
    final bool awaiting = parcel.status == "awaiting_pickup" && !parcel.pickedUp && (parcel.pickupCode ?? "").isNotEmpty;
    final String pickupPoint = <String>[
      if ((parcel.lockerName ?? "").isNotEmpty) parcel.lockerName!,
      if ((parcel.lockerAddress ?? "").isNotEmpty) parcel.lockerAddress!,
    ].join(" · ");
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onOpen,
      child: Container(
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
                ParcelCarrierAvatar(
                  p: p,
                  short: parcel.badgeShort.isEmpty ? (parcel.carrierName ?? "快递").substring(0, 1) : parcel.badgeShort,
                  color: carrier,
                  size: 28,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    parcel.carrierName ?? "快递",
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: p.textPrimary, fontSize: 14, fontWeight: FontWeight.w600),
                  ),
                ),
                _StatusChip(p: p, parcel: parcel),
              ],
            ),
            const SizedBox(height: 10),
            // 「买的是什么」小组件（2026-12-31）：服务端自动识别出商品名才显示，绝不编造
            if ((parcel.itemLabel ?? "").isNotEmpty) ...<Widget>[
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
                        parcel.itemLabel!,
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
                parcel.pickupCode!,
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
              if ((parcel.freeUntil ?? "").isNotEmpty) ...<Widget>[
                const SizedBox(height: 2),
                Text(
                  "免费保管到 ${_dayLabel(parcel.freeUntil!)}",
                  style: TextStyle(color: p.textMuted, fontSize: 11),
                ),
              ],
            ] else ...<Widget>[
              if (_showCity(parcel)) ...<Widget>[
                Row(
                  children: <Widget>[
                    Icon(Icons.location_on_outlined, size: 12, color: p.textMuted),
                    const SizedBox(width: 2),
                    Text("当前在 ${parcel.currentCity}", style: TextStyle(color: p.textMuted, fontSize: 11)),
                  ],
                ),
                const SizedBox(height: 4),
              ],
              if ((parcel.latestText ?? "").isNotEmpty)
                Text(
                  parcel.latestText!,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.45),
                ),
              if ((parcel.latestAt ?? "").isNotEmpty) ...<Widget>[
                const SizedBox(height: 4),
                Text(_timeLabel(parcel.latestAt!), style: TextStyle(color: p.textMuted, fontSize: 11)),
              ],
            ],
            const SizedBox(height: 12),
            Row(
              children: <Widget>[
                if (awaiting)
                  Expanded(
                    child: _button(
                      label: "复制取件码",
                      primary: true,
                      onTap: () => _copyCode(context),
                    ),
                  )
                else ...<Widget>[
                  if (onCall != null)
                    Expanded(
                      child: _button(label: "联系快递员", primary: true, onTap: onCall!),
                    ),
                  if (onCall != null) const SizedBox(width: 8),
                  Expanded(
                    child: _button(label: "查看物流", primary: onCall == null, onTap: onOpen),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// 与聊天卡同规则：只在还在路上/派送/异常时显示「当前在 XX」。
  bool _showCity(TrackedParcel v) {
    final String city = (v.currentCity ?? "").trim();
    if (city.isEmpty || v.pickedUp) return false;
    return v.status == "in_transit" ||
        v.status == "out_for_delivery" ||
        v.status == "collected" ||
        v.status == "pending" ||
        v.status == "exception";
  }

  Widget _button({required String label, required bool primary, required VoidCallback onTap}) {
    final Widget child = Text(label, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600));
    if (primary) {
      return SizedBox(
        height: 38,
        child: FilledButton(
          onPressed: onTap,
          style: FilledButton.styleFrom(
            backgroundColor: p.textPrimary,
            foregroundColor: p.background,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
            padding: EdgeInsets.zero,
          ),
          child: child,
        ),
      );
    }
    return SizedBox(
      height: 38,
      child: OutlinedButton(
        onPressed: onTap,
        style: OutlinedButton.styleFrom(
          foregroundColor: p.textPrimary,
          side: BorderSide(color: p.divider),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(11)),
          padding: EdgeInsets.zero,
        ),
        child: child,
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

String _dayLabel(String iso) {
  final DateTime? t = DateTime.tryParse(iso)?.toLocal();
  if (t == null) return iso;
  return "${t.month}月${t.day}日";
}
