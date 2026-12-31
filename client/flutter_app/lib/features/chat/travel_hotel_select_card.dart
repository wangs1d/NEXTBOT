import "package:flutter/material.dart";

import "../../core/ui/card_metrics.dart";
import "../../core/utils/agent_result_parser.dart";
import "../../core/utils/link_utils.dart";
import "media_disk_cache.dart";
import "travel_hotel_detail_page.dart";
import "travel_hotel_models.dart";
import "travel_theme.dart";

/// 住宿选择卡（行程卡之后的确定性附卡，服务端 `cardType=travel_hotel_select`）。
///
/// 数据全部来自飞猪 search-hotel 实时列表（extra.hotelSelect）：名称/主图/
/// 评分/档次/地址/位置卖点/每晚价/总价/飞猪详情页。房型、设施不在列表字段
/// 里，整页里如实引导「去飞猪看房型」，不编造。价格缺失（体验模式脱敏）
/// 一律显示「待核价」。
///
/// 形态：不套外层容器，酒店各自是一张独立大图卡，左右滑动切换；顶部只留
/// 「酒店 / 民宿」两个类型按钮和目的地、入住日期。整张卡片任意位置可点进
/// 详情；只有行程里的住宿选择卡（selectable=true）才在底部出现选店按钮。
class TravelHotelSelectCard extends StatefulWidget {
  const TravelHotelSelectCard({
    super.key,
    required this.data,
    required this.cs,
    this.onUserAction,
    this.photoBuilder,
  });

  final AgentResultData data;
  final ColorScheme cs;

  /// 与 AgentActionChoiceCard 同一回传链：选这家/跳过由此发出，
  /// 服务端转写为用户消息后由编排器继续（不依赖卡内 cardAction）。
  final void Function(AgentResultAction action, {required AgentResultData cardData})?
      onUserAction;

  /// 设计稿/取证注入本地图（默认走线上磁盘缓存链路）。
  final Widget Function(BuildContext context, String url)? photoBuilder;

  @override
  State<TravelHotelSelectCard> createState() => _TravelHotelSelectCardState();
}

class _TravelHotelSelectCardState extends State<TravelHotelSelectCard> {
  TravelHotelSelectData? _data;
  int _selected = 0;
  bool _done = false;

  /// 当前类型页签：hotel（酒店）/ homestay（民宿）。
  String _category = "hotel";
  int _pageIndex = 0;
  PageController? _pageController;

  static const String _catHotel = "hotel";
  static const String _catHomestay = "homestay";

  static String _categoryOf(TravelHotelOption h) {
    final String raw = h.category.trim().toLowerCase();
    if (raw == _catHotel || raw == _catHomestay) return raw;
    final String label = h.categoryLabel.trim();
    if (label.contains("民宿") || label.contains("客栈")) return _catHomestay;
    return _catHotel;
  }

  List<TravelHotelOption> _visibleHotels(TravelHotelSelectData data) {
    return <TravelHotelOption>[
      for (final TravelHotelOption h in data.hotels)
        if (_categoryOf(h) == _category) h,
    ];
  }

  @override
  void initState() {
    super.initState();
    final TravelHotelSelectData? data = TravelHotelSelectData.from(widget.data);
    _data = data;
    if (data == null) return;
    final int planIndex =
        data.hotels.indexWhere((TravelHotelOption h) => h.fromPlan);
    _selected = data.selectable && planIndex >= 0 ? planIndex : 0;

    final bool hasHotel = data.hotels
        .any((TravelHotelOption h) => _categoryOf(h) == _catHotel);
    final bool hasHomestay = data.hotels
        .any((TravelHotelOption h) => _categoryOf(h) == _catHomestay);
    if (data.selectable && planIndex >= 0) {
      _category = _categoryOf(data.hotels[planIndex]);
    } else if (hasHotel) {
      _category = _catHotel;
    } else if (hasHomestay) {
      _category = _catHomestay;
    }
    final List<TravelHotelOption> visible = _visibleHotels(data);
    final TravelHotelOption? current =
        _selected >= 0 && _selected < data.hotels.length
            ? data.hotels[_selected]
            : null;
    final int idx = current == null ? -1 : visible.indexOf(current);
    _pageIndex = idx >= 0 ? idx : 0;
    _pageController = PageController(
      viewportFraction: .80,
      initialPage: _pageIndex,
    );

    WidgetsBinding.instance.addPostFrameCallback((_) {
      final List<String> urls = <String>[
        for (final TravelHotelOption h in data.hotels) ...h.gallery,
      ];
      if (urls.isEmpty) return;
      MediaDiskCache.instance.warm(urls);
    });
  }

