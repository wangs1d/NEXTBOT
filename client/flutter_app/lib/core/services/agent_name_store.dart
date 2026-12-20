import "dart:async" show unawaited;
import "dart:convert";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:path_provider/path_provider.dart";

/// 手机端 agent 名称的单一活水源（账号级，两端共享）。
///
/// - 登录/恢复会话后由服务端 `agentProfile.displayName` 灌初值；
/// - 对话中用户给 agent 取名 → 服务端统一改名管道广播 `identity_renamed`，
///   控制器收到后即时写入这里，顶栏胶囊当场浮现，无需重进应用。
///
/// 冷启动不再“现弹出来”（2026-12-18）：名字随写随落盘到本地缓存，
/// [loadCached] 在 runApp 首帧前把上次的名字灌回内存。首帧顶栏即有名字，
/// 之后 [_loadAgentProfile] 的网络回填同值时 [set] 是 no-op（无通知、无重建），
/// 名字不会等黑层淡出后才突然冒出来。账号隔离由登出时的 [clear] 删缓存保证。
class AgentNameStore {
  AgentNameStore._();

  static final AgentNameStore instance = AgentNameStore._();

  /// 名字缓存文件（应用支持目录，毫秒级本地读）。
  static const String _cacheFileName = "agent_name_cache.json";

  /// 未取名 = null（顶栏只显示状态点，不显示空胶囊）。
  final ValueNotifier<String?> name = ValueNotifier<String?>(null);

  void set(String? raw) {
    final String trimmed = (raw ?? "").trim();
    final String? next = trimmed.isEmpty ? null : trimmed;
    if (name.value == next) return;
    name.value = next;
    // 随写随落盘：登录档案回填、对话中改名都会走到这里，缓存始终是最新名字。
    unawaited(_persist(next));
  }

  void clear() => set(null);

  /// 冷启动首帧前（system splash 遮蔽期）调用：恢复上次落盘的名字。
  /// 此时还没有任何监听者，直接写 notifier 不触发重建；网络回填时若同名，
  /// [set] 的去重会吞掉这次变更，顶栏从第一帧到黑层淡出全程是同一个名字。
  Future<void> loadCached() async {
    try {
      final Directory dir = await getApplicationSupportDirectory();
      final File file = File("${dir.path}/$_cacheFileName");
      if (!await file.exists()) return;
      final Map<String, dynamic> json =
          jsonDecode(await file.readAsString()) as Map<String, dynamic>;
      final String? cached = json["name"] as String?;
      if (cached != null && cached.trim().isNotEmpty) {
        name.value = cached.trim();
      }
    } catch (e) {
      debugPrint("[AgentNameStore] 读取名字缓存失败: $e");
    }
  }

  Future<void> _persist(String? value) async {
    try {
      final Directory dir = await getApplicationSupportDirectory();
      final File file = File("${dir.path}/$_cacheFileName");
      if (value == null || value.isEmpty) {
        if (await file.exists()) await file.delete();
        return;
      }
      await file.writeAsString(jsonEncode(<String, dynamic>{"name": value}));
    } catch (e) {
      debugPrint("[AgentNameStore] 写入名字缓存失败: $e");
    }
  }
}
