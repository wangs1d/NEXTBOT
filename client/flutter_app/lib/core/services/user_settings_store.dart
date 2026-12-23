import "dart:async";
import "dart:convert";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:http/http.dart" as http;
import "package:path_provider/path_provider.dart";

import "../config/api_config.dart";
import "nb_http.dart";

/// 手机端**统一用户设置入口**（2026-12-07）。
///
/// 病根：端侧用户设置散落在各处自造存储——动态页布局有自己的
/// `_DynamicsLayoutStore`、能力连接意图无处可存、后续每加一个用户偏好就要
/// 再造一份「内存缓存 + 原子落盘 + 兜底超时」。而且 Android 卸载重装会
/// 清空私有存储，纯本地保存跨不过卸载，用户重装后全部设置归零。
///
/// 本模块是之后一切端侧用户设置的**唯一保存入口**：
///   - 本地：按 actor 落盘 `app-support/nextbot/user_settings_<actor>.json`
///     （内存热缓存 + 临时文件 rename 原子替换，失败静默不阻塞 UI）；
///   - 云侧：按 key 增量推 `PUT /api/user-settings`（防抖合并，双设备各改
///     各的 key 不互踩）；启动时 `pullFromServer` 拉回本地缺失的 key——
///     **重装登录同账号后设置自动恢复**（未登录游客身份是新安装标识，
///     云侧无从对应，属 Android 平台硬约束）。
///
/// 使用方只需要 `read(key)` / `write(key, value)`；value 必须是可 JSON 的
/// Map，单个 value 服务端限 64KB。所有 IO 都带兜底超时、任何失败静默降级
/// （widget 测试 FakeAsync 下 path_provider 挂起也只会拿到 null，不卡页面）。
class UserSettingsStore {
  UserSettingsStore._();

  static final UserSettingsStore instance = UserSettingsStore._();

  /// 服务端按 key 合并，客户端只推「本次会话改过的 key」，避免整文档覆盖
  /// 把另一台设备的改动顶掉。
  final Set<String> _pendingPushKeys = <String>{};

  /// 内存热缓存：actorId → (key → value)。
  final Map<String, Map<String, dynamic>> _mem = <String, Map<String, dynamic>>{};

  /// 已完成磁盘加载的 actor（每个进程生命周期只读盘一次）。
  final Set<String> _loadedActors = <String>{};

  /// 读盘超时的哨兵结果：与「文件不存在/设置为空」区分开。
  ///
  /// 超时绝不能被缓存成空态——否则本次进程 read 永远拿空（动态页布局
  /// 读回来是默认），且首次 [_persist] 会拿空 map 把磁盘上真实的设置
  /// （动态页布局、能力连接意图等全部 key）整个抹掉，真丢数据。
  /// 超时后不写 [_mem]、不加 [_loadedActors]，下次 read/write 重新读盘自愈。
  final Map<String, dynamic> _readDiskTimeout = <String, dynamic>{};

  /// 进行中的磁盘加载（并发 read/write 共用同一次，防二次加载覆盖首次写入）。
  final Map<String, Future<Map<String, dynamic>>> _loading = <String, Future<Map<String, dynamic>>>{};

  /// widget 测试环境（flutter_test 注入 FLUTTER_TEST）：进程里会连跑多个
  /// 用例，磁盘 IO 永不回包、单例内存缓存会把上一个用例写入的设置泄漏给
  /// 下一个用例（2026-12-07 真实踩坑：拖拽用例写入的置顶布局污染后续用例
  /// 的槽位断言）。测试环境一律空实现——读恒空、写不入缓存、不排推送
  /// 定时器，与「旧版独立存储读盘失败回落默认」的行为完全一致。
  static final bool _isTestEnv =
      !kIsWeb && Platform.environment.containsKey("FLUTTER_TEST");

  Timer? _pushTimer;
  String? _pushActor;

  /// 仅单测：注入内存后端（绕过 [_isTestEnv] 空实现与磁盘 IO），用于覆盖
  /// 「保存 → 重建页面（模拟重启）→ 读回」的端到端持久化链路。
  @visibleForTesting
  static Map<String, Map<String, dynamic>>? debugMemoryStore;

  // —— 读 —— //

