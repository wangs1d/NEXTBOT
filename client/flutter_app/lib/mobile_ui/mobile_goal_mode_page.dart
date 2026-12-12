import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";
import "mobile_goal_detail_page.dart";
import "mobile_goals_page.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 手机端「目标」tab —— 目标模式主界面（2026-12-12，对齐 Meta Muse 的 Goals / Ideas / Activity）。
///
/// 为什么是**单页三区**而不是三个独立 tab：Muse 把目标、想法、活动放在同一屏的
/// 三个分段里，因为它们回答的是同一条链上的三个问题——
///   · **目标**：我正在办的事，办到哪一步了，要不要我拍板
///   · **想法**：它替我发现、但按打扰纪律压下了的事（不丢，但也不吵）
///   · **活动**：它到底做了什么（可回溯的账本）
/// 分成三个 tab 会把「办到一半卡住 → 我该干什么」这件事拆到两屏去找。
///
/// 数据源（服务端 proactivity 路由，身份一律由周界 hook 钉成登录账号）：
///   · GET  /api/proactivity/goals/view         目标列表（含已完成）
///   · GET  /api/proactivity/goals/ideas       想法列表
///   · POST /api/proactivity/goals/:id/steps   步骤级操作（详情页用）
///   · GET  /api/proactivity/activities        活动台账
///
/// 与「动态」tab 的分工：动态是**外部世界**（账单/快递/邮件），本页是
/// **它替我办的事**（目标/想法/活动）。两页不重叠。
class MobileGoalModePage extends StatefulWidget {
  const MobileGoalModePage({
    super.key,
    this.client,
    this.onCreateGoal,
    this.isActive,
    this.initialSection = GoalSection.goals,
  });

  /// 注入 http client（测试用）。
  final http.Client? client;

  /// 「+ 新建目标」入口：跳回对话 tab（由主壳注入）。
  final VoidCallback? onCreateGoal;

  /// 本页是否处于前台（主壳 IndexedStack 切 tab 判定）：空闲刷新只在可见时跑。
  final bool Function()? isActive;

  /// 初始分段（截图取证 / 深链用）。
  final GoalSection initialSection;

  @override
  State<MobileGoalModePage> createState() => MobileGoalModePageState();
}

/// 三个分段（顺序即分段条顺序）。
enum GoalSection { goals, ideas, activity }

