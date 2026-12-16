import "dart:async";
import "dart:convert";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:http/http.dart" as http;
import "package:path_provider/path_provider.dart";

import "../core/config/api_config.dart";
import "../core/services/access_auth_api.dart";
import "../core/services/nb_http.dart";

/// 「服务接入」页快照缓存（按 actor 隔离）。
///
/// 页面进入时先用本机快照秒开，再在后台静默刷新；主壳启动时提前拉一次，
/// 避免每次点进页面都要转圈等接口。缓存里不含任何密钥（服务配置只含尾号、
/// 音色列表与目录都是公开/平台数据），且用 actorId 绑定，换号不会串数据。
class ServiceAccessSnapshot {
  const ServiceAccessSnapshot({
    required this.actorId,
    required this.serviceConfig,
    required this.providers,
    required this.ttsVoices,
    required this.selectedVoiceId,
    this.ttsError,
    required this.fetchedAt,
  });

  final String actorId;
  final Map<String, dynamic> serviceConfig;
  final List<Map<String, dynamic>> providers;
  final List<Map<String, dynamic>> ttsVoices;
  final String? selectedVoiceId;
  final String? ttsError;
  final DateTime fetchedAt;

  Map<String, dynamic> toJson() => <String, dynamic>{
        "actorId": actorId,
        "serviceConfig": serviceConfig,
        "providers": providers,
        "ttsVoices": ttsVoices,
        "selectedVoiceId": selectedVoiceId,
        "ttsError": ttsError,
        "fetchedAt": fetchedAt.toIso8601String(),
      };

  static ServiceAccessSnapshot? fromJson(Map<String, dynamic> json) {
    final String actorId = json["actorId"]?.toString() ?? "";
    if (actorId.isEmpty) return null;
    final Map<String, dynamic>? cfg =
        json["serviceConfig"] is Map<String, dynamic>
            ? json["serviceConfig"] as Map<String, dynamic>
            : null;
    if (cfg == null) return null;
    List<Map<String, dynamic>> listOf(Object? raw) =>
        ((raw as List<dynamic>?) ?? const <dynamic>[])
            .whereType<Map<String, dynamic>>()
            .toList();
    return ServiceAccessSnapshot(
      actorId: actorId,
      serviceConfig: cfg,
      providers: listOf(json["providers"]),
      ttsVoices: listOf(json["ttsVoices"]),
      selectedVoiceId: json["selectedVoiceId"]?.toString(),
      ttsError: json["ttsError"]?.toString(),
      fetchedAt:
          DateTime.tryParse(json["fetchedAt"]?.toString() ?? "") ??
              DateTime.fromMillisecondsSinceEpoch(0),
    );
  }
}

class MobileServiceAccessPrefetch {
  MobileServiceAccessPrefetch._();

  static final MobileServiceAccessPrefetch instance =
      MobileServiceAccessPrefetch._();

  static const String _fileName = "service_access_cache.json";
  static const String _previewDirName = "tts_previews";
  static const Duration _freshWindow = Duration(seconds: 20);

  String? _actorId;
  ServiceAccessSnapshot? _snapshot;
  Future<ServiceAccessSnapshot?>? _inflight;
  final Map<String, Future<File?>> _previewInflight =
      <String, Future<File?>>{};

  static bool _validVoiceId(String voiceId) =>
      RegExp(r"^[A-Za-z0-9_-]{1,128}$").hasMatch(voiceId);

  Future<Directory?> _previewDir() async {
    try {
      final Directory base = await getApplicationSupportDirectory();
      final Directory dir = Directory(
        "${base.path}${Platform.pathSeparator}$_previewDirName",
      );
      if (!dir.existsSync()) dir.createSync(recursive: true);
      return dir;
    } catch (e) {
      debugPrint("[ServiceAccessCache] 试听缓存目录不可用: $e");
      return null;
    }
  }

  /// 已落盘的试听音频文件；没有或文件不完整返回 null。
  Future<File?> cachedPreviewFile(String voiceId) async {
    if (!_validVoiceId(voiceId)) return null;
    try {
      final Directory? dir = await _previewDir();
      if (dir == null) return null;
      final File file = File(
        "${dir.path}${Platform.pathSeparator}$voiceId.mp3",
      );
      if (await file.exists() && await file.length() > 1024) return file;
    } catch (_) {}
    return null;
  }

