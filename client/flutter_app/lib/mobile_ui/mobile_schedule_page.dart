import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../core/services/schedule_api_client.dart";
import "mobile_page_cache.dart";
import "mobile_schedule_detail_page.dart";
import "mobile_tab_top.dart";
import "mobile_theme.dart";

/// 手机端「日程」首页（2026-12-19 v8 定稿落地；2026-12-20 顶部与主界面对齐）。
///
/// 设计稿 [docs/design/schedule-surface-redesign/mockup.html]（v8）：
/// - 顶部不再由本页自绘「日程」标题/头像：主壳统一叠加与对话页同款的
///   透明悬浮顶栏 [MobileTabTopBar]（菜单圆框 + 数字人头像/名字胶囊），
///   本页整页从物理屏幕顶端铺满，滚动列表顶部按主界面同款渐隐（[MobileTabFade]），
///   默认内容起点放在头像/名字胶囊下方一点（状态栏 + 128 + 12）；
/// - 今日日程常驻 hero 卡（加高）：中间是当前/选中的事件卡，上下露出半隐的
///   前后事件卡（过去划线），支持上下滑动切换；滑离当前事件后右上出现
///   「回到当前」胶囊，一键回到当前/下一件事件；
/// - 下方轮播卡位按优先级动态展示（默认第一张「接下来 7 天」；下一件事件
///   出发前 60 分钟内「出门准备」提到首位优先展示），文案全部由真实日程
///   数据派生，不写死；每 5.5 秒自动轮播，支持左右滑动与点指示器切换；
/// - 完整 30 天/按天视图沿用二级页 [MobileScheduleAllPage]（hero 底部
///   「查看全部日程」进入）。
class MobileSchedulePage extends StatefulWidget {
  const MobileSchedulePage({
    super.key,
    required this.scheduleApi,
    required this.sessionId,
    this.onGoToChat,
    this.now,
    this.agentName,
    this.isActive,
    this.enableAutoRotate = true,
    this.slotAutoRotateInterval = const Duration(milliseconds: 5500),
  });

  final ScheduleApiClient scheduleApi;
  final String sessionId;

  /// 卡片上的行动按钮（让它订 / 帮我叫车 / 帮我定时间 等）点击后回到对话 tab。
  final VoidCallback? onGoToChat;

  /// 当前时刻来源（默认真实时钟；测试可注入固定时钟）。
  final DateTime Function()? now;

  /// 名字兜底（主壳统一顶栏使用；保留入参兼容既有调用方）。
  final String? agentName;

  /// 前台可见判定（非当前 tab 时不自动轮播，避免离屏空转）。
  final bool Function()? isActive;

  /// 是否自动轮播（默认开；部分测试可关闭以获得确定画面）。
  final bool enableAutoRotate;

  /// 轮播自动切换间隔（定稿：5.5 秒）。
  final Duration slotAutoRotateInterval;

  @override
  State<MobileSchedulePage> createState() => MobileSchedulePageState();
}

class MobileSchedulePageState extends State<MobileSchedulePage> {
  /// 展示范围：从今天零点起往后 30 天。
  static const int _lookaheadDays = 30;

  bool _loading = true;
  String? _error;

  /// 解析后的全部条目（今天零点起 30 天内，已滤掉 cancelled 与无法解析时刻的）。
  List<_ScheduleEntry> _entries = <_ScheduleEntry>[];

  /// 今日卡当前选中的事件 key（null = 跟随默认：下一件，否则当天最后一件）。
  String? _heroKey;

  /// 轮播卡当前下标与卡组签名（卡组顺序变化时回到第一张）。
  int _slotIndex = 0;
  String? _slotSig;
  Timer? _slotTimer;

  /// 轮播卡切换方向：+1 从右进（下一张），-1 从左进（上一张）。
  int _slotDir = 1;

  /// 轮播卡横向拖动跟手位移（px）。
  double _slotDragX = 0;
  bool _slotDragging = false;

  /// 今日卡纵向拖动跟手位移（px）与切换方向（+1 下一件从下进，-1 上一件从上进）。
  double _heroDrag = 0;
  bool _heroDragging = false;
  int _heroDir = 1;

  /// 页面纵向滚动控制器：给「接下来 7 天」的内部滑窗在边界时接力滚动。
  final ScrollController _pageScrollCtrl = ScrollController();

  DateTime _now() => (widget.now ?? DateTime.now)();

  @override
  void initState() {
    super.initState();
    _restartSlotTimer();
    _load();
  }

  @override
  void dispose() {
    _slotTimer?.cancel();
    _pageScrollCtrl.dispose();
    super.dispose();
  }

  void _restartSlotTimer() {
    _slotTimer?.cancel();
    if (!widget.enableAutoRotate) return;
    _slotTimer = Timer.periodic(widget.slotAutoRotateInterval, _onSlotTick);
  }

  /// 外部触发的重新拉取（切到本 tab 时主壳调用）：已有数据静默后台刷新。
  void refresh() {
    if (!_loading) unawaited(_load(silent: _entries.isNotEmpty));
  }

  String get _cacheKey => "schedule_${widget.sessionId}";