class MobileGoalModePageState extends State<MobileGoalModePage>
    with SingleTickerProviderStateMixin {
  late final TabController _tabs;
  late GoalSection _section;

  // —— 目标 ——
  bool _goalsLoading = true;
  String? _goalsError;
  List<Map<String, dynamic>> _goals = const <Map<String, dynamic>>[];

  // —— 想法 ——
  bool _ideasLoading = true;
  String? _ideasError;
  List<Map<String, dynamic>> _ideas = const <Map<String, dynamic>>[];

  // —— 活动 ——
  bool _activityLoading = true;
  String? _activityError;
  List<Map<String, dynamic>> _activities = const <Map<String, dynamic>>[];

  @override
  void initState() {
    super.initState();
    _section = widget.initialSection;
    _tabs = TabController(
      length: GoalSection.values.length,
      vsync: this,
      initialIndex: GoalSection.values.indexOf(_section),
    );
    _tabs.addListener(_onTabChanged);
    unawaited(_loadAll());
  }

  @override
  void dispose() {
    _tabs.removeListener(_onTabChanged);
    _tabs.dispose();
    super.dispose();
  }

  void _onTabChanged() {
    if (_tabs.index == GoalSection.values.indexOf(_section)) return;
    setState(() => _section = GoalSection.values[_tabs.index]);
    // 切到某分段时才拉它的数据（首屏不抢带宽）
    unawaited(_loadSection(_section, silent: true));
  }

  /// 主壳切到本 tab 时触发重拉（IndexedStack 保活下 initState 只走一次）。
  void refresh() {
    unawaited(_loadAll(silent: true));
  }

  Future<void> _loadAll({bool silent = false}) async {
    await _loadSection(GoalSection.goals, silent: silent);
    if (_section != GoalSection.goals) {
      await _loadSection(_section, silent: silent);
    }
  }

  Future<void> _loadSection(GoalSection section, {bool silent = false}) async {
    switch (section) {
      case GoalSection.goals:
        await _loadGoals(silent: silent);
      case GoalSection.ideas:
        await _loadIdeas(silent: silent);
      case GoalSection.activity:
        await _loadActivities(silent: silent);
    }
  }

  // ─────────────────────────── 数据 ───────────────────────────

  /// 身份查询串。
  ///
  /// **两套键都带**（2026-12-12 接线修复）：服务端不同代际的接口口径不一致——
  ///   · 老接口（`/goals/view`、`/agent/activities`）只读 `actorId`，只给 userId 会 400；
  ///   · 新接口（`/goals/ideas`、`/goals/:id`、`/goals/:id/steps`、`/goals/delegate`）
  ///     读 `userId`（周界 hook 会把它钉成身份裁决结果）。
  /// 两个值取同一个 `effectiveActorId`，所以带上不会造成身份歧义；而 userId 会被
  /// 周界 hook 覆盖成凭据归属，自报值本来也越不了权。
  static String _actorQuery() {
    final String a = Uri.encodeQueryComponent(ApiConfig.effectiveActorId);
    return "userId=$a&actorId=$a";
  }

  /// 统一的 GET：解析 JSON → 校验 ok → 落缓存。
  /// [silent] 时已有数据保持展示，失败不闪错误页（stale-while-revalidate 口径，
  /// 与动态页一致）。
  Future<Map<String, dynamic>?> _getJson(
    String path,
    String cacheKey, {
    required bool silent,
  }) async {
    final Uri uri = Uri.parse("${ApiConfig.httpBase}$path");
    final http.Response res =
        await (widget.client ?? NbClient()).get(uri).timeout(const Duration(seconds: 20));
    // 非 200 时尽量读服务端的结构化错误：只报「HTTP 404」会把「路由没接上」
    // 和「这条数据不属于你」混成一句话，排查时完全看不出区别（2026-12-12 踩过）。
    final Map<String, dynamic> body = _decode(res);
    if (res.statusCode != 200) {
      final String detail = body["error"]?.toString().trim() ?? "";
      throw Exception(detail.isNotEmpty ? detail : "HTTP ${res.statusCode}");
    }
    if (body["ok"] != true) {
      throw Exception(body["error"]?.toString() ?? "未知错误");
    }
    MobilePageCache.instance.write(cacheKey, body);
    return body;
  }

  /// 宽容解析：错误响应可能不是 JSON（如网关/框架兜底页），解析失败按空对象处理。
  static Map<String, dynamic> _decode(http.Response res) {
    try {
      final Object? decoded = jsonDecode(utf8.decode(res.bodyBytes));
      return decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    } catch (_) {
      return <String, dynamic>{};
    }
  }

  Future<void> _loadGoals({bool silent = false}) async {
    final String cacheKey = "goal_mode_goals_${ApiConfig.effectiveActorId}";
    // 首屏先上缓存（秒进），网络回来再换
    if (!silent && _goals.isEmpty && _goalsError == null) {
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(cacheKey);
      if (cached != null) {
        if (!mounted) return;
        setState(() {
          _goals = _parseGoalItems(cached);
          _goalsLoading = false;
        });
        silent = true;
      }
    }
    try {
      final Map<String, dynamic>? body = await _getJson(
        "/api/proactivity/goals/view?${_actorQuery()}&includeDone=1",
        cacheKey,
        silent: silent,
      );
      if (!mounted || body == null) return;
      setState(() {
        _goals = _parseGoalItems(body);
        _goalsLoading = false;
        _goalsError = null;
      });
    } catch (e) {
      if (!mounted) return;
      if (silent && _goals.isNotEmpty) return;
      setState(() {
        _goalsError = e.toString();
        _goalsLoading = false;
      });
    }
  }

  Future<void> _loadIdeas({bool silent = false}) async {
    final String cacheKey = "goal_mode_ideas_${ApiConfig.effectiveActorId}";
    try {
      final Map<String, dynamic>? body = await _getJson(
        "/api/proactivity/goals/ideas?${_actorQuery()}&limit=30",
        cacheKey,
        silent: silent,
      );
      if (!mounted || body == null) return;
      final List<dynamic> raw =
          (body["ideas"] as List<dynamic>?) ?? const <dynamic>[];
      setState(() {
        _ideas = raw
            .whereType<Map<String, dynamic>>()
            .toList(growable: false);
        _ideasLoading = false;
        _ideasError = null;
      });
    } catch (e) {
      if (!mounted) return;
      if (silent && _ideas.isNotEmpty) return;
      setState(() {
        _ideasError = e.toString();
        _ideasLoading = false;
      });
    }
  }

  Future<void> _loadActivities({bool silent = false}) async {
    final String cacheKey = "goal_mode_activity_${ApiConfig.effectiveActorId}";
    try {
      // 活动台账走既有的 /agent/activities（助手动态/代办足迹卡同一数据源，
      // 服务端会做了 readAt 去重与每 actor 保留上限）；它的 query 键是 actorId。
      final Map<String, dynamic>? body = await _getJson(
        "/agent/activities?actorId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}&limit=40",
        cacheKey,
        silent: silent,
      );
      if (!mounted || body == null) return;
      final List<dynamic> raw =
          (body["activities"] as List<dynamic>?) ??
              (body["items"] as List<dynamic>?) ??
              const <dynamic>[];
      setState(() {
        _activities = raw
            .whereType<Map<String, dynamic>>()
            .toList(growable: false);
        _activityLoading = false;
        _activityError = null;
      });
    } catch (e) {
      if (!mounted) return;
      if (silent && _activities.isNotEmpty) return;
      setState(() {
        _activityError = e.toString();
        _activityLoading = false;
      });
    }
  }

  static List<Map<String, dynamic>> _parseGoalItems(Map<String, dynamic> body) {
    final Map<String, dynamic> view =
        (body["view"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    final List<dynamic> raw =
        (view["items"] as List<dynamic>?) ?? const <dynamic>[];
    return raw
        .whereType<Map<String, dynamic>>()
        .toList(growable: false);
  }

  // ─────────────────────────── 交互 ───────────────────────────

  /// 打开目标详情（Muse Goals 页的本体：步骤可勾、可跳、可改、可重排）。
  Future<void> _openGoal(Map<String, dynamic> item) async {
    final String id = item["id"]?.toString() ?? "";
    if (id.isEmpty) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext ctx) => MobileGoalDetailPage(
          goalId: id,
          fallbackTitle: item["title"]?.toString(),
          client: widget.client,
        ),
      ),
    );
    // 回来重拉：详情页可能改了步骤状态，列表的进度条要跟上
    if (mounted) unawaited(_loadGoals(silent: true));
  }

  /// 正在派发的想法 id（防连点：同一条想法同时只能有一个进行中的委托）。
  final Set<String> _delegating = <String>{};

  /// 「让它去办」：一键把想法原文派给后台 agent 执行（2026-12-12）。
  ///
  /// 服务端 `POST /goals/delegate` 收自由文本后走 `dispatchBackgroundTask`——
  /// 与对话派发同一条执行链（预算闸/并发闸/结果回灌/失败兜底全在），
  /// 所以这一下点完，结果会像普通后台任务一样回到对话里，不需要用户再说一句。
  Future<void> _actOnIdea(Map<String, dynamic> idea) async {
    final String text = idea["title"]?.toString().trim() ?? "";
    final String id = idea["id"]?.toString() ?? text;
    if (text.isEmpty || _delegating.contains(id)) return;
    setState(() => _delegating.add(id));
    try {
      final http.Response res = await _post(
        Uri.parse("${ApiConfig.httpBase}/api/proactivity/goals/delegate?${_actorQuery()}"),
        <String, dynamic>{"text": text, "source": "idea_delegate"},
      ).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (!mounted) return;
      if (res.statusCode == 200 && body["ok"] == true) {
        // 交给后台了：从想法列表里移除（已经变成「在办」），并提示结果会回来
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

  /// POST：优先走注入的 client（测试），否则 NbHttp（生产：带设备凭据 + 401 续期）。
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

  // ─────────────────────────── 构建 ───────────────────────────

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final int needsUser = _goals.where((g) => g["needsUser"] == true).length;
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        // 标题与会话名胶囊同款：本页是「它替我办的事」的总览，不是某个目标
        title: const Text("目标"),
        actions: <Widget>[
          IconButton(
            tooltip: "新建目标",
            icon: const Icon(Icons.add, size: 26),
            onPressed: widget.onCreateGoal,
          ),
        ],
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(46),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: _SectionBar(
              controller: _tabs,
              p: p,
              dark: dark,
              counts: <GoalSection, int>{
                GoalSection.goals: _goals.length,
                GoalSection.ideas: _ideas.length,
                GoalSection.activity: _activities.length,
              },
              // 目标分段额外标出「几件等你拍板」——这是用户来这一页最想知道的
              badge: needsUser > 0 ? needsUser : null,
            ),
          ),
        ),
      ),
      body: TabBarView(
        controller: _tabs,
        children: <Widget>[
          _buildGoalsSection(p),
          _buildIdeasSection(p),
          _buildActivitySection(p),
        ],
      ),
    );
  }

  // —— 分段一：目标 ——
  Widget _buildGoalsSection(MobilePalette p) {
    if (_goalsLoading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_goalsError != null) {
      return _buildError(p, _goalsError!, () => unawaited(_loadGoals()));
    }
    if (_goals.isEmpty) {
      return _buildEmpty(
        p,
        icon: Icons.flag_outlined,
        text: "还没有在办目标\n在对话里说一件需要分几步、跨天办的事，它会自己拆好放在这里",
        actionLabel: widget.onCreateGoal != null ? "去对话里说" : null,
        onAction: widget.onCreateGoal,
      );
    }
    // 列表本体直接复用 goals_page 的卡片与左滑删除（同一条数据口径、同一套样式）；
    // 差别只在本页点卡片会下钻到详情，而不是只能看进度条。
    return RefreshIndicator(
      onRefresh: () => _loadGoals(silent: true),
      child: GoalCardList(
        items: _goals,
        onTap: (Map<String, dynamic> item) => unawaited(_openGoal(item)),
      ),
    );
  }

  // —— 分段二：想法 ——
  Widget _buildIdeasSection(MobilePalette p) {
    if (_ideasLoading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_ideasError != null) {
      return _buildError(p, _ideasError!, () => unawaited(_loadIdeas()));
    }
    if (_ideas.isEmpty) {
      return _buildEmpty(
        p,
        icon: Icons.lightbulb_outline,
        text: "暂时没有攒下的想法\n它替你发现的、但按打扰纪律先压着的事会出现在这里，不丢也不吵",
      );
    }
    return RefreshIndicator(
      onRefresh: () => _loadIdeas(silent: true),
      child: ListView.separated(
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

  // —— 分段三：活动 ——
  Widget _buildActivitySection(MobilePalette p) {
    if (_activityLoading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_activityError != null) {
      return _buildError(p, _activityError!, () => unawaited(_loadActivities()));
    }
    if (_activities.isEmpty) {
      return _buildEmpty(
        p,
        icon: Icons.history,
        text: "还没有替办记录\n它办的每件事都会记在这里——办到哪、办成没、因为什么停下",
      );
    }
    return RefreshIndicator(
      onRefresh: () => _loadActivities(silent: true),
      child: ListView.separated(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
        itemCount: _activities.length,
        separatorBuilder: (_, __) => const SizedBox(height: 1),
        itemBuilder: (BuildContext ctx, int i) =>
            _ActivityRow(p: p, activity: _activities[i]),
      ),
    );
  }

  Widget _buildEmpty(
    MobilePalette p, {
    required IconData icon,
    required String text,
    String? actionLabel,
    VoidCallback? onAction,
  }) {
    return ListView(
      // 用 ListView 而不是 Center：空态也要能下拉刷新
      physics: const AlwaysScrollableScrollPhysics(),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(32, 72, 32, 24),
          child: Column(
            children: <Widget>[
              Icon(icon, size: 44, color: p.textMuted),
              const SizedBox(height: 14),
              Text(
                text,
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: p.textMuted,
                  fontSize: 14,
                  height: 1.6,
                ),
              ),
              if (actionLabel != null && onAction != null) ...<Widget>[
                const SizedBox(height: 20),
                OutlinedButton(onPressed: onAction, child: Text(actionLabel)),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildError(MobilePalette p, String error, VoidCallback onRetry) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "加载失败\n$error",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.5),
            ),
            const SizedBox(height: 16),
            OutlinedButton(onPressed: onRetry, child: const Text("重试")),
          ],
        ),
      ),
    );
  }
}

