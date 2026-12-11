import "package:flutter/material.dart";

import "../../core/services/image_preview_launcher.dart";
import "../../core/utils/link_utils.dart";
import "media_disk_cache.dart";
import "travel_hotel_models.dart";
import "travel_theme.dart";

/// 酒店整页（住宿选择卡「详情」入口）。
///
/// 只展示飞猪列表真实下发的字段与图集；房型/设施不在列表返回里，
/// 页面如实引导「去飞猪看房型」，不编造房间与配套。底栏「选这家」
/// 返回 `true` 给卡片，由卡片统一走用户动作回传。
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
  @override
  void initState() {
    super.initState();
    final List<String> gallery = widget.hotel.gallery;
    if (gallery.isEmpty) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      MediaDiskCache.instance.warm(gallery);
    });
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme cs = theme.colorScheme;
    final TravelPalette palette = TravelPalette.of(context);
    final TravelHotelOption hotel = widget.hotel;
    final TravelHotelSelectData data = widget.data;

    return Scaffold(
      backgroundColor: cs.surface,
      body: CustomScrollView(
        slivers: <Widget>[
          SliverAppBar(
            pinned: true,
            expandedHeight: 280,
            backgroundColor: cs.surface,
            surfaceTintColor: Colors.transparent,
            leading: Padding(
              padding: const EdgeInsets.all(6),
              child: CircleAvatar(
                backgroundColor: Colors.black.withValues(alpha: .42),
                child: IconButton(
                  icon: const Icon(Icons.arrow_back_rounded,
                      color: Colors.white, size: 20),
                  onPressed: () => Navigator.of(context).pop(),
                ),
              ),
            ),
            flexibleSpace: FlexibleSpaceBar(
              collapseMode: CollapseMode.parallax,
              background: _HotelGallery(
                name: hotel.name,
                gallery: hotel.gallery,
              ),
            ),
          ),
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
            sliver: SliverList(
              delegate: SliverChildListDelegate(<Widget>[
                Text(
                  hotel.name,
                  style: TextStyle(
                    fontSize: 20,
                    height: 1.3,
                    fontWeight: FontWeight.w800,
                    color: cs.onSurface,
                  ),
                ),
                if (hotel.ratingText.isNotEmpty || hotel.star.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 6),
                  Row(
                    children: <Widget>[
                      if (hotel.ratingText.isNotEmpty) ...<Widget>[
                        Icon(Icons.star_rounded,
                            size: 15, color: palette.green),
                        const SizedBox(width: 3),
                        Text(
                          hotel.ratingText,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w700,
                            color: palette.green,
                          ),
                        ),
                      ],
                      if (hotel.ratingText.isNotEmpty && hotel.star.isNotEmpty)
                        Text(
                          " · ",
                          style: TextStyle(
                              fontSize: 12, color: cs.onSurfaceVariant),
                        ),
                      if (hotel.star.isNotEmpty)
                        Text(
                          hotel.star,
                          style: TextStyle(
                            fontSize: 12,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                ],
                if (hotel.address.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 8),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Icon(Icons.place_outlined,
                          size: 14, color: cs.onSurfaceVariant),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Text(
                          hotel.address,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.5,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                if (hotel.near.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 4),
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Icon(Icons.near_me_outlined,
                          size: 14, color: cs.onSurfaceVariant),
                      const SizedBox(width: 4),
                      Expanded(
                        child: Text(
                          hotel.near,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.5,
                            color: cs.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                const SizedBox(height: 14),
                _priceBlock(cs, palette, hotel, data),
                const SizedBox(height: 18),
                _sectionTitle(cs, Icons.meeting_room_outlined, "房型"),
                const SizedBox(height: 8),
                Text(
                  "飞猪列表不提供房型与设施明细；具体房型、含早与取消政策以下单页为准。",
                  style: TextStyle(
                    fontSize: 12,
                    height: 1.55,
                    color: cs.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 10),
                if (hotel.bookingUrl.isNotEmpty)
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton.icon(
                      onPressed: () => LinkUtils.launchExternal(hotel.bookingUrl),
                      style: OutlinedButton.styleFrom(
                        foregroundColor: cs.onSurface,
                        minimumSize: const Size(0, 40),
                        side: BorderSide(
                          color: cs.outlineVariant.withValues(alpha: .6),
                        ),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      icon: const Icon(Icons.open_in_new_rounded, size: 15),
                      label: const Text(
                        "去飞猪看房型与实价",
                        style: TextStyle(
                            fontSize: 12.5, fontWeight: FontWeight.w600),
                      ),
                    ),
                  )
                else
                  Text(
                    "未拿到飞猪详情页链接，可在飞猪搜索「${hotel.name}」。",
                    style: TextStyle(
                      fontSize: 12,
                      height: 1.55,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                const SizedBox(height: 18),
                _sectionTitle(cs, Icons.place_outlined, "位置"),
                const SizedBox(height: 8),
                if (hotel.address.isNotEmpty)
                  Text(
                    hotel.address,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.55,
                      color: cs.onSurface,
                    ),
                  ),
                if (hotel.distanceKm != null) ...<Widget>[
                  const SizedBox(height: 4),
                  Text(
                    "距行程中心 ${hotel.distanceKm!.toStringAsFixed(1)} km（直线距离）",
                    style: TextStyle(
                      fontSize: 12,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                ],
                if (hotel.address.isEmpty && hotel.distanceKm == null)
                  Text(
                    "平台未返回地址。",
                    style: TextStyle(
                      fontSize: 12,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                if (data.note.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 20),
                  Text(
                    data.note,
                    style: TextStyle(
                      fontSize: 10.5,
                      height: 1.5,
                      color: cs.onSurfaceVariant,
                    ),
                  ),
                ],
              ]),
            ),
          ),
        ],
      ),
      bottomNavigationBar: SafeArea(
        top: false,
        child: Container(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
          decoration: BoxDecoration(
            color: cs.surfaceContainerHigh,
            border: Border(
              top: BorderSide(
                color: cs.outlineVariant.withValues(alpha: .35),
              ),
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
                        color: cs.onSurface,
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
                        color: cs.onSurfaceVariant,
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
                  style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _sectionTitle(ColorScheme cs, IconData icon, String title) {
    return Row(
      children: <Widget>[
        Icon(icon, size: 16, color: cs.onSurfaceVariant),
        const SizedBox(width: 6),
        Text(
          title,
          style: TextStyle(
            fontSize: 14,
            fontWeight: FontWeight.w700,
            color: cs.onSurface,
          ),
        ),
      ],
    );
  }

  Widget _priceBlock(
    ColorScheme cs,
    TravelPalette palette,
    TravelHotelOption hotel,
    TravelHotelSelectData data,
  ) {
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: cs.surfaceContainerLow,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: cs.outlineVariant.withValues(alpha: .35),
        ),
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  data.dateLabel,
                  maxLines: 2,
                  style: TextStyle(
                    fontSize: 12.5,
                    height: 1.45,
                    color: cs.onSurface,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  "共 ${data.nights} 晚",
                  style: TextStyle(
                    fontSize: 11,
                    color: cs.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                hotel.total != null ? travelYuan(hotel.total!) : "待核价",
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w800,
                  color: palette.orange,
                ),
              ),
              const SizedBox(height: 2),
              Text(
                hotel.nightly != null
                    ? "${travelYuan(hotel.nightly!)}/晚"
                    : "平台未公布",
                style: TextStyle(
                  fontSize: 10.5,
                  color: cs.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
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
        // 顶部压暗：返回按钮在任何图上都有对比度。
        const IgnorePointer(
          child: DecoratedBox(
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.center,
                colors: <Color>[Color(0x66000000), Color(0x00000000)],
              ),
            ),
          ),
        ),
        if (widget.gallery.length > 1)
          Positioned(
            right: 14,
            bottom: 14,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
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
      ],
    );
  }
}