  /// 读一个设置项。无值返回 null；返回副本，调用方改它不影响缓存。
  Future<Map<String, dynamic>?> read(String key, {String? actorId}) async {
    final String actor = actorId ?? ApiConfig.effectiveActorId;
    final Map<String, Map<String, dynamic>>? mem = debugMemoryStore;
    if (mem != null) {
      final Object? v = mem[actor]?[key];
      return v is Map<String, dynamic> ? Map<String, dynamic>.of(v) : null;
    }
    final Map<String, dynamic>? all = await _loadActor(actor);
    if (all == null) return null;
    final Object? v = all[key];
    return v is Map<String, dynamic> ? Map<String, dynamic>.of(v) : null;
  }

  // —— 写 —— //

  /// 写一个设置项：先内存后磁盘（原子替换），并防抖推服务端。
  Future<void> write(
    String key,
    Map<String, dynamic> value, {
    String? actorId,
  }) async {
    final String actor = actorId ?? ApiConfig.effectiveActorId;
    final Map<String, Map<String, dynamic>>? mem = debugMemoryStore;
    if (mem != null) {
      (mem[actor] ??= <String, dynamic>{})[key] =
          Map<String, dynamic>.of(value);
      return;
    }
    Map<String, dynamic>? all = await _loadActor(actor);
    // 读盘超时（冷启动磁盘忙）时无缓存可写：再给一次机会，避免「拖完布局
    // 没保存上，下次启动又回默认」。两次都失败才放弃（下次写会再自愈）。
    all ??= await _loadActor(actor);
    if (all == null) return;
    all[key] = Map<String, dynamic>.of(value);
    unawaited(_persist(actor));
    _schedulePush(actor, key);
  }

  // —— 云侧同步 —— //

  /// 从服务端拉回设置：只补本地**缺失**的 key（本地已有的不覆盖——本地
  /// 通常是更新的用户操作结果）。失败静默，纯 best-effort。
  Future<void> pullFromServer({String? actorId}) async {
    final String actor = actorId ?? ApiConfig.effectiveActorId;
    try {
      final Uri uri = Uri.parse(
        "${ApiConfig.httpBase}/api/user-settings?userId="
        "${Uri.encodeQueryComponent(actor)}",
      );
      final http.Response res =
          await NbHttp.get(uri).timeout(const Duration(seconds: 8));
      if (res.statusCode != 200) return;
      final Object? body = jsonDecode(res.body);
      if (body is! Map<String, dynamic> || body["ok"] != true) return;
      final Object? raw = body["settings"];
      if (raw is! Map<String, dynamic>) return;
      final Map<String, dynamic>? all = await _loadActor(actor);
      if (all == null) return;
      bool changed = false;
      raw.forEach((String k, Object? v) {
        if (!all.containsKey(k) && v is Map<String, dynamic>) {
          all[k] = v;
          changed = true;
        }
      });
      if (changed) unawaited(_persist(actor));
    } catch (e) {
      debugPrint("[UserSettings] 拉取云侧设置失败(静默): $e");
    }
  }

  /// 立即把挂起的变更推上服务端（不依赖防抖计时器；测试/退出前可调用）。
  Future<void> flushPush() async {
    final String? actor = _pushActor;
    if (actor == null || _pendingPushKeys.isEmpty) return;
    await _pushNow(actor);
  }

  // —— 内部：加载/落盘/推送 —— //

  Future<Map<String, dynamic>?> _loadActor(String actor) async {
    if (_isTestEnv) return null;
    if (_loadedActors.contains(actor)) return _mem[actor];
    _loading.putIfAbsent(
      actor,
      () => _readDisk(actor).timeout(
        const Duration(seconds: 1),
        onTimeout: () => _readDiskTimeout,
      ),
    );
    final Map<String, dynamic> loaded = await _loading[actor]!;
    _loading.remove(actor);
    if (identical(loaded, _readDiskTimeout)) {
      // 超时：不缓存空态、不标记已加载——下次 read/write 会重新读盘。
      // 旧实现把空 map 写进 [_mem] 并标记已加载，等于把「磁盘上有数据」
      // 永久误判成「磁盘上是空」，随后一次 write 就把真实文件覆盖掉。
      return null;
    }
    _loadedActors.add(actor);
    return _mem[actor] = loaded;
  }

