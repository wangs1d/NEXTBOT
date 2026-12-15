import "dart:async";
import "dart:convert";
import "dart:io" show Directory, File, FileMode, Platform;

import "package:flutter/foundation.dart" show debugPrint, kDebugMode;
import "package:http/http.dart" as http;
import "package:package_info_plus/package_info_plus.dart";

import "../config/api_config.dart";
import "./android_apk_installer.dart";
import "./nb_http.dart";

/// 差量补丁：把「客户端当前版本」的安装包逐字节还原成最新安装包。
/// [baseSize] = 旧包字节数（0 = 服务端未提供，客户端只按实际文件校验）。
class ClientDeltaPatch {
  const ClientDeltaPatch({
    required this.url,
    required this.size,
    required this.sha256,
    this.baseSize = 0,
  });

  final String url;
  final int size;
  final String sha256;
  final int baseSize;

  static ClientDeltaPatch? fromJson(Object? raw) {
    if (raw is! Map<String, dynamic>) return null;
    final String url = raw["url"]?.toString() ?? "";
    final String sha = raw["sha256"]?.toString() ?? "";
    final num? size = raw["size"] is num ? raw["size"] as num : null;
    if (url.isEmpty || sha.isEmpty || size == null || size <= 0) return null;
    final num? baseSize = raw["baseSize"] is num ? raw["baseSize"] as num : null;
    return ClientDeltaPatch(
      url: url,
      size: size.toInt(),
      sha256: sha,
      baseSize: baseSize?.toInt() ?? 0,
    );
  }
}

/// 服务端 `GET /api/client/manifest` 下发的客户端版本清单。
///
/// [channel] 是后期收回 runtime 的总开关：`byok` = 内测期 runtime 随安装包装到
/// 用户机器本地跑（自带 key）；服务器改 `platform` 后客户端下次启动读到即切
/// 统一 API 服务，必要时配合 minVersion 抬升强制淘汰旧版。
class ClientManifest {
  const ClientManifest({
    required this.latest,
    required this.minVersion,
    required this.url,
    required this.notes,
    required this.channel,
    this.sha256 = "",
    this.patches = const <String, ClientDeltaPatch>{},
    this.variants = const <String, AbiVariant>{},
  });

  final String latest;
  final String minVersion;
  final String url;
  final String notes;
  final String channel;

  /// 最新安装包 sha256（空 = 不校验）
  final String sha256;

  /// 差量补丁表：键 = 客户端当前版本（无键 = 该版本只能全量下载）
  final Map<String, ClientDeltaPatch> patches;

  /// 按 ABI 分发的变体（可选）。键 = ABI（arm64-v8a / armeabi-v7a ...），
  /// 每个变体带自己的 url/sha256/patches；老服务端不下发时为空，行为零变化。
  final Map<String, AbiVariant> variants;

  factory ClientManifest.fromJson(Map<String, dynamic> json) {
    final Map<String, ClientDeltaPatch> patches = _parsePatches(json["patches"]);
    final Map<String, AbiVariant> variants = <String, AbiVariant>{};
    final Object? rawVariants = json["variants"];
    if (rawVariants is Map) {
      for (final MapEntry<Object?, Object?> e in rawVariants.entries) {
        final String abi = e.key?.toString().trim() ?? "";
        if (abi.isEmpty || e.value is! Map<String, dynamic>) continue;
        final Map<String, dynamic> v = e.value as Map<String, dynamic>;
        final String url = v["url"]?.toString() ?? "";
        if (url.isEmpty) continue; // 无下载地址的变体不可用，忽略
        variants[abi] = AbiVariant(
          url: url,
          sha256: v["sha256"]?.toString() ?? "",
          patches: _parsePatches(v["patches"]),
        );
      }
    }
    return ClientManifest(
      latest: json["latest"]?.toString() ?? "",
      minVersion: json["minVersion"]?.toString() ?? "",
      url: json["url"]?.toString() ?? "",
      notes: json["notes"]?.toString() ?? "",
      channel: json["channel"]?.toString() ?? "byok",
      sha256: json["sha256"]?.toString() ?? "",
      patches: patches,
      variants: variants,
    );
  }

  static Map<String, ClientDeltaPatch> _parsePatches(Object? raw) {
    final Map<String, ClientDeltaPatch> patches = <String, ClientDeltaPatch>{};
    if (raw is Map) {
      for (final MapEntry<Object?, Object?> e in raw.entries) {
        final ClientDeltaPatch? p = ClientDeltaPatch.fromJson(e.value);
        final String key = e.key?.toString().trim() ?? "";
        if (p != null && key.isNotEmpty) patches[key] = p;
      }
    }
    return patches;
  }

