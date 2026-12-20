import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/agent_name_store.dart";
import "../core/services/nb_http.dart";
import "mobile_agent_home_page.dart";
import "mobile_goal_detail_page.dart";
import "mobile_goals_page.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";
import "mobile_top_agent_header.dart";

/// 顶栏高度与对话页同源（128）：数字人圆框 + 名字胶囊两层，和主界面同高，
/// 切页时形象不跳。
const double _kGoalTopBarHeight = 128;

/// 手机端「目标」tab —— 目标模式主界面（2026-12-12，对齐 Meta Muse 的 Goals / Ideas / Done）。
///
/// 2026-12-19 改版（用户定稿）：
/// - 顶栏与对话页同一套：中间「数字人圆框 + 名字胶囊」居中（共用 [MobileTopAgentHeader]），
///   右上角「创建」胶囊按钮；原来的「目标」标题、右上「＋」、左上菜单钮全部删掉；
/// - 三区分段条从 AppBar 底挪到正文顶部，往下让出呼吸感。
///
/// 2026-12-20 改版（用户定稿）：
/// - 第三段由「活动」改为「**已完成**」：与「目标」同一份 `/goals/view` 数据里
///   按状态拆开——在办（watching/preparing/ready）进「目标」，done/expired 进
///   「已完成」。不再单独拉 `/agent/activities` 台账（它是助手足迹账本，不是
///   用户关心的目标，混在一起反而看不出「我有哪些事办成了」）；
/// - 卡片做减法：去掉 kind 小标签（跟踪/预执行/计划推进是内部口径，用户看不懂
///   也不需要），只留标题 + 达成判据 + 进度 + 主操作；按钮分级——「去拍板」是
///   实底主按钮（要用户出手），「继续推进」是浅底次级按钮（不抢画面）。
///
/// 为什么是**单页三区**而不是三个独立 tab：Muse 把目标、想法、活动放在同一屏的
/// 三个分段里，因为它们回答的是同一条链上的三个问题——
///   · **目标**：我正在办的事，办到哪一步了，要不要我拍板
///   · **想法**：它替我发现、但按打扰纪律压下了的事（不丢，但也不吵）
///   · **已完成**：办完的 / 到期的目标，收在这里留个底
/// 分成三个 tab 会把「办到一半卡住 → 我该干什么」这件事拆到两屏去找。
///
/// 数据源（服务端 proactivity 路由，身份一律由周界 hook 钉成登录账号）：
///   · GET  /api/proactivity/goals/view         目标列表（includeDone=1 含已完成，本页按状态拆两段）
///   · GET  /api/proactivity/goals/ideas       想法列表
///   · POST /api/proactivity/goals/:id/steps   步骤级操作（详情页用）
///
/// 与「动态」tab 的分工：动态是**外部世界**（账单/快递/邮件），本页是
/// **它替我办的事**（目标/想法/已完成）。两页不重叠。
class MobileGoalModePage extends StatefulWidget {
  const MobileGoalModePage({
    super.key,
    this.client,
    this.onCreateGoal,
    this.onOpenProfile,
    this.agentName,
    this.isActive,
    this.initialSection = GoalSection.goals,
  });

  /// 注入 http client（测试用）。
  final http.Client? client;

  /// 「创建」入口：跳回对话 tab（由主壳注入）。
  final VoidCallback? onCreateGoal;

  /// 顶栏数字人/名字点击（由主壳注入，通常是打开 Agent 专属页）；空时自己 push。
  final VoidCallback? onOpenProfile;

  /// 名字兜底（[AgentNameStore] 未就绪时用）。
  final String? agentName;

  /// 本页是否处于前台（主壳 IndexedStack 切 tab 判定）：空闲刷新只在可见时跑。
  final bool Function()? isActive;

  /// 初始分段（截图取证 / 深链用）。
  final GoalSection initialSection;