  /// 下载并持久化试听音频（已缓存直接返回本地文件；同一音色并发去重）。
  Future<File?> downloadPreview(String voiceId) {
    if (!_validVoiceId(voiceId)) {
      return Future<File?>.error(Exception("voiceId 格式非法"));
    }
    final Future<File?>? existing = _previewInflight[voiceId];
    if (existing != null) return existing;
    late final Future<File?> task;
    task = _downloadPreviewNow(voiceId).whenComplete(() {
      if (identical(_previewInflight[voiceId], task)) {
        _previewInflight.remove(voiceId);
      }
    });
    _previewInflight[voiceId] = task;
    return task;
  }

  Future<File?> _downloadPreviewNow(String voiceId) async {
    final File? cached = await cachedPreviewFile(voiceId);
    if (cached != null) return cached;
    final http.Client client = NbClient();
    try {
      final http.Response res = await client
          .get(
            _authed("/api/tts/voices/${Uri.encodeComponent(voiceId)}/preview"),
            headers: AccessCredentialStore.instance.authHeaders,
          )
          .timeout(const Duration(seconds: 30));
      if (res.statusCode != 200 || res.bodyBytes.isEmpty) {
        String err = "试听音频获取失败（HTTP ${res.statusCode}）";
        try {
          final Object decoded = jsonDecode(utf8.decode(res.bodyBytes));
          if (decoded is Map && decoded["error"] != null) {
            err = decoded["error"].toString();
          }
        } catch (_) {}
        throw Exception(err);
      }
      final Directory? dir = await _previewDir();
      if (dir == null) throw Exception("试听缓存目录不可用");
      final File file = File(
        "${dir.path}${Platform.pathSeparator}$voiceId.mp3",
      );
      final File tmp = File("${file.path}.tmp");
      await tmp.writeAsBytes(res.bodyBytes, flush: true);
      if (await file.exists()) await file.delete();
      await tmp.rename(file.path);
      return file;
    } finally {
      client.close();
    }
  }

  /// 后台把所有音色试听音频提前缓存到本机，点试听时直接本地播放不等待。
  Future<void> preloadPreviews(Iterable<String> voiceIds) async {
    final List<String> ids = voiceIds
        .map((String id) => id.trim())
        .where(_validVoiceId)
        .toSet()
        .toList();
    if (ids.isEmpty) return;
    await Future.wait(ids.map((String id) async {
      try {
        await downloadPreview(id);
      } catch (e) {
        debugPrint("[ServiceAccessCache] 试听预加载失败($id): $e");
      }
    }));
  }

  /// 同步取当前 actor 的内存快照（页面 initState 首帧即可用）。
  ServiceAccessSnapshot? snapshotForCurrentActor() {
    final String actorId = ApiConfig.effectiveActorId;
    if (_actorId == actorId && _snapshot != null) return _snapshot;
    return null;
  }

