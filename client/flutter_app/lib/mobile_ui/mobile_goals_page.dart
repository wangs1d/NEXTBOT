import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";
import "../core/services/nb_http.dart";

/// 手机端「目标」页（在办事项统一视图，按 2026-11-07 设计稿一比一还原）。
///
/// 布局：顶部筛选 chips（全部 / 进行中 / 等拍板 / 已完成）+ 右上「+ 新建目标」
/// （跳回对话 tab 交代）；目标卡片带进度条（解析 `2/5 步` 前缀）+ 当前步骤 +
/// 达成判据 + 待拍板徽标。
/// 数据源：GET /api/proactivity/goals/view?actorId=…&includeDone=1
/// （服务端 UnifiedGoalView 单源只读；includeCompleted 为手机端新增可选口径，
/// 桌面端面板不带此参不受影响）。
class MobileGoalsPage extends StatefulWidget {
  const MobileGoalsPage({super.key, this.client, this.onCreateGoal});

  /// 注入 http client(测试用)。
  final http.Client? client;

  /// 「+ 新建目标」入口：跳回对话 tab（由主壳注入 goToTab(0)）。
  final VoidCallback? onCreateGoal;

  @override
  State<MobileGoalsPage> createState() => MobileGoalsPageState();
}

enum _GoalFilter { all, active, needsUser, done }