  @override
  State<MobileGoalModePage> createState() => MobileGoalModePageState();
}

/// 三个分段（顺序即分段条顺序）。
enum GoalSection { goals, ideas, done }

class MobileGoalModePageState extends State<MobileGoalModePage>
    with SingleTickerProviderStateMixin {
  late final TabController _tabs;
  late GoalSection _section;

  // —— 目标（在办 + 已完成共用一份 /goals/view 数据，按状态拆分）——
  bool _goalsLoading = true;
  String? _goalsError;
  List<Map<String, dynamic>> _goals = const <Map<String, dynamic>>[];

  /// 正在从卡片上「继续推进」的目标 id（防连点：同一时间只推一个）。
  String? _advancingGoalId;

  // —— 想法 ——
  bool _ideasLoading = true;
  String? _ideasError;
  List<Map<String, dynamic>> _ideas = const <Map<String, dynamic>>[];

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
    if (_section == GoalSection.ideas) {
      await _loadSection(GoalSection.ideas, silent: silent);
    }
  }

  Future<void> _loadSection(GoalSection section, {bool silent = false}) async {
    switch (section) {
      case GoalSection.goals:
      case GoalSection.done:
        // 同一份数据，两段只是过滤口径不同
        await _loadGoals(silent: silent);
      case GoalSection.ideas:
        await _loadIdeas(silent: silent);
    }
  }

  /// 在办口径（与服务端 goal-unified-view 的 GOAL_ACTIVE 一致）。
  static bool _isActiveGoal(Map<String, dynamic> item) {
    final String s = item["status"]?.toString() ?? "";
    return s == "watching" || s == "preparing" || s == "ready";
  }

  List<Map<String, dynamic>> get _activeGoals =>
      _goals.where(_isActiveGoal).toList(growable: false);

  List<Map<String, dynamic>> get _doneGoals =>
      _goals.where((Map<String, dynamic> g) => !_isActiveGoal(g))
          .toList(growable: false);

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
          // 「待拍板」在详情页里一键回对话确认（页面不替用户确认外部操作）。
          onGoToChat: widget.onCreateGoal,
        ),
      ),
    );
    // 回来重拉：详情页可能改了步骤状态，列表的进度条要跟上
    if (mounted) unawaited(_loadGoals(silent: true));
  }

  /// 卡片右下角主按钮（2026-12-19）：
  /// - 待拍板（needsUser）→ 进详情页（底部一键「去对话确认」）；
  /// - 其余在办目标 → 直接「继续推进」（与详情页底部同一个 advance 接口；
  ///   撞上外部操作只提示、不替用户拍板）。
  Future<void> _advanceGoalFromCard(Map<String, dynamic> item) async {
    if (item["needsUser"] == true) {
      await _openGoal(item);
      return;
    }
    final String id = item["id"]?.toString() ?? "";
    if (id.isEmpty || _advancingGoalId != null) return;
    setState(() => _advancingGoalId = id);
    try {
      final http.Response res = await _post(
        Uri.parse(
            "${ApiConfig.httpBase}/api/proactivity/goals/advance?${_actorQuery()}"),
        <String, dynamic>{"goalId": id},
      ).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (!mounted) return;
      if (res.statusCode == 200 && body["ok"] == true) {
        _toast(_advanceOutcomeText(body["outcome"]?.toString() ?? ""));
        unawaited(_loadGoals(silent: true));
      } else {
        _toast(body["error"]?.toString() ?? "没推进成（HTTP ${res.statusCode}）");
      }
    } catch (e) {
      if (mounted) _toast("推进失败：$e");
    } finally {
      if (mounted) setState(() => _advancingGoalId = null);
    }
  }

  static String _advanceOutcomeText(String outcome) {
    switch (outcome) {
      case "dispatched":
        return "已经开始办了，好了会在对话里告诉你";
      case "awaiting_confirm":
        return "这一步涉及外部操作，进详情点「去对话确认」";
      case "blocked":
        return "暂时推不动，进详情看步骤说明";
      case "already_doing":
        return "这一步还在办，等它跑完";
      case "finished":
        return "整个计划已经完成";
      default:
        return "已提交";
    }
  }

  /// 卡片主按钮文案：待拍板给「去拍板」，在办的给「继续推进」，已完成的不给按钮。
  static String? _goalActionLabel(Map<String, dynamic> item) {
    if (item["needsUser"] == true) return "去拍板";
    final String status = item["status"]?.toString() ?? "";
    if (status == "watching" || status == "preparing" || status == "ready") {
      return "继续推进";
    }
    return null;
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
    final int needsUser =
        _activeGoals.where((g) => g["needsUser"] == true).length;
    // 顶部与对话页完全同构（2026-12-19 用户定稿）：透明底 + extendBodyBehindAppBar，
    // 整个页面从手机物理顶端铺满；顶栏让出状态栏后落「数字人 + 名字胶囊」，
    // 正文从顶栏底边（状态栏 + 128）往下开始。主壳里被 SafeArea(top) 包住时
    // MediaQuery.padding.top 变 0，同样不重复让位——两种挂法观感一致。
    final double topInset = MediaQuery.paddingOf(context).top;
    return Scaffold(
      backgroundColor: Colors.transparent,
      extendBodyBehindAppBar: true,
      appBar: _buildTopBar(context, p),
      body: Column(
        children: <Widget>[
          // 三区分段条：顶栏之下留一段呼吸再落胶囊。
          SizedBox(height: topInset + _kGoalTopBarHeight + 16),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: _SectionBar(
              controller: _tabs,
              p: p,
              dark: dark,
              counts: <GoalSection, int>{
                GoalSection.goals: _activeGoals.length,
                GoalSection.ideas: _ideas.length,
                GoalSection.done: _doneGoals.length,
              },
              // 「目标」段的小圆点：有几件在等你拍板
              badge: needsUser > 0 ? needsUser : null,
            ),
          ),
          const SizedBox(height: 4),
          Expanded(
            child: TabBarView(
              controller: _tabs,
              children: <Widget>[
                _buildGoalsSection(p),
                _buildIdeasSection(p),
                _buildDoneSection(p),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 顶栏（2026-12-19 改版，与对话页同一套；2026-12-20 去掉左上菜单钮）：
  /// 透明悬浮，中间共用 [MobileTopAgentHeader]（数字人圆框 + 名字胶囊）、
  /// 右上「创建」胶囊。
  PreferredSizeWidget _buildTopBar(BuildContext context, MobilePalette p) {
    return AppBar(
      backgroundColor: Colors.transparent,
      // M3 会给 AppBar 垫 surfaceTint 材质底，不关掉名字胶囊背后会多一条色带。
      forceMaterialTransparency: true,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      toolbarHeight: _kGoalTopBarHeight,
      centerTitle: true,
      titleSpacing: 0,
      automaticallyImplyLeading: false,
      title: MobileTopAgentHeader(
        agentName: widget.agentName,
        avatarKey: const ValueKey<String>("mobile-dh-goal-top"),
        onTap: widget.onOpenProfile ??
            () => _openAgentHome(
                  (AgentNameStore.instance.name.value ??
                          widget.agentName ??
                          "")
                      .trim(),
                ),
      ),
      actions: <Widget>[
        // 右上「创建」胶囊：高度沿用与头像/名字同一视觉区的配色与尺寸。
        Padding(
          padding: const EdgeInsets.only(right: 16, top: 7),
          child: _CreatePillButton(onTap: widget.onCreateGoal),
        ),
      ],
    );
  }

  void _openAgentHome(String name) {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileAgentHomePage(agentName: name),
      ),
    );
  }

  // —— 分段一：目标（在办）——
  Widget _buildGoalsSection(MobilePalette p) {
    if (_goalsLoading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_goalsError != null) {
      return _buildError(p, _goalsError!, () => unawaited(_loadGoals()));
    }
    final List<Map<String, dynamic>> items = _activeGoals;
    if (items.isEmpty) {
      return RefreshIndicator(
        onRefresh: () => _loadGoals(silent: true),
        child: _buildEmpty(
          p,
          icon: Icons.flag_outlined,
          text: "还没有在办目标\n在对话里说一件需要分几步、跨天办的事，它会自己拆好放在这里",
          actionLabel: widget.onCreateGoal != null ? "去对话里说" : null,
          onAction: widget.onCreateGoal,
        ),
      );
    }
    // 列表本体直接复用 goals_page 的卡片与左滑删除（同一条数据口径、同一套样式）；
    // 差别只在本页点卡片会下钻到详情，而不是只能看进度条。
    return RefreshIndicator(
      onRefresh: () => _loadGoals(silent: true),
      child: GoalCardList(
        items: items,
        onTap: (Map<String, dynamic> item) => unawaited(_openGoal(item)),
        actionLabelOf: _goalActionLabel,
        onAction: (Map<String, dynamic> item) =>
            unawaited(_advanceGoalFromCard(item)),
        busyId: _advancingGoalId,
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

  // —— 分段三：已完成（与「目标」同一份数据，筛 status 非在办的）——
  Widget _buildDoneSection(MobilePalette p) {
    if (_goalsLoading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    if (_goalsError != null) {
      return _buildError(p, _goalsError!, () => unawaited(_loadGoals()));
    }
    final List<Map<String, dynamic>> items = _doneGoals;
    if (items.isEmpty) {
      return RefreshIndicator(
        onRefresh: () => _loadGoals(silent: true),
        child: _buildEmpty(
          p,
          icon: Icons.task_alt_rounded,
          text: "还没有完成的目标\n办完的、到期结束的目标会收在这里留个底",
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: () => _loadGoals(silent: true),
      child: GoalCardList(
        items: items,
        onTap: (Map<String, dynamic> item) => unawaited(_openGoal(item)),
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
    GoalSection.done: "已完成",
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

  @override
  Widget build(BuildContext context) {
    final String title = idea["title"]?.toString() ?? "";
    final int createdAt = (idea["createdAt"] as num?)?.toInt() ?? 0;
    // 内容做减法（2026-12-19）：去掉「话题 / 关注 / 生活」那枚来源标签——用户
    // 不关心它是哪类想法，只关心这句话值不值得办。正文最多三行，下面一行
    // 时间 + 一个「让它去办」，就这两样。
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

/// 顶栏右上角「创建」胶囊（2026-12-19，对齐参考稿）：白底黑字、轻投影，
/// 深色模式用表面色 + 细描边。点它跳回对话去说想要什么。
class _CreatePillButton extends StatelessWidget {
  const _CreatePillButton({this.onTap});

  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final MobilePalette p = MobileTheme.of(context);
    return Semantics(
      button: true,
      label: "创建",
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Container(
          height: 36,
          padding: const EdgeInsets.symmetric(horizontal: 16),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: dark ? p.surface : Colors.white,
            borderRadius: BorderRadius.circular(999),
            border: Border.all(
              color: dark
                  ? Colors.white.withValues(alpha: 0.10)
                  : p.divider.withValues(alpha: 0.7),
            ),
            boxShadow: dark
                ? null
                : <BoxShadow>[
                    BoxShadow(
                      color: Colors.black.withValues(alpha: 0.06),
                      blurRadius: 10,
                      offset: const Offset(0, 3),
                    ),
                  ],
          ),
          child: Text(
            "创建",
            style: TextStyle(
              color: dark ? const Color(0xFFE9EAEF) : p.textPrimary,
              fontSize: 14,
              fontWeight: FontWeight.w600,
              height: 1.1,
            ),
          ),
        ),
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
