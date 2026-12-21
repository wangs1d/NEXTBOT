import "dart:async";
import "dart:math" as math;

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "ride_car_art.dart";
import "ride_map_3d_view.dart" show RideMap3dController;
import "shopping/shopping_shared.dart";

/// 统一叫车卡（2026-12-20 定稿版式）：
///
/// 1. [RideQuoteSurfaceCard] —— 对话里发出的「表面小卡」：
///    顶部高德 3D 路线 + 玻璃路线条；底部「选车型」是滚轮式选车区，上下滑换车，
///    中间选中车型完整展示、上下相邻车型半隐；底部主按钮「确认呼叫」。
///    点地图/路线条进入内层卡片。
/// 2. [RideQuoteDetailPage] —— 内层卡片：地图铺底，底部面板可上下拖动，
///    下拉露出完整地图、上拉展开全部车型；主按钮常驻底部。
class RideQuoteOptionView {
  const RideQuoteOptionView({
    required this.raw,
    required this.optionId,
    required this.name,
    required this.sub,
    required this.price,
    required this.style,
    required this.simulated,
  });

  final Map<String, dynamic> raw;
  final String optionId;
  final String name;
  final String sub;
  final String price;
  final RideCarStyle style;
  final bool simulated;

  factory RideQuoteOptionView.fromRaw(Map<String, dynamic> raw) {
    final String optionId = shopStr(raw["optionId"]);
    final String name =
        shopStr(raw["name"]).isEmpty ? "车型" : shopStr(raw["name"]);
    final String price =
        shopStr(raw["price"]).isEmpty ? "—" : shopStr(raw["price"]);
    final num? eta = shopNum(raw["etaMinutes"]);
    String sub = shopStr(raw["description"]).trim();
    if (sub.isEmpty && eta != null && eta > 0) {
      sub = "约 ${eta.toInt()} 分钟接驾";
    }
    if (sub.isEmpty) sub = "接驾时间以平台实时为准";
    return RideQuoteOptionView(
      raw: raw,
      optionId: optionId,
      name: name,
      sub: sub,
      price: price,
      style: rideCarStyleFor(name),
      simulated: shopBool(raw["simulated"]),
    );
  }
}

/// 卡片上所有动态文案（全部由载荷/当前时间派生，不写死）。
class RideQuoteCopy {
  const RideQuoteCopy({
    required this.eventLine,
    required this.proactive,
    required this.pickupLine,
    required this.dropoffLine,
    required this.routeLine,
    required this.sourceLabel,
    this.scheduleAt,
  });

  final String eventLine;
  final bool proactive;
  final String pickupLine;
  final String dropoffLine;
  final String routeLine;
  final String sourceLabel;
  final DateTime? scheduleAt;

  /// 倒计时文案：按当前时刻实时算；没有预约时间就是实时报价。
  String countdownAt(DateTime now) {
    final DateTime? at = scheduleAt;
    if (at == null) return "实时报价";
    final Duration left = at.difference(now);
    if (left.inSeconds <= 0) return "已到用车时间";
    if (left.inMinutes < 1) return "即将出发";
    if (left.inMinutes < 60) return "还有 ${left.inMinutes} 分钟";
    final int h = left.inHours;
    final int m = left.inMinutes % 60;
    return m == 0 ? "还有 $h 小时" : "还有 $h 小时 $m 分";
  }

  String get countdown => countdownAt(DateTime.now());
}

/// 叫车卡配色：黑白基调（由 ColorScheme 派生），深色卡面/浅色卡面自适应。
class _Tone {
  _Tone(this.cs, this.dark);

  final ColorScheme cs;
  final bool dark;