  @override
  void dispose() {
    _pageController?.dispose();
    super.dispose();
  }

  Future<void> _openDetail(TravelHotelOption hotel) async {
    if (_done) return;
    final int? index = _data?.hotels.indexOf(hotel);
    final bool? picked = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (BuildContext _) => TravelHotelDetailPage(
          hotel: hotel,
          data: _data!,
        ),
      ),
    );
    if (!mounted || picked != true) return;
    if (index != null) setState(() => _selected = index);
    _submit();
  }

  void _submit() {
    final TravelHotelSelectData? data = _data;
    if (_done || data == null || widget.onUserAction == null) return;
    if (_selected < 0 || _selected >= data.hotels.length) return;
    final TravelHotelOption hotel = data.hotels[_selected];
    final String price = hotel.total != null
        ? "，${data.nights} 晚约 ${travelYuan(hotel.total!)}"
        : "，价格以下单页为准";
    setState(() => _done = true);
    widget.onUserAction!(
      AgentResultAction(
        id: "hotel_select_confirm",
        label: "住宿就选这家：${hotel.name}$price",
        payload: <String, dynamic>{
          "hotelName": hotel.name,
          "bookingUrl": hotel.bookingUrl,
          "checkIn": data.checkIn,
          "checkOut": data.checkOut,
          "nights": data.nights,
          "nightly": hotel.nightly,
          "total": hotel.total,
        },
      ),
      cardData: widget.data,
    );
  }

  void _skip() {
    if (_done || widget.onUserAction == null) return;
    setState(() => _done = true);
    widget.onUserAction!(
      const AgentResultAction(
        id: "hotel_select_skip",
        label: "住宿先跳过，继续后面的安排",
        variant: "secondary",
      ),
      cardData: widget.data,
    );
  }

  void _switchCategory(TravelHotelSelectData data, String category) {
    if (_category == category || _done) return;
    final List<TravelHotelOption> next = <TravelHotelOption>[
      for (final TravelHotelOption h in data.hotels)
        if (_categoryOf(h) == category) h,
    ];
    if (next.isEmpty) return;
    setState(() {
      _category = category;
      _pageIndex = 0;
      if (data.selectable) {
        final int abs = data.hotels.indexOf(next.first);
        if (abs >= 0) _selected = abs;
      }
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _pageController == null) return;
      if (_pageController!.hasClients) _pageController!.jumpToPage(0);
    });
  }

  @override
  Widget build(BuildContext context) {
    final TravelHotelSelectData? data = _data;
    if (data == null || data.hotels.isEmpty) return const SizedBox.shrink();
    final ColorScheme cs = widget.cs;
    final TravelPalette palette = TravelPalette.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final List<TravelHotelOption> visible = _visibleHotels(data);
    if (visible.isEmpty) return const SizedBox.shrink();

    final int hotelCount = data.hotels
        .where((TravelHotelOption h) => _categoryOf(h) == _catHotel)
        .length;
    final int homestayCount = data.hotels
        .where((TravelHotelOption h) => _categoryOf(h) == _catHomestay)
        .length;

    return Opacity(
      opacity: _done ? 0.66 : 1,
      child: IgnorePointer(
        ignoring: _done,
        child: ConstrainedBox(
          constraints: BoxConstraints(maxWidth: CardMetrics.maxWidth(context)),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              _buildHeader(context, cs, palette, data),
              const SizedBox(height: 12),
              _buildCategoryBar(
                context,
                cs,
                palette,
                data,
                hotelCount: hotelCount,
                homestayCount: homestayCount,
              ),
              const SizedBox(height: 12),
              SizedBox(
                height: 288,
                child: PageView.builder(
                  controller: _pageController,
                  padEnds: false,
                  itemCount: visible.length,
                  onPageChanged: (int i) {
                    if (!mounted) return;
                    setState(() {
                      _pageIndex = i;
                      if (data.selectable) {
                        final int abs = data.hotels.indexOf(visible[i]);
                        if (abs >= 0) _selected = abs;
                      }
                    });
                  },
                  itemBuilder: (BuildContext context, int i) {
                    final TravelHotelOption hotel = visible[i];
                    final int abs = data.hotels.indexOf(hotel);
                    final bool selected =
                        data.selectable && abs >= 0 && abs == _selected;
                    return Padding(
                      padding: const EdgeInsets.only(right: 12),
                      child: _buildHotelCard(
                        context,
                        cs,
                        palette,
                        data,
                        hotel,
                        selected: selected,
                        dark: dark,
                      ),
                    );
                  },
                ),
              ),
              if (data.selectable) ...<Widget>[
                const SizedBox(height: 12),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: FilledButton(
                        onPressed: _done ? null : _submit,
                        style: FilledButton.styleFrom(
                          backgroundColor: palette.accentBg,
                          foregroundColor: palette.onAccentBg,
                          minimumSize: const Size(0, 42),
                          padding: const EdgeInsets.symmetric(horizontal: 12),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(12),
                          ),
                        ),
                        child: const Text(
                          "选这家",
                          style: TextStyle(
                              fontSize: 13.5, fontWeight: FontWeight.w700),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    TextButton(
                      onPressed: _done ? null : _skip,
                      style: TextButton.styleFrom(
                        foregroundColor: cs.onSurfaceVariant,
                        minimumSize: const Size(0, 42),
                      ),
                      child: const Text(
                        "跳过住宿",
                        style: TextStyle(fontSize: 12.5),
                      ),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildHeader(
    BuildContext context,
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelSelectData data,
  ) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: <Widget>[
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                data.destination.isEmpty ? "住哪" : "住哪 · ${data.destination}",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w800,
                  color: cs.onSurface,
                ),
              ),
              if (data.dateLabel.isNotEmpty) ...<Widget>[
                const SizedBox(height: 2),
                Text(
                  data.dateLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 11,
                    color: cs.onSurfaceVariant,
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildCategoryBar(
    BuildContext context,
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelSelectData data, {
    required int hotelCount,
    required int homestayCount,
  }) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: dark ? const Color(0xFF17191E) : cs.surfaceContainerHigh,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(
          color: dark
              ? const Color(0x1FFFFFFF)
              : cs.outlineVariant.withValues(alpha: .35),
        ),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          _categoryPill(
            cs,
            palette,
            label: "酒店",
            count: hotelCount,
            selected: _category == _catHotel,
            onTap:
                hotelCount == 0 ? null : () => _switchCategory(data, _catHotel),
          ),
          const SizedBox(width: 2),
          _categoryPill(
            cs,
            palette,
            label: "民宿",
            count: homestayCount,
            selected: _category == _catHomestay,
            onTap: homestayCount == 0
                ? null
                : () => _switchCategory(data, _catHomestay),
          ),
        ],
      ),
    );
  }

  Widget _categoryPill(
    ColorScheme cs,
    TravelPalette palette, {
    required String label,
    required int count,
    required bool selected,
    VoidCallback? onTap,
  }) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color bg = selected
        ? palette.green.withValues(alpha: .18)
        : Colors.transparent;
    final Color fg = selected
        ? palette.green
        : (dark ? const Color(0xFF9AA1AD) : cs.onSurfaceVariant);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Opacity(
        opacity: onTap == null ? .45 : 1,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
          decoration: BoxDecoration(
            color: bg,
            borderRadius: BorderRadius.circular(999),
            border: selected
                ? Border.all(color: palette.green.withValues(alpha: .45))
                : null,
          ),
          child: Text(
            "$label $count",
            style: TextStyle(
              fontSize: 11.5,
              fontWeight: FontWeight.w700,
              color: fg,
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildHotelCard(
    BuildContext context,
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelSelectData data,
    TravelHotelOption hotel, {
    required bool selected,
    required bool dark,
  }) {
    final Color cardBg =
        dark ? const Color(0xFF17191E) : cs.surfaceContainerHigh;
    final Color border = selected
        ? palette.green.withValues(alpha: .75)
        : (dark ? const Color(0x1FFFFFFF) : cs.outlineVariant.withValues(alpha: .35));
    final Color sub = dark ? const Color(0xFF9AA1AD) : cs.onSurfaceVariant;
    final String label = hotel.categoryLabel.trim();
    final String addressLine = hotel.address.isNotEmpty
        ? [hotel.star, hotel.address].where((String s) => s.isNotEmpty).join(" · ")
        : hotel.metaLine;

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => _openDetail(hotel),
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 150),
        curve: Curves.easeOut,
        decoration: BoxDecoration(
          color: cardBg,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: border, width: selected ? 1.5 : 1),
          boxShadow: dark
              ? const <BoxShadow>[
                  BoxShadow(
                    color: Color(0x33000000),
                    blurRadius: 14,
                    offset: Offset(0, 4),
                  ),
                ]
              : null,
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            SizedBox(
              height: 160,
              child: Stack(
                fit: StackFit.expand,
                children: <Widget>[
                  _buildPhoto(cs, hotel),
                  const DecoratedBox(
                    decoration: BoxDecoration(
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: <Color>[
                          Color(0x22000000),
                          Color(0x00000000),
                          Color(0xCC000000),
                        ],
                        stops: <double>[0, .45, 1],
                      ),
                    ),
                  ),
                  if (label.isNotEmpty)
                    Positioned(
                      left: 10,
                      top: 10,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: const Color(0xB3000000),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(
                          label,
                          style: const TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w700,
                            color: Colors.white,
                          ),
                        ),
                      ),
                    ),
                  if (hotel.ratingText.isNotEmpty)
                    Positioned(
                      right: 10,
                      top: 10,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: palette.green.withValues(alpha: .92),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(
                          hotel.ratingText,
                          style: const TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w800,
                            color: Color(0xFF06150E),
                          ),
                        ),
                      ),
                    ),
                  Positioned(
                    left: 12,
                    right: 12,
                    bottom: 10,
                    child: Text(
                      hotel.name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: hotel.name.length > 15 ? 13.5 : 15.5,
                        height: 1.28,
                        fontWeight: FontWeight.w800,
                        color: Colors.white,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: <Widget>[
                      if (hotel.nightly != null) ...<Widget>[
                        Text(
                          travelYuan(hotel.nightly!),
                          style: TextStyle(
                            fontSize: 21,
                            height: 1.05,
                            fontWeight: FontWeight.w800,
                            color: palette.orange,
                          ),
                        ),
                        Padding(
                          padding: const EdgeInsets.only(left: 2, bottom: 2),
                          child: Text(
                            "/晚",
                            style: TextStyle(fontSize: 11, color: sub),
                          ),
                        ),
                      ] else
                        Text(
                          "待核价",
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                            color: sub,
                          ),
                        ),
                      const Spacer(),
                      Text(
                        "详情 ›",
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w700,
                          color: sub,
                        ),
                      ),
                    ],
                  ),
                  if (hotel.nightly != null && hotel.total != null) ...<Widget>[
                    const SizedBox(height: 3),
                    Text(
                      "${data.nights} 晚约 ${travelYuan(hotel.total!)}",
                      style: TextStyle(
                        fontSize: 10.5,
                        fontWeight: FontWeight.w700,
                        color: palette.orange,
                      ),
                    ),
                  ],
                  const SizedBox(height: 5),
                  Text(
                    addressLine,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11.5,
                      height: 1.42,
                      color: sub,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPhoto(ColorScheme cs, TravelHotelOption hotel) {
    final String url = hotel.image.trim();
    if (url.isEmpty) {
      return Container(
        color: cs.surfaceContainerLow,
        alignment: Alignment.center,
        child: Icon(Icons.photo_outlined, size: 28, color: cs.outlineVariant),
      );
    }
    final Widget image = widget.photoBuilder?.call(context, url) ??
        CachedMediaImage(
          url: LinkUtils.resolveMediaUrlForHeaders(url),
          fit: BoxFit.cover,
          errorBuilder: (BuildContext _, Object __, StackTrace? ___) =>
              Container(
            color: cs.surfaceContainerLow,
            alignment: Alignment.center,
            child:
                Icon(Icons.photo_outlined, size: 28, color: cs.outlineVariant),
          ),
        );
    return SizedBox.expand(child: image);
  }
}
