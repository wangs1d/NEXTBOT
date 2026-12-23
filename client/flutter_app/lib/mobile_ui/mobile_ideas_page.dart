import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 手机端「想法」页（2026-12-20 从「目标」tab 抽出独立成页）。
///
/// 「想法」是它替用户发现、但按打扰纪律压下的建议（来源：扫描到的短信 / 通知 /
/// 对话等），不丢也不吵。它**不属于「目标」**——目标是用户委托的事，想法是
/// Agent 单方面的建议——所以从这里单独承接，后续在「动态」页挂一张卡片入口。
///
/// 交互（与抽出前保持一致）：
/// - 一张卡 = 正文 + 时间 + 「让它去办」；
/// - 「让它去办」→ POST /goals/delegate，成功即从列表移除（已变成在办目标），
///   失败留在原地并说明原因。
///
/// 数据源：
///   · GET  /api/proactivity/goals/ideas?userId=…&actorId=…&limit=30
///   · POST /api/proactivity/goals/delegate {text, source: idea_delegate}
class MobileIdeasPage extends StatefulWidget {
  const MobileIdeasPage({super.key, this.client});

  /// 注入 http client（测试用）。
  final http.Client? client;

  @override
  State<MobileIdeasPage> createState() => _MobileIdeasPageState();
}

class _MobileIdeasPageState extends State<MobileIdeasPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _ideas = const <Map<String, dynamic>>[];

  /// 正在派发的想法 id（防连点：同一条想法同时只能有一个进行中的委托）。
  final Set<String> _delegating = <String>{};

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 身份查询串（两套键都带，与目标页同一口径，见 mobile_goal_mode_page 注释）。
  static String _actorQuery() {
    final String a = Uri.encodeQueryComponent(ApiConfig.effectiveActorId);
    return "userId=$a&actorId=$a";
  }

  static Map<String, dynamic> _decode(http.Response res) {
    try {
      final Object? decoded = jsonDecode(utf8.decode(res.bodyBytes));
      return decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    } catch (_) {
      return <String, dynamic>{};
    }
  }

  Future<void> _load({bool silent = false}) async {
    final String cacheKey = "goal_mode_ideas_${ApiConfig.effectiveActorId}";
    if (!silent && _ideas.isEmpty && _error == null) {
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(cacheKey);
      if (cached != null) {
        if (!mounted) return;
        setState(() {
          _ideas = _parse(cached);
          _loading = false;
        });
        silent = true;
      }
    }
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/ideas?${_actorQuery()}&limit=30");
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (res.statusCode != 200) {
        final String detail = body["error"]?.toString().trim() ?? "";
        throw Exception(detail.isNotEmpty ? detail : "HTTP ${res.statusCode}");
      }
      if (body["ok"] != true) {
        throw Exception(body["error"]?.toString() ?? "未知错误");
      }
      MobilePageCache.instance.write(cacheKey, body);
      if (!mounted) return;
      setState(() {
        _ideas = _parse(body);
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      if (silent && _ideas.isNotEmpty) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  static List<Map<String, dynamic>> _parse(Map<String, dynamic> body) {
    final List<dynamic> raw =
        (body["ideas"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  Future<http.Response> _post(Uri uri, Map<String, dynamic> body) {
    final Map<String, String> headers = <String, String>{
      "Content-Type": "application/json",
    };
    final http.Client? c = widget.client;
    if (c != null) return c.post(uri, headers: headers, body: jsonEncode(body));
    return NbHttp.post(uri, headers: headers, body: jsonEncode(body));
  }

  void _toast(String text) {
    final ScaffoldMessengerState? m = ScaffoldMessenger.maybeOf(context);
    m?.hideCurrentSnackBar();
    m?.showSnackBar(SnackBar(content: Text(text)));
  }

  /// 「让它去办」：一键把想法原文派给后台 agent 执行。
  Future<void> _actOnIdea(Map<String, dynamic> idea) async {
    final String text = idea["title"]?.toString().trim() ?? "";
    final String id = idea["id"]?.toString() ?? text;
    if (text.isEmpty || _delegating.contains(id)) return;
    setState(() => _delegating.add(id));
    try {
      final http.Response res = await _post(
        Uri.parse(
            "${ApiConfig.httpBase}/api/proactivity/goals/delegate?${_actorQuery()}"),
        <String, dynamic>{"text": text, "source": "idea_delegate"},
      ).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (!mounted) return;
      if (res.statusCode == 200 && body["ok"] == true) {
        setState(() => _ideas = _ideas
            .where((Map<String, dynamic> i) => i["id"]?.toString() != id)
            .toList(growable: false));
        _toast(body["message"]?.toString() ?? "已经接下，办好会告诉你");
      } else {
        _toast(body["error"]?.toString() ?? "没派出去（HTTP ${res.statusCode}）");
      }
    } catch (e) {
      if (mounted) _toast("没派出去：$e");
    } finally {
      if (mounted) setState(() => _delegating.remove(id));
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        backgroundColor: p.background,
        elevation: 0,
        scrolledUnderElevation: 0,
        // 「想法」文案已按用户要求从界面上删除（2026-12-21）：页面标题只写「建议」，
// 系统里仍沿用 IdeasService / ideas 的数据命名。
        title: const Text("建议"),
      ),
      body: _buildBody(p),
    );
  }

  Widget _buildBody(MobilePalette p) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_error != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
              const SizedBox(height: 12),
              Text(
                "加载失败\n$_error",
                textAlign: TextAlign.center,
                style:
                    TextStyle(color: p.textSecondary, fontSize: 13, height: 1.5),
              ),
              const SizedBox(height: 16),
              OutlinedButton(
                onPressed: () => unawaited(_load()),
                child: const Text("重试"),
              ),
            ],
          ),
        ),
      );
    }
    if (_ideas.isEmpty) {
      return RefreshIndicator(
        onRefresh: () => _load(silent: true),
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(32, 72, 32, 24),
              child: Column(
                children: <Widget>[
                  Icon(Icons.lightbulb_outline, size: 44, color: p.textMuted),
                  const SizedBox(height: 14),
                  Text(
                    "暂时没有新的建议\n从你最近的消息和聊天里看到值得关心的，会放在这里",
                    textAlign: TextAlign.center,
                    style:
                        TextStyle(color: p.textMuted, fontSize: 14, height: 1.6),
                  ),
                ],
              ),
            ),
          ],
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: () => _load(silent: true),
      child: ListView.separated(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
        itemCount: _ideas.length,
        separatorBuilder: (_, __) => const SizedBox(height: 10),
        itemBuilder: (BuildContext ctx, int i) {
          final Map<String, dynamic> idea = _ideas[i];
          final String id = idea["id"]?.toString() ?? "";
          return _IdeaCard(
            p: p,
            idea: idea,
            pending: _delegating.contains(id),
            onAct: () => unawaited(_actOnIdea(idea)),
          );
        },
      ),
    );
  }
}