  Color get pageBg => dark ? const Color(0xFF0A0A0C) : const Color(0xFFF0F1F4);
  Color get card => cs.surface;
  Color get fg => cs.onSurface;
  Color get sub => cs.onSurfaceVariant;
  Color get muted => cs.onSurfaceVariant.withValues(alpha: 0.74);
  Color get cardBorder =>
      dark ? Colors.white.withValues(alpha: 0.09) : cs.outline;
  Color get hairline =>
      dark ? Colors.white.withValues(alpha: 0.075) : const Color(0x12000000);
  Color get rowIdleBorder =>
      dark ? Colors.white.withValues(alpha: 0.08) : cs.outline;
  Color get rowPickedBg =>
      dark ? Colors.white.withValues(alpha: 0.055) : const Color(0xFFF6F6F8);
  Color get rowPickedBorder =>
      cs.onSurface.withValues(alpha: dark ? 0.55 : 0.92);
  Color get ctaBg => cs.onSurface;
  Color get ctaFg => cs.surface;
  Color get glassBg => dark ? const Color(0xE017171B) : const Color(0xF2FFFFFF);
  Color get glassBorder =>
      dark ? Colors.white.withValues(alpha: 0.11) : const Color(0x14000000);
  Color get chipBg => dark ? const Color(0x99101114) : const Color(0xE6FFFFFF);
  Color get chipBorder =>
      dark ? Colors.white.withValues(alpha: 0.16) : const Color(0x1A000000);
  Color get chipFg => dark ? Colors.white : const Color(0xFF111113);
  Color get proactiveIcon =>
      dark ? const Color(0xFFFFD45C) : const Color(0xFF111113);
}

TextStyle _ts(
  double size,
  FontWeight w,
  Color color, {
  double? height,
  double? letterSpacing,
}) =>
    TextStyle(
      fontSize: size,
      fontWeight: w,
      color: color,
      height: height,
      letterSpacing: letterSpacing,
    );

Widget _pill(_Tone t, {required Widget child, bool circle = false}) {
  return Container(
    width: circle ? 32 : null,
    height: circle ? 32 : null,
    alignment: circle ? Alignment.center : null,
    padding: circle
        ? EdgeInsets.zero
        : const EdgeInsets.symmetric(horizontal: 8, vertical: 5.5),
    decoration: BoxDecoration(
      color: t.chipBg,
      shape: circle ? BoxShape.circle : BoxShape.rectangle,
      borderRadius: circle ? null : BorderRadius.circular(999),
      border: Border.all(color: t.chipBorder),
    ),
    child: child,
  );
}

Widget _eventPill(_Tone t, RideQuoteCopy copy, {double font = 10.2}) {
  return _pill(
    t,
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Icon(
          copy.proactive
              ? Icons.notifications_active_rounded
              : Icons.local_taxi_rounded,
          size: font + 1.3,
          color: copy.proactive ? t.proactiveIcon : t.chipFg,
        ),
        const SizedBox(width: 4),
        Flexible(
          child: Text(
            copy.eventLine,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: _ts(font, FontWeight.w600, t.chipFg, height: 1.2),
          ),
        ),
      ],
    ),
  );
}

// ═══════════════════════ 表面小卡（对话入口） ═══════════════════════

class RideQuoteSurfaceCard extends StatefulWidget {
  const RideQuoteSurfaceCard({
    super.key,
    required this.cs,
    required this.copy,
    required this.options,
    required this.selectedIndex,
    required this.onSelected,
    required this.onConfirm,
    required this.onOpenDetail,
    required this.map,
    this.confirming = false,
  });

  final ColorScheme cs;
  final RideQuoteCopy copy;
  final List<RideQuoteOptionView> options;
  final int selectedIndex;
  final ValueChanged<int> onSelected;
  final ValueChanged<int> onConfirm;
  final VoidCallback onOpenDetail;

  /// 由父级传入的地图（与选点阶段共用同一只 WebView / MapController）。
  final Widget map;
  final bool confirming;

  @override
  State<RideQuoteSurfaceCard> createState() => _RideQuoteSurfaceCardState();
}

class _RideQuoteSurfaceCardState extends State<RideQuoteSurfaceCard> {
  late int _selected;
  FixedExtentScrollController? _wheel;
  Timer? _tick;

  int _clamp(int i) {
    final int n = widget.options.length;
    if (n <= 0) return 0;
    return i.clamp(0, n - 1);
  }

  @override
  void initState() {
    super.initState();
    _selected = _clamp(widget.selectedIndex);
    _wheel = FixedExtentScrollController(initialItem: _selected);
    _syncTick();
  }

  void _syncTick() {
    _tick?.cancel();
    if (widget.copy.scheduleAt != null) {
      // 倒计时每 20s 刷一次即可，不需要每秒重建整张卡。
      _tick = Timer.periodic(const Duration(seconds: 20), (_) {
        if (mounted) setState(() {});
      });
    }
  }