  Future<Map<String, dynamic>> _readDisk(String actor) async {
    try {
      final File file = await _file(actor);
      if (!await file.exists()) return <String, dynamic>{};
      final Object? decoded = jsonDecode(await file.readAsString());
      if (decoded is Map<String, dynamic> &&
          decoded["settings"] is Map<String, dynamic>) {
        return Map<String, dynamic>.of(decoded["settings"] as Map<String, dynamic>);
      }
      return <String, dynamic>{};
    } catch (e) {
      debugPrint("[UserSettings] 读盘失败($actor): $e");
      return <String, dynamic>{};
    }
  }

  /// 同一 actor 的落盘串行化：连续拖拽会连发多次 [_persist]，并发写同一个
  /// `.tmp` 再 rename 会互相踩（rename 失败/旧快照后落盘），表现为「拖完
  /// 立刻重启，布局回到上一次甚至默认」。落盘中又来新写入 → 本轮结束后
  /// 再补写一轮（读最新内存态）。
  final Set<String> _persisting = <String>{};
  final Set<String> _persistDirty = <String>{};

  Future<void> _persist(String actor) async {
    if (_persisting.contains(actor)) {
      _persistDirty.add(actor);
      return;
    }
    _persisting.add(actor);
    try {
      do {
        _persistDirty.remove(actor);
        await _writeSnapshot(actor);
      } while (_persistDirty.remove(actor));
    } finally {
      _persisting.remove(actor);
    }
  }

  Future<void> _writeSnapshot(String actor) async {
    try {
      final Map<String, dynamic>? all = _mem[actor];
      if (all == null) return;
      final File file = await _file(actor);
      await file.parent.create(recursive: true);
      final File tmp = File("${file.path}.tmp");
      await tmp.writeAsString(
        jsonEncode(<String, dynamic>{
          "settings": all,
          "updatedAt": DateTime.now().toIso8601String(),
        }),
        flush: true,
      );
      await tmp.rename(file.path);
    } catch (e) {
      debugPrint("[UserSettings] 落盘失败($actor): $e");
    }
  }

  /// 防抖 1.5s：连续写多个 key 合并成一次 PUT。
  void _schedulePush(String actor, String key) {
    _pendingPushKeys.add(key);
    _pushActor = actor;
    _pushTimer?.cancel();
    _pushTimer = Timer(const Duration(milliseconds: 1500), () {
      unawaited(_pushNow(actor));
    });
  }

  Future<void> _pushNow(String actor) async {
    _pushTimer?.cancel();
    _pushTimer = null;
    if (_pendingPushKeys.isEmpty) return;
    final Map<String, dynamic>? all = _mem[actor];
    if (all == null) return;
    final Map<String, dynamic> payload = <String, dynamic>{
      for (final String k in _pendingPushKeys)
        if (all[k] is Map<String, dynamic>) k: all[k],
    };
    _pendingPushKeys.clear();
    if (payload.isEmpty) return;
    bool ok = false;
    try {
      final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/user-settings");
      final http.Response res = await NbHttp.put(
        uri,
        headers: const <String, String>{"content-type": "application/json"},
        body: jsonEncode(<String, dynamic>{"userId": actor, "settings": payload}),
      ).timeout(const Duration(seconds: 8));
      ok = res.statusCode == 200;
      if (!ok) {
        debugPrint("[UserSettings] 推送设置失败: ${res.statusCode}");
      }
    } catch (e) {
      debugPrint("[UserSettings] 推送设置异常(静默): $e");
    }
    // 推送失败（离线/超时）：把 key 放回待推队列，下次写设置或 flushPush 时
    // 再推——否则云侧永远停留在旧布局，重装/换机恢复出来的就是旧顺序。
    if (!ok) {
      _pendingPushKeys.addAll(payload.keys);
      _pushActor = actor;
    }
  }

  static String _safeActor(String actorId) =>
      actorId.replaceAll(RegExp(r"[^A-Za-z0-9_.-]"), "_");

  static Future<File> _file(String actorId) async {
    final Directory directory = await getApplicationSupportDirectory();
    return File(
      "${directory.path}${Platform.pathSeparator}nextbot"
      "${Platform.pathSeparator}user_settings_${_safeActor(actorId)}.json",
    );
  }
}
