import "package:flutter/material.dart";

import "../../core/utils/link_utils.dart";
import "ride_map_3d_view.dart";
import "travel_hotel_models.dart";

/// 酒店位置地图页：沿用站内已接入的高德 3D 地图（RideMap3dView / picker.html），
/// 在真实坐标上打一个酒店 POI 标注并居中显示；地图不可用时降级为地址卡片 +
/// 高德网页/App 入口，不留灰屏。
class TravelHotelMapPage extends StatefulWidget {
  const TravelHotelMapPage({super.key, required this.hotel});

  final TravelHotelOption hotel;

  @override
  State<TravelHotelMapPage> createState() => _TravelHotelMapPageState();
}

class _TravelHotelMapPageState extends State<TravelHotelMapPage> {
  bool _mapFailed = false;

  String get _amapUri {
    final TravelHotelOption h = widget.hotel;
    if (h.hasCoordinates) {
      return "https://uri.amap.com/marker?position=${h.longitude},${h.latitude}"
          "&name=${Uri.encodeComponent(h.name)}&src=Nextbot&coordinate=gaode&callnative=1";
    }
    return "https://uri.amap.com/search?keyword=${Uri.encodeComponent("${h.name} ${h.address}")}";
  }

  void _openExternal() {
    LinkUtils.launchExternal(_amapUri);
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final TravelHotelOption hotel = widget.hotel;
    final bool hasMap = hotel.hasCoordinates && !_mapFailed;
    return Scaffold(
      backgroundColor: cs.surface,
      appBar: AppBar(
        backgroundColor: cs.surface,
        surfaceTintColor: Colors.transparent,
        title: const Text(
          "酒店位置",
          style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
        ),
      ),
      body: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (hasMap)
            RideMap3dView(
              mode: "pickup",
              center: (lat: hotel.latitude!, lng: hotel.longitude!),
              candidates: <RideMapCandidate>[
                RideMapCandidate(
                  name: hotel.name,
                  lat: hotel.latitude!,
                  lng: hotel.longitude!,
                  address: hotel.address,
                ),
              ],
              snapRadiusM: 0,
              onSelect: (RideMapPick _) {},
              onFailed: () {
                if (mounted) setState(() => _mapFailed = true);
              },
            )
          else
            _fallback(cs, hotel),
          Positioned(
            left: 12,
            right: 12,
            bottom: 12,
            child: SafeArea(
              top: false,
              child: Container(
                padding: const EdgeInsets.fromLTRB(14, 12, 12, 12),
                decoration: BoxDecoration(
                  color: cs.surfaceContainerHigh,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: cs.outline.withValues(alpha: .22)),
                  boxShadow: const <BoxShadow>[
                    BoxShadow(
                      color: Color(0x33000000),
                      blurRadius: 16,
                      offset: Offset(0, 4),
                    ),
                  ],
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Icon(Icons.place_rounded, size: 20, color: cs.primary),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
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
                          if (hotel.address.isNotEmpty) ...<Widget>[
                            const SizedBox(height: 4),
                            Text(
                              hotel.address,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12,
                                height: 1.45,
                                color: cs.onSurfaceVariant,
                              ),
                            ),
                          ],
                          const SizedBox(height: 8),
                          Align(
                            alignment: Alignment.centerLeft,
                            child: OutlinedButton.icon(
                              onPressed: _openExternal,
                              style: OutlinedButton.styleFrom(
                                foregroundColor: cs.onSurface,
                                minimumSize: const Size(0, 34),
                                padding: const EdgeInsets.symmetric(horizontal: 10),
                                visualDensity: VisualDensity.compact,
                                side: BorderSide(
                                  color: cs.outlineVariant.withValues(alpha: .6),
                                ),
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(9),
                                ),
                              ),
                              icon: const Icon(Icons.open_in_new_rounded, size: 14),
                              label: const Text(
                                "用高德地图打开",
                                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _fallback(ColorScheme cs, TravelHotelOption hotel) {
    return Container(
      color: cs.surfaceContainerLow,
      alignment: Alignment.center,
      padding: const EdgeInsets.fromLTRB(24, 24, 24, 160),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.map_outlined, size: 42, color: cs.outlineVariant),
          const SizedBox(height: 10),
          Text(
            hotel.hasCoordinates ? "地图加载失败，可点下方按钮用高德地图查看" : "平台未返回该酒店的坐标",
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 12.5, height: 1.5, color: cs.onSurfaceVariant),
          ),
        ],
      ),
    );
  }
}