  @override
  void didUpdateWidget(covariant RideQuoteSurfaceCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.copy.scheduleAt != widget.copy.scheduleAt) _syncTick();
    final int want = _clamp(widget.selectedIndex);
    if (want != _selected) {
      _selected = want;
      final FixedExtentScrollController? c = _wheel;
      if (c != null && c.hasClients) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || !c.hasClients || c.selectedItem == want) return;
          c.animateToItem(
            want,
            duration: const Duration(milliseconds: 180),
            curve: Curves.easeOutCubic,
          );
        });
      }
    } else {
      _selected = want;
    }
  }

  @override
  void dispose() {
    _tick?.cancel();
    _wheel?.dispose();
    super.dispose();
  }

  void _onWheelChanged(int index) {
    if (index == _selected || widget.confirming) return;
    setState(() => _selected = index);
    HapticFeedback.selectionClick();
    widget.onSelected(index);
  }

  void _confirm() {
    if (widget.confirming || widget.options.isEmpty) return;
    HapticFeedback.lightImpact();
    widget.onConfirm(_selected);
  }

  @override
  Widget build(BuildContext context) {
    final _Tone t =
        _Tone(widget.cs, Theme.of(context).brightness == Brightness.dark);
    final List<RideQuoteOptionView> options = widget.options;
    final bool hasOptions = options.isNotEmpty;
    final int idx = _clamp(_selected);
    final RideQuoteOptionView? picked = hasOptions ? options[idx] : null;
    final RideQuoteCopy copy = widget.copy;

    return Container(
      decoration: BoxDecoration(
        color: t.card,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: t.cardBorder),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Colors.black.withValues(alpha: t.dark ? 0.5 : 0.12),
            blurRadius: 22,
            offset: const Offset(0, 10),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          // ── 地图（点开进入内层大图）──
          GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: widget.onOpenDetail,
            child: SizedBox(
              height: 146,
              child: Stack(
                fit: StackFit.expand,
                children: <Widget>[
                  IgnorePointer(child: widget.map),
                  Positioned(
                    left: 0,
                    right: 0,
                    top: 0,
                    height: 52,
                    child: IgnorePointer(
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          gradient: LinearGradient(
                            begin: Alignment.topCenter,
                            end: Alignment.bottomCenter,
                            colors: <Color>[
                              Colors.black
                                  .withValues(alpha: t.dark ? 0.32 : 0.12),
                              Colors.transparent,
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                  Positioned(
                    left: 10,
                    top: 10,
                    right: 108,
                    child: Align(
                      alignment: Alignment.topLeft,
                      child: _eventPill(t, copy),
                    ),
                  ),
                  Positioned(
                    right: 10,
                    top: 10,
                    child: _pill(
                      t,
                      child: Text(
                        copy.countdown,
                        style: _ts(9.8, FontWeight.w600, t.chipFg, height: 1.2),
                      ),
                    ),
                  ),
                  // 底部玻璃路线条
                  Positioned(
                    left: 8,
                    right: 8,
                    bottom: 8,
                    child: Container(
                      padding: const EdgeInsets.fromLTRB(9, 7, 7, 7),
                      decoration: BoxDecoration(
                        color: t.glassBg,
                        borderRadius: BorderRadius.circular(13),
                        border: Border.all(color: t.glassBorder),
                        boxShadow: <BoxShadow>[
                          BoxShadow(
                            color: Colors.black
                                .withValues(alpha: t.dark ? 0.32 : 0.10),
                            blurRadius: 10,
                            offset: const Offset(0, 4),
                          ),
                        ],
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Row(
                                  children: <Widget>[
                                    Container(
                                      width: 7.5,
                                      height: 7.5,
                                      decoration: BoxDecoration(
                                        shape: BoxShape.circle,
                                        border:
                                            Border.all(color: t.fg, width: 1.8),
                                      ),
                                    ),
                                    const SizedBox(width: 5),
                                    Flexible(
                                      child: Text(
                                        copy.pickupLine,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: _ts(10.2, FontWeight.w600, t.fg,
                                            height: 1.2),
                                      ),
                                    ),
                                    Padding(
                                      padding: const EdgeInsets.symmetric(
                                          horizontal: 3),
                                      child: Icon(Icons.arrow_forward_rounded,
                                          size: 10, color: t.muted),
                                    ),
                                    Icon(Icons.location_on_rounded,
                                        size: 11, color: t.fg),
                                    const SizedBox(width: 2),
                                    Flexible(
                                      child: Text(
                                        copy.dropoffLine,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: _ts(10.2, FontWeight.w700, t.fg,
                                            height: 1.2),
                                      ),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 4),
                                Row(
                                  children: <Widget>[
                                    Icon(Icons.route_outlined,
                                        size: 10.5, color: t.sub),
                                    const SizedBox(width: 4),
                                    Expanded(
                                      child: Text(
                                        copy.routeLine,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: _ts(9.6, FontWeight.w600, t.sub,
                                            height: 1.2),
                                      ),
                                    ),
                                  ],
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 6),
                          Container(
                            width: 24,
                            height: 24,
                            alignment: Alignment.center,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              border: Border.all(color: t.rowIdleBorder),
                            ),
                            child: Icon(Icons.unfold_more_rounded,
                                size: 13, color: t.sub),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
          // ── 选车型（上下滑动） ──
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Text("选车型", style: _ts(13.5, FontWeight.w700, t.fg)),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        copy.sourceLabel,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: _ts(9.8, FontWeight.w500, t.muted),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Icon(Icons.unfold_more_rounded, size: 13, color: t.sub),
                    const SizedBox(width: 2),
                    Text("上下滑动换车", style: _ts(9.8, FontWeight.w600, t.sub)),
                  ],
                ),
                const SizedBox(height: 6),
                SizedBox(
                  height: 124,
                  child: hasOptions
                      ? ListWheelScrollView(
                          controller: _wheel,
                          itemExtent: 64,
                          diameterRatio: 1.35,
                          perspective: 0.004,
                          overAndUnderCenterOpacity: 0.38,
                          squeeze: 1.0,
                          clipBehavior: Clip.hardEdge,
                          physics: widget.confirming
                              ? const NeverScrollableScrollPhysics()
                              : const FixedExtentScrollPhysics(
                                  parent: BouncingScrollPhysics(),
                                ),
                          onSelectedItemChanged: _onWheelChanged,
                          children: <Widget>[
                            for (int i = 0; i < options.length; i++)
                              _pickedRow(
                                t,
                                options[i],
                                picked: i == idx,
                                dark: t.dark,
                              ),
                          ],
                        )
                      : Center(
                          child: Text(
                            "这次没拿到可用车型，换个说法再报一次",
                            style: _ts(12, FontWeight.w500, t.sub),
                          ),
                        ),
                ),
                const SizedBox(height: 8),
                Material(
                  color: t.ctaBg,
                  borderRadius: BorderRadius.circular(21),
                  clipBehavior: Clip.antiAlias,
                  child: InkWell(
                    onTap: widget.confirming || !hasOptions ? null : _confirm,
                    splashColor: t.ctaFg.withValues(alpha: 0.12),
                    highlightColor: t.ctaFg.withValues(alpha: 0.06),
                    child: SizedBox(
                      height: 42,
                      child: Center(
                        child: Text(
                          widget.confirming
                              ? "正在为你叫车…"
                              : picked == null
                                  ? "确认呼叫"
                                  : "确认呼叫 · ${picked.name} ${picked.price}",
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: _ts(13.5, FontWeight.w700, t.ctaFg,
                              letterSpacing: 0.1),
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 5),
                Text(
                  "确认后才会发单 · 价格以滴滴实时为准",
                  textAlign: TextAlign.center,
                  style: _ts(9.0, FontWeight.w500, t.muted, height: 1.15),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _pickedRow(
    _Tone t,
    RideQuoteOptionView o, {
    required bool picked,
    required bool dark,
  }) {
    return Container(
      padding: const EdgeInsets.fromLTRB(9, 6, 9, 6),
      decoration: BoxDecoration(
        color: picked ? t.rowPickedBg : Colors.transparent,
        borderRadius: BorderRadius.circular(15),
        border: Border.all(
          color: picked ? t.rowPickedBorder : Colors.transparent,
          width: 1.25,
        ),
      ),
      child: Row(
        children: <Widget>[
          SizedBox(
            width: 70,
            child: Center(
              child: RideCarArt(
                style: o.style,
                color: t.fg,
                width: 68,
                active: picked,
                colorway: rideCarColorwayFor(o.style, dark: dark),
              ),
            ),
          ),
          const SizedBox(width: 7),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  o.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(
                    picked ? 13.2 : 12.2,
                    picked ? FontWeight.w700 : FontWeight.w600,
                    t.fg,
                    height: 1.2,
                  ),
                ),
                if (picked) ...<Widget>[
                  const SizedBox(height: 3),
                  Text(
                    o.sub,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: _ts(9.8, FontWeight.w500, t.sub, height: 1.2),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: 4),
          Text(
            o.price,
            style: _ts(
              picked ? 15.5 : 13.2,
              FontWeight.w700,
              t.fg,
              letterSpacing: -0.3,
            ),
          ),
          if (picked) ...<Widget>[
            const SizedBox(width: 6),
            Container(
              width: 17,
              height: 17,
              decoration: BoxDecoration(shape: BoxShape.circle, color: t.ctaBg),
              child: Icon(Icons.check_rounded, size: 12, color: t.ctaFg),
            ),
          ] else
            const SizedBox(width: 8),
        ],
      ),
    );
  }
}

// ═══════════════════════ 内层卡片（可拖动分栏） ═══════════════════════

class RideQuoteDetailPage extends StatefulWidget {
  const RideQuoteDetailPage({
    super.key,
    required this.cs,
    required this.copy,
    required this.options,
    required this.initialSelected,
    required this.onSelected,
    required this.onConfirm,
    required this.map3dBuilder,
    required this.map2dBuilder,
    required this.onFit2d,
    this.initialUse3d = true,
  });

  final ColorScheme cs;
  final RideQuoteCopy copy;
  final List<RideQuoteOptionView> options;
  final int initialSelected;
  final ValueChanged<int> onSelected;

  /// 返回 true 表示已成功发单（父级决定是否收起页面）。
  final bool Function(int index) onConfirm;

  /// 内层自己的地图：3D 用独立 controller 接管预加载 WebView；失败自动切 2D。
  final Widget Function(
    RideMap3dController controller,
    List<double> avoid,
    VoidCallback onFailed,
  ) map3dBuilder;
  final Widget Function() map2dBuilder;
  final void Function(double bottomInset) onFit2d;
  final bool initialUse3d;

  @override
  State<RideQuoteDetailPage> createState() => _RideQuoteDetailPageState();
}

class _RideQuoteDetailPageState extends State<RideQuoteDetailPage> {
  static const double _initialSize = 0.50;
  static const double _maxSize = 0.90;

  final DraggableScrollableController _sheet = DraggableScrollableController();
  final RideMap3dController _map3d = RideMap3dController();
  late int _selected;
  late bool _use3d;
  late bool _expanded;
  bool _sent = false;
  Timer? _fitDebounce;
  double _lastInset = -1;
  double _screenH = 844;

  int _clamp(int i) {
    final int n = widget.options.length;
    if (n <= 0) return 0;
    return i.clamp(0, n - 1);
  }

  @override
  void initState() {
    super.initState();
    _selected = _clamp(widget.initialSelected);
    _use3d = widget.initialUse3d;
    _expanded = false;
    _sheet.addListener(_onSheetMoved);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _applyInset(_insetFor(_initialSize), force: true);
    });
  }

  @override
  void dispose() {
    _fitDebounce?.cancel();
    _sheet.removeListener(_onSheetMoved);
    _sheet.dispose();
    super.dispose();
  }

  double _insetFor(double size) {
    final double bottomSafe = 14;
    return math.max(96, _screenH * (1 - size) + bottomSafe);
  }

  void _onSheetMoved() {
    if (!_sheet.isAttached) return;
    final double size = _sheet.size;
    final bool expanded = size > 0.68;
    if (expanded != _expanded) {
      setState(() => _expanded = expanded);
    }
    final double inset = _insetFor(size);
    // 拖得细碎时不每次都重建地图视野，80ms 合并一次。
    _fitDebounce?.cancel();
    _fitDebounce = Timer(const Duration(milliseconds: 80), () {
      if (!mounted) return;
      _applyInset(inset);
    });
  }

  void _applyInset(double inset, {bool force = false}) {
    if (!force && (inset - _lastInset).abs() < 6) return;
    _lastInset = inset;
    // 3D：只让页面重算取景（不重画路线）；2D：父级按面板高度重设 padding。
    _map3d.refitRoute(
        <double>[84 + MediaQuery.paddingOf(context).top, inset, 30, 30]);
    widget.onFit2d(inset);
  }

  /// 顶部把手 / 路线信息 / 标题区也能拖动面板（不需要精确按在列表上）。
  void _onSheetDragUpdate(DragUpdateDetails d) {
    if (!_sheet.isAttached) return;
    final double dy = d.primaryDelta ?? 0;
    final double next =
        (_sheet.size - dy / math.max(1, _screenH)).clamp(0.46, _maxSize);
    _sheet.jumpTo(next);
  }

  void _onSheetDragEnd(DragEndDetails d) {
    if (!_sheet.isAttached) return;
    final double velocity = d.primaryVelocity ?? 0;
    final bool expand =
        velocity < -240 || (velocity.abs() <= 240 && _sheet.size >= 0.68);
    _sheet.animateTo(
      expand ? _maxSize : _initialSize,
      duration: const Duration(milliseconds: 220),
      curve: Curves.easeOutCubic,
    );
  }

  void _select(int i) {
    if (i == _selected || _sent) return;
    HapticFeedback.selectionClick();
    setState(() => _selected = i);
    widget.onSelected(i);
  }

  void _confirm() {
    if (_sent || widget.options.isEmpty) return;
    HapticFeedback.lightImpact();
    final bool ok = widget.onConfirm(_selected);
    if (ok && mounted) {
      setState(() => _sent = true);
      Navigator.of(context).maybePop();
    }
  }

  @override
  Widget build(BuildContext context) {
    final _Tone t =
        _Tone(widget.cs, Theme.of(context).brightness == Brightness.dark);
    _screenH = MediaQuery.sizeOf(context).height;
    final EdgeInsets safe = MediaQuery.paddingOf(context);
    final RideQuoteOptionView? picked =
        widget.options.isEmpty ? null : widget.options[_clamp(_selected)];

    return Scaffold(
      backgroundColor: t.pageBg,
      body: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          Positioned.fill(
            child: _use3d
                ? widget.map3dBuilder(
                    _map3d,
                    <double>[84 + safe.top, _insetFor(_initialSize), 30, 30],
                    () {
                      if (!mounted) return;
                      setState(() => _use3d = false);
                      // 回退到 2D 后立刻按当前面板高度重算一次视野。
                      WidgetsBinding.instance.addPostFrameCallback((_) {
                        if (!mounted) return;
                        _applyInset(
                          _lastInset > 0 ? _lastInset : _insetFor(_initialSize),
                          force: true,
                        );
                      });
                    },
                  )
                : widget.map2dBuilder(),
          ),
          Positioned(
            left: 0,
            right: 0,
            top: 0,
            height: 86 + safe.top,
            child: IgnorePointer(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[
                      Colors.black.withValues(alpha: t.dark ? 0.38 : 0.16),
                      Colors.transparent,
                    ],
                  ),
                ),
              ),
            ),
          ),
          // 顶部胶囊行：关闭 / 场景 / 倒计时
          Positioned(
            left: 12,
            right: 12,
            top: safe.top + 12,
            child: Row(
              children: <Widget>[
                GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: () => Navigator.of(context).maybePop(),
                  child: _pill(
                    t,
                    circle: true,
                    child: Icon(
                      Icons.keyboard_arrow_down_rounded,
                      size: 20,
                      color: t.chipFg,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Flexible(child: _eventPill(t, widget.copy, font: 11.2)),
                const SizedBox(width: 8),
                _pill(
                  t,
                  child: Text(
                    widget.copy.countdown,
                    style: _ts(10.5, FontWeight.w600, t.chipFg, height: 1.2),
                  ),
                ),
              ],
            ),
          ),
          // 可拖动面板
          Positioned.fill(
            child: DraggableScrollableSheet(
              controller: _sheet,
              initialChildSize: _initialSize,
              minChildSize: 0.46,
              maxChildSize: _maxSize,
              snap: true,
              snapSizes: const <double>[_initialSize, _maxSize],
              builder:
                  (BuildContext context, ScrollController scrollController) {
                return Container(
                  decoration: BoxDecoration(
                    color: t.card,
                    borderRadius:
                        const BorderRadius.vertical(top: Radius.circular(28)),
                    border: Border.all(color: t.cardBorder),
                    boxShadow: <BoxShadow>[
                      BoxShadow(
                        color: Colors.black
                            .withValues(alpha: t.dark ? 0.45 : 0.16),
                        blurRadius: 24,
                        offset: const Offset(0, -8),
                      ),
                    ],
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: <Widget>[
                      GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onVerticalDragUpdate: _onSheetDragUpdate,
                        onVerticalDragEnd: _onSheetDragEnd,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: <Widget>[
                            const SizedBox(height: 8),
                            Center(
                              child: Container(
                                width: 38,
                                height: 4.5,
                                decoration: BoxDecoration(
                                  color: t.fg.withValues(alpha: 0.24),
                                  borderRadius: BorderRadius.circular(999),
                                ),
                              ),
                            ),
                            const SizedBox(height: 6),
                            _routeInfo(t),
                            const SizedBox(height: 8),
                            Container(height: 1, color: t.hairline),
                            Padding(
                              padding: const EdgeInsets.fromLTRB(16, 8, 16, 2),
                              child: Row(
                                children: <Widget>[
                                  Text("选车型",
                                      style: _ts(15, FontWeight.w700, t.fg)),
                                  const SizedBox(width: 7),
                                  Text(
                                    widget.copy.sourceLabel,
                                    style: _ts(10.5, FontWeight.w500, t.muted),
                                  ),
                                  const Spacer(),
                                  Icon(
                                    _expanded
                                        ? Icons.keyboard_arrow_down_rounded
                                        : Icons.keyboard_arrow_up_rounded,
                                    size: 15,
                                    color: t.sub,
                                  ),
                                  const SizedBox(width: 2),
                                  Text(
                                    _expanded
                                        ? "下拉看全地图"
                                        : "上拉看全部 ${widget.options.length} 种",
                                    style: _ts(10.2, FontWeight.w600, t.sub),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 2),
                      Expanded(
                        child: Stack(
                          children: <Widget>[
                            CustomScrollView(
                              controller: scrollController,
                              physics: const AlwaysScrollableScrollPhysics(
                                parent: ClampingScrollPhysics(),
                              ),
                              slivers: <Widget>[
                                SliverPadding(
                                  padding:
                                      const EdgeInsets.fromLTRB(16, 6, 16, 4),
                                  sliver: SliverList(
                                    delegate: SliverChildBuilderDelegate(
                                      (BuildContext context, int i) {
                                        return Padding(
                                          padding:
                                              const EdgeInsets.only(bottom: 7),
                                          child: _detailRow(
                                            t,
                                            widget.options[i],
                                            index: i,
                                            picked: i == _selected,
                                            dark: t.dark,
                                            height: _expanded ? 68 : 58,
                                          ),
                                        );
                                      },
                                      childCount: widget.options.length,
                                    ),
                                  ),
                                ),
                                SliverToBoxAdapter(
                                  child: Padding(
                                    padding: const EdgeInsets.fromLTRB(
                                        16, 4, 16, 10),
                                    child: Center(
                                      child: Text(
                                        "共 ${widget.options.length} 种车型 · 价格与接驾时间以滴滴实时为准",
                                        style: _ts(
                                            9.6, FontWeight.w500, t.muted,
                                            height: 1.2),
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                            if (!_expanded)
                              Positioned(
                                left: 0,
                                right: 0,
                                bottom: 0,
                                height: 20,
                                child: IgnorePointer(
                                  child: DecoratedBox(
                                    decoration: BoxDecoration(
                                      gradient: LinearGradient(
                                        begin: Alignment.topCenter,
                                        end: Alignment.bottomCenter,
                                        colors: <Color>[
                                          t.card.withValues(alpha: 0),
                                          t.card,
                                        ],
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                      // 底部确认（常驻）
                      Padding(
                        padding:
                            EdgeInsets.fromLTRB(14, 8, 14, 12 + safe.bottom),
                        child: Column(
                          children: <Widget>[
                            Material(
                              color: t.ctaBg,
                              borderRadius: BorderRadius.circular(23),
                              clipBehavior: Clip.antiAlias,
                              child: InkWell(
                                onTap: _sent ? null : _confirm,
                                splashColor: t.ctaFg.withValues(alpha: 0.12),
                                highlightColor: t.ctaFg.withValues(alpha: 0.06),
                                child: SizedBox(
                                  height: 46,
                                  child: Center(
                                    child: Text(
                                      _sent
                                          ? "正在为你叫车…"
                                          : picked == null
                                              ? "确认呼叫"
                                              : "确认呼叫 · ${picked.name} ${picked.price}",
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: _ts(14.2, FontWeight.w700, t.ctaFg,
                                          letterSpacing: 0.1),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                            const SizedBox(height: 5),
                            Text(
                              "确认后才会发单 · 价格以滴滴实时为准",
                              textAlign: TextAlign.center,
                              style: _ts(9.6, FontWeight.w500, t.muted,
                                  height: 1.15),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  Widget _routeInfo(_Tone t) {
    final RideQuoteCopy c = widget.copy;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 8.5,
                height: 8.5,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(color: t.sub, width: 2),
                ),
              ),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  c.pickupLine,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(11.8, FontWeight.w600, t.sub, height: 1.2),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Row(
            children: <Widget>[
              Icon(Icons.location_on_rounded, size: 14, color: t.fg),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  c.dropoffLine,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(14.5, FontWeight.w700, t.fg, height: 1.2),
                ),
              ),
            ],
          ),
          const SizedBox(height: 5),
          Row(
            children: <Widget>[
              Icon(Icons.route_outlined, size: 12, color: t.sub),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  c.routeLine,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: _ts(10.5, FontWeight.w600, t.sub, height: 1.2),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _detailRow(
    _Tone t,
    RideQuoteOptionView o, {
    required int index,
    required bool picked,
    required bool dark,
    required double height,
  }) {
    final double carW = height >= 64 ? 82 : 68;
    final double titleSize = height >= 64 ? 14.2 : 13.2;
    final double subSize = height >= 64 ? 10.6 : 9.8;
    final double priceSize = height >= 64 ? 17.0 : 15.5;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _sent ? null : () => _select(index),
      child: Container(
        height: height,
        padding: const EdgeInsets.symmetric(horizontal: 10),
        decoration: BoxDecoration(
          color: picked ? t.rowPickedBg : Colors.transparent,
          borderRadius: BorderRadius.circular(15),
          border: Border.all(
            color: picked ? t.rowPickedBorder : t.rowIdleBorder,
            width: picked ? 1.25 : 0.9,
          ),
        ),
        child: Row(
          children: <Widget>[
            SizedBox(
              width: carW + 2,
              child: Center(
                child: RideCarArt(
                  style: o.style,
                  color: t.fg,
                  width: carW,
                  active: picked,
                  colorway: rideCarColorwayFor(o.style, dark: dark),
                ),
              ),
            ),
            const SizedBox(width: 7),
            Expanded(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    o.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: _ts(
                      titleSize,
                      picked ? FontWeight.w700 : FontWeight.w600,
                      t.fg,
                      height: 1.2,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    o.sub,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: _ts(subSize, FontWeight.w500, t.sub, height: 1.2),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 6),
            Text(
              o.price,
              style: _ts(priceSize, FontWeight.w700, t.fg, letterSpacing: -0.3),
            ),
            const SizedBox(width: 8),
            Container(
              width: 19,
              height: 19,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: picked ? t.ctaBg : Colors.transparent,
                border: Border.all(
                  color: picked ? t.ctaBg : t.sub.withValues(alpha: 0.55),
                  width: 1.4,
                ),
              ),
              child: picked
                  ? Icon(Icons.check_rounded, size: 13, color: t.ctaFg)
                  : null,
            ),
          ],
        ),
      ),
    );
  }
}
