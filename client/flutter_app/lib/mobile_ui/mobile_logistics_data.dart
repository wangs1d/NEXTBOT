import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";

/// 动态页「快递/物流」全页数据（2026-12-13 按设计稿图 2 重做）。
///
/// 两个来源，排在一页里、互不重复：
///   1. `parcels.tracked[]` —— 快递追踪器盯着的运单（有状态、节点、坐标、柜机、快递员），
///      详情页据此画「派送中地图卡 + 每单一张卡 + 节点时间轴」；
///   2. `parcels.recent` / `shopping.recent` —— 台账与手机通知里的快递线索（没有单号或
///      没有被追踪的那些），排在追踪卡后面，只读展示。
class LogisticsData {
  const LogisticsData({
    this.tracked = const <TrackedParcel>[],
    this.notices = const <LogisticsNotice>[],
    this.trackingEnabled = false,
    this.provider,
  });

  final List<TrackedParcel> tracked;

  /// 没有单号/没被追踪的取件通知与台账条目
  final List<LogisticsNotice> notices;

  /// 服务端是否配了快递数据源（未配时如实提示，而不是显示一片空白）
  final bool trackingEnabled;

  /// `kuaidi100` / `fixture` / null
  final String? provider;

  /// 派送中的运单（有坐标的那条拿来画地图卡）
  TrackedParcel? get outForDelivery {
    for (final TrackedParcel t in tracked) {
      if (t.status == "out_for_delivery" && !t.pickedUp) return t;
    }
    return null;
  }

  /// 有待取件的运单（地图卡退而求其次用它的坐标）
  TrackedParcel? get awaitingPickup {
    for (final TrackedParcel t in tracked) {
      if (t.status == "awaiting_pickup" && !t.pickedUp) return t;
    }
    return null;
  }

  factory LogisticsData.fromDynamics(Map<String, dynamic> json) {
    final Object? parcels = json["parcels"];
    final Map<String, dynamic> p =
        parcels is Map ? Map<String, dynamic>.from(parcels) : const <String, dynamic>{};
    final List<TrackedParcel> tracked = (p["tracked"] is List ? p["tracked"] as List : const <dynamic>[])
        .whereType<Map>()
        .map((Map m) => TrackedParcel.fromJson(Map<String, dynamic>.from(m)))
        .where((TrackedParcel t) => t.trackingNo.isNotEmpty)
        .toList(growable: false);
    final Set<String> trackedNos = tracked.map((TrackedParcel t) => t.trackingNo.toUpperCase()).toSet();

    // 台账线索：有单号且已被追踪的跳过（同一件事不显示两遍）
    final List<LogisticsNotice> notices = <LogisticsNotice>[];
    final Set<String> seen = <String>{};
    void add(Object? raw, String fallbackTitle) {
      if (raw is! Map) return;
      final Map<String, dynamic> item = Map<String, dynamic>.from(raw);
      final String no = (item["trackingNo"] ?? "").toString().toUpperCase();
      if (no.isNotEmpty && trackedNos.contains(no)) return;
      final String title = (item["title"] ?? fallbackTitle).toString();
      final String pickup = (item["pickupCode"] ?? "").toString();
      final String key = "${no.isEmpty ? title : no}|$pickup";
      if (!seen.add(key)) return;
      notices.add(LogisticsNotice(
        title: title,
        pickupCode: pickup.isEmpty ? null : pickup,
        carrier: (item["carrier"] ?? "").toString().isEmpty ? null : item["carrier"].toString(),
        trackingNo: no.isEmpty ? null : no,
        atMs: (item["occurredAt"] as num?)?.toInt() ?? (item["at"] as num?)?.toInt(),
        resolved: item["resolvedAt"] != null,
      ));
    }

    final Object? recent = p["recent"];
    if (recent is List) {
      for (final Object? r in recent) {
        add(r, "快递动态");
      }
    }
    final Object? shopping = json["shopping"];
    if (shopping is Map && shopping["recent"] is List) {
      for (final Object? r in shopping["recent"] as List) {
        add(r, "物流通知");
      }
    }
    notices.sort((LogisticsNotice a, LogisticsNotice b) => (b.atMs ?? 0).compareTo(a.atMs ?? 0));

    final Object? tracking = p["tracking"];
    final Map<String, dynamic> t =
        tracking is Map ? Map<String, dynamic>.from(tracking) : const <String, dynamic>{};
    return LogisticsData(
      tracked: tracked,
      notices: notices,
      trackingEnabled: t["enabled"] == true,
      provider: (t["provider"] ?? "").toString().isEmpty ? null : t["provider"].toString(),
    );
  }
}

/// 一个被追踪的运单（与服务端 ParcelTrackedView 对齐）。
class TrackedParcel {
  const TrackedParcel({
    required this.trackingNo,
    this.displayNo = "",
    this.carrierName,
    this.carrierCode,
    this.badgeShort = "",
    this.badgeColor,
    this.status = "in_transit",
    this.statusLabel = "",
    this.pickupCode,
    this.pickedUp = false,
    this.lockerName,
    this.lockerAddress,
    this.freeUntil,
    this.latestText,
    this.latestAt,
    this.latestLat,
    this.latestLng,
    this.courierName,
    this.courierPhone,
    this.timeline = const <TrackedNode>[],
  });