class MobileGoalsPageState extends State<MobileGoalsPage> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _items = const <Map<String, dynamic>>[];
  _GoalFilter _filter = _GoalFilter.all;

  /// 当前处于「滑开露出删除钮」状态的卡片 id（同时只允许一张，滑开另一张自动收起）。
  String? _openSwipeId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 主壳切到本 tab 时触发重拉（IndexedStack 保活下 initState 只走一次）。
  /// 已有数据时静默后台刷新（秒进不转圈），无数据才走完整加载。
  void refresh() {
    if (!_loading) unawaited(_load(silent: _items.isNotEmpty));
  }

  /// 磁盘缓存 key：上次成功响应体原样落盘（stale-while-revalidate 用）。
  static String get _cacheKey =>
      "goals_view_${ApiConfig.effectiveActorId}";

  /// 服务端响应体 → 列表条目（网络与缓存两条路共用同一解析）。
  static List<Map<String, dynamic>> _parseItems(Map<String, dynamic> body) {
    final Map<String, dynamic> view =
        (body["view"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    final List<dynamic> rawItems =
        (view["items"] as List<dynamic>?) ?? const <dynamic>[];
    return rawItems
        .whereType<Map<String, dynamic>>()
        .toList(growable: false);
  }

  /// [silent]=true 时已有数据保持展示，成功换数据、失败不闪错误页。
  Future<void> _load({bool silent = false}) async {
    // 无数据时的完整加载（首次进入 / 错误重试）：
    // 初次进入先读磁盘缓存，命中立即上屏（秒进），网络后台静默刷新。
    if (!silent && _items.isEmpty) {
      if (_error == null) {
        final Map<String, dynamic>? cached =
            await MobilePageCache.instance.read(_cacheKey);
        if (!mounted) return;
        if (cached != null) {
          setState(() {
            _items = _parseItems(cached);
            _loading = false;
          });
          unawaited(_fetch(silent: true));
          return;
        }
      }
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    await _fetch(silent: silent);
  }

  Future<void> _fetch({required bool silent}) async {
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/view?actorId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}&includeDone=1");
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        throw Exception("服务端返回 ${res.statusCode}");
      }
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (body["ok"] != true) {
        throw Exception(body["error"]?.toString() ?? "未知错误");
      }
      MobilePageCache.instance.write(_cacheKey, body);
      if (!mounted) return;
      setState(() {
        _items = _parseItems(body);
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      // 静默刷新失败：已有数据保持展示（不闪错误页）；无数据才落到错误态。
      if (silent && _items.isNotEmpty) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  /// 左滑删除：确认后调服务端彻底删除（goals.json 同步落盘）。
  /// 返回 false 时 Dismissible 不收起卡片（删除失败要留在原地可见）。
  Future<bool> _deleteGoal(Map<String, dynamic> item) async {
    final String id = item["id"]?.toString() ?? "";
    if (id.isEmpty) return false;
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/${Uri.encodeQueryComponent(id)}?actorId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}");
      final http.Response res = await (widget.client ?? NbClient())
          .delete(uri)
          .timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (res.statusCode == 200 && body["ok"] == true) {
        if (!mounted) return true;
        setState(() {
          _items = _items
              .where((i) => i["id"]?.toString() != id)
              .toList(growable: false);
        });
        return true;
      }
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(body["error"]?.toString() ?? "删除失败(${res.statusCode})"),
        ));
      }
      return false;
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text("删除失败：$e")));
      }
      return false;
    }
  }

  /// 左滑露出删除钮 → 点删除 → 确认弹窗 → 服务端删除。
  /// 返回 true 表示已删（卡片从列表移除）；false 表示未删（滑动态收起）。
  Future<bool> _confirmDelete(Map<String, dynamic> item) async {
    final String title = item["title"]?.toString() ?? "该目标";
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("删除目标"),
        content: Text("「$title」将被彻底删除，不可恢复。"),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            style:
                TextButton.styleFrom(foregroundColor: const Color(0xFFE5484D)),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (ok != true) return false;
    return _deleteGoal(item);
  }

  static bool _isActive(Map<String, dynamic> item) {
    final String s = item["status"]?.toString() ?? "";
    return s == "watching" || s == "preparing" || s == "ready";
  }

  List<Map<String, dynamic>> get _filtered {
    switch (_filter) {
      case _GoalFilter.all:
        return _items;
      case _GoalFilter.active:
        return _items
            .where((i) => _isActive(i) && i["needsUser"] != true)
            .toList();
      case _GoalFilter.needsUser:
        return _items.where((i) => i["needsUser"] == true).toList();
      case _GoalFilter.done:
        return _items.where((i) => !_isActive(i)).toList();
    }
  }

  int _countOf(_GoalFilter f) {
    switch (f) {
      case _GoalFilter.all:
        return _items.length;
      case _GoalFilter.active:
        return _items
            .where((i) => _isActive(i) && i["needsUser"] != true)
            .length;
      case _GoalFilter.needsUser:
        return _items.where((i) => i["needsUser"] == true).length;
      case _GoalFilter.done:
        return _items.where((i) => !_isActive(i)).length;
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        title: const Text("目标"),
        actions: [
          IconButton(
            tooltip: "新建目标",
            icon: const Icon(Icons.add, size: 26),
            onPressed: widget.onCreateGoal,
          ),
          IconButton(
            tooltip: "刷新",
            icon: const Icon(Icons.refresh, size: 22),
            onPressed: _loading
                ? null
                : () => unawaited(_load(silent: _items.isNotEmpty)),
          ),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _error != null
              ? _buildError(p)
              : RefreshIndicator(
                  onRefresh: () => _load(silent: true),
                  child: _buildList(p),
                ),
    );
  }

  Widget _buildError(MobilePalette p) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "目标视图获取失败\n请确认已连接服务器(${ApiConfig.httpBase})",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 14),
            ),
            const SizedBox(height: 16),
            OutlinedButton(
                onPressed: () => unawaited(_load()), child: const Text("重试")),
          ],
        ),
      ),
    );
  }

  static const Map<_GoalFilter, String> _filterLabels = <_GoalFilter, String>{
    _GoalFilter.all: "全部",
    _GoalFilter.active: "进行中",
    _GoalFilter.needsUser: "等拍板",
    _GoalFilter.done: "已完成",
  };

  Widget _buildList(MobilePalette p) {
    final List<Map<String, dynamic>> shown = _filtered;
    return ListView(
      padding: const EdgeInsets.only(bottom: 24),
      children: [
        // 筛选 chips（设计稿：全部/进行中/等拍板/已完成）
        SizedBox(
          height: 44,
          child: ListView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
            children: [
              for (final _GoalFilter f in _GoalFilter.values)
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: _FilterChip(
                    p: p,
                    label: _filterLabels[f]!,
                    count: _countOf(f),
                    selected: _filter == f,
                    onTap: () => setState(() => _filter = f),
                  ),
                ),
            ],
          ),
        ),
        if (shown.isEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 48),
            child: Column(
              children: [
                Icon(Icons.flag_outlined, size: 44, color: p.textMuted),
                const SizedBox(height: 12),
                Text(
                  _filter == _GoalFilter.all
                      ? "还没有在办目标\n在对话里交代的事，会自动出现在这里"
                      : "这个筛选下没有目标",
                  textAlign: TextAlign.center,
                  style:
                      TextStyle(color: p.textMuted, fontSize: 14, height: 1.5),
                ),
              ],
            ),
          )
        else
          for (final Map<String, dynamic> item in shown)
            SwipeToDeleteGoalCard(
              p: p,
              item: item,
              open: _openSwipeId == item["id"]?.toString(),
              onOpen: () =>
                  setState(() => _openSwipeId = item["id"]?.toString()),
              onClose: () {
                if (_openSwipeId == item["id"]?.toString()) {
                  setState(() => _openSwipeId = null);
                }
              },
              onDelete: () => _confirmDelete(item),
            ),
      ],
    );
  }
}