  /// 按设备 ABI 解析出「实际生效」的下载参数：命中变体则替换 url/sha256/patches，
  /// 版本字段（latest/minVersion/notes）始终取主清单——ABI 只影响「下哪个包」。
  /// abi 为空、无匹配变体、或变体缺下载字段时原样返回，保证老包/老清单零影响。
  ClientManifest resolvedForAbi(String abi) {
    final AbiVariant? v = abi.isEmpty ? null : variants[abi];
    if (v == null) return this;
    return ClientManifest(
      latest: latest,
      minVersion: minVersion,
      url: v.url,
      notes: notes,
      channel: channel,
      sha256: v.sha256.isEmpty ? sha256 : v.sha256,
      patches: v.patches.isEmpty ? patches : v.patches,
      variants: const <String, AbiVariant>{},
    );
  }
}

/// 单个 ABI 变体的下载与差量参数。
class AbiVariant {
  const AbiVariant({
    required this.url,
    required this.sha256,
    required this.patches,
  });

  final String url;
  final String sha256;
  final Map<String, ClientDeltaPatch> patches;
}

enum ClientUpdateStatus { upToDate, optionalUpdate, forcedUpdate }

class ClientUpdateCheckResult {
  const ClientUpdateCheckResult({
    required this.status,
    required this.manifest,
    required this.localVersion,
  });

  final ClientUpdateStatus status;
  final ClientManifest manifest;
  final String localVersion;
}

/// 启动版本检查：拉 manifest 并与本地版本（exe 版本资源，源自 pubspec）比对。
///
/// 任何失败（网络/超时/解析/读版本）都返回 null —— fail-open，绝不因服务器
/// 不可达把用户锁在门外；强锁只在「明确拿到清单 && 低于 minVersion && 下载地址
/// 可用」时触发（url 为空时没有升级出口，一律按可继续使用处理）。
/// 复用持久连接：首次 `http.get` 顶层用法每次新建客户端，Windows debug 下
/// 首调含 ~180ms 初始化开销；保活后手动检查稳定在 ~10ms。
final http.Client _updateHttpClient = NbClient();

/// 会话内结果缓存：检查成功过的结果 5 分钟内直接复用，手动「检查更新」
/// 不再等一次网络往返——没有新版本时通知必须立马弹出。缓存随进程存活
/// （重启即空，启动检查会重新填上）；失败不缓存，「重试」永远真查。
ClientUpdateCheckResult? _sessionCache;
DateTime? _sessionCacheAt;
const Duration _sessionCacheTtl = Duration(minutes: 5);

/// 「检查更新」全链路毫秒级 trace：手动检查慢（卡片几秒后才出）时用来定位
/// 卡在哪一环——点击 / 缓存命中 / HTTP 往返 / 读本地版本 / 卡片渲染各自打点。
/// 落盘到 %TEMP%\pai_update_check_trace.log（stderr 被独占重定向、stdout 随
/// 直接启动丢失，控制台类日志在线上形态拿不到）。开销：每次检查 2~5 行
/// 追加写，可忽略；发布构建默认关闭（[traceEnabled]）。
const bool _updateTraceEnabled =
    bool.fromEnvironment("PAI_UPDATE_TRACE", defaultValue: false) || kDebugMode;

void updateCheckTrace(String event) {
  if (!_updateTraceEnabled) return;
  try {
    final DateTime now = DateTime.now();
    final String ts =
        "${now.hour.toString().padLeft(2, "0")}:${now.minute.toString().padLeft(2, "0")}:${now.second.toString().padLeft(2, "0")}.${now.millisecond.toString().padLeft(3, "0")}";
    final File f = File(
        "${Directory.systemTemp.path}\\pai_update_check_trace.log");
    f.writeAsStringSync(
      "$ts $event\n",
      mode: FileMode.append,
      flush: false,
    );
  } catch (_) {
    // trace 永不影响主流程
  }
}

/// [forceRefresh] = 跳过缓存强查一次（失败卡上的「重试」走这条）。
Future<ClientUpdateCheckResult?> checkClientUpdate({bool forceRefresh = false}) async {
  if (!forceRefresh && _sessionCache != null) {
    final Duration age = DateTime.now().difference(_sessionCacheAt!);
    if (age < _sessionCacheTtl) {
      updateCheckTrace("cache-hit age=${age.inMilliseconds}ms");
      if (kDebugMode) {
        debugPrint("[update-check] session cache hit (age=${age.inMilliseconds}ms)");
      }
      return _sessionCache;
    }
    _sessionCache = null; // 过期作废，走下面的真查
  }
  updateCheckTrace(
      "fresh-check begin${forceRefresh ? " (forced)" : ""}${_sessionCache != null ? " (cache-expired)" : " (no-cache)"}");
  final Stopwatch sw = Stopwatch()..start();
  final ClientUpdateCheckResult? result = await _checkClientUpdateUncached();
  if (kDebugMode) {
    debugPrint(
        "[update-check] fresh check took ${sw.elapsedMilliseconds}ms"
        "${forceRefresh ? " (forced)" : ""}");
  }
  updateCheckTrace("fresh-check done status=${result?.status.name ?? "null"} in ${sw.elapsedMilliseconds}ms");
  if (result != null) {
    _sessionCache = result;
    _sessionCacheAt = DateTime.now();
  }
  return result;
}

