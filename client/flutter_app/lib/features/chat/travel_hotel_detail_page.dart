import "package:flutter/material.dart";

import "../../core/services/image_preview_launcher.dart";
import "../../core/utils/link_utils.dart";
import "media_disk_cache.dart";
import "travel_hotel_map_page.dart";
import "travel_hotel_models.dart";
import "travel_theme.dart";

/// 酒店整页（酒店卡片任意位置点击进入）。
///
/// 沉浸式大图 + 悬浮价格卡 + 地图预览卡 + 酒店信息双列瓦片 + 飞猪主按钮。
/// 展示飞猪列表真实下发的字段：主图/评分/档次/地址/品牌/装修时间/周边/价格；
/// 房型、设施、多图不在列表返回里（只在飞猪详情页），页面不摆空「房型」段，
/// 只保留「去飞猪看房型与实价」入口。地址只在页内地图卡出现一次，地图预览
/// 左上角不再挂「高德 3D 地图」角标；点击地图卡进站内高德 3D 地图标 POI。
/// 底栏「选这家」只在可选择的行程住宿卡出现，查价浏览态没有底栏。
class TravelHotelDetailPage extends StatefulWidget {
  const TravelHotelDetailPage({
    super.key,
    required this.hotel,
    required this.data,
  });

  final TravelHotelOption hotel;
  final TravelHotelSelectData data;

  @override
  State<TravelHotelDetailPage> createState() => _TravelHotelDetailPageState();
}

class _TravelHotelDetailPageState extends State<TravelHotelDetailPage> {
  static const Color _kPageBg = Color(0xFF0B0C0E);
  static const Color _kCardBg = Color(0xFF17191E);
  static const Color _kText = Color(0xFFF1F2F4);
  static const Color _kSub = Color(0xFF9AA1AD);
  static const Color _kLine = Color(0x1FFFFFFF);
  static const Color _kBtnInk = Color(0xFF1B1408);

