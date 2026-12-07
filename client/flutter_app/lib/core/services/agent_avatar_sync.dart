import "dart:io";

import "package:http/http.dart" as http;

import "../config/api_config.dart";
import "digital_human_avatar_store.dart";
import "nb_http.dart";

/// 数字人头像账号级云同步（2026-12-07）。
///
/// 头像此前只有两级存储：设备本地文件（DigitalHumanAvatarStore）+ GPU 数字
/// 人服务内存（生产环境没有该服务）。跨设备/重装后头像必丢。本服务补上
/// 账号级持久层（`GET/PUT /api/agent-avatar`，按 actor 隔离）：
///
/// - [pullAndAdopt]（启动预加载）：云端有 → adoptIfChanged 收进本地
///   （上一代自动归档进 avatar-history/，与手动换头像同一套历史纪律）；
///   云端还没有但本地有 → 反向补推（新账号首次启用 / 上次推送失败的自愈）。
/// - [pushLocal]（换头像后调用）：把新头像推上云端，走 [NbHttp] 自动带凭据
///   （401 静默续期重试与全服务同一套纪律）。
///
/// 与数字人服务（GPU 推流重建）的同步是两件事：本服务只管「头像是谁」的
/// 账号事实源；推给 GPU 服务仍由 DigitalHumanAvatarSync.ensure() 负责，
/// 调用方先 [pullAndAdopt] 再 ensure，保证 GPU 拿到的就是账号当前头像。
class AgentAvatarSync {
  AgentAvatarSync._();

  static const Duration _timeout = Duration(seconds: 15);

  /// 同一进程只跑一份的启动对账（防启动期并发重复拉取）。
  static Future<void>? _inFlightPull;

  static String get _actor => ApiConfig.effectiveActorId;

  /// 纪律与 user-settings 一致：跨设备恢复以登录同账号为前提，游客身份
  /// 直接跳过（云端按 actor 隔离，游客 inst_ 本就不该上云）。
  static bool get _actorUsable => _actor.contains("@");

  static Uri _avatarUri() => Uri.parse(
        "${ApiConfig.httpBase}/api/agent-avatar?userId="
        "${Uri.encodeQueryComponent(_actor)}",
      );

  /// 启动对账：云端为准（有则收本地），云端空缺时本地自愈补推。
  static Future<void> pullAndAdopt() {
    return _inFlightPull ??= _runPull().whenComplete(() => _inFlightPull = null);
  }

  static Future<void> _runPull() async {
    if (!_actorUsable) return;
    // 本地扫描是异步的：先等它，避免把「还没扫完盘」误判成「本地没有头像」
    // 而反向补推一份旧图覆盖云端。
    await DigitalHumanAvatarStore.instance.ready;
    final http.Response response;
    try {
      response = await NbHttp.get(_avatarUri()).timeout(_timeout);
    } catch (_) {
      return; // 网络/超时：下次启动重试，本地现状不动
    }
    if (response.statusCode == 200) {
      final List<int> bytes = response.bodyBytes;
      if (bytes.isEmpty) return;
      await DigitalHumanAvatarStore.instance.adoptIfChanged(bytes);
      return;
    }
    if (response.statusCode == 404) {
      // 云端还没有：本地有头像就补推上去（自愈），下次别的设备进来就有。
      final String? local = DigitalHumanAvatarStore.instance.currentPath;
      if (local == null) return;
      final File file = File(local);
      if (!await file.exists()) return;
      await pushLocal(await file.readAsBytes());
    }
    // 其他状态码（401/5xx）：本次放弃，下次启动重试，不静默覆盖本地。
  }

  /// 把给定头像字节推上云端（换头像后调用；失败静默——本地已保存，
  /// 下次启动 pullAndAdopt 的 404 自愈分支会补推）。
  static Future<void> pushLocal(List<int> bytes) async {
    if (!_actorUsable || bytes.isEmpty) return;
    try {
      final http.Response response = await NbHttp.put(
        _avatarUri(),
        headers: const <String, String>{
          "content-type": "application/octet-stream",
        },
        body: bytes,
      ).timeout(_timeout);
      // 非 2xx 不抛：云端缺席不该打断本地换头像流程
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return;
      }
    } catch (_) {
      // 网络/超时：静默，留给下次启动自愈
    }
  }
}
