import "dart:convert";
import "dart:io" show File;

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "digital_human_avatar_store.dart";
import "digital_human_service_gate.dart";

/// 数字人服务引擎状态（/api/health）。
///
/// 服务端头像只存在内存里（隐私要求：磁盘不落任何头像图片），进程一换就
/// 回到空载；客户端本地保存的头像才是持久事实源。
enum DigitalHumanEngineState {
  /// 服务未起 / 网络不可达（可能随后端仍在启动）
  unreachable,

  /// 服务已起但引擎为空（engine=null）：需要客户端把本地头像同步过去
  empty,

  /// 引擎就绪（头像已加载）
  ready,
}

class DigitalHumanAvatarJob {
  const DigitalHumanAvatarJob({
    required this.state,
    required this.progress,
    required this.message,
  });

  final String state;
  final int progress;
  final String message;

  bool get isReady => state == "ready";
  bool get isError => state == "error";
}

class DigitalHumanAvatarApi {
  DigitalHumanAvatarApi({String? baseUrl, http.Client? client})
      : _baseUrl = baseUrl ?? ApiConfig.digitalHumanBase,
        _client = client ?? http.Client();

  final String _baseUrl;
  final http.Client _client;

  Future<String> upload(List<int> bytes, String fileName) async {
    final Uri uri = Uri.parse("$_baseUrl/api/avatar");
    final http.MultipartRequest request = http.MultipartRequest("POST", uri)
      ..files.add(http.MultipartFile.fromBytes(
        "file",
        bytes,
        filename: fileName,
      ));
    final http.StreamedResponse response =
        await _client.send(request).timeout(const Duration(seconds: 60));
    final String body = utf8.decode(await response.stream.toBytes());
    if (response.statusCode != 200) {
      throw StateError(_httpErrorMessage(response.statusCode, body));
    }
    final Map<String, dynamic> data =
        jsonDecode(body) as Map<String, dynamic>;
    if (data["ok"] != true) {
      throw StateError(_message(data) ?? "头像上传失败");
    }
    final Object? job = data["job"];
    if (job is! String || job.isEmpty) {
      throw StateError("头像服务未返回任务号");
    }
    return job;
  }

  Future<DigitalHumanAvatarJob> status(String jobId) async {
    final Uri uri = Uri.parse("$_baseUrl/api/avatar/status/$jobId");
    final http.Response response =
        await _client.get(uri).timeout(const Duration(seconds: 15));
    final String body = utf8.decode(response.bodyBytes);
    if (response.statusCode != 200) {
      throw StateError(_httpErrorMessage(response.statusCode, body));
    }
    final Map<String, dynamic> data =
        jsonDecode(body) as Map<String, dynamic>;
    return DigitalHumanAvatarJob(
      state: (data["state"] ?? "").toString(),
      progress: (data["progress"] as num?)?.round() ?? 0,
      message: _message(data) ?? "处理中…",
    );
  }

  /// 服务引擎状态：空载时需要重新同步头像。
  Future<DigitalHumanEngineState> engineState() async {
    try {
      final http.Response response = await _client
          .get(Uri.parse("$_baseUrl/api/health"))
          .timeout(const Duration(seconds: 3));
      if (response.statusCode != 200) return DigitalHumanEngineState.unreachable;
      final Object? data =
          jsonDecode(utf8.decode(response.bodyBytes));
      final Object? engine = data is Map ? data["engine"] : null;
      if (engine is Map && engine["ready"] == true) {
        return DigitalHumanEngineState.ready;
      }
      return DigitalHumanEngineState.empty;
    } catch (_) {
      return DigitalHumanEngineState.unreachable;
    }
  }

  void close() => _client.close();

  /// 换头像失败的**用户可见文案**（2026-12-07）。
  ///
  /// 底层 SocketException/ClientException/TimeoutException 原样吐给用户
  /// 只会是一坨 errno 103 之类的噪音（换头像卡转圈时尤其伤观感）。这里
  /// 统一收口：业务校验错误（StateError，服务端 message）原样透传；
  /// 连接层故障统一译成「已保存本地 + 会自动同步」的安抚话术——本地与
  /// 云端在 try 的第一步就已落盘，失败只发生在推 GPU 服务这一步。
  static String friendlyError(Object error) {
    if (error is StateError) return error.message;
    final String text = error.toString();
    const List<String> networkSignals = <String>[
      "SocketException",
      "ClientException",
      "TimeoutException",
      "HandshakeException",
      "Connection refused",
      "Connection reset",
    ];
    for (final String signal in networkSignals) {
      if (text.contains(signal)) {
        return "数字人服务暂时不可用，头像已保存在本地，稍后会自动同步";
      }
    }
    return text;
  }

  /// 非 200 响应文案：优先取服务端 JSON 里的 message/detail；纯文本错误体
  /// （网关/框架的 "Internal Server Error"）给带状态码的兜底，绝不再让
  /// jsonDecode 把错误体当 JSON 解析成 FormatException。
  static String _httpErrorMessage(int statusCode, String body) {
    try {
      final Object? decoded = jsonDecode(body);
      if (decoded is Map) {
        final String? message = _message(Map<String, dynamic>.from(decoded));
        if (message != null && message.isNotEmpty) return message;
      }
    } catch (_) {
      // 非 JSON 错误体：走兜底文案
    }
    return "数字人服务异常（HTTP $statusCode）";
  }

  static String? _message(Map<String, dynamic> data) {
    final Object? message = data["message"];
    if (message is String && message.isNotEmpty) return message;
    final Object? detail = data["detail"];
    return detail?.toString();
  }
}