/// 受限左滑删除卡（2026-11-07 用户拍板）：卡片本体基本不动，左滑只露出右侧
/// 一小块红色删除钮（[actionWidth] 宽），点按钮才走确认弹窗 + 服务端删除。
/// 不再是 Dismissible 整卡滑走式——卡片不消失，松手停在「露钮」或「复位」。
///
/// 公开导出（2026-12-12）：「目标」tab 与旧目标页共用同一套左滑交互，删除回调
/// 由外层注入（两处各自决定删完怎么刷新自己的列表）。
class SwipeToDeleteGoalCard extends StatefulWidget {
  const SwipeToDeleteGoalCard({
    super.key,
    required this.p,
    required this.item,
    required this.open,
    required this.onOpen,
    required this.onClose,
    this.onDelete,
    this.onTap,
    this.actionLabel,
    this.onAction,
    this.actionBusy = false,
  });

  final MobilePalette p;
  final Map<String, dynamic> item;
  final bool open;
  final VoidCallback onOpen;
  final VoidCallback onClose;

  /// 点删除钮（内部已走确认弹窗）；null = 不提供删除入口。
  final Future<bool> Function()? onDelete;

  /// 点卡片本体（滑开态下改为一键收起，不会误触）。
  final VoidCallback? onTap;

  /// 卡片右下角主操作（透传给 [GoalCard]，见其字段说明）。
  final String? actionLabel;
  final VoidCallback? onAction;
  final bool actionBusy;

  /// 露出的删除钮宽度（卡片左移上限）。
  static const double actionWidth = 76;

  @override
  State<SwipeToDeleteGoalCard> createState() => _SwipeToDeleteGoalCardState();
}

class _SwipeToDeleteGoalCardState extends State<SwipeToDeleteGoalCard>
    with SingleTickerProviderStateMixin {
  late final AnimationController _ctrl = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 180),
    value: widget.open ? 1.0 : 0.0,
  );
  bool _dragging = false;

  /// 当前位移：value 1 = 完全滑开（-actionWidth）。
  double get _dx => -SwipeToDeleteGoalCard.actionWidth * _ctrl.value;

  @override
  void didUpdateWidget(covariant SwipeToDeleteGoalCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 页级单开：另一张卡被滑开时本卡收到 open=false，动画收回。
    if (!widget.open && oldWidget.open && !_dragging) {
      _ctrl.reverse();
    }
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _onDragUpdate(DragUpdateDetails d) {
    _dragging = true;
    // 手指左移（delta.dx<0）→ 露钮 → value 增大。
    _ctrl.value = (_ctrl.value - d.delta.dx / SwipeToDeleteGoalCard.actionWidth)
        .clamp(0.0, 1.0);
  }

  void _onDragEnd(DragEndDetails d) {
    _dragging = false;
    final bool fastOpen = d.velocity.pixelsPerSecond.dx < -400;
    final bool open = _ctrl.value > 0.45 || fastOpen;
    if (open) {
      widget.onOpen();
      _ctrl.forward();
    } else {
      widget.onClose();
      _ctrl.reverse();
    }
  }

  Future<void> _handleDeleteTap() async {
    final Future<bool> Function()? del = widget.onDelete;
    if (del == null) {
      _ctrl.reverse();
      return;
    }
    final bool deleted = await del();
    if (!mounted) return;
    // 未删（取消确认 / 接口失败）：收起滑动态；已删则卡片随列表项移除。
    if (!deleted) _ctrl.reverse();
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: [
        // 底层：右侧红色删除钮（与卡片同外边距 right 16 / top 10）。
        if (widget.onDelete != null)
          Positioned(
            right: 16,
            top: 10,
            bottom: 0,
            width: SwipeToDeleteGoalCard.actionWidth,
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: _handleDeleteTap,
              child: Container(
                decoration: BoxDecoration(
                  color: const Color(0xFFE5484D),
                  borderRadius: BorderRadius.circular(16),
                ),
                alignment: Alignment.center,
                child: const Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: <Widget>[
                    Icon(Icons.delete_outline_rounded,
                        color: Colors.white, size: 22),
                    SizedBox(height: 2),
                    Text(
                      "删除",
                      style: TextStyle(color: Colors.white, fontSize: 11),
                    ),
                  ],
                ),
              ),
            ),
          ),
        // 顶层：卡片本体，跟随手势水平位移（上限 = 钮宽）。
        AnimatedBuilder(
          animation: _ctrl,
          builder: (BuildContext context, Widget? child) => Transform.translate(
            offset: Offset(_dx, 0),
            child: child,
          ),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onHorizontalDragUpdate: _onDragUpdate,
            onHorizontalDragEnd: _onDragEnd,
            onTap: () {
              // 滑开态下点卡片本体 = 收起；否则交给外部（下钻详情）。
              if (_ctrl.value > 0) {
                widget.onClose();
              } else {
                widget.onTap?.call();
              }
            },
            child: GoalCard(
              p: widget.p,
              item: widget.item,
              actionLabel: widget.actionLabel,
              onAction: widget.onAction,
              actionBusy: widget.actionBusy,
            ),
          ),
        ),
      ],
    );
  }
}