  Future<void> _load({bool silent = false}) async {
    if (!silent && _entries.isEmpty) {
      if (_error == null) {
        final Map<String, dynamic>? cached =
            await MobilePageCache.instance.read(_cacheKey);
        if (!mounted) return;
        if (cached != null) {
          _apply(_asList(cached["tasks"]));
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
    final DateTime now = _now();
    final DateTime from = DateTime(now.year, now.month, now.day);
    final DateTime to = from.add(const Duration(days: _lookaheadDays));
    final ScheduleApiResult<List<Map<String, dynamic>>> result =
        await widget.scheduleApi.listScheduleTasksResult(
      widget.sessionId,
      from: from,
      to: to,
    );
    if (!mounted) return;
    if (!result.ok) {
      if (silent && _entries.isNotEmpty) return;
      setState(() {
        _loading = false;
        _error = result.error ?? "拉取日程失败";
      });
      return;
    }
    final List<Map<String, dynamic>> tasks =
        result.value ?? const <Map<String, dynamic>>[];
    MobilePageCache.instance.write(_cacheKey, <String, dynamic>{
      "tasks": tasks,
    });
    _apply(tasks);
  }

  void _apply(List<Map<String, dynamic>> tasks) {
    final DateTime now = _now();
    final DateTime from = DateTime(now.year, now.month, now.day);
    setState(() {
      _entries = _parse(tasks, from);
      _heroKey = null;
      _slotIndex = 0;
      _slotSig = null;
      _loading = false;
      _error = null;
    });
    // 卡组签名在首帧前就位：第一次轮播 tick 直接翻到第二张，而不是空转一轮。
    _slotSig = _derive(now).slotOrder.join(",");
  }

  static List<Map<String, dynamic>> _asList(Object? raw) {
    return ((raw as List<dynamic>?) ?? const <dynamic>[])
        .whereType<Map<String, dynamic>>()
        .toList(growable: false);
  }

  /// 服务端分级提醒策略里的「出发」提前量（schedule-reminder-policy 的
  /// preReminders.depart / 显式 remindBeforeMinutes）——出门准备卡优先按它倒推，
  /// 这样页面上的出发时刻和服务端真实推送「该出门了」的时刻一致。
  static int? _departLeadFromTask(Map<String, dynamic> task) {
    final Object? pre = task["preReminders"];
    if (pre is List) {
      for (final Object? stage in pre) {
        if (stage is! Map) continue;
        if ((stage["stage"]?.toString() ?? "") != "depart") continue;
        final num? offset = stage["offsetMinutes"] as num?;
        if (offset == null) continue;
        final int m = offset.round();
        if (m > 0 && m <= 180) return m;
      }
    }
    final Object? remindBefore = task["remindBeforeMinutes"];
    if (remindBefore is List) {
      int? best;
      for (final Object? v in remindBefore) {
        final num? n = v is num ? v : num.tryParse(v?.toString() ?? "");
        if (n == null) continue;
        final int m = n.round();
        if (m > 0 && m <= 180 && (best == null || m > best)) best = m;
      }
      if (best != null) return best;
    }
    return null;
  }

  /// 无服务端计划、备注也没写字面提前量时的兜底估时：按事件场景给不同预留。
  /// 机场/高铁留足值机安检时间，就医/面试留排队余量，聚餐/电影按市内通勤，
  /// 运动/上课离家近就少留——避免所有事件都写死 20 分钟。
  static int _heuristicPrepMinutes(_ScheduleEntry e) {
    final String text = "${e.title} ${e.location} ${e.note}";
    if (RegExp(r"机场|航班|乘机|值机|登机|候机|飞机").hasMatch(text)) return 90;
    if (RegExp(r"高铁|火车站|动车|客运站|汽车站|码头|港口|候车").hasMatch(text)) {
      return 45;
    }
    if (RegExp(r"医院|看牙|牙医|体检|复诊|门诊|看病|挂号|面试|考试|笔试|办证|签证|政务|银行")
        .hasMatch(text)) {
      return 40;
    }
    if (RegExp(r"聚餐|吃饭|晚饭|午饭|早饭|约会|咖啡|电影|演出|看展|展览|剧场|剧院|生日|婚礼|聚会|拜访")
        .hasMatch(text)) {
      return 25;
    }
    if (RegExp(r"健身|运动|跑步|游泳|瑜伽|球|上课|课程|培训").hasMatch(text)) {
      return 15;
    }
    return 20;
  }

  /// 服务端任务记录 → 展示条目（口径同日历页：重复提醒按 occurrences 逐条展开，
  /// 已响过的实例划线保留，绝不因为时间过去就消失）。
  List<_ScheduleEntry> _parse(
    List<Map<String, dynamic>> tasks,
    DateTime rangeFrom,
  ) {
    final List<_ScheduleEntry> out = <_ScheduleEntry>[];
    for (final Map<String, dynamic> t in tasks) {
      final String status = t["status"]?.toString() ?? "active";
      if (status == "cancelled") continue;
      final bool taskCompleted = status == "completed";
      final String title = (t["shortTitle"] ??
              t["reminderMessage"] ??
              t["title"] ??
              t["description"] ??
              "")
          .toString()
          .trim();
      if (title.isEmpty) continue;
      final String id = t["taskId"]?.toString() ?? "";
      final String location = (t["location"]?.toString() ?? "").trim();
      final String note =
          (t["description"] ?? t["notes"] ?? "").toString().trim();
      final int? departLead = _departLeadFromTask(t);

      final Set<int> fired = <int>{};
      final Object? rawFired = t["firedOccurrences"];
      if (rawFired is List) {
        for (final Object? raw in rawFired) {
          if (raw is! String || raw.isEmpty) continue;
          final DateTime? at = DateTime.tryParse(raw)?.toLocal();
          if (at != null) fired.add(at.millisecondsSinceEpoch);
        }
      }

      final List<String> isos = <String>[];
      final Object? rawOccurrences = t["occurrences"];
      if (rawOccurrences is List) {
        for (final Object? raw in rawOccurrences) {
          if (raw is String && raw.isNotEmpty) isos.add(raw);
        }
      }
      if (isos.isEmpty) {
        final String? iso = taskCompleted
            ? ((t["lastRunAt"] ?? t["runAt"]) as String?)
            : ((t["nextRunAt"] ?? t["runAt"]) as String?);
        if (iso != null && iso.isNotEmpty) isos.add(iso);
      }

      final Set<DateTime> seen = <DateTime>{};
      for (final String iso in isos) {
        final DateTime? at = DateTime.tryParse(iso)?.toLocal();
        if (at == null) continue;
        if (at.isBefore(rangeFrom)) continue;
        if (!seen.add(at)) continue;
        out.add(_ScheduleEntry(
          id: id,
          at: at,
          title: title,
          location: location,
          note: note,
          completed: fired.contains(at.millisecondsSinceEpoch) ||
              (taskCompleted && fired.isEmpty),
          departLeadMinutes: departLead,
        ));
      }
    }
    out.sort((_ScheduleEntry a, _ScheduleEntry b) => a.at.compareTo(b.at));
    return out;
  }

  // ═══════════ 轮播计时 ═══════════

  void _onSlotTick(Timer _) {
    if (!mounted) return;
    if (widget.isActive != null && !widget.isActive!()) return;
    final _Derived d = _derive(_now());
    if (d.slotOrder.length <= 1) return;
    final String sig = d.slotOrder.join(",");
    setState(() {
      if (_slotSig != sig) {
        _slotSig = sig;
        _slotIndex = 0;
        _slotDir = 1;
      } else {
        _slotIndex = (_slotIndex + 1) % d.slotOrder.length;
        _slotDir = 1;
      }
    });
  }

  void _selectSlot(int index, int total, {int? dir}) {
    if (total <= 0) return;
    final int next = ((index % total) + total) % total;
    if (next == _slotIndex && dir == null) {
      _restartSlotTimer();
      return;
    }
    setState(() {
      _slotDir = dir ?? (next >= _slotIndex ? 1 : -1);
      _slotIndex = next;
      _slotDragX = 0;
      _slotDragging = false;
    });
    _restartSlotTimer();
  }

  // ═══════════ 派生：全部文案由真实日程数据算出 ═══════════

  static final RegExp _importantRe =
      RegExp(r"生日|纪念日|周年|婚礼|满月|乔迁|七夕|情人节|母亲节|父亲节|中秋|端午|除夕");
  static final RegExp _pendingRe = RegExp(r"待定|还没定时间|还没定日子|还没定哪天|还没约|抽空|找时间");
  static final RegExp _cueRe = RegExp(r"还没|没定|待定|记得|帮我|订|预约|续|准备|安排");

  bool _isPast(_ScheduleEntry e, DateTime now) =>
      e.completed || !e.at.isAfter(now);

  bool _isImportant(_ScheduleEntry e) =>
      _importantRe.hasMatch(e.title) || _importantRe.hasMatch(e.note);

  bool _isPending(_ScheduleEntry e) =>
      _pendingRe.hasMatch(e.note) || _pendingRe.hasMatch(e.title);

  bool _hasActionCue(_ScheduleEntry e) => _cueRe.hasMatch(e.note);

  String? _actionPillLabel(_ScheduleEntry e) {
    if (!_hasActionCue(e)) return null;
    if (e.note.contains("订")) return "让它订";
    if (e.note.contains("准备")) return "帮我准备";
    if (e.note.contains("记得")) return "提醒我";
    return "让它办";
  }

  static String _entryKey(_ScheduleEntry e) =>
      "${e.id}|${e.at.millisecondsSinceEpoch}|${e.title}";

  static bool _sameDay(DateTime a, DateTime b) =>
      a.year == b.year && a.month == b.month && a.day == b.day;

  /// 下一个「还没到点且未完成」的今日事件；无则 null。
  _ScheduleEntry? _nextEntryOf(List<_ScheduleEntry> today, DateTime now) {
    for (final _ScheduleEntry e in today) {
      if (e.completed) continue;
      if (e.at.isAfter(now)) return e;
    }
    return null;
  }

  _Derived _derive(DateTime now) {
    final DateTime todayStart = DateTime(now.year, now.month, now.day);
    final DateTime tomorrowStart = todayStart.add(const Duration(days: 1));
    // 拉取窗口仍取满 30 天（供「重要的日子」等卡片识别更远的事项）。
    // 「接下来 7 天」严格只收明天起 7 个自然日内的事件（12/20–12/26）。
    final DateTime next7Cutoff = tomorrowStart.add(const Duration(days: 7));

    final List<_ScheduleEntry> today =
        _entries.where((_ScheduleEntry e) => _sameDay(e.at, now)).toList();
    final _ScheduleEntry? current = _nextEntryOf(today, now);
    final _ScheduleEntry? defaultHero =
        current ?? (today.isNotEmpty ? today.last : null);

    int heroIndex;
    if (_heroKey != null) {
      heroIndex =
          today.indexWhere((_ScheduleEntry e) => _entryKey(e) == _heroKey);
    } else {
      heroIndex = -1;
    }
    if (heroIndex < 0) {
      heroIndex = defaultHero == null ? 0 : today.indexOf(defaultHero);
    }

    // 重要的日子：30 天内最近的生日/纪念日等（由日程标题/备注识别）。
    final List<_ScheduleEntry> important = _entries
        .where((_ScheduleEntry e) => !_isPast(e, now) && _isImportant(e))
        .toList();
    final _ScheduleEntry? mem = important.isNotEmpty ? important.first : null;

    // 待定时间：备注/标题里标明「待定 / 还没定」的未到点事件。
    final List<_ScheduleEntry> pending = _entries
        .where((_ScheduleEntry e) => !_isPast(e, now) && _isPending(e))
        .toList();

    // 接下来 7 天：明天起 7 个自然日内，排除重要的日子/待定时间，同一任务只取最近一次。
    // 不截断条数：卡片最多露出 4 条，超出部分由卡内滑窗上下滑动查看。
    final Set<String> seenTask = <String>{};
    final List<_ScheduleEntry> next7All = <_ScheduleEntry>[];
    for (final _ScheduleEntry e in _entries) {
      if (e.at.isBefore(tomorrowStart) || !e.at.isBefore(next7Cutoff)) continue;
      if (_isPast(e, now)) continue;
      if (_isPending(e) || _isImportant(e)) continue;
      if (e.id.isNotEmpty && !seenTask.add(e.id)) continue;
      next7All.add(e);
    }
    next7All.sort((_ScheduleEntry a, _ScheduleEntry b) {
      final int sa = _hasActionCue(a) ? 0 : 1;
      final int sb = _hasActionCue(b) ? 0 : 1;
      if (sa != sb) return sa.compareTo(sb);
      return a.at.compareTo(b.at);
    });
    final List<_ScheduleEntry> next7 =
        List<_ScheduleEntry>.unmodifiable(next7All);

    // 出门准备：针对下一件有地点或备注（需要详细安排）的日程。
    _ScheduleEntry? prep;
    DateTime? prepDeparture;
    int prepMinutes = 20;
    if (current != null &&
        (current.location.isNotEmpty || current.note.isNotEmpty)) {
      prep = current;
      // 备注里写明了几点出发（如「18:05 出发」）→ 以它为准算提前量；
      // 否则按「N 分钟」路程倒推；再否则用服务端提醒策略的出发提前量，
      // 最后才按事件场景（机场/就医/聚餐/运动…）兜底估时。
      final RegExpMatch? hm =
          RegExp(r"(\d{1,2})[:：](\d{2})\s*出发").firstMatch(current.note);
      if (hm != null) {
        final int hh = int.parse(hm.group(1)!);
        final int mm = int.parse(hm.group(2)!);
        if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60) {
          DateTime candidate = DateTime(
              current.at.year, current.at.month, current.at.day, hh, mm);
          if (candidate.isAfter(current.at)) {
            candidate = candidate.subtract(const Duration(days: 1));
          }
          final int diff = current.at.difference(candidate).inMinutes;
          if (diff > 0 && diff <= 180) {
            prepMinutes = diff;
            prepDeparture = candidate;
          }
        }
      }
      if (prepDeparture == null) {
        final RegExpMatch? m = RegExp(r"(\d+)\s*分钟").firstMatch(current.note);
        if (m != null) {
          final int? v = int.tryParse(m.group(1)!);
          if (v != null && v > 0 && v <= 180) prepMinutes = v;
        } else if (current.departLeadMinutes != null) {
          prepMinutes = current.departLeadMinutes!;
        } else {
          prepMinutes = _heuristicPrepMinutes(current);
        }
        prepDeparture = current.at.subtract(Duration(minutes: prepMinutes));
      }
    }
    // 事件临近：出发时刻前 60 分钟内（含已过出发时刻但事件还没开始）→ 置顶优先。
    final bool prepUrgent = prep != null &&
        current != null &&
        current.at.isAfter(now) &&
        !prepDeparture!.isAfter(now.add(const Duration(minutes: 60)));

    final List<String> order = <String>[];
    if (prep != null && prepUrgent) order.add("prep");
    order.add("next7");
    if (prep != null && !prepUrgent) order.add("prep");
    if (mem != null) order.add("mem");
    if (pending.isNotEmpty) order.add("todo");

    return _Derived(
      today: today,
      current: current,
      defaultHero: defaultHero,
      heroIndex: heroIndex,
      next7: next7,
      next7Total: next7All.length,
      prep: prep,
      prepDeparture: prepDeparture,
      prepMinutes: prepMinutes,
      mem: mem,
      pending: pending.take(2).toList(growable: false),
      pendingTotal: pending.length,
      slotOrder: order,
    );
  }

  // ═══════════ 文案 ═══════════

  static const List<String> _weekdays = <String>[
    "周一",
    "周二",
    "周三",
    "周四",
    "周五",
    "周六",
    "周日",
  ];

  String _weekday(DateTime d) => _weekdays[(d.weekday - 1) % 7];

  String _hm(DateTime d) =>
      "${d.hour.toString().padLeft(2, "0")}:${d.minute.toString().padLeft(2, "0")}";

  String _countdown(DateTime at, DateTime now) {
    final Duration d = at.difference(now);
    if (!d.isNegative) {
      if (d.inDays >= 1) return "${d.inDays} 天后";
      final int h = d.inHours;
      final int m = d.inMinutes % 60;
      if (h >= 1) return m > 0 ? "$h 小时 $m 分后" : "$h 小时后";
      final int mins = d.inMinutes;
      return mins <= 0 ? "马上开始" : "$mins 分钟后";
    }
    return "";
  }

  String _ago(DateTime at, DateTime now) {
    final Duration d = now.difference(at);
    if (d.inMinutes < 1) return "刚刚";
    if (d.inHours < 1) return "${d.inMinutes} 分钟前";
    if (d.inDays < 1) return "${d.inHours} 小时前";
    return "${d.inDays} 天前";
  }

  String _daysUntil(DateTime at, DateTime now) {
    final DateTime a = DateTime(at.year, at.month, at.day);
    final DateTime b = DateTime(now.year, now.month, now.day);
    final int days = a.difference(b).inDays;
    if (days <= 0) return "就是今天";
    if (days == 1) return "明天";
    return "还有 $days 天";
  }

  // ═══════════ 交互 ═══════════

  void _openAll() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileScheduleAllPage(
          scheduleApi: widget.scheduleApi,
          sessionId: widget.sessionId,
          onGoToChat: widget.onGoToChat,
          now: widget.now,
        ),
      ),
    );
  }

  void _onActionTap() {
    final VoidCallback? go = widget.onGoToChat;
    if (go != null) go();
  }

  // ═══════════ 构建 ═══════════

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final _C c = _C(p, Theme.of(context).brightness == Brightness.dark);
    final DateTime now = _now();
    final _Derived d = _derive(now);

    // 整页从物理顶端铺满（主壳已去掉顶部 SafeArea）：底色铺到状态栏后面，
    // 顶栏由主壳统一叠加的 [MobileTabTopBar] 承担；本页只把可滚动内容包进
    // 与对话页同款的顶部渐隐遮罩，列表顶部留白 = 状态栏 + 悬浮顶栏 + 12。
    return ColoredBox(
      color: p.background,
      child: MobileTabFade(child: _buildBody(c, now, d)),
    );
  }

  Widget _buildBody(_C c, DateTime now, _Derived d) {
    if (_loading && _entries.isEmpty) {
      return Center(
        child: CircularProgressIndicator(strokeWidth: 2, color: c.text2),
      );
    }
    if (_error != null && _entries.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                _error!,
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, color: c.text2, height: 1.5),
              ),
              const SizedBox(height: 14),
              _Pressable(
                pressedScale: 0.94,
                haptic: _Haptic.selection,
                onTap: () => unawaited(_load()),
                child: Container(
                  height: 34,
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: c.pillBg,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    "重试",
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: c.pillFg,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      );
    }

    final List<String> order = d.slotOrder;
    final int idx = order.isEmpty ? 0 : _slotIndex.clamp(0, order.length - 1);
    final String slotKind = order.isEmpty ? "next7" : order[idx];
    final String slotKey = "slot_$slotKind";

    return ListView(
      controller: _pageScrollCtrl,
      // 默认起点在悬浮顶栏（头像 + 名字胶囊）下方一点；向上滚动时内容穿过
      // 顶栏下方，由 MobileTabFade 渐隐溶解（与对话页同款）。
      padding: EdgeInsets.fromLTRB(
        16,
        MediaQuery.paddingOf(context).top + kMobileTopBarHeight + kMobileTopContentGap,
        16,
        12,
      ),
      physics: const BouncingScrollPhysics(
        parent: AlwaysScrollableScrollPhysics(),
      ),
      children: <Widget>[
        _buildHero(c, now, d),
        const SizedBox(height: 10),
        GestureDetector(
          behavior: HitTestBehavior.opaque,
          onHorizontalDragStart: (_) {
            setState(() => _slotDragging = true);
          },
          onHorizontalDragUpdate: (DragUpdateDetails details) {
            setState(() {
              _slotDragX = (_slotDragX + details.delta.dx).clamp(-110.0, 110.0);
            });
          },
          onHorizontalDragEnd: (DragEndDetails details) {
            final double v = details.primaryVelocity ?? 0;
            final double d = _slotDragX;
            setState(() {
              _slotDragX = 0;
              _slotDragging = false;
            });
            if (v < -180 || d < -42) {
              _selectSlot(idx + 1, order.length, dir: 1);
              HapticFeedback.selectionClick();
            } else if (v > 180 || d > 42) {
              _selectSlot(idx - 1, order.length, dir: -1);
              HapticFeedback.selectionClick();
            }
          },
          onHorizontalDragCancel: () {
            if (_slotDragging || _slotDragX != 0) {
              setState(() {
                _slotDragX = 0;
                _slotDragging = false;
              });
            }
          },
          child: AnimatedSlide(
            offset: Offset(_slotDragX * 0.35 / 360, 0),
            duration: _slotDragging
                ? Duration.zero
                : const Duration(milliseconds: 220),
            curve: Curves.easeOutCubic,
            child: AnimatedSize(
              duration: const Duration(milliseconds: 280),
              curve: Curves.easeOutCubic,
              alignment: Alignment.topCenter,
              child: AnimatedSwitcher(
                duration: const Duration(milliseconds: 260),
                reverseDuration: const Duration(milliseconds: 180),
                switchInCurve: Curves.easeOutCubic,
                switchOutCurve: Curves.easeInCubic,
                transitionBuilder: (Widget child, Animation<double> anim) {
                  final bool incoming = child.key == ValueKey<String>(slotKey);
                  final double dx =
                      incoming ? 0.06 * _slotDir : -0.035 * _slotDir;
                  return FadeTransition(
                    opacity: anim,
                    child: SlideTransition(
                      position: Tween<Offset>(
                        begin: Offset(dx, 0),
                        end: Offset.zero,
                      ).animate(anim),
                      child: child,
                    ),
                  );
                },
                child: KeyedSubtree(
                  key: ValueKey<String>(slotKey),
                  child: _buildSlotCard(c, now, d, slotKind),
                ),
              ),
            ),
          ),
        ),
        const SizedBox(height: 10),
        _buildDots(c, idx, order.length),
      ],
    );
  }

  // ═══════════ ① 今日日程 hero 卡（常驻） ═══════════

  Widget _buildHero(_C c, DateTime now, _Derived d) {
    final List<_ScheduleEntry> today = d.today;
    final int doneCount =
        today.where((_ScheduleEntry e) => _isPast(e, now)).length;
    final String sub =
        "${now.month}月${now.day}日 ${_weekday(now)} · 已完成 $doneCount / ${today.length}";

    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(26),
        gradient: c.dark
            ? const LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: <Color>[Color(0xFF202024), Color(0xFF1A1A1D)],
              )
            : null,
        color: c.dark ? null : Colors.white,
        border: Border.all(
          color: c.dark ? Colors.white.withValues(alpha: 0.085) : c.border,
          width: 1,
        ),
        boxShadow: c.dark
            ? null
            : const <BoxShadow>[
                BoxShadow(
                    color: Color(0x0A111112),
                    blurRadius: 2,
                    offset: Offset(0, 1)),
                BoxShadow(
                    color: Color(0x0F111112),
                    blurRadius: 26,
                    offset: Offset(0, 10)),
              ],
      ),
      padding: const EdgeInsets.fromLTRB(18, 14, 18, 0),
      child: Column(
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      "今日日程",
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                        color: c.text,
                        letterSpacing: 0.3,
                        height: 25 / 18,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      sub,
                      style: TextStyle(
                        fontSize: 12.5,
                        color: c.text2,
                        letterSpacing: 0.2,
                        height: 1.35,
                      ),
                    ),
                  ],
                ),
              ),
              Container(
                margin: const EdgeInsets.only(top: 1),
                height: 24,
                padding: const EdgeInsets.symmetric(horizontal: 10),
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: c.pillBg,
                  borderRadius: BorderRadius.circular(999),
                ),
                child: Text(
                  "今天",
                  style: TextStyle(
                    fontSize: 11.5,
                    fontWeight: FontWeight.w700,
                    color: c.pillFg,
                    letterSpacing: 0.6,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (today.isEmpty)
            _buildEmptyHero(c)
          else
            _buildEventStack(c, now, d),
          _buildHeroFoot(c),
        ],
      ),
    );
  }

  Widget _buildEmptyHero(_C c) {
    return Container(
      margin: const EdgeInsets.only(top: 10),
      height: 156,
      width: double.infinity,
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(22),
        color: c.surface2,
        border: Border.all(color: c.border, width: 1),
      ),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          Text(
            "今天没有安排",
            style: TextStyle(
              fontSize: 17.5,
              fontWeight: FontWeight.w600,
              color: c.text,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            "想加点什么，直接跟我说一声就行",
            style: TextStyle(fontSize: 12.5, color: c.text2),
          ),
        ],
      ),
    );
  }

  Widget _buildEventStack(_C c, DateTime now, _Derived d) {
    final List<_ScheduleEntry> today = d.today;
    final int idx = d.heroIndex.clamp(0, today.length - 1);
    final _ScheduleEntry main = today[idx];
    final _ScheduleEntry? prev = idx > 0 ? today[idx - 1] : null;
    final _ScheduleEntry? next = idx < today.length - 1 ? today[idx + 1] : null;
    final bool showBack =
        d.defaultHero != null && _entryKey(main) != _entryKey(d.defaultHero!);

    final String mainKey = _entryKey(main);
    final double pullUp = (-_heroDrag / 60).clamp(0.0, 1.0);
    final double pullDown = (_heroDrag / 60).clamp(0.0, 1.0);

    void select(int i) {
      if (i < 0 || i >= today.length) return;
      setState(() {
        _heroDir = i >= idx ? 1 : -1;
        _heroKey = _entryKey(today[i]);
        _heroDrag = 0;
        _heroDragging = false;
      });
      HapticFeedback.selectionClick();
    }

    void resetDrag() {
      if (!_heroDragging && _heroDrag == 0) return;
      setState(() {
        _heroDrag = 0;
        _heroDragging = false;
      });
    }

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onVerticalDragStart: (_) {
        setState(() => _heroDragging = true);
      },
      onVerticalDragUpdate: (DragUpdateDetails details) {
        setState(() {
          _heroDrag = (_heroDrag + details.delta.dy).clamp(-90.0, 90.0);
        });
      },
      onVerticalDragEnd: (DragEndDetails details) {
        final double v = details.primaryVelocity ?? 0;
        final double dy = _heroDrag;
        setState(() {
          _heroDrag = 0;
          _heroDragging = false;
        });
        if (v < -150 || dy < -34) {
          select(idx + 1);
        } else if (v > 150 || dy > 34) {
          select(idx - 1);
        }
      },
      onVerticalDragCancel: resetDrag,
      child: AnimatedSlide(
        offset: Offset(0, _heroDrag * 0.35 / 212),
        duration:
            _heroDragging ? Duration.zero : const Duration(milliseconds: 220),
        curve: Curves.easeOutCubic,
        child: AnimatedScale(
          scale: 1 - _heroDrag.abs() / 1800,
          duration:
              _heroDragging ? Duration.zero : const Duration(milliseconds: 220),
          curve: Curves.easeOutCubic,
          child: SizedBox(
            height: 212,
            child: Stack(
              clipBehavior: Clip.none,
              children: <Widget>[
                if (prev != null)
                  Positioned(
                    top: 0,
                    left: 8,
                    right: 8,
                    height: 76,
                    child: _buildGhostSwitcher(
                      c,
                      prev,
                      now,
                      d,
                      above: true,
                      hideSub: showBack,
                      emphasis: pullDown,
                      onTap: () => select(idx - 1),
                    ),
                  ),
                if (next != null)
                  Positioned(
                    bottom: 0,
                    left: 8,
                    right: 8,
                    height: 76,
                    child: _buildGhostSwitcher(
                      c,
                      next,
                      now,
                      d,
                      above: false,
                      hideSub: false,
                      emphasis: pullUp,
                      onTap: () => select(idx + 1),
                    ),
                  ),
                // 主卡最后画（等价设计稿 z-index: 2），压住上下半隐卡被遮住的部分。
                // 切事件时按方向滑入滑出 + 淡入 + 轻微缩放，避免生硬瞬切。
                Positioned(
                  top: 28,
                  left: 0,
                  right: 0,
                  height: 156,
                  child: LayoutBuilder(
                    // 用 LayoutBuilder 锁定卡片尺寸，AnimatedSwitcher 内部 Stack
                    // 才能拿到有限的 tight 约束（否则切卡那一帧会被当成无约束布局）。
                    builder: (BuildContext ctx, BoxConstraints cons) {
                      return AnimatedSwitcher(
                        duration: const Duration(milliseconds: 260),
                        reverseDuration: const Duration(milliseconds: 180),
                        switchInCurve: Curves.easeOutCubic,
                        switchOutCurve: Curves.easeInCubic,
                        transitionBuilder:
                            (Widget child, Animation<double> anim) {
                          final bool incoming = child.key ==
                              ValueKey<String>("hero_main_$mainKey");
                          final Offset begin = incoming
                              ? Offset(0, 0.09 * _heroDir)
                              : Offset(0, -0.05 * _heroDir);
                          return FadeTransition(
                            opacity: anim,
                            child: SlideTransition(
                              position: Tween<Offset>(
                                begin: begin,
                                end: Offset.zero,
                              ).animate(anim),
                              child: ScaleTransition(
                                scale: Tween<double>(begin: 0.97, end: 1.0)
                                    .animate(anim),
                                child: child,
                              ),
                            ),
                          );
                        },
                        child: KeyedSubtree(
                          key: ValueKey<String>("hero_main_$mainKey"),
                          child: SizedBox.expand(
                            child: _Pressable(
                              key: const ValueKey<String>("hero_main_press"),
                              pressedScale: 0.975,
                              haptic: _Haptic.light,
                              onTap: _openAll,
                              child: _buildMainEventCard(c, now, d, main),
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
                Positioned(
                  top: 0,
                  right: 4,
                  child: AnimatedSwitcher(
                    duration: const Duration(milliseconds: 200),
                    reverseDuration: const Duration(milliseconds: 140),
                    switchInCurve: Curves.easeOutBack,
                    switchOutCurve: Curves.easeIn,
                    transitionBuilder: (Widget child, Animation<double> anim) {
                      return FadeTransition(
                        opacity: anim,
                        child: ScaleTransition(
                          scale: Tween<double>(begin: 0.86, end: 1.0)
                              .animate(anim),
                          child: child,
                        ),
                      );
                    },
                    child: showBack
                        ? KeyedSubtree(
                            key: const ValueKey<String>("hero_back"),
                            child: _buildBackPill(c, onTap: () {
                              final int target = d.defaultHero == null
                                  ? idx
                                  : today.indexOf(d.defaultHero!);
                              select(target < 0 ? idx : target);
                            }),
                          )
                        : const SizedBox.shrink(
                            key: ValueKey<String>("hero_back_none"),
                          ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildBackPill(_C c, {required VoidCallback onTap}) {
    return _Pressable(
      pressedScale: 0.93,
      haptic: _Haptic.selection,
      onTap: onTap,
      child: Container(
        height: 30,
        padding: const EdgeInsets.fromLTRB(8, 0, 12, 0),
        decoration: BoxDecoration(
          color: c.dark ? c.surface3 : Colors.white,
          borderRadius: BorderRadius.circular(999),
          border: Border.all(
            color: c.dark ? c.borderStrong : const Color(0xFFDEDEE4),
            width: 1,
          ),
          boxShadow: c.dark
              ? <BoxShadow>[
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.35),
                    blurRadius: 16,
                    offset: const Offset(0, 6),
                  )
                ]
              : <BoxShadow>[
                  BoxShadow(
                    color: const Color(0x1F111112),
                    blurRadius: 16,
                    offset: const Offset(0, 6),
                  )
                ],
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.keyboard_arrow_up_rounded, size: 16, color: c.text2),
            const SizedBox(width: 2),
            Text(
              "回到当前",
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w600,
                color: c.text,
                letterSpacing: 0.2,
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 半隐 ghost 卡的切换容器：换事件时淡入 + 轻微纵向滑入/滑出。
  Widget _buildGhostSwitcher(
    _C c,
    _ScheduleEntry e,
    DateTime now,
    _Derived d, {
    required bool above,
    required bool hideSub,
    required double emphasis,
    required VoidCallback onTap,
  }) {
    return AnimatedSwitcher(
      duration: const Duration(milliseconds: 220),
      reverseDuration: const Duration(milliseconds: 160),
      switchInCurve: Curves.easeOutCubic,
      switchOutCurve: Curves.easeInCubic,
      transitionBuilder: (Widget child, Animation<double> anim) {
        return FadeTransition(
          opacity: anim,
          child: SlideTransition(
            position: Tween<Offset>(
              begin: Offset(0, above ? -0.06 : 0.06),
              end: Offset.zero,
            ).animate(anim),
            child: child,
          ),
        );
      },
      child: KeyedSubtree(
        key: ValueKey<String>("ghost_${above ? "up" : "down"}_${_entryKey(e)}"),
        child: Transform.scale(
          scale: 1 + emphasis * 0.02,
          child: Opacity(
            opacity: 0.9 + emphasis * 0.1,
            child: _Pressable(
              pressedScale: 0.985,
              pressedOpacity: 0.72,
              haptic: _Haptic.selection,
              onTap: onTap,
              child: _buildGhost(c, e, now, d, above: above, hideSub: hideSub),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildGhost(
    _C c,
    _ScheduleEntry e,
    DateTime now,
    _Derived d, {
    required bool above,
    required bool hideSub,
  }) {
    final bool past = _isPast(e, now);
    String sub;
    if (past) {
      sub = e.completed ? "已完成" : "已过去";
    } else if (d.current != null && _entryKey(e) == _entryKey(d.current!)) {
      sub = "下一件";
    } else {
      sub = "之后";
    }
    final TextStyle timeStyle = TextStyle(
      fontSize: 13.5,
      fontWeight: FontWeight.w700,
      color: past ? c.muted : c.text2,
      height: 20 / 13.5,
      letterSpacing: 0.1,
      decoration: past ? TextDecoration.lineThrough : TextDecoration.none,
      decorationColor: c.muted,
      decorationThickness: 1.5,
    );
    final TextStyle titleStyle = TextStyle(
      fontSize: 13.5,
      fontWeight: FontWeight.w600,
      color: past ? c.muted : c.text2,
      height: 20 / 13.5,
      letterSpacing: 0.1,
      decoration: past ? TextDecoration.lineThrough : TextDecoration.none,
      decorationColor: c.muted,
      decorationThickness: 1.5,
    );

    final Widget content = Padding(
      padding: EdgeInsets.only(
        top: above ? 7 : 0,
        bottom: above ? 0 : 7,
        left: 16,
        right: above && hideSub ? 98 : 16,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          SizedBox(
            width: 42,
            child: Text(
              _hm(e.at),
              maxLines: 1,
              softWrap: false,
              overflow: TextOverflow.visible,
              style: timeStyle,
            ),
          ),
          Expanded(
            child: Row(
              children: <Widget>[
                Flexible(
                  child: Text(
                    e.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: titleStyle,
                  ),
                ),
                if (!hideSub) ...<Widget>[
                  const SizedBox(width: 8),
                  Text(
                    sub,
                    style: TextStyle(
                      fontSize: 11,
                      color: c.muted,
                      height: 16 / 11,
                      letterSpacing: 0.2,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );

    return Container(
      decoration: BoxDecoration(
        color: c.dark ? const Color(0xFF17171A) : const Color(0xFFEFEFF2),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(
          color: c.dark
              ? Colors.white.withValues(alpha: 0.085)
              : const Color(0xFFE4E4EA),
          width: 1,
        ),
      ),
      alignment: above ? Alignment.topCenter : Alignment.bottomCenter,
      child: content,
    );
  }

  Widget _buildMainEventCard(
    _C c,
    DateTime now,
    _Derived d,
    _ScheduleEntry e,
  ) {
    final bool past = _isPast(e, now);
    final bool isCurrent =
        d.current != null && _entryKey(e) == _entryKey(d.current!);
    final String label =
        past ? (e.completed ? "已完成" : "已过点") : (isCurrent ? "下一件" : "之后");
    final String pill = past ? _ago(e.at, now) : _countdown(e.at, now);
    final String note;
    if (past) {
      note = e.note.isEmpty ? "已结束" : "已结束 · ${e.note}";
    } else if (e.note.isNotEmpty) {
      note = e.note;
    } else if (e.location.isNotEmpty) {
      note = "到点会提醒你 · ${e.location}";
    } else {
      note = "到点会提醒你";
    }
    final TextStyle timeStyle = TextStyle(
      fontSize: 40,
      fontWeight: FontWeight.w700,
      color: past ? c.muted : c.text,
      height: 46 / 40,
      letterSpacing: -0.8,
      fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
      decoration: past ? TextDecoration.lineThrough : TextDecoration.none,
      decorationColor: c.muted,
      decorationThickness: 2,
    );
    final TextStyle titleStyle = TextStyle(
      fontSize: 17.5,
      fontWeight: FontWeight.w600,
      color: past ? c.muted : c.text,
      height: 24 / 17.5,
      letterSpacing: 0.2,
      decoration: past ? TextDecoration.lineThrough : TextDecoration.none,
      decorationColor: c.muted,
      decorationThickness: 2,
    );

    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(22),
        gradient: c.dark
            ? const LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: <Color>[Color(0xFF25252A), Color(0xFF1F1F23)],
              )
            : null,
        color: c.dark ? null : Colors.white,
        border: Border.all(
          color: c.dark
              ? Colors.white.withValues(alpha: 0.12)
              : const Color(0xFFE6E6EB),
          width: 1,
        ),
        boxShadow: c.dark
            ? <BoxShadow>[
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.42),
                  blurRadius: 28,
                  offset: const Offset(0, 12),
                )
              ]
            : <BoxShadow>[
                BoxShadow(
                  color: const Color(0x1A111112),
                  blurRadius: 26,
                  offset: const Offset(0, 12),
                )
              ],
      ),
      padding: const EdgeInsets.fromLTRB(18, 12, 18, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: past ? c.muted : c.text,
                  boxShadow: past
                      ? null
                      : <BoxShadow>[
                          BoxShadow(
                            color: c.text.withValues(alpha: 0.14),
                            spreadRadius: 3,
                          )
                        ],
                ),
              ),
              const SizedBox(width: 6),
              Text(
                label,
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 1.6,
                  color: c.text2,
                  height: 1.3,
                ),
              ),
              const Spacer(),
              Container(
                height: 22,
                padding: const EdgeInsets.symmetric(horizontal: 9),
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: (!c.dark && !past) ? Colors.white : null,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(
                    color: past
                        ? c.border
                        : (c.dark ? c.borderStrong : const Color(0xFFE2E2E7)),
                    width: 1,
                  ),
                ),
                child: Text(
                  pill,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w600,
                    letterSpacing: 0.2,
                    color: past ? c.text2 : c.text,
                    height: 1.2,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              SizedBox(
                width: 126,
                child: Text(
                  _hm(e.at),
                  maxLines: 1,
                  softWrap: false,
                  overflow: TextOverflow.visible,
                  style: timeStyle,
                ),
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(left: 4),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        e.title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: titleStyle,
                      ),
                      if (e.location.isNotEmpty) ...<Widget>[
                        const SizedBox(height: 3),
                        Row(
                          children: <Widget>[
                            Icon(Icons.place_outlined,
                                size: 13,
                                color: past
                                    ? c.muted.withValues(alpha: 0.85)
                                    : c.text2),
                            const SizedBox(width: 2),
                            Expanded(
                              child: Text(
                                e.location,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 12.5,
                                  color: past
                                      ? c.muted.withValues(alpha: 0.85)
                                      : c.text2,
                                  height: 1.3,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ],
          ),
          const Spacer(),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.only(top: 8),
            decoration: BoxDecoration(
              border: Border(
                top: BorderSide(color: c.border, width: 1),
              ),
            ),
            child: Text(
              note,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12,
                color: c.text2,
                height: 17 / 12,
                letterSpacing: 0.1,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildHeroFoot(_C c) {
    return _Pressable(
      pressedScale: 0.995,
      pressedOpacity: 0.55,
      haptic: _Haptic.selection,
      onTap: _openAll,
      child: Container(
        height: 40,
        decoration: BoxDecoration(
          border: Border(top: BorderSide(color: c.border, width: 1)),
        ),
        child: Row(
          children: <Widget>[
            Text(
              "查看全部日程",
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w600,
                color: c.text,
                letterSpacing: 0.2,
              ),
            ),
            const Spacer(),
            Text(
              "未来 30 天",
              style: TextStyle(fontSize: 12, color: c.muted),
            ),
            const SizedBox(width: 3),
            Icon(Icons.chevron_right_rounded, size: 16, color: c.text2),
          ],
        ),
      ),
    );
  }

  // ═══════════ ② 下方轮播卡位（动态文案） ═══════════

  Widget _buildDots(_C c, int active, int total) {
    if (total <= 1) return const SizedBox(height: 6);
    return SizedBox(
      height: 6,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: List<Widget>.generate(total, (int i) {
          final bool on = i == active;
          return GestureDetector(
            key: ValueKey<String>("slot_dot_$i"),
            behavior: HitTestBehavior.opaque,
            onTap: () {
              HapticFeedback.selectionClick();
              _selectSlot(i, total);
            },
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 8),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 220),
                curve: Curves.easeOutCubic,
                width: on ? 18 : 6,
                height: 6,
                decoration: BoxDecoration(
                  color: on
                      ? c.text
                      : (c.dark
                          ? c.dot.withValues(alpha: 0.6)
                          : const Color(0xFFC9C9D0)),
                  borderRadius: BorderRadius.circular(999),
                ),
              ),
            ),
          );
        }),
      ),
    );
  }

  Widget _cardShell(_C c, {required Widget child}) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(18, 12, 18, 10),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(24),
        gradient: c.dark
            ? const LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: <Color>[Color(0xFF1D1D20), Color(0xFF1A1A1D)],
              )
            : null,
        color: c.dark ? null : Colors.white,
        border: Border.all(color: c.border, width: 1),
        boxShadow: c.dark
            ? null
            : const <BoxShadow>[
                BoxShadow(
                    color: Color(0x0A111112),
                    blurRadius: 2,
                    offset: Offset(0, 1)),
                BoxShadow(
                    color: Color(0x0A111112),
                    blurRadius: 12,
                    offset: Offset(0, 4)),
              ],
      ),
      child: child,
    );
  }

  Widget _cardHead(_C c, String title, String meta) {
    return Row(
      children: <Widget>[
        Text(
          title,
          style: TextStyle(
            fontSize: 16,
            fontWeight: FontWeight.w600,
            color: c.text,
            letterSpacing: 0.3,
            height: 23 / 16,
          ),
        ),
        const Spacer(),
        Flexible(
          child: Text(
            meta,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.right,
            style: TextStyle(
              fontSize: 12,
              color: c.muted,
              letterSpacing: 0.2,
            ),
          ),
        ),
      ],
    );
  }

  Widget _pillButton(
    _C c,
    String label, {
    VoidCallback? onTap,
    double height = 28,
    EdgeInsetsGeometry padding = const EdgeInsets.symmetric(horizontal: 12),
  }) {
    return _Pressable(
      pressedScale: 0.92,
      haptic: _Haptic.selection,
      onTap: onTap ?? _onActionTap,
      child: Container(
        height: height,
        padding: padding,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: c.dark ? c.surface2 : const Color(0xFFF4F4F6),
          borderRadius: BorderRadius.circular(999),
          border: Border.all(
            color: c.dark ? c.border : const Color(0xFFE9E9ED),
            width: 1,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w500,
            color: c.text,
            letterSpacing: 0.2,
          ),
        ),
      ),
    );
  }

  Widget _buildSlotCard(_C c, DateTime now, _Derived d, String kind) {
    switch (kind) {
      case "prep":
        return _buildPrepCard(c, now, d);
      case "mem":
        return _buildMemCard(c, now, d);
      case "todo":
        return _buildTodoCard(c, d);
      default:
        return _buildNext7Card(c, now, d);
    }
  }

  // —— 近日要事（默认第一张；原「接下来 7 天」，最多完整露出 4 条，超出部分卡内滑窗上下滑查看） ——
  static const double _next7RowHeight = 53;
  static const int _next7VisibleRows = 4;

  /// 卡内滑窗滚到边界后，把剩余的拖动量接力给页面主列表，避免手指被卡住。
  bool _onNext7Overscroll(OverscrollNotification n) {
    if (n.dragDetails == null || !_pageScrollCtrl.hasClients) return false;
    final ScrollPosition pos = _pageScrollCtrl.position;
    if (!pos.hasPixels || !pos.hasContentDimensions) return false;
    final double target = (pos.pixels + n.overscroll)
        .clamp(pos.minScrollExtent, pos.maxScrollExtent);
    if (target != pos.pixels) pos.jumpTo(target);
    return false;
  }

  Widget _buildNext7Row(_C c, DateTime now, _ScheduleEntry e) {
    final String? pillLabel = _actionPillLabel(e);
    final String days = _daysUntil(e.at, now);
    final String extra =
        e.note.isNotEmpty ? e.note : (e.location.isNotEmpty ? e.location : "");
    final String sub = extra.isEmpty ? days : "$days · $extra";
    return _Pressable(
      pressedScale: 0.995,
      pressedOpacity: 0.62,
      haptic: _Haptic.selection,
      onTap: _openAll,
      child: SizedBox(
        height: _next7RowHeight,
        child: Row(
          children: <Widget>[
            SizedBox(
              width: 52,
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    "${e.at.month}/${e.at.day}",
                    maxLines: 1,
                    softWrap: false,
                    overflow: TextOverflow.visible,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w700,
                      color: c.text,
                      height: 20 / 15,
                      fontFeatures: const <FontFeature>[
                        FontFeature.tabularFigures()
                      ],
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    _weekday(e.at),
                    maxLines: 1,
                    softWrap: false,
                    overflow: TextOverflow.visible,
                    style: TextStyle(
                      fontSize: 11,
                      color: c.muted,
                      height: 14 / 11,
                      letterSpacing: 0.3,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    e.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: c.text,
                      height: 21 / 15,
                      letterSpacing: 0.15,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    sub,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12.3,
                      color: c.text2,
                      height: 17 / 12.3,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            if (pillLabel != null)
              _pillButton(c, pillLabel)
            else
              Icon(Icons.chevron_right_rounded, size: 20, color: c.muted),
          ],
        ),
      ),
    );
  }

  Widget _buildNext7Card(_C c, DateTime now, _Derived d) {
    final List<_ScheduleEntry> items = d.next7;
    final bool scrollable = items.length > 4;
    final String meta = d.next7Total == 0
        ? "暂无安排"
        : (scrollable ? "${d.next7Total} 件 · 上下滑" : "${d.next7Total} 件");

    final Widget body;
    if (items.isEmpty) {
      body = Padding(
        padding: const EdgeInsets.symmetric(vertical: 22),
        child: Center(
          child: Text(
            "近几天没有要事",
            style: TextStyle(fontSize: 13.5, color: c.text2),
          ),
        ),
      );
    } else if (!scrollable) {
      final List<Widget> rows = <Widget>[];
      for (int i = 0; i < items.length; i++) {
        if (i > 0) rows.add(Container(height: 1, color: c.border));
        rows.add(_buildNext7Row(c, now, items[i]));
      }
      body = Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: rows,
      );
    } else {
      // 窗口固定为 4 条整行高度（53 * 4 + 3 条 1px 分隔线 = 215），超出部分在卡内上下滑。
      // 顶部 meta 显示「N 件 · 上下滑」提示可滑动，不露半截文字保持干净。
      final double windowHeight =
          _next7RowHeight * _next7VisibleRows + (_next7VisibleRows - 1); // 215
      body = SizedBox(
        height: windowHeight,
        child: ScrollConfiguration(
          behavior: ScrollConfiguration.of(context).copyWith(overscroll: false),
          child: NotificationListener<OverscrollNotification>(
            onNotification: _onNext7Overscroll,
            child: ListView.separated(
              key: const ValueKey<String>("next7_window"),
              primary: false,
              padding: EdgeInsets.zero,
              physics: const ClampingScrollPhysics(),
              itemCount: items.length,
              separatorBuilder: (BuildContext _, int __) =>
                  Container(height: 1, color: c.border),
              itemBuilder: (BuildContext _, int i) =>
                  _buildNext7Row(c, now, items[i]),
            ),
          ),
        ),
      );
    }

    return _cardShell(
      c,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          _cardHead(c, "近日要事", meta),
          body,
        ],
      ),
    );
  }

  // —— 出门准备（临近出发置顶） ——
  Widget _buildPrepCard(_C c, DateTime now, _Derived d) {
    final _ScheduleEntry e = d.prep!;
    final DateTime dep = d.prepDeparture!;
    final String route;
    if (e.note.contains("分钟")) {
      route = e.note;
    } else {
      final String dest;
      if (e.location.isNotEmpty) {
        final String first = e.location.split("·").first.trim();
        dest = first.isNotEmpty ? first : e.title;
      } else {
        dest = e.title;
      }
      route = "预留 ${d.prepMinutes} 分钟 · ${_hm(dep)} 出发，${_hm(e.at)} 到$dest";
    }
    final List<MapEntry<IconData, String>> checks =
        <MapEntry<IconData, String>>[
      MapEntry<IconData, String>(
        Icons.check_circle_outline_rounded,
        e.location.isNotEmpty ? "目的地 · ${e.location}" : "地点还没定，记得确认",
      ),
      MapEntry<IconData, String>(
        Icons.near_me_outlined,
        "提前 ${d.prepMinutes} 分钟出发，${_hm(dep)} 出门",
      ),
      const MapEntry<IconData, String>(
        Icons.notifications_none_rounded,
        "到点会提醒你出门",
      ),
    ];
    return _cardShell(
      c,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          _cardHead(c, "出门准备", "${_hm(e.at)} ${e.title}"),
          const SizedBox(height: 12),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: <Widget>[
              Text(
                _hm(dep),
                maxLines: 1,
                softWrap: false,
                overflow: TextOverflow.visible,
                style: TextStyle(
                  fontSize: 38,
                  fontWeight: FontWeight.w700,
                  color: c.text,
                  height: 42 / 38,
                  letterSpacing: -0.8,
                  fontFeatures: const <FontFeature>[
                    FontFeature.tabularFigures()
                  ],
                ),
              ),
              const SizedBox(width: 6),
              Padding(
                padding: const EdgeInsets.only(bottom: 3),
                child: Text(
                  "出发",
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: c.text,
                    letterSpacing: 0.3,
                  ),
                ),
              ),
              const Spacer(),
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: _pillButton(c, "帮我叫车"),
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            route,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 12.3,
              color: c.text2,
              height: 17 / 12.3,
            ),
          ),
          Container(
            margin: const EdgeInsets.only(top: 10),
            height: 1,
            color: c.border,
          ),
          ...checks.map((MapEntry<IconData, String> item) {
            return Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Row(
                children: <Widget>[
                  SizedBox(
                    width: 16,
                    child: Icon(item.key, size: 14, color: c.text2),
                  ),
                  const SizedBox(width: 9),
                  Expanded(
                    child: Text(
                      item.value,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.8,
                        color: c.text,
                        height: 18 / 12.8,
                      ),
                    ),
                  ),
                ],
              ),
            );
          }),
        ],
      ),
    );
  }

  // —— 重要的日子 ——
  Widget _buildMemCard(_C c, DateTime now, _Derived d) {
    final _ScheduleEntry e = d.mem!;
    final String note = e.note.isNotEmpty ? e.note : "要不要提前准备点什么？";
    return _cardShell(
      c,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          _cardHead(c, "重要的日子", _daysUntil(e.at, now)),
          const SizedBox(height: 20),
          Text(
            e.title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 25,
              fontWeight: FontWeight.w700,
              color: c.text,
              height: 32 / 25,
              letterSpacing: 0.3,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            "${e.at.month}月${e.at.day}日 ${_weekday(e.at)}",
            style: TextStyle(
              fontSize: 13,
              color: c.text2,
              height: 18 / 13,
            ),
          ),
          const SizedBox(height: 18),
          Text(
            note,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 13.5,
              color: c.text2,
              height: 23 / 13.5,
            ),
          ),
          const SizedBox(height: 22),
          _pillButton(c, "帮我准备"),
        ],
      ),
    );
  }

  // —— 待定时间 ——
  Widget _buildTodoCard(_C c, _Derived d) {
    final List<_ScheduleEntry> items = d.pending;
    final String meta = d.pendingTotal > 1 ? "${d.pendingTotal} 件" : "1 件";
    final List<Widget> rows = <Widget>[];
    for (int i = 0; i < items.length; i++) {
      final _ScheduleEntry e = items[i];
      if (i > 0) {
        rows.add(Container(height: 1, color: c.border));
      }
      rows.add(
        Padding(
          padding: const EdgeInsets.only(top: 14, bottom: 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      e.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: c.text,
                        height: 21 / 15,
                        letterSpacing: 0.15,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  _pillButton(c, "帮我定时间"),
                ],
              ),
              const SizedBox(height: 3),
              Text(
                e.note.isNotEmpty ? e.note : "还没定时间",
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12.3,
                  color: c.text2,
                  height: 17 / 12.3,
                ),
              ),
            ],
          ),
        ),
      );
    }
    return _cardShell(
      c,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          _cardHead(c, "待定时间", meta),
          ...rows,
        ],
      ),
    );
  }
}

// ═══════════ 内部数据模型 ═══════════

class _ScheduleEntry {
  const _ScheduleEntry({
    required this.id,
    required this.at,
    required this.title,
    required this.location,
    required this.note,
    required this.completed,
    this.departLeadMinutes,
  });

  final String id;
  final DateTime at;
  final String title;
  final String location;
  final String note;
  final bool completed;

  /// 服务端提醒策略给出的出发提前量（分钟）；null=无计划，页面按场景兜底估时。
  final int? departLeadMinutes;
}

class _Derived {
  const _Derived({
    required this.today,
    required this.current,
    required this.defaultHero,
    required this.heroIndex,
    required this.next7,
    required this.next7Total,
    required this.prep,
    required this.prepDeparture,
    required this.prepMinutes,
    required this.mem,
    required this.pending,
    required this.pendingTotal,
    required this.slotOrder,
  });

  final List<_ScheduleEntry> today;
  final _ScheduleEntry? current;
  final _ScheduleEntry? defaultHero;
  final int heroIndex;
  final List<_ScheduleEntry> next7;
  final int next7Total;
  final _ScheduleEntry? prep;
  final DateTime? prepDeparture;
  final int prepMinutes;
  final _ScheduleEntry? mem;
  final List<_ScheduleEntry> pending;
  final int pendingTotal;
  final List<String> slotOrder;
}

/// 设计稿 v8 色板（在 [MobilePalette] 基础上补齐边框 / 表面层级 / 药丸按钮）。
class _C {
  _C(MobilePalette p, this.dark)
      : bg = p.background,
        surface = p.surface,
        text = p.textPrimary,
        text2 = p.textSecondary,
        muted = p.textMuted;

  final bool dark;
  final Color bg;
  final Color surface;
  final Color text;
  final Color text2;
  final Color muted;

  Color get surface2 =>
      dark ? const Color(0xFF242428) : const Color(0xFFF4F4F6);
  Color get surface3 =>
      dark ? const Color(0xFF2C2C31) : const Color(0xFFECECEF);
  Color get border =>
      dark ? Colors.white.withValues(alpha: 0.075) : const Color(0xFFECECEF);
  Color get borderStrong =>
      dark ? Colors.white.withValues(alpha: 0.14) : const Color(0xFFD9D9DE);
  Color get pillBg => dark ? Colors.white : const Color(0xFF111112);
  Color get pillFg => dark ? Colors.black : Colors.white;
  Color get dot => dark ? const Color(0xFF5E5E68) : const Color(0xFFC4C4CB);
}

/// 触感反馈档位。
enum _Haptic { none, selection, light }

/// 轻量按压反馈容器：手指按下立刻轻微缩放/降透明并给触感，松开快速回弹。
/// 用于替代裸 [GestureDetector]，让页面里所有可点元素都有即时的「按下去」反馈。
class _Pressable extends StatefulWidget {
  const _Pressable({
    super.key,
    required this.child,
    this.onTap,
    this.pressedScale = 0.96,
    this.pressedOpacity = 1.0,
    this.haptic = _Haptic.none,
  });

  final Widget child;
  final VoidCallback? onTap;
  final double pressedScale;
  final double pressedOpacity;
  final _Haptic haptic;

  @override
  State<_Pressable> createState() => _PressableState();
}

class _PressableState extends State<_Pressable> {
  static const Duration _pressDuration = Duration(milliseconds: 80);
  static const Duration _releaseDuration = Duration(milliseconds: 180);

  bool _down = false;

  void _setDown(bool value) {
    if (!mounted || _down == value) return;
    setState(() => _down = value);
  }

  void _fireHaptic() {
    switch (widget.haptic) {
      case _Haptic.selection:
        HapticFeedback.selectionClick();
      case _Haptic.light:
        HapticFeedback.lightImpact();
      case _Haptic.none:
        break;
    }
  }

  @override
  Widget build(BuildContext context) {
    final bool active = _down && widget.onTap != null;
    Widget child = AnimatedScale(
      scale: active ? widget.pressedScale : 1.0,
      duration: active ? _pressDuration : _releaseDuration,
      curve: active ? Curves.easeOut : Curves.easeOutCubic,
      child: widget.child,
    );
    if (widget.pressedOpacity < 1.0) {
      child = AnimatedOpacity(
        opacity: active ? widget.pressedOpacity : 1.0,
        duration: active ? _pressDuration : _releaseDuration,
        curve: Curves.easeOut,
        child: child,
      );
    }
    // 用 Listener 的 pointer down 驱动按压态：手指落下当帧就缩放/降透明，
    // 不经过 GestureArena 的 100ms 判定延迟，点击反馈更跟手。
    return Listener(
      onPointerDown: widget.onTap != null ? (_) => _setDown(true) : null,
      onPointerUp: widget.onTap != null ? (_) => _setDown(false) : null,
      onPointerCancel: widget.onTap != null ? (_) => _setDown(false) : null,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap != null
            ? () {
                _setDown(false);
                _fireHaptic();
                widget.onTap!.call();
              }
            : null,
        child: child,
      ),
    );
  }
}
