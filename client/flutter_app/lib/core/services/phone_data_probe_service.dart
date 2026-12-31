import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter/services.dart";

/// 单个数据源（短信 / 通话记录）的真实可读性探测结果。
///
/// 背景（2026-12-31）：纯血鸿蒙的卓易通容器里，`checkSelfPermission(READ_SMS /
/// READ_CALL_LOG)` 会返回已授予、授权弹窗也能点「允许」，但 ContentProvider
/// 查询恒返回 0 行且不报错——只凭权限态判断会误显示「已连接」，实际一条数据
/// 都读不到。能力页以本探测结果为准区分「已连接」与「授权了但读不到数据」。
@immutable
class PhoneDataProbeResult {
  const PhoneDataProbeResult({
    required this.granted,
    required this.queryOk,
    required this.rowCount,
    this.reason,
    this.containerSuspected = false,
  });

  /// 系统运行时权限是否已授予（与 permission_handler 的判定可能不一致，以原生为准）。
  final bool granted;

  /// ContentProvider 查询是否成功（false 表示抛错/返回 null cursor）。
  final bool queryOk;

  /// 探测查询实际取到的行数（最多 1 行）。
  final int rowCount;

  /// 失败原因（queryOk=false 时的原生错误串）。
  final String? reason;

  /// 已授权但读不到，且设备上连默认短信/拨号应用都不存在 → 疑似容器/受限环境
  /// （如纯血鸿蒙 + 卓易通）。安卓真机不会命中。
  final bool containerSuspected;

  /// 未探测 / 非 Android 平台。
  static const PhoneDataProbeResult unknown = PhoneDataProbeResult(
    granted: false,
    queryOk: false,
    rowCount: 0,
  );

  /// 真正能读到数据：权限已授予 + 查询成功 + 至少 1 行。
  bool get readable => granted && queryOk && rowCount > 0;

  /// 权限已授予但读不到数据（查询返回 0 行或查询失败）。
  bool get grantedButNoData => granted && !readable;
}

/// 短信 + 通话记录两路探测的快照。
@immutable
class PhoneDataProbeSnapshot {
  const PhoneDataProbeSnapshot({required this.sms, required this.callLog});

  final PhoneDataProbeResult sms;
  final PhoneDataProbeResult callLog;

  static const PhoneDataProbeSnapshot unknown = PhoneDataProbeSnapshot(
    sms: PhoneDataProbeResult.unknown,
    callLog: PhoneDataProbeResult.unknown,
  );
}

/// 调原生 `pai/phone_bridge` 的 `probeDataAccess` 做真实可读性探测。
///
/// 仅 Android 生效；其他平台或原生通道不可用时返回 [PhoneDataProbeSnapshot.unknown]。
/// 探测是只读查询（limit=1、sinceMs=0），不写任何数据，可在每次回到能力页时调用。
class PhoneDataProbeService {
  PhoneDataProbeService._();

  static final PhoneDataProbeService instance = PhoneDataProbeService._();

  static const MethodChannel _channel = MethodChannel("pai/phone_bridge");

  Future<PhoneDataProbeSnapshot> probe() async {
    if (!Platform.isAndroid) return PhoneDataProbeSnapshot.unknown;
    try {
      final dynamic raw = await _channel
          .invokeMethod<dynamic>("probeDataAccess")
          .timeout(const Duration(seconds: 3));
      if (raw is! Map) return PhoneDataProbeSnapshot.unknown;
      return PhoneDataProbeSnapshot(
        sms: _parse(raw["sms"]),
        callLog: _parse(raw["callLog"]),
      );
    } catch (e) {
      debugPrint("[PhoneDataProbe] 探测失败: $e");
      return PhoneDataProbeSnapshot.unknown;
    }
  }

  static PhoneDataProbeResult _parse(dynamic raw) {
    if (raw is! Map) return PhoneDataProbeResult.unknown;
    return PhoneDataProbeResult(
      granted: raw["granted"] == true,
      queryOk: raw["queryOk"] == true,
      rowCount: (raw["rowCount"] as num?)?.toInt() ?? 0,
      reason: raw["reason"]?.toString(),
      containerSuspected: raw["containerSuspected"] == true,
    );
  }
}