Future<ClientUpdateCheckResult?> _checkClientUpdateUncached() async {
  // 本机开发构建（Debug flavor）不走发版版本门禁（用户约定 2026-09-28）：
  // 本机跑的永远视为最新，不被公网 manifest 的 latest/minVersion 提醒或强锁。
  // 发给用户的安装包（Release flavor）不受影响，照常比对。
  if (kDebugMode) {
    try {
      final Stopwatch piSw = Stopwatch()..start();
      final PackageInfo info = await PackageInfo.fromPlatform();
      updateCheckTrace("debug-branch packageInfo=${piSw.elapsedMilliseconds}ms v${info.version}");
      return ClientUpdateCheckResult(
        status: ClientUpdateStatus.upToDate,
        manifest: const ClientManifest(
          latest: "",
          minVersion: "",
          url: "",
          notes: "",
          channel: "byok",
        ),
        localVersion: info.version,
      );
    } catch (e) {
      debugPrint("[update-check] debug build read local version failed: $e");
      return null;
    }
  }
  try {
    final Stopwatch httpSw = Stopwatch()..start();
    // 发行版双清单：服务端按 ?edition= 读 client-manifest.<edition>.json（缺失回落主文件）。
    // 平台清单（2026-12-08）：安卓带 ?platform=android 读 client-manifest.android.json
    // ——桌面装 .exe、安卓装 .apk，下载地址不能共用；平台文件缺失时服务端返回空
    // url，客户端按"已最新"处理，不会被引到错误的安装包。
    final String platformQuery =
        Platform.isAndroid ? "&platform=android" : "";
    final http.Response res = await _updateHttpClient
        .get(Uri.parse(
            "${ApiConfig.updateManifestUrl}/api/client/manifest?edition=${ApiConfig.edition}$platformQuery"))
        .timeout(const Duration(seconds: 3));
    updateCheckTrace("http done code=${res.statusCode} in ${httpSw.elapsedMilliseconds}ms url=${Uri.parse("${ApiConfig.updateManifestUrl}/api/client/manifest").host}");
    if (res.statusCode != 200) return null;
    final dynamic body = jsonDecode(utf8.decode(res.bodyBytes));
    if (body is! Map<String, dynamic>) return null;
    ClientManifest manifest = ClientManifest.fromJson(body);
    // 按 ABI 分包：安卓上用设备首选 ABI 从 variants 里挑对应下载包/补丁；
    // 老清单没有 variants 时 resolvedForAbi 原样返回，行为不变。
    if (Platform.isAndroid) {
      final String abi = await AndroidApkInstaller.deviceAbi();
      manifest = manifest.resolvedForAbi(abi);
    }
    if (manifest.latest.isEmpty || manifest.minVersion.isEmpty) return null;

    final Stopwatch piSw = Stopwatch()..start();
    final PackageInfo info = await PackageInfo.fromPlatform();
    updateCheckTrace("release-branch packageInfo=${piSw.elapsedMilliseconds}ms v${info.version}");
    final String local = info.version;

    return ClientUpdateCheckResult(
      status: classifyUpdate(local, manifest),
      manifest: manifest,
      localVersion: local,
    );
  } catch (e) {
    debugPrint("[update-check] failed (fail-open): $e");
    return null;
  }
}

/// 版本比对（纯函数，HTTP 轮询与 wss 推送共用）：
/// 低于 minVersion → 强更（url 空时没有升级出口，按可继续使用处理）；
/// 低于 latest → 可选升级；其余 → 已最新。
ClientUpdateStatus classifyUpdate(String local, ClientManifest manifest) {
  if (manifest.latest.isEmpty || manifest.minVersion.isEmpty) {
    return ClientUpdateStatus.upToDate;
  }
  if (compareVersions(local, manifest.minVersion) < 0) {
    return manifest.url.isEmpty
        ? ClientUpdateStatus.upToDate
        : ClientUpdateStatus.forcedUpdate;
  }
  if (compareVersions(local, manifest.latest) < 0) {
    return manifest.url.isEmpty
        ? ClientUpdateStatus.upToDate
        : ClientUpdateStatus.optionalUpdate;
  }
  return ClientUpdateStatus.upToDate;
}

List<int> _parseVersionSegments(String v) => v
    .trim()
    .split("+")
    .first
    .split(".")
    .map((String s) => int.tryParse(s.trim()) ?? 0)
    .toList();

/// 点分数字版本比较（负数/0/正数），忽略 `+build` 尾缀。
/// 例：`0.1.15` > `0.1.9`（字符串直接比较会得到相反结果）。
int compareVersions(String a, String b) {
  final List<int> pa = _parseVersionSegments(a);
  final List<int> pb = _parseVersionSegments(b);
  final int len = pa.length > pb.length ? pa.length : pb.length;
  for (int i = 0; i < len; i++) {
    final int x = i < pa.length ? pa[i] : 0;
    final int y = i < pb.length ? pb[i] : 0;
    if (x != y) return x.compareTo(y);
  }
  return 0;
}