/// 一条想法卡：正文 + 时间 + 「让它去办」。
///
/// 想法是**没打扰你的进展**，所以语气上刻意不催：没有红点、没有按钮主色，
/// 只有一个描边小按钮——想办就办，不想办放着也不碍事。
class _IdeaCard extends StatelessWidget {
  const _IdeaCard({
    required this.p,
    required this.idea,
    required this.onAct,
    this.pending = false,
  });

  final MobilePalette p;
  final Map<String, dynamic> idea;
  final VoidCallback onAct;

  /// 正在派发（按钮转圈并禁用，防连点派出两个任务）。
  final bool pending;

  @override
  Widget build(BuildContext context) {
    final String title = idea["title"]?.toString() ?? "";
    final int createdAt = (idea["createdAt"] as num?)?.toInt() ?? 0;
    // 去掉「话题 / 关注 / 生活」那枚来源标签——用户不关心它是哪类想法，只关心
    // 这句话值不值得办。正文最多三行，下面一行时间 + 一个「让它去办」。
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 13, 12, 11),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            title,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 14,
              height: 1.5,
            ),
          ),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              Text(
                _relativeTime(createdAt),
                style: TextStyle(color: p.textMuted, fontSize: 11),
              ),
              const Spacer(),
              if (pending)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: p.textMuted,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      "派发中",
                      style: TextStyle(color: p.textMuted, fontSize: 12),
                    ),
                  ],
                )
              else
                _OutlineMiniButton(
                  p: p,
                  label: "让它去办",
                  icon: Icons.arrow_forward_rounded,
                  onTap: onAct,
                ),
            ],
          ),
        ],
      ),
    );
  }
}

/// 描边小按钮（想法卡用；不是主操作，避免抢注意力）。
class _OutlineMiniButton extends StatelessWidget {
  const _OutlineMiniButton({
    required this.p,
    required this.label,
    required this.icon,
    required this.onTap,
  });

  final MobilePalette p;
  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(999),
          border: Border.all(color: p.divider),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text(
              label,
              style: TextStyle(color: p.textSecondary, fontSize: 12),
            ),
            const SizedBox(width: 2),
            Icon(icon, size: 13, color: p.textSecondary),
          ],
        ),
      ),
    );
  }
}

/// 相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前）。
String _relativeTime(int at) {
  if (at <= 0) return "";
  final int min = (DateTime.now().millisecondsSinceEpoch - at) ~/ 60000;
  if (min < 1) return "刚刚";
  if (min < 60) return "$min 分钟前";
  final int hours = min ~/ 60;
  if (hours < 24) return "$hours 小时前";
  return "${hours ~/ 24} 天前";
}