  /// 读本机磁盘快照；actor 不匹配直接忽略（不把上一个账号的页面数据给下一位）。
  Future<ServiceAccessSnapshot?> loadDisk() async {
    final String actorId = ApiConfig.effectiveActorId;
    if (_actorId == actorId && _snapshot != null) return _snapshot;
    try {
      final Directory dir = await getApplicationSupportDirectory();
      final File file = File("${dir.path}${Platform.pathSeparator}$_fileName");
      if (!await file.exists()) return null;
      final Object? decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map<String, dynamic>) return null;
      final ServiceAccessSnapshot? snap = ServiceAccessSnapshot.fromJson(decoded);
      if (snap == null || snap.actorId != actorId) return null;
      _actorId = actorId;
      _snapshot = snap;
      return snap;
    } catch (e) {
      debugPrint("[ServiceAccessCache] 读取缓存失败（忽略）: $e");
      return null;
    }
  }

  /// 保存音色成功后先更新本机快照，下次进入页面直接显示新选择（不等下次刷新）。
  Future<void> rememberSelectedVoice(String voiceId) async {
    final String actorId = ApiConfig.effectiveActorId;
    ServiceAccessSnapshot? snap =
        _actorId == actorId ? _snapshot : await loadDisk();
    if (snap == null || snap.actorId != actorId) return;
    if (snap.selectedVoiceId == voiceId) return;
    final ServiceAccessSnapshot updated = ServiceAccessSnapshot(
      actorId: snap.actorId,
      serviceConfig: snap.serviceConfig,
      providers: snap.providers,
      ttsVoices: snap.ttsVoices,
      selectedVoiceId: voiceId,
      ttsError: snap.ttsError,
      fetchedAt: snap.fetchedAt,
    );
    _actorId = actorId;
    _snapshot = updated;
    await _writeDisk(updated);
  }

  /// 后台预热（主壳/我的页进入时调用）：先读缓存，再拉最新一份。
  Future<void> warm() async {
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    final ServiceAccessSnapshot? cached = await loadDisk();
    if (cached != null) {
      // 登录后即使元数据还在新鲜期，也补齐缺失的试听音频（已有文件会直接跳过）。
      unawaited(preloadPreviews(
        cached.ttsVoices
            .map((Map<String, dynamic> v) => v["voiceId"]?.toString() ?? ""),
      ));
      if (DateTime.now().difference(cached.fetchedAt) < _freshWindow) {
        return;
      }
    }
    try {
      await fetchAndStore();
    } catch (e) {
      debugPrint("[ServiceAccessCache] 预热失败（保留旧缓存）: $e");
    }
  }

  /// 拉最新快照并落盘（并发调用复用同一个请求）。
  Future<ServiceAccessSnapshot?> fetchAndStore() {
    final Future<ServiceAccessSnapshot?>? existing = _inflight;
    if (existing != null) return existing;
    late final Future<ServiceAccessSnapshot?> task;
    task = _fetchAndStore().whenComplete(() {
      if (identical(_inflight, task)) _inflight = null;
    });
    _inflight = task;
    return task;
  }

  Uri _authed(String path) => Uri.parse("${ApiConfig.httpBase}$path")
      .replace(queryParameters: ApiConfig.accountAuthQuery);

  Future<ServiceAccessSnapshot?> _fetchAndStore() async {
    final String actorId = ApiConfig.effectiveActorId;
    final http.Client client = NbClient();
    try {
      final List<http.Response> responses =
          await Future.wait(<Future<http.Response>>[
        client
            .get(_authed("/api/service-config"),
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15)),
        client
            .get(_authed("/api/model-providers"),
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15)),
        client
            .get(_authed("/api/tts/voices"),
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15)),
      ]);

      final Map<String, dynamic> cfg =
          jsonDecode(responses[0].body) as Map<String, dynamic>;
      if (cfg["ok"] != true) {
        throw Exception(cfg["error"]?.toString() ?? "读取服务配置失败");
      }

      List<Map<String, dynamic>> providers = const <Map<String, dynamic>>[];
      if (responses[1].statusCode == 200) {
        final Map<String, dynamic> catalog =
            jsonDecode(responses[1].body) as Map<String, dynamic>;
        providers =
            ((catalog["providers"] as List<dynamic>?) ?? const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .toList();
      }

      List<Map<String, dynamic>> ttsVoices = const <Map<String, dynamic>>[];
      String? ttsSelectedVoiceId;
      String? ttsError;
      if (responses[2].statusCode == 200) {
        final Map<String, dynamic> voiceCatalog =
            jsonDecode(responses[2].body) as Map<String, dynamic>;
        if (voiceCatalog["ok"] == true) {
          ttsVoices =
              ((voiceCatalog["voices"] as List<dynamic>?) ?? const <dynamic>[])
                  .whereType<Map<String, dynamic>>()
                  .toList();
          ttsSelectedVoiceId = voiceCatalog["selectedVoiceId"]?.toString();
        } else {
          ttsError = voiceCatalog["error"]?.toString() ?? "音色列表加载失败";
        }
      } else {
        ttsError = "音色列表加载失败（HTTP ${responses[2].statusCode}）";
      }

      // 请求期间切换了账号：不落盘、不污染内存，避免串人。
      if (ApiConfig.effectiveActorId != actorId) return null;

      final ServiceAccessSnapshot snap = ServiceAccessSnapshot(
        actorId: actorId,
        serviceConfig: cfg,
        providers: providers,
        ttsVoices: ttsVoices,
        selectedVoiceId: ttsSelectedVoiceId,
        ttsError: ttsError,
        fetchedAt: DateTime.now(),
      );
      _actorId = actorId;
      _snapshot = snap;
      await _writeDisk(snap);
      // 不等页面打开：音色列表拿到后顺手把 5 段试听音频也提前缓存好。
      unawaited(preloadPreviews(
        snap.ttsVoices
            .map((Map<String, dynamic> v) => v["voiceId"]?.toString() ?? ""),
      ));
      return snap;
    } finally {
      client.close();
    }
  }

  Future<void> _writeDisk(ServiceAccessSnapshot snap) async {
    try {
      final Directory dir = await getApplicationSupportDirectory();
      final File tmp = File(
        "${dir.path}${Platform.pathSeparator}$_fileName.tmp",
      );
      final File file = File(
        "${dir.path}${Platform.pathSeparator}$_fileName",
      );
      await tmp.writeAsString(jsonEncode(snap.toJson()), flush: true);
      if (await file.exists()) await file.delete();
      await tmp.rename(file.path);
    } catch (e) {
      debugPrint("[ServiceAccessCache] 写入缓存失败（忽略）: $e");
    }
  }
}