/// 三区分段条（Muse 式：一条胶囊里三段，选中段深底反白 + 计数）。
class _SectionBar extends StatelessWidget {
  const _SectionBar({
    required this.controller,
    required this.p,
    required this.dark,
    required this.counts,
    this.badge,
  });

  final TabController controller;
  final MobilePalette p;
  final bool dark;
  final Map<GoalSection, int> counts;

  /// 「目标」段右上角的待拍板计数（>0 才显示）
  final int? badge;

  static const Map<GoalSection, String> _labels = <GoalSection, String>{
    GoalSection.goals: "目标",
    GoalSection.ideas: "想法",
    GoalSection.activity: "活动",
  };

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (BuildContext context, _) {
        return Container(
          height: 38,
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: dark
                ? Colors.white.withValues(alpha: 0.06)
                : p.innerFieldBackground,
            borderRadius: BorderRadius.circular(999),
          ),
          child: Row(
            children: <Widget>[
              for (int i = 0; i < GoalSection.values.length; i++)
                Expanded(
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: () => controller.animateTo(i),
                    child: AnimatedContainer(
                      duration: const Duration(milliseconds: 160),
                      curve: Curves.easeOut,
                      decoration: BoxDecoration(
                        color: controller.index == i ? p.surface : null,
                        borderRadius: BorderRadius.circular(999),
                        boxShadow: controller.index == i
                            ? <BoxShadow>[
                                BoxShadow(
                                  color: Colors.black.withValues(alpha: 0.06),
                                  blurRadius: 6,
                                  offset: const Offset(0, 1),
                                ),
                              ]
                            : null,
                      ),
                      alignment: Alignment.center,
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            _labels[GoalSection.values[i]]!,
                            style: TextStyle(
                              color: controller.index == i
                                  ? p.textPrimary
                                  : p.textSecondary,
                              fontSize: 13,
                              fontWeight: controller.index == i
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                            ),
                          ),
                          if (_countNum(GoalSection.values[i]) > 0) ...<Widget>[
                            const SizedBox(width: 4),
                            Text(
                              "${_countNum(GoalSection.values[i])}",
                              style: TextStyle(
                                color: controller.index == i
                                    ? p.textMuted
                                    : p.textMuted.withValues(alpha: 0.7),
                                fontSize: 11,
                              ),
                            ),
                          ],
                          // 「目标」段的待拍板角标：这是进这一页的第一诉求
                          if (GoalSection.values[i] == GoalSection.goals &&
                              badge != null &&
                              badge! > 0) ...<Widget>[
                            const SizedBox(width: 5),
                            Container(
                              width: 6,
                              height: 6,
                              decoration: BoxDecoration(
                                color: p.accent,
                                shape: BoxShape.circle,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }

  int _countNum(GoalSection s) => counts[s] ?? 0;
}

/// 一条想法卡：正文 + 来源 + 「让它去办」。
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

  static const Map<String, String> _kindLabels = <String, String>{
    "interest_share": "话题",
    "interest_alert": "关注",
    "life_reminder": "生活",
    "followup": "跟进",
    "goal_progress": "计划",
    "goal_blocked": "卡点",
    "note": "随手",
  };

  @override
  Widget build(BuildContext context) {
    final String title = idea["title"]?.toString() ?? "";
    final String kind = idea["kind"]?.toString() ?? "";
    final int createdAt = (idea["createdAt"] as num?)?.toInt() ?? 0;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 12, 10),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: p.divider.withValues(alpha: 0.6)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            title,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 14,
              height: 1.5,
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: <Widget>[
              Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                decoration: BoxDecoration(
                  color: p.innerFieldBackground,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  _kindLabels[kind] ?? "想法",
                  style: TextStyle(color: p.textSecondary, fontSize: 10.5),
                ),
              ),
              const SizedBox(width: 8),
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

/// 一条活动记录（账本行：时间 + 标题 + 状态）。
class _ActivityRow extends StatelessWidget {
  const _ActivityRow({required this.p, required this.activity});

  final MobilePalette p;
  final Map<String, dynamic> activity;

  static const Map<String, String> _statusLabels = <String, String>{
    "pending": "进行中",
    "done": "已完成",
    "failed": "没办成",
    "changed": "已告知",
  };

  @override
  Widget build(BuildContext context) {
    final String title = activity["title"]?.toString() ?? "";
    final String summary = activity["summary"]?.toString() ?? "";
    final String status =
        activity["statusLabel"]?.toString() ??
            _statusLabels[activity["status"]?.toString()] ??
            "";
    final int createdAt = (activity["createdAt"] as num?)?.toInt() ?? 0;
    final bool failed = activity["status"]?.toString() == "failed";
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 11),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          // 左列：时间轴点 + 竖线（账本的「时间轴」观感）
          Column(
            children: <Widget>[
              Container(
                width: 7,
                height: 7,
                margin: const EdgeInsets.only(top: 5),
                decoration: BoxDecoration(
                  color: failed ? p.accent : p.textMuted.withValues(alpha: 0.5),
                  shape: BoxShape.circle,
                ),
              ),
            ],
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  title,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 14,
                    height: 1.4,
                  ),
                ),
                if (summary.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 3),
                  Text(
                    summary,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: p.textSecondary,
                      fontSize: 12.5,
                      height: 1.45,
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: 10),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              if (status.isNotEmpty)
                Text(
                  status,
                  style: TextStyle(
                    color: failed ? p.accent : p.textMuted,
                    fontSize: 11,
                  ),
                ),
              const SizedBox(height: 3),
              Text(
                _relativeTime(createdAt),
                style: TextStyle(color: p.textMuted, fontSize: 10.5),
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

/// 相对时间（与顺嘴搭车队列的年龄口径一致：刚刚 / N 分钟前 / N 小时前 / N 天前）。
String _relativeTime(int at) {
  if (at <= 0) return "";
  final int min = (DateTime.now().millisecondsSinceEpoch - at) ~/ 60000;
  if (min < 1) return "刚刚";
  if (min < 60) return "$min 分钟前";
  final int hours = min ~/ 60;
  if (hours < 24) return "$hours 小时前";
  return "${hours ~/ 24} 天前";
}