  final String trackingNo;
  final String displayNo;
  final String? carrierName;
  final String? carrierCode;
  final String badgeShort;
  final Color? badgeColor;
  final String status;
  final String statusLabel;
  final String? pickupCode;
  final bool pickedUp;
  final String? lockerName;
  final String? lockerAddress;
  final String? freeUntil;
  final String? latestText;
  final String? latestAt;
  final double? latestLat;
  final double? latestLng;
  final String? courierName;
  final String? courierPhone;
  final List<TrackedNode> timeline;

  bool get hasCoord => latestLat != null && latestLng != null;

  factory TrackedParcel.fromJson(Map<String, dynamic> json) {
    final Object? badge = json["badge"];
    String s(Object? v) => v?.toString().trim() ?? "";
    double? d(Object? v) {
      if (v is num) return v.toDouble();
      if (v is String) return double.tryParse(v);
      return null;
    }

    final Object? locker = json["locker"];
    final Object? courier = json["courier"];
    final Object? timeline = json["timeline"];
    return TrackedParcel(
      trackingNo: s(json["trackingNo"]),
      displayNo: s(json["displayNo"]).isEmpty ? s(json["trackingNo"]) : s(json["displayNo"]),
      carrierName: s(json["carrierName"]).isEmpty ? null : s(json["carrierName"]),
      carrierCode: s(json["carrierCode"]).isEmpty ? null : s(json["carrierCode"]),
      badgeShort: badge is Map ? s(badge["short"]) : "",
      badgeColor: badge is Map ? _hex(badge["color"]?.toString()) : null,
      status: s(json["status"]).isEmpty ? "in_transit" : s(json["status"]),
      statusLabel: s(json["statusLabel"]),
      pickupCode: s(json["pickupCode"]).isEmpty ? null : s(json["pickupCode"]),
      pickedUp: json["pickedUp"] == true || s(json["pickedUpAt"]).isNotEmpty,
      lockerName: locker is Map ? (s(locker["name"]).isEmpty ? null : s(locker["name"])) : null,
      lockerAddress: locker is Map ? (s(locker["address"]).isEmpty ? null : s(locker["address"])) : null,
      freeUntil: locker is Map ? (s(locker["freeUntil"]).isEmpty ? null : s(locker["freeUntil"])) : null,
      latestText: s(json["latestText"]).isEmpty ? null : s(json["latestText"]),
      latestAt: s(json["latestAt"]).isEmpty ? null : s(json["latestAt"]),
      latestLat: d(json["latestLat"]),
      latestLng: d(json["latestLng"]),
      courierName: courier is Map ? (s(courier["name"]).isEmpty ? null : s(courier["name"])) : null,
      courierPhone: courier is Map ? (s(courier["phone"]).isEmpty ? null : s(courier["phone"])) : null,
      timeline: (timeline is List ? timeline : const <dynamic>[])
          .whereType<Map>()
          .map((Map m) => TrackedNode(
                at: s(m["at"]),
                text: s(m["text"]),
                area: s(m["area"]).isEmpty ? null : s(m["area"]),
              ))
          .toList(growable: false),
    );
  }
}

class TrackedNode {
  const TrackedNode({required this.at, required this.text, this.area});
  final String at;
  final String text;
  final String? area;
}

/// 只读线索（台账 / 手机通知）
class LogisticsNotice {
  const LogisticsNotice({
    required this.title,
    this.pickupCode,
    this.carrier,
    this.trackingNo,
    this.atMs,
    this.resolved = false,
  });
  final String title;
  final String? pickupCode;
  final String? carrier;
  final String? trackingNo;
  final int? atMs;
  final bool resolved;
}

Color? _hex(String? raw) {
  final String h = (raw ?? "").replaceAll("#", "").trim();
  if (h.length != 6 && h.length != 8) return null;
  final int? v = int.tryParse(h.length == 6 ? "FF$h" : h, radix: 16);
  return v == null ? null : Color(v);
}

/// 拉 `/api/dynamics`（与动态页同一个端点，同一次身份裁决）。
///
/// 打开页面时服务端会顺手唤醒快递扫描器（已过间隔的运单当场重查），
/// 所以这里拉两次：先出已有数据，稍等再拉一次，让刚查出来的状态落屏。
Future<LogisticsData?> fetchLogisticsData({http.Client? client}) async {
  Uri uri() => Uri.parse("${ApiConfig.httpBase}/api/dynamics")
      .replace(queryParameters: const <String, String>{"days": "30", "limit": "20"});

  Future<Map<String, dynamic>> once() async {
    final http.Response res =
        client != null ? await client.get(uri()) : await NbHttp.get(uri());
    if (res.statusCode != 200) {
      throw StateError("动态数据拉取失败（HTTP ${res.statusCode}）");
    }
    return jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
  }

  final Map<String, dynamic> first = await once();
  final LogisticsData data = LogisticsData.fromDynamics(first);
  if (data.tracked.isEmpty) return data;
  // 唤醒后的重查结果：给服务端一点时间（查询是异步的），再拉一次
  await Future<void>.delayed(const Duration(milliseconds: 1200));
  try {
    return LogisticsData.fromDynamics(await once());
  } catch (_) {
    return data;
  }
}