/// 把「客户端本地保存的头像」同步到数字人服务。
///
/// 这是头像落地的唯一主动路径：服务端不持久化头像（反过来，客户端本地文件
/// 才是事实源）。应用启动、后端/数字人进程重启后都必须调用一次，否则新起的
/// 服务永远是空载、画面只剩静态图（此前只有「换头像」按钮才上传，冷启动
/// 后没人补这一步 → 数字人不动）。
class DigitalHumanAvatarSync {
  DigitalHumanAvatarSync._();

  // 服务冷启动要先加载模型权重（~20s 骨架）+ 上传后注册头像（~10s），
  // 旧值 30s 比真实关键路径还短：超时后又被 30s 冷却挡住，用户看到的是
  // 「数字人一直不动、好像没启动」。窗口放到 120s，冷却降到 10s。
  static const Duration _retryCooldown = Duration(seconds: 10);
  static const Duration _serviceWait = Duration(seconds: 120);

  static Future<void>? _inFlight;
  static DateTime? _lastAttempt;

  /// 确保服务当前使用本地保存的头像。
  ///
  /// - 引擎已就绪 / 没有本地头像 / 服务长期不可达 → 直接返回；
  /// - 服务空载 → 上传本地头像并等重建完成（静默，不阻塞调用方）。
  /// 同一时刻只跑一份，失败后 30s 内不重复尝试。
  static Future<void> ensure() {
    final Future<void>? running = _inFlight;
    if (running != null) return running;
    final DateTime now = DateTime.now();
    final DateTime? last = _lastAttempt;
    if (last != null && now.difference(last) < _retryCooldown) {
      return Future<void>.value();
    }
    _lastAttempt = now;
    final Future<void> future = _run();
    _inFlight = future;
    return future.whenComplete(() => _inFlight = null);
  }

  static Future<void> _run() async {
    // 按需生命周期的服务默认不常驻：没有界面在占用名额时直接返回，不空等 120s。
    if (!DigitalHumanServiceGate.hasHolders) return;
    // 冷启动时本地头像扫描是异步的：先等它，避免误判「没换过头像」。
    await DigitalHumanAvatarStore.instance.ready;
    if (!DigitalHumanServiceGate.hasHolders) return;
    final String? path = DigitalHumanAvatarStore.instance.currentPath;
    if (path == null) return; // 没换过头像：保持内置静态形象
    final File file = File(path);
    if (!await file.exists()) return;

    final DigitalHumanAvatarApi api = DigitalHumanAvatarApi();
    try {
      // 服务可能还在随后端启动：先等它至少能回 health（骨架模式下最多 120s）。
      DigitalHumanEngineState state = DigitalHumanEngineState.unreachable;
      final DateTime deadline = DateTime.now().add(_serviceWait);
      while (DateTime.now().isBefore(deadline)) {
        // 使用名额已释放（界面关闭/退后台）：立刻停止空等，服务随后会被回收。
        if (!DigitalHumanServiceGate.hasHolders) return;
        state = await api.engineState();
        if (state != DigitalHumanEngineState.unreachable) break;
        await Future<void>.delayed(const Duration(seconds: 1));
      }
      // 到点仍不可达 = 服务真没起（或本机没有 GPU 环境）：本轮放弃，
      // 短冷却后由下一次触发重试。绝不能再把 unreachable 当「已就绪」
      // 直接 return——那会让空载服务永远等不到头像，画面一直静止。
      if (state == DigitalHumanEngineState.unreachable) return;
      if (state == DigitalHumanEngineState.ready) return;

      final String job = await api.upload(
        await file.readAsBytes(),
        file.uri.pathSegments.isEmpty ? "avatar.png" : file.uri.pathSegments.last,
      );
      // 引擎重建约 15-25s；就绪后 WS 重连自动拿到帧，这里只等任务结束。
      for (int attempt = 0; attempt < 300; attempt++) {
        await Future<void>.delayed(const Duration(milliseconds: 800));
        final DigitalHumanAvatarJob status = await api.status(job);
        if (status.isReady || status.isError) {
          // 重建成功后顺手把服务端抠好的静态素材拉回本地（2026-12-04
          // 更换历史定调）：素材落本地，静态展示不再依赖服务在线，RTC
          // 通道没跑起来（iOS/直播开关关）也能拿到同一张抠图。
          if (status.isReady) await _pullCutout(api);
          return;
        }
      }
    } catch (_) {
      // 服务未就绪 / 网络抖动：冷却结束后下一次触发再试
    } finally {
      api.close();
    }
  }

  /// 把服务端当前（刚重建完成、即本机原图）的抠图素材拉回本地历史。
  ///
  /// 只在「本机刚上传重建成功」后调用——此时服务端头像与本机原图同源，
  /// 拉回来的抠图必然对应本地哈希，不会串到别人设备刚换的形象。
  static Future<void> _pullCutout(DigitalHumanAvatarApi api) async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    if (store.sourceHash == null) return; // 内置形象无需抠图
    try {
      final http.Response response = await api._client
          .get(Uri.parse("${api._baseUrl}/api/avatar/cutout"))
          .timeout(const Duration(seconds: 15));
      if (response.statusCode != 200 || response.bodyBytes.isEmpty) return;
      await store.setCutoutBytes(response.bodyBytes);
    } catch (_) {
      // 拉取失败无碍：RTC ready 消息仍会触发 _syncCutout 重试。
    }
  }
}
