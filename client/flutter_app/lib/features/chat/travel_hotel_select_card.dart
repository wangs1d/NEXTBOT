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

  @override
  void initState() {
    super.initState();
    final TravelHotelSelectData? data = TravelHotelSelectData.from(widget.data);
    _data = data;
    if (data == null) return;
    final int planIndex = data.hotels.indexWhere((TravelHotelOption h) => h.fromPlan);
    _selected = planIndex >= 0 ? planIndex : 0;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final List<String> urls = <String>[
        for (final TravelHotelOption h in data.hotels) ...h.gallery,
      ];
      if (urls.isEmpty) return;
      MediaDiskCache.instance.warm(urls);
    });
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

  @override
  Widget build(BuildContext context) {
    final TravelHotelSelectData? data = _data;
    if (data == null || data.hotels.isEmpty) return const SizedBox.shrink();
    final ColorScheme cs = widget.cs;
    final TravelPalette palette = TravelPalette.of(context);
    return Opacity(
      opacity: _done ? 0.66 : 1,
      child: IgnorePointer(
        ignoring: _done,
        child: Container(
          constraints: BoxConstraints(maxWidth: CardMetrics.maxWidth(context)),
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: cs.surfaceContainerHigh,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: cs.outline.withValues(alpha: .22)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              _buildHeader(cs, palette, data),
              const SizedBox(height: 12),
              for (int i = 0; i < data.hotels.length; i++) ...<Widget>[
                _buildRow(cs, palette, data, i),
                if (i < data.hotels.length - 1) const SizedBox(height: 10),
              ],
              if (data.note.isNotEmpty) ...<Widget>[
                const SizedBox(height: 10),
                Text(
                  data.note,
                  style: TextStyle(fontSize: 10.5, color: cs.onSurfaceVariant),
                ),
              ],
              const SizedBox(height: 12),
              Row(
                children: <Widget>[
                  Expanded(
                    child: FilledButton(
                      onPressed: _done ? null : _submit,
                      style: FilledButton.styleFrom(
                        backgroundColor: palette.accentBg,
                        foregroundColor: palette.onAccentBg,
                        minimumSize: const Size(0, 40),
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      child: const Text(
                        "选这家",
                        style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  TextButton(
                    onPressed: _done ? null : _skip,
                    style: TextButton.styleFrom(
                      foregroundColor: cs.onSurfaceVariant,
                      minimumSize: const Size(0, 40),
                    ),
                    child: const Text(
                      "跳过住宿",
                      style: TextStyle(fontSize: 12.5),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildHeader(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelSelectData data,
  ) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: 30,
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: palette.green.withValues(alpha: .12),
            borderRadius: BorderRadius.circular(9),
          ),
          child: Icon(Icons.hotel_rounded, size: 17, color: palette.green),
        ),
        const SizedBox(width: 9),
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
                  fontWeight: FontWeight.w700,
                  color: cs.onSurface,
                ),
              ),
              const SizedBox(height: 3),
              Text(
                data.dateLabel,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11.5, color: cs.onSurfaceVariant),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildRow(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelSelectData data,
    int index,
  ) {
    final TravelHotelOption hotel = data.hotels[index];
    final bool selected = index == _selected;
    final String meta = hotel.metaLine;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => setState(() => _selected = index),
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 140),
        curve: Curves.easeOut,
        padding: const EdgeInsets.all(9),
        decoration: BoxDecoration(
          color: selected ? cs.surfaceContainerLow : Colors.transparent,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(
            color: selected
                ? cs.onSurface.withValues(alpha: .38)
                : cs.outlineVariant.withValues(alpha: .35),
          ),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.only(top: 18),
              child: _radio(cs, selected),
            ),
            const SizedBox(width: 9),
            _buildThumb(cs, hotel),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          hotel.name,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 14,
                            height: 1.35,
                            fontWeight: FontWeight.w700,
                            color: cs.onSurface,
                          ),
                        ),
                      ),
                      if (hotel.ratingText.isNotEmpty) ...<Widget>[
                        const SizedBox(width: 6),
                        Text(
                          hotel.ratingText,
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                            color: palette.green,
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 5),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          meta,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      // 详情入口恒在：地址/卖点全缺的酒店也能放大到整页。
                      GestureDetector(
                        onTap: () => _openDetail(hotel),
                        child: Text(
                          "详情",
                          style: TextStyle(
                            fontSize: 11.5,
                            fontWeight: FontWeight.w600,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(width: 10),
            _buildPrice(cs, palette, hotel, data.nights),
          ],
        ),
      ),
    );
  }

  Widget _radio(ColorScheme cs, bool selected) {
    return AnimatedContainer(
      duration: const Duration(milliseconds: 140),
      width: 18,
      height: 18,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        border: Border.all(
          color: selected ? cs.onSurface : cs.outline,
          width: 1.5,
        ),
      ),
      child: selected
          ? Container(
              width: 9,
              height: 9,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: cs.onSurface,
              ),
            )
          : null,
    );
  }

  Widget _buildThumb(ColorScheme cs, TravelHotelOption hotel) {
    final String url = hotel.image.trim();
    return GestureDetector(
      onTap: () => _openDetail(hotel),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(8),
        child: Container(
          width: 56,
          height: 56,
          color: cs.surfaceContainerLow,
          child: url.isEmpty
              ? Icon(Icons.photo_outlined, size: 18, color: cs.outlineVariant)
              : (widget.photoBuilder?.call(context, url) ??
                  CachedMediaImage(
                    url: LinkUtils.resolveMediaUrlForHeaders(url),
                    fit: BoxFit.cover,
                    errorBuilder: (BuildContext _, Object __, StackTrace? ___) =>
                        Icon(
                      Icons.photo_outlined,
                      size: 18,
                      color: cs.outlineVariant,
                    ),
                  )),
        ),
      ),
    );
  }

  Widget _buildPrice(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel,
    int nights,
  ) {
    if (hotel.nightly == null) {
      return Text(
        "待核价",
        style: TextStyle(
          fontSize: 12.5,
          fontWeight: FontWeight.w600,
          color: cs.onSurfaceVariant,
        ),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: <Widget>[
        Text.rich(
          TextSpan(
            children: <InlineSpan>[
              TextSpan(
                text: travelYuan(hotel.nightly!),
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w800,
                  color: cs.onSurface,
                ),
              ),
              TextSpan(
                text: "/晚",
                style: TextStyle(fontSize: 10.5, color: cs.onSurfaceVariant),
              ),
            ],
          ),
        ),
        const SizedBox(height: 3),
        Text(
          hotel.total != null
              ? "$nights 晚 ${travelYuan(hotel.total!)}"
              : "待核价",
          style: TextStyle(
            fontSize: 10.5,
            fontWeight: FontWeight.w600,
            color: palette.orange,
          ),
        ),
      ],
    );
  }
}