/// 筛选 chip：选中 = 深色底反白，未选中 = 浅底灰字。
class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.p,
    required this.label,
    required this.count,
    required this.selected,
    required this.onTap,
  });

  final MobilePalette p;
  final String label;
  final int count;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? p.textPrimary : p.surface,
          borderRadius: BorderRadius.circular(999),
          border: selected
              ? null
              : Border.all(color: p.divider.withValues(alpha: 0.7)),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label,
              style: TextStyle(
                color: selected ? p.background : p.textSecondary,
                fontSize: 13,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              ),
            ),
            // 计数恒展示（含 0）：四个 chip 宽度节奏一致，否则有无计数参差
            const SizedBox(width: 5),
            Text(
              "$count",
              style: TextStyle(
                color: selected
                    ? p.background.withValues(alpha: 0.7)
                    : p.textMuted,
                fontSize: 12,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 目标卡（2026-12-20 精简版）：标题（右挂状态角标）+ 达成判据 + 进度条 +
/// 一行进度 + 右下主操作。
///
/// 2026-12-20 用户定：去掉「计划推进 / 跟踪 / 预执行」这类内部口径小标签——
/// 用户不关心它是哪种类型，只关心「在办什么、走到哪了、要不要我出手」。
/// 已完成区的卡片标题置灰、右上标「已完成 / 已过期」，不出操作按钮。
/// 按钮分级：「去拍板」实底主按钮（要用户出手，抢注意力）；「继续推进」浅底
/// 次级按钮（不抢画面）。
///
/// 公开导出（2026-12-12）：新的「目标」tab 复用它渲染同一份数据，避免两套卡片
/// 样式各自漂移。左滑删除与点击由外层 [GoalCardList] 负责。
class GoalCard extends StatelessWidget {
  const GoalCard({
    super.key,
    required this.p,
    required this.item,
    this.onTap,
    this.actionLabel,
    this.onAction,
    this.actionBusy = false,
  });

  final MobilePalette p;
  final Map<String, dynamic> item;

  /// 点击卡片（null = 不可点，旧行为）。目标 tab 用它下钻到步骤详情。
  final VoidCallback? onTap;

  /// 卡片右下角主按钮文案（「继续推进」/「去拍板」）；null = 不显示按钮。
  final String? actionLabel;

  /// 点主按钮（null = 不显示按钮）。
  final VoidCallback? onAction;

  /// 主按钮正在忙（转圈 + 禁用，防连点）。
  final bool actionBusy;

  static const Map<String, String> _doneLabels = <String, String>{
    "done": "已完成",
    "expired": "已过期",
  };

  static bool _isActiveStatus(String status) =>
      status == "watching" || status == "preparing" || status == "ready";

  /// 解析进度串前缀「2/5」→ 进度条占比；解析不出返回 null（只展示文字）。
  static (int, int)? _parseFraction(String? progress) {
    if (progress == null) return null;
    final RegExpMatch? m = RegExp(r"(\d+)\s*/\s*(\d+)").firstMatch(progress);
    if (m == null) return null;
    final int cur = int.parse(m.group(1)!);
    final int total = int.parse(m.group(2)!);
    if (total <= 0) return null;
    return (cur.clamp(0, total), total);
  }

  Widget _pill(String text, {required Color fg, required Color bg}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        text,
        style: TextStyle(color: fg, fontSize: 11, fontWeight: FontWeight.w600),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final String title = item["title"]?.toString() ?? "";
    final String status = item["status"]?.toString() ?? "";
    final String? progress = item["progress"]?.toString();
    final bool needsUser = item["needsUser"] == true;
    final bool done = !_isActiveStatus(status);
    final (int, int)? fraction = done ? null : _parseFraction(progress);
    final String? criteria = item["successCriteria"]?.toString();
    final String? action = done ? null : actionLabel;
    final bool showAction = action != null && onAction != null;
    final String? doneLabel = done ? _doneLabels[status] ?? "已完成" : null;

    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: Container(
        margin: const EdgeInsets.fromLTRB(16, 10, 16, 0),
        padding: const EdgeInsets.fromLTRB(16, 13, 16, 13),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(16),
          border: needsUser && !done
              ? Border.all(color: p.accent.withValues(alpha: 0.35))
              : null,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            // 标题行：标题占满，右挂「待你拍板」（要用户出手）或「已完成 / 已过期」
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Expanded(
                  child: Text(
                    title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: done ? p.textMuted : p.textPrimary,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                      height: 1.35,
                    ),
                  ),
                ),
                if (needsUser) ...<Widget>[
                  const SizedBox(width: 8),
                  _pill(
                    done ? "验收未过" : "待你拍板",
                    fg: p.accent,
                    bg: p.accent.withValues(alpha: 0.12),
                  ),
                ] else if (doneLabel != null) ...<Widget>[
                  const SizedBox(width: 8),
                  _pill(
                    doneLabel,
                    fg: p.textMuted,
                    bg: p.innerFieldBackground,
                  ),
                ],
              ],
            ),
            if (criteria != null && criteria.isNotEmpty) ...<Widget>[
              const SizedBox(height: 5),
              Text(
                "达成：$criteria",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: p.textMuted, fontSize: 12.5),
              ),
            ],
            // 进度条（在办目标才有）：解析「2/5」前缀。Row+stretch+flex 确定性
            // 绘制——上一版 Align+FractionallySizedBox 里无子节点的 DecoratedBox
            // 在松约束下高度塌 0，填充层整个消失（真机截图像素级验证过）。
            if (fraction != null) ...[
              const SizedBox(height: 10),
              ClipRRect(
                borderRadius: BorderRadius.circular(3),
                child: SizedBox(
                  height: 5,
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: <Widget>[
                      if (fraction.$1 > 0)
                        Expanded(
                            flex: fraction.$1,
                            child: ColoredBox(color: p.accent)),
                      Expanded(
                          flex: fraction.$2 - fraction.$1,
                          child: ColoredBox(color: p.innerFieldBackground)),
                    ],
                  ),
                ),
              ),
            ],
            if (progress != null && progress.isNotEmpty) ...[
              SizedBox(height: fraction != null ? 8 : 6),
              Text(
                progress,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: done ? p.textMuted : p.textSecondary,
                  fontSize: 13,
                ),
              ),
            ],
            // 主操作按钮：待拍板 →「去拍板」（实底）；在办 →「继续推进」（浅底）。
            if (showAction) ...<Widget>[
              const SizedBox(height: 12),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: <Widget>[
                  _GoalCardActionButton(
                    p: p,
                    label: action,
                    busy: actionBusy,
                    emphasized: needsUser,
                    onTap: onAction!,
                  ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 目标卡右下角的主操作胶囊按钮：
/// - [emphasized]=true（去拍板）：实底反白，与详情页底部主按钮同一套视觉；
/// - [emphasized]=false（继续推进）：浅底 + 细描边，次级操作不抢画面。
/// 忙碌时原位转圈并禁用。放进 `InkWell` 之外也无水波，用 GestureDetector。
class _GoalCardActionButton extends StatelessWidget {
  const _GoalCardActionButton({
    required this.p,
    required this.label,
    required this.busy,
    required this.onTap,
    this.emphasized = true,
  });

  final MobilePalette p;
  final String label;
  final bool busy;
  final bool emphasized;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final Color fg = emphasized ? p.background : p.textPrimary;
    return Semantics(
      button: true,
      label: label,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: busy ? null : onTap,
        child: Container(
          height: 32,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          decoration: BoxDecoration(
            color: emphasized ? p.textPrimary : p.innerFieldBackground,
            borderRadius: BorderRadius.circular(999),
            border: emphasized
                ? null
                : Border.all(color: p.divider.withValues(alpha: 0.9)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (busy) ...<Widget>[
                SizedBox(
                  width: 12,
                  height: 12,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.6,
                    color: fg,
                  ),
                ),
                const SizedBox(width: 6),
              ],
              Text(
                busy ? "推进中…" : label,
                style: TextStyle(
                  color: fg,
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  height: 1.1,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 可复用的目标卡列表（2026-12-12）：「目标」tab 与旧的独立目标页共用。
///
/// 左滑删除的交互与样式全部沿用 [SwipeToDeleteGoalCard]（卡片不消失，松手停在
/// 「露钮」或「复位」），点卡片走 [onTap]——目标 tab 传它下钻详情页。
class GoalCardList extends StatefulWidget {
  const GoalCardList({
    super.key,
    required this.items,
    this.onTap,
    this.actionLabelOf,
    this.onAction,
    this.busyId,
  });

  final List<Map<String, dynamic>> items;

  /// 点击某张卡（null = 不可点）。
  final void Function(Map<String, dynamic> item)? onTap;

  /// 每张卡右下角主按钮的文案（null = 该卡不显示按钮）。
  final String? Function(Map<String, dynamic> item)? actionLabelOf;

  /// 点某张卡的主按钮。
  final void Function(Map<String, dynamic> item)? onAction;

  /// 正在忙的目标 id（对应卡的主按钮转圈 + 禁用）。
  final String? busyId;

  @override
  State<GoalCardList> createState() => _GoalCardListState();
}

class _GoalCardListState extends State<GoalCardList> {
  /// 当前处于「滑开露出删除钮」状态的卡片 id（同时只允许一张）。
  String? _openSwipeId;

  /// 本地已删掉的 id：服务端删成功后立刻从列表消失（父级重拉前也不闪回来）。
  final Set<String> _removed = <String>{};

  /// 确认后调服务端彻底删除（goals.json 同步落盘）。
  Future<bool> _confirmDelete(Map<String, dynamic> item) async {
    final String id = item["id"]?.toString() ?? "";
    if (id.isEmpty) return false;
    final String title = item["title"]?.toString() ?? "该目标";
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("删除目标"),
        content: Text("「$title」将被彻底删除，不可恢复。"),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            style: TextButton.styleFrom(foregroundColor: const Color(0xFFE5484D)),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return false;
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/${Uri.encodeQueryComponent(id)}"
          "?userId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}");
      final http.Response res =
          await NbHttp.delete(uri).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body =
          jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
      if (res.statusCode == 200 && body["ok"] == true) {
        if (mounted) setState(() => _removed.add(id));
        return true;
      }
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(body["error"]?.toString() ?? "删除失败(${res.statusCode})"),
        ));
      }
      return false;
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text("删除失败：$e")));
      }
      return false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final List<Map<String, dynamic>> shown = widget.items
        .where((Map<String, dynamic> i) => !_removed.contains(i["id"]?.toString()))
        .toList(growable: false);
    return ListView(
      // 卡片少（或空）时也要能下拉刷新
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(top: 2, bottom: 32),
      children: <Widget>[
        for (final Map<String, dynamic> item in shown)
          SwipeToDeleteGoalCard(
            p: p,
            item: item,
            open: _openSwipeId == item["id"]?.toString(),
            onTap: widget.onTap == null ? null : () => widget.onTap!(item),
            actionLabel: widget.actionLabelOf?.call(item),
            onAction: widget.onAction == null
                ? null
                : () => widget.onAction!(item),
            actionBusy: widget.busyId != null &&
                widget.busyId == item["id"]?.toString(),
            onOpen: () => setState(() => _openSwipeId = item["id"]?.toString()),
            onClose: () {
              if (_openSwipeId == item["id"]?.toString()) {
                setState(() => _openSwipeId = null);
              }
            },
            onDelete: () => _confirmDelete(item),
          ),
      ],
    );
  }
}
