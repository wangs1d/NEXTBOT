import "dart:async";
import "dart:convert";
import "dart:io";

import "package:path_provider/path_provider.dart";

/// 聊天内联规划流的会话绑定（2026-12-11 卡片历史统一）。
///
/// 手机端规划不再跳转规划页：plan-session 问答流直接内联在聊天底部，状态
/// 只活在内存里——重启后整条流（含最终行程卡）消失。服务端规划会话本身
/// 是落盘可恢复的（`GET /travel/plan-session/:id`），这里只补「哪个聊天
/// 线程绑了哪个规划会话」，启动/重连时据此自动 resume。
///
/// 文件内只存随机会话 id 与该线程键，不含对话内容。读写失败一律静默降级
/// （退化为「本次启动不恢复规划流」，不影响正常聊天）。
class TravelPlanSessionStore {
  TravelPlanSessionStore._();

  static final TravelPlanSessionStore instance = TravelPlanSessionStore._();

  static const String _fileName = "travel_plan_sessions.json";

  File? _file;
  Map<String, String>? _cached;

  Future<Map<String, String>> _load() async {
    if (_cached != null) return _cached!;
    final Map<String, String> map = <String, String>{};
    try {
      _file ??= await _resolveFile();
      final File? f = _file;
      if (f != null && f.existsSync()) {
        final Object? raw = jsonDecode(f.readAsStringSync());
        if (raw is Map) {
          raw.forEach((Object? k, Object? v) {
            final String key = k?.toString() ?? "";
            final String id = v?.toString() ?? "";
            if (key.isNotEmpty && id.isNotEmpty) map[key] = id;
          });
        }
      }
    } catch (_) {
      // 读失败按无绑定处理
    }
    return _cached = map;
  }

  Future<String?> load(String sessionKey) async {
    if (sessionKey.isEmpty) return null;
    final String? id = (await _load())[sessionKey];
    return (id == null || id.isEmpty) ? null : id;
  }

  Future<void> save(String sessionKey, String sessionId) async {
    if (sessionKey.isEmpty || sessionId.isEmpty) return;
    final Map<String, String> map = await _load();
    if (map[sessionKey] == sessionId) return;
    map[sessionKey] = sessionId;
    await _write(map);
  }

  Future<void> clear(String sessionKey) async {
    if (sessionKey.isEmpty) return;
    final Map<String, String> map = await _load();
    if (map.remove(sessionKey) == null) return;
    await _write(map);
  }

  Future<void> _write(Map<String, String> map) async {
    try {
      _file ??= await _resolveFile();
      await _file?.writeAsString(jsonEncode(map));
    } catch (_) {
      // 写失败忽略，下次状态变化再写
    }
  }

  Future<File?> _resolveFile() async {
    try {
      final Directory dir = await getApplicationDocumentsDirectory();
      return File("${dir.path}/$_fileName");
    } catch (_) {
      return null;
    }
  }
}