  @override
  void initState() {
    super.initState();
    final List<String> gallery = widget.hotel.gallery;
    if (gallery.isEmpty) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      MediaDiskCache.instance.warm(gallery);
    });
  }

  void _openMap() {
    Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext _) => TravelHotelMapPage(hotel: widget.hotel),
      ),
    );
  }

  String _stayLine(TravelHotelSelectData data) {
    String s = data.dateLabel.trim();
    s = s.replaceFirst(RegExp(r"\s*[·•]\s*\d+\s*晚\s*$"), "");
    if (s.isNotEmpty) return s;
    if (data.checkIn.isNotEmpty && data.checkOut.isNotEmpty) {
      return "${data.checkIn} 入住 · ${data.checkOut} 退房";
    }
    return "共 ${data.nights} 晚";
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    final TravelPalette palette = TravelPalette.of(context);
    final bool dark = theme.brightness == Brightness.dark;
    final TravelHotelOption hotel = widget.hotel;
    final TravelHotelSelectData data = widget.data;

    final Color pageBg = dark ? _kPageBg : cs.surface;
    final Color cardBg = dark ? _kCardBg : cs.surfaceContainerHigh;
    final Color text = dark ? _kText : cs.onSurface;
    final Color sub = dark ? _kSub : cs.onSurfaceVariant;
    final Color line =
        dark ? _kLine : cs.outlineVariant.withValues(alpha: .35);

    return Scaffold(
      backgroundColor: pageBg,
      body: CustomScrollView(
        slivers: <Widget>[
          SliverToBoxAdapter(
            child: _buildHero(context, cs, palette, hotel, pageBg),
          ),
          SliverToBoxAdapter(
            child: Transform.translate(
              offset: const Offset(0, -6),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    _priceCard(cs, palette, hotel, data,
                        cardBg: cardBg, text: text, sub: sub, line: line),
                    if (hotel.address.isNotEmpty || hotel.hasCoordinates) ...<Widget>[
                      const SizedBox(height: 12),
                      _mapPreviewCard(cs, palette, hotel,
                          cardBg: cardBg, text: text, sub: sub, line: line),
                    ],
                    ..._infoSection(cs, palette, hotel,
                        text: text, sub: sub, line: line, cardBg: cardBg),
                    const SizedBox(height: 18),
                    _buildBookingCta(cs, hotel, text: text, sub: sub),
                    if (data.note.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 8),
                      Center(
                        child: Text(
                          data.note,
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 10.5,
                            height: 1.45,
                            color: sub,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
      // 查价浏览态（selectable=false）没有「选这家」流程：底部操作条不出现，
      // 页内「去飞猪看房型与实价」就是下单入口。
      bottomNavigationBar: !data.selectable
          ? null
          : SafeArea(
              top: false,
              child: Container(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
                decoration: BoxDecoration(
                  color: cardBg,
                  border: Border(
                    top: BorderSide(color: line),
                  ),
                ),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            hotel.total != null
                                ? "${data.nights} 晚约 ${travelYuan(hotel.total!)}"
                                : "待核价",
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w800,
                              color: text,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            hotel.nightly != null
                                ? "每晚 ${travelYuan(hotel.nightly!)}，以下单页实价为准"
                                : "价格以下单页为准",
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 10.5,
                              color: sub,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 12),
                    FilledButton(
                      onPressed: () => Navigator.of(context).pop(true),
                      style: FilledButton.styleFrom(
                        backgroundColor: palette.accentBg,
                        foregroundColor: palette.onAccentBg,
                        minimumSize: const Size(112, 42),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      child: const Text(
                        "选这家",
                        style: TextStyle(
                            fontSize: 13.5, fontWeight: FontWeight.w700),
                      ),
                    ),
                  ],
                ),
              ),
            ),
    );
  }

  Widget _buildHero(
    BuildContext context,
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel,
    Color pageBg,
  ) {
    final String label = hotel.categoryLabel.trim();
    return SizedBox(
      height: 306,
      child: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          _HotelGallery(name: hotel.name, gallery: hotel.gallery),
          DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: <Color>[
                  const Color(0x55000000),
                  const Color(0x00000000),
                  pageBg,
                ],
                stops: const <double>[0, .38, 1],
              ),
            ),
          ),
          Positioned(
            left: 14,
            top: 0,
            child: SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.only(top: 6),
                child: _backButton(context),
              ),
            ),
          ),
          Positioned(
            left: 16,
            right: 16,
            bottom: 12,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    if (label.isNotEmpty)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: palette.green.withValues(alpha: .9),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(
                          label,
                          style: const TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w800,
                            color: Color(0xFF06150E),
                          ),
                        ),
                      ),
                    if (label.isNotEmpty && hotel.star.isNotEmpty)
                      const SizedBox(width: 6),
                    if (hotel.star.isNotEmpty)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: const Color(0x99000000),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(
                          hotel.star,
                          style: const TextStyle(
                            fontSize: 10,
                            fontWeight: FontWeight.w700,
                            color: Colors.white,
                          ),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  hotel.name,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: hotel.name.length > 15 ? 19 : 22,
                    height: 1.25,
                    fontWeight: FontWeight.w800,
                    color: Colors.white,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _backButton(BuildContext context) {
    return Material(
      color: Colors.black.withValues(alpha: .42),
      shape: const CircleBorder(),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () => Navigator.of(context).pop(),
        child: const SizedBox(
          width: 36,
          height: 36,
          child: Icon(Icons.arrow_back_rounded, color: Colors.white, size: 20),
        ),
      ),
    );
  }

  Widget _priceCard(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel,
    TravelHotelSelectData data, {
    required Color cardBg,
    required Color text,
    required Color sub,
    required Color line,
  }) {
    final String total = hotel.total != null
        ? travelYuan(hotel.total!)
        : (hotel.nightly != null ? travelYuan(hotel.nightly!) : "待核价");
    final String nightly = hotel.nightly != null
        ? "${travelYuan(hotel.nightly!)}/晚"
        : "平台未公布";
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: cardBg,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: line),
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  _stayLine(data),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: text,
                  ),
                ),
                const SizedBox(height: 4),
                Row(
                  children: <Widget>[
                    Text(
                      "共 ${data.nights} 晚",
                      style: TextStyle(fontSize: 11, color: sub),
                    ),
                    if (hotel.ratingText.isNotEmpty) ...<Widget>[
                      const SizedBox(width: 8),
                      Icon(Icons.star_rounded,
                          size: 13, color: palette.green),
                      const SizedBox(width: 2),
                      Text(
                        hotel.ratingText,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w700,
                          color: palette.green,
                        ),
                      ),
                    ],
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                total,
                style: TextStyle(
                  fontSize: 22,
                  height: 1.05,
                  fontWeight: FontWeight.w800,
                  color: palette.orange,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                nightly,
                style: TextStyle(fontSize: 10.5, color: sub),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _mapPreviewCard(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel, {
    required Color cardBg,
    required Color text,
    required Color sub,
    required Color line,
  }) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _openMap,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(16),
        child: Container(
          decoration: BoxDecoration(
            color: cardBg,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: line),
          ),
          child: Column(
            children: <Widget>[
              SizedBox(
                height: 118,
                child: Stack(
                  fit: StackFit.expand,
                  children: <Widget>[
                    const CustomPaint(painter: _HotelMapPainter()),
                    const DecoratedBox(
                      decoration: BoxDecoration(
                        gradient: LinearGradient(
                          begin: Alignment.topCenter,
                          end: Alignment.bottomCenter,
                          colors: <Color>[Color(0x00000000), Color(0x55000000)],
                        ),
                      ),
                    ),
                    Center(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 9, vertical: 4),
                            decoration: BoxDecoration(
                              color: const Color(0xE61A1D22),
                              borderRadius: BorderRadius.circular(999),
                              border: Border.all(color: const Color(0x33FFFFFF)),
                            ),
                            child: Text(
                              hotel.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 10,
                                fontWeight: FontWeight.w700,
                                color: Colors.white,
                              ),
                            ),
                          ),
                          const SizedBox(height: 2),
                          Icon(Icons.location_on_rounded,
                              size: 34, color: palette.orange),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 10, 10, 10),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Padding(
                      padding: const EdgeInsets.only(top: 1),
                      child: Icon(Icons.place_outlined, size: 15, color: sub),
                    ),
                    const SizedBox(width: 5),
                    Expanded(
                      child: Text(
                        hotel.address.isNotEmpty
                            ? hotel.address
                            : "平台未返回详细地址",
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.45,
                          color: text,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Padding(
                      padding: const EdgeInsets.only(top: 1),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            "查看地图",
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w700,
                              color: palette.orange,
                            ),
                          ),
                          Icon(Icons.chevron_right_rounded,
                              size: 16, color: palette.orange),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 飞猪 search-hotel 列表真实带回、且页面还没展示的字段：
  /// 住宿类型分组、品牌、装修时间、评分、周边卖点（行程住宿卡另有距行程中心距离）。
  List<Widget> _infoSection(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel, {
    required Color text,
    required Color sub,
    required Color line,
    required Color cardBg,
  }) {
    final List<({String label, String value})> rows =
        <({String label, String value})>[];
    if (hotel.categoryLabel.isNotEmpty) {
      rows.add((label: "类型", value: hotel.categoryLabel));
    }
    if (hotel.brandName.isNotEmpty) {
      rows.add((label: "品牌", value: hotel.brandName));
    }
    if (hotel.decorationText.isNotEmpty) {
      rows.add((label: "装修时间", value: hotel.decorationText));
    }
    if (hotel.ratingText.isNotEmpty) {
      rows.add((label: "评分", value: hotel.ratingText));
    }
    final String poi = hotel.interestsPoi.isNotEmpty
        ? hotel.interestsPoi
        : hotel.near;
    if (poi.isNotEmpty) {
      rows.add((label: "周边", value: poi));
    }
    if (hotel.distanceKm != null) {
      rows.add((
        label: "距行程中心",
        value: "${hotel.distanceKm!.toStringAsFixed(1)} km（直线距离）",
      ));
    }
    if (rows.isEmpty) return const <Widget>[];
    return <Widget>[
      const SizedBox(height: 16),
      Row(
        children: <Widget>[
          Icon(Icons.info_outline_rounded, size: 15, color: sub),
          const SizedBox(width: 5),
          Text(
            "酒店信息",
            style: TextStyle(
              fontSize: 13.5,
              fontWeight: FontWeight.w800,
              color: text,
            ),
          ),
        ],
      ),
      const SizedBox(height: 8),
      LayoutBuilder(
        builder: (BuildContext context, BoxConstraints constraints) {
          final double tileWidth = (constraints.maxWidth - 8) / 2;
          return Wrap(
            spacing: 8,
            runSpacing: 8,
            children: <Widget>[
              for (final ({String label, String value}) row in rows)
                SizedBox(
                  width: tileWidth,
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(12, 9, 12, 10),
                    decoration: BoxDecoration(
                      color: cardBg,
                      borderRadius: BorderRadius.circular(13),
                      border: Border.all(color: line),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text(
                          row.label,
                          style: TextStyle(fontSize: 10, color: sub),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          row.value,
                          maxLines: row.label == "周边" ? 2 : 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12.5,
                            height: 1.3,
                            fontWeight: FontWeight.w700,
                            color: text,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    ];
  }

  Widget _buildBookingCta(
    ColorScheme cs,
    TravelHotelOption hotel, {
    required Color text,
    required Color sub,
  }) {
    if (hotel.bookingUrl.isEmpty) {
      return Text(
        "未拿到飞猪详情页链接，可在飞猪搜索「${hotel.name}」。",
        style: TextStyle(
          fontSize: 12,
          height: 1.55,
          color: sub,
        ),
      );
    }
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => LinkUtils.launchExternal(hotel.bookingUrl),
      child: Container(
        width: double.infinity,
        height: 48,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          gradient: const LinearGradient(
            colors: <Color>[Color(0xFFF9C166), Color(0xFFF1A12F)],
          ),
          borderRadius: BorderRadius.circular(14),
        ),
        child: const Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(
              "去飞猪看房型与实价",
              style: TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w800,
                color: _kBtnInk,
              ),
            ),
            SizedBox(width: 4),
            Icon(Icons.open_in_new_rounded, size: 15, color: _kBtnInk),
          ],
        ),
      ),
    );
  }
}

/// 详情页内地图预览示意皮肤（真实 3D 地图在点击后进入 TravelHotelMapPage）。
class _HotelMapPainter extends CustomPainter {
  const _HotelMapPainter();

  @override
  void paint(Canvas canvas, Size size) {
    final Rect r = Offset.zero & size;
    canvas.drawRect(r, Paint()..color = const Color(0xFF18231F));
    final Paint block = Paint()..color = const Color(0xFF1F2D27);
    canvas.drawRRect(
        RRect.fromRectAndRadius(
            Rect.fromLTWH(12, 14, 96, 52), const Radius.circular(8)),
        block);
    canvas.drawRRect(
        RRect.fromRectAndRadius(
            Rect.fromLTWH(size.width - 118, 8, 100, 54), const Radius.circular(8)),
        block);
    canvas.drawRRect(
        RRect.fromRectAndRadius(
            Rect.fromLTWH(18, size.height - 52, 120, 42),
            const Radius.circular(8)),
        block);
    final Paint river = Paint()
      ..color = const Color(0xFF24433D)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 12
      ..strokeCap = StrokeCap.round;
    final Path rp = Path()
      ..moveTo(-10, size.height * .72)
      ..cubicTo(size.width * .28, size.height * .52, size.width * .55,
          size.height * .9, size.width + 10, size.height * .58);
    canvas.drawPath(rp, river);
    final Paint road = Paint()
      ..color = const Color(0xFF414C4A)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round;
    final Path p = Path()
      ..moveTo(-10, size.height * .42)
      ..cubicTo(size.width * .3, size.height * .36, size.width * .55,
          size.height * .52, size.width + 10, size.height * .34);
    canvas.drawPath(p, road);
    final Paint road2 = Paint()
      ..color = const Color(0xFF36413F)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.5;
    final Path p2 = Path()
      ..moveTo(size.width * .62, -8)
      ..lineTo(size.width * .56, size.height + 8);
    canvas.drawPath(p2, road2);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

/// 顶部图集：主图 + 媒体库官图轮播；仅 1 张时不出页码角标。
class _HotelGallery extends StatefulWidget {
  const _HotelGallery({required this.name, required this.gallery});

  final String name;
  final List<String> gallery;

  @override
  State<_HotelGallery> createState() => _HotelGalleryState();
}

class _HotelGalleryState extends State<_HotelGallery> {
  int _index = 0;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    if (widget.gallery.isEmpty) {
      return Container(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[cs.surfaceContainerHighest, cs.surfaceContainerLow],
          ),
        ),
        child: Center(
          child: Icon(Icons.hotel_rounded, size: 42, color: cs.outlineVariant),
        ),
      );
    }
    return Stack(
      fit: StackFit.expand,
      children: <Widget>[
        PageView.builder(
          itemCount: widget.gallery.length,
          onPageChanged: (int i) => setState(() => _index = i),
          itemBuilder: (BuildContext context, int i) {
            final String url = widget.gallery[i];
            return GestureDetector(
              onTap: () => ImagePreviewLauncher.open(
                url: url,
                title: widget.name,
                gallery: widget.gallery,
                index: i,
                anchorContext: context,
              ),
              child: CachedMediaImage(
                url: LinkUtils.resolveMediaUrlForHeaders(url),
                fit: BoxFit.cover,
                errorBuilder: (BuildContext _, Object __, StackTrace? ___) =>
                    Container(
                  color: cs.surfaceContainerLow,
                  child: Center(
                    child: Icon(Icons.photo_outlined,
                        size: 36, color: cs.outlineVariant),
                  ),
                ),
              ),
            );
          },
        ),
        if (widget.gallery.length > 1)
          Positioned(
            right: 14,
            top: 0,
            child: SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: .48),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    "${_index + 1}/${widget.gallery.length}",
                    style: const TextStyle(
                      fontSize: 11,
                      color: Colors.white,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
