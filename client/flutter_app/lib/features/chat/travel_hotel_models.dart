import "../../core/utils/agent_result_parser.dart";

/// 金额展示：`1961` → `¥1,961`（与行程档案的金额口径一致）。
String travelYuan(double value) => "¥${value.round().toString().replaceAllMapped(
      RegExp(r"\B(?=(\d{3})+(?!\d))"),
      (Match _) => ",",
    )}";

/// 住宿选择卡的数据模型（服务端 extra.hotelSelect 原样解析）。
///
/// 数据只来自飞猪 flyai search-hotel 列表：名称/主图/评分/档次/地址/位置卖点/
/// 每晚价/飞猪详情页。房型、设施、图集不在列表字段里——整页里如实引导
/// 「去飞猪看房型」，不编造。体验模式价格脱敏时 nightly=null（待核价）。

class TravelHotelOption {
  const TravelHotelOption({
    required this.name,
    this.image = "",
    this.images = const <String>[],
    this.rating,
    this.star = "",
    this.address = "",
    this.near = "",
    this.brandName = "",
    this.decorationTime = "",
    this.interestsPoi = "",
    this.category = "",
    this.categoryLabel = "",
    this.latitude,
    this.longitude,
    this.distanceKm,
    this.nightly,
    this.total,
    this.bookingUrl = "",
    this.fromPlan = false,
  });

  factory TravelHotelOption.fromJson(Map<String, dynamic> json) {
    double? d(String key) {
      final Object? v = json[key];
      if (v is num) return v.toDouble();
      return double.tryParse(v?.toString() ?? "");
    }

    final List<String> images = <String>[
      for (final Object? u in (json["images"] as List<dynamic>? ?? const <dynamic>[]))
        if (u?.toString().trim().isNotEmpty ?? false) u.toString(),
    ];
    final String image = json["image"]?.toString() ?? "";
    return TravelHotelOption(
      name: json["name"]?.toString() ?? "",
      image: image,
      images: images,
      rating: d("rating"),
      star: json["star"]?.toString() ?? "",
      address: json["address"]?.toString() ?? "",
      near: json["near"]?.toString() ?? "",
      brandName: json["brandName"]?.toString() ?? "",
      decorationTime: json["decorationTime"]?.toString() ?? "",
      interestsPoi: json["interestsPoi"]?.toString() ?? "",
      category: json["category"]?.toString() ?? "",
      categoryLabel: json["categoryLabel"]?.toString() ?? "",
      latitude: d("latitude"),
      longitude: d("longitude"),
      distanceKm: d("distanceKm"),
      nightly: d("nightly"),
      total: d("total"),
      bookingUrl: json["bookingUrl"]?.toString() ?? "",
      fromPlan: json["fromPlan"] == true,
    );
  }

  final String name;
  final String image;
  final List<String> images;
  final double? rating;
  final String star;
  final String address;

  /// 位置卖点（如「近宽窄巷子景区」）
  final String near;

  /// 酒店品牌（飞猪 brandName，平台给了才有）
  final String brandName;

  /// 酒店装修/开业时间原文（飞猪 decorationTime）
  final String decorationTime;

  /// 飞猪周边卖点（interestsPoi，如「近喀纳斯禾木山庄」）
  final String interestsPoi;

  /// 住宿类型：homestay（民宿/客栈）/ hotel（酒店）
  final String category;
  final String categoryLabel;

  final double? latitude;
  final double? longitude;

  /// 到行程中心的直线距离（公里）
  final double? distanceKm;

  /// 每晚价；null=平台未公布（待核价）
  final double? nightly;

  /// 住宿总价（每晚 × 晚数）；null=待核价
  final double? total;
  final String bookingUrl;

  /// 行程里本来就排了这家
  final bool fromPlan;

  /// 整页图集（首图在前；没有主图时为空）
  List<String> get gallery {
    final List<String> out = <String>[];
    if (image.isNotEmpty) out.add(image);
    for (final String u in images) {
      if (!out.contains(u)) out.add(u);
    }
    return out;
  }

  /// 行内副标题：档次 / 位置卖点 · 距行程中心 X km
  String get metaLine {
    final List<String> parts = <String>[];
    final String area = star.isNotEmpty ? star : near;
    if (area.isNotEmpty) parts.add(area);
    if (distanceKm != null) {
      parts.add("距行程中心 ${distanceKm!.toStringAsFixed(1)} km");
    }
    if (parts.isEmpty && address.isNotEmpty) return address;
    return parts.join(" · ");
  }

  /// 「4.8 分」；平台没给评分就不显示。
  String get ratingText =>
      rating != null && rating! > 0 ? "${rating!.toStringAsFixed(1)} 分" : "";

  /// 装修时间展示：`2025-11-12` → `2025年11月`；`2021` → `2021年`。
  String get decorationText {
    final String raw = decorationTime.trim();
    if (raw.isEmpty) return "";
    final RegExpMatch? m = RegExp(r"^(\d{4})(?:-(\d{1,2}))?").firstMatch(raw);
    if (m == null) return raw;
    final String month = m.group(2) ?? "";
    return month.isEmpty ? "${m.group(1)}年" : "${m.group(1)}年${int.parse(month)}月";
  }

  bool get hasCoordinates => latitude != null && longitude != null;
}

class TravelHotelSelectData {
  const TravelHotelSelectData({
    required this.destination,
    required this.checkIn,
    required this.checkOut,
    required this.nights,
    required this.dateLabel,
    required this.pricePending,
    required this.note,
    required this.hotels,
    this.selectable = true,
  });

  factory TravelHotelSelectData.fromJson(Map<String, dynamic> json) {
    return TravelHotelSelectData(
      destination: json["destination"]?.toString() ?? "",
      checkIn: json["checkIn"]?.toString() ?? "",
      checkOut: json["checkOut"]?.toString() ?? "",
      nights: (json["nights"] as num?)?.toInt() ?? 1,
      dateLabel: json["dateLabel"]?.toString() ?? "",
      pricePending: json["pricePending"] == true,
      note: json["note"]?.toString() ?? "",
      // 缺省 true（行程定稿后的住宿选择卡）；查价结果卡显式 false = 只读浏览
      selectable: json["selectable"] != false,
      hotels: <TravelHotelOption>[
        for (final Object? h in (json["hotels"] as List<dynamic>? ?? const <dynamic>[]))
          if (h is Map<String, dynamic>) TravelHotelOption.fromJson(h),
      ].where((TravelHotelOption h) => h.name.isNotEmpty).toList(),
    );
  }

  final String destination;
  final String checkIn;
  final String checkOut;
  final int nights;
  final String dateLabel;
  final bool pricePending;
  final String note;
  final List<TravelHotelOption> hotels;

  /// 是否进入「选这家/跳过住宿」回传流程；false 时只浏览看价、可进详情页
  final bool selectable;

  /// 来自卡片载荷；载荷缺失（历史消息/旧服务端）返回 null。
  static TravelHotelSelectData? from(AgentResultData data) {
    final Object? raw = data.extra?["hotelSelect"];
    if (raw is! Map<String, dynamic>) return null;
    final TravelHotelSelectData parsed = TravelHotelSelectData.fromJson(raw);
    return parsed.hotels.isEmpty ? null : parsed;
  }
}
