import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:ui" show PathMetric;

import "package:flutter/foundation.dart" show ValueListenable, ValueNotifier;
import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:path_provider/path_provider.dart";

import "../core/config/api_config.dart";
import "mobile_ideas_card.dart";
import "mobile_ideas_page.dart";
import "mobile_logistics_data.dart";
import "mobile_logistics_page.dart";
import "mobile_page_cache.dart";
import "mobile_subscriptions_page.dart";
import "mobile_tab_top.dart";
import "mobile_theme.dart";
import "../core/services/nb_http.dart";
import "../core/services/user_settings_store.dart";
import "../core/services/ws_event_router.dart";

/// 账单卡是否放出（2026-12-08 用户定调：先不放出来，卡片相关代码全部保留，
/// 等账单能力完善后再把这里改回 true）。
/// 关闭时不生成账单卡，默认置顶也不再钉账单到左槽，槽位由其它有数据的卡补位。
const bool _kBillCardVisible = false;

/// 快递/物流卡是否放出（2026-12-13 用户定调：先不上线，卡片相关代码全部保留）。
///
/// 关闭时这张卡既不进信息流、也不参与顶部槽位的自动补位——`_cards` 里没有它，
/// 布局对账（`_reconcileLayout`）会把历史布局里残留的 `parcel` id 剔除，
/// 用户已保存的顺序/置顶不会因此错乱。等快递能力正式上线后把它改回 true 即恢复
/// （与 [_kBillCardVisible] 同一套写法；那之后需要同步改 `mobile_dynamics_mail_digest_test`）。
const bool _kParcelCardVisible = false;

/// 订阅卡是否放出（2026-12-18 用户定调：先隐藏，添加订阅暂不做，卡片相关代码全部保留）。
///
/// 关闭时这张卡既不进信息流、也不参与顶部槽位的自动补位——`_cards` 里没有它，
/// 布局对账（`_reconcileLayout`）会把历史布局里残留的 `subscription` id 剔除，
/// 用户已保存的顺序/置顶不会因此错乱。等订阅能力正式上线后把它改回 true 即恢复。
const bool _kSubscriptionCardVisible = false;

/// 手机端「动态」页：快递/物流、账单、邮件、短信、订阅五类聚合卡的统一入口。
///
/// 每类全页只有一张聚合卡（卡面轮播类内数据）；顶部两个等宽槽位与信息流
/// 严格互斥——卡进槽后信息流整块消失，被挤出的卡回落信息流且不再被自动
/// 补位填回。顺序、置顶与排除项保存在本机。
class MobileDynamicsPage extends StatefulWidget {
  const MobileDynamicsPage({
    super.key,
    this.client,
    this.isActive,
    this.onGoToChat,
  });

  /// 注入 http client(测试用)。
  final http.Client? client;

  /// 本页是否处于前台可见（主壳 IndexedStack 切 tab 时判定）。
  /// 空闲静默刷新只在前台可见时触发，后台保活不空转拉取。
  final bool Function()? isActive;

  /// 跳回对话 tab（订阅页「跟助手说一句」用；由主壳注入）。
  final VoidCallback? onGoToChat;

  @override
  State<MobileDynamicsPage> createState() => MobileDynamicsPageState();
}

class MobileDynamicsPageState extends State<MobileDynamicsPage> {
  bool _loading = true;
  String? _error;
  Map<String, dynamic> _data = const <String, dynamic>{};
  List<String> _order = <String>[];
  List<String?> _pins = <String?>[null, null];

  /// true = 用户动过置顶（拖拽 / 换位 / 移出）。false 时套默认置顶：
  /// 账单卡放出时钉左槽（财务是主组件，空态也是「接入账单」的入口）；
  /// 账单卡暂不放出时两个槽位都留空，由有数据的卡按优先级自动补位。
  bool _pinsTouched = false;
  Set<String> _autoExcluded = <String>{};

  /// 布局当前对应的身份桶：[_loadLayout] 完成时记录。
  ///
  /// 保存与加载必须挂同一 actor。若身份在页面 initState 之后才落定或切换
  /// （debug 直登、显式登录晚于首帧等），initState 那次加载挂在旧桶上读空，
  /// 拖拽保存却落到新桶——下次启动又按旧桶读空，表现为「每次重启布局
  /// 都重置」。主壳切 tab 走 [refresh] 时检测 actor 变化并按新桶重读。
  String? _layoutActor;

  /// 本会话是否已保存过布局。[_loadLayout] 慢于用户首拖时（读盘兜底 1s），
  /// 磁盘还是旧值——不能用磁盘旧值把用户刚做的操作盖回去。
  bool _layoutSavedThisSession = false;

  /// 手机数据同步完成（如刚授权短信）→ 静默重拉，短信卡立即出现。
  WsBusSubscription? _phoneDataSub;

  /// WS 连接态：断线期间 dynamics.updated 可能丢失，重连成功后补拉一次对账。
  WsBusSubscription? _wsStateSub;
  bool _wsSawDisconnect = false;

  /// 空闲静默刷新：最后一次交互后静置一段时间才重拉（不打扰阅读/拖拽）。
  Timer? _idleRefreshTimer;

  /// 正在拉取：合并并发刷新（tab 切换、同步事件、空闲定时可能同时触发）。
  bool _fetching = false;

  /// [_data] 归属的账号：换号后旧账号的数据/在途响应一律作废，防止串号展示。
  String? _dataActor;

  /// 拉取代次：换号时递增，旧代次的响应回来直接丢弃（含失败分支）。
  int _fetchGeneration = 0;

  /// true = 有卡片正在被长按拖拽。轮播在拖拽期间暂停自动翻页，
  /// 松手恢复——既保证拖拽不被翻页打断，也让 FakeAsync 测试时序确定。
  final ValueNotifier<bool> _dragPause = ValueNotifier<bool>(false);

  /// true = 正在拖拽顶部槽位卡。拖拽期间信息流尾部露出「移出置顶」落点，
  /// 保证槽位卡能拖回信息流（哪怕信息流已经空了，也有地方可落）。
  final ValueNotifier<bool> _slotDrag = ValueNotifier<bool>(false);

  /// 拖拽指针最近一次全局位置：落回信息流时据此决定插到哪张卡前面。
  Offset? _dragGlobal;

  /// 信息流卡的跨帧定位 key（算插入位置用，一类一张卡，数量固定）。
  final Map<String, GlobalKey> _feedKeys = <String, GlobalKey>{};

  @override
  void initState() {
    super.initState();
    unawaited(_loadLayout());
    unawaited(_load());
    _scheduleIdleRefresh();
    _phoneDataSub = WsEventRouter.instance.subscribe(
      module: "mobile_dynamics",
      types: const <String>{"dynamics.updated"},
      onEvent: (Map<String, dynamic> event) {
        if (!mounted) return;
        unawaited(_load(silent: true));
      },
    );
    // 重连对账（push + reconcile 的标准兜底）：断线期间的事件是丢的，
    // 连接恢复后静默补拉一次。首次连接的补投只更新状态，不重复请求。
    _wsStateSub = WsEventRouter.instance.subscribe(
      module: "mobile_dynamics.connection",
      types: const <String>{"ws_connected", "ws_disconnected"},
      onEvent: (Map<String, dynamic> event) {
        final String type = event["type"]?.toString() ?? "";
        if (type == "ws_disconnected") {
          _wsSawDisconnect = true;
          return;
        }
        if (type == "ws_connected" && _wsSawDisconnect) {
          _wsSawDisconnect = false;
          if (!mounted) return;
          unawaited(_load(silent: true));
        }
      },
    );
  }

  @override
  void dispose() {
    _idleRefreshTimer?.cancel();
    _phoneDataSub?.cancel();
    _wsStateSub?.cancel();
    _dragPause.dispose();
    _slotDrag.dispose();
    super.dispose();
  }

  /// 空闲静默刷新：每次交互后重新计时，静置 2 分钟才重拉一次。
  /// 只在页面前台可见、应用前台、且没有拖拽/拉取中的时候执行；
  /// 测试环境（FLUTTER_TEST）不挂定时器，避免 pending timer 断言。
  void _scheduleIdleRefresh() {
    _idleRefreshTimer?.cancel();
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    _idleRefreshTimer = Timer(const Duration(minutes: 2), () {
      if (!mounted) return;
      final AppLifecycleState? lifecycle = WidgetsBinding.instance.lifecycleState;
      final bool foreground =
          lifecycle == null || lifecycle == AppLifecycleState.resumed;
      final bool mayRefresh = !_loading &&
          !_fetching &&
          !_dragPause.value &&
          !_slotDrag.value &&
          foreground &&
          (widget.isActive?.call() ?? false);
      if (mayRefresh) unawaited(_load(silent: true));
      _scheduleIdleRefresh();
    });
  }

  /// 主壳切到本 tab 时触发重拉（IndexedStack 保活下 initState 只走一次）。
  /// 已有数据时静默后台刷新（秒进不转圈），无数据才走完整加载。
  ///
  /// 布局自愈：initState 那次布局加载若读空/超时（磁盘读盘兜底 1s 内没回）
  /// 或身份桶变化，这里按当前 actor 重读一次——布局读盘走内存热缓存，
  /// 同一 actor 下重读近乎零成本。本会话保存过布局时跳过（内存态比磁盘新，
  /// 且可能有尚未落盘的 _persist 在途，重读会拿旧值盖新值）。
  void refresh() {
    final String actor = ApiConfig.effectiveActorId;
    if (_layoutActor != null && actor != _layoutActor) {
      _layoutActor = actor;
      _layoutSavedThisSession = false;
    }
    if (!_layoutSavedThisSession) unawaited(_loadLayout());
    final bool switched = _dataActor != null && _dataActor != actor;
    if (switched) {
      // 身份切换：上一账号的页面数据与在途响应立刻作废，按新账号重新完整加载。
      _resetForActorSwitch();
    }
    if (switched || !_loading) {
      unawaited(_load(silent: !switched && _data.isNotEmpty));
    }
  }

  /// 账号切换时清空页面数据与在途请求归属（避免把旧账号内容带进新账号）。
  /// 布局同账号分桶：旧布局若没跟着换桶，新账号首帧会拿旧账号的顺序/置顶
  /// 展示并写脏新桶——这里一并清掉并按当前 actor 重读。
  void _resetForActorSwitch() {
    _dataActor = null;
    _data = const <String, dynamic>{};
    _error = null;
    _loading = true;
    _fetchGeneration += 1;
    _fetching = false;
    final String actor = ApiConfig.effectiveActorId;
    if (_layoutActor != actor) {
      _layoutActor = null;
      _layoutSavedThisSession = false;
      _order = <String>[];
      _pins = <String?>[null, null];
      _pinsTouched = false;
      _autoExcluded = <String>{};
      unawaited(_loadLayout());
    }
    if (mounted) setState(() {});
  }

  /// 磁盘缓存 key：按账号分桶，上次成功响应体原样落盘（stale-while-revalidate 用）。
  static String _cacheKeyFor(String actor) => "dynamics_$actor";

  /// [silent]=true 时已有数据保持展示，成功换数据、失败不闪错误页。
  Future<void> _load({bool silent = false}) async {
    final String actor = ApiConfig.effectiveActorId;
    // 身份已变（登录晚于首帧、切账号等）：旧账号数据立即清掉，绝不残留展示。
    if (_dataActor != null && _dataActor != actor) {
      _resetForActorSwitch();
    }
    if (!silent && _data.isEmpty) {
      if (_error == null) {
        final Map<String, dynamic>? cached =
            await MobilePageCache.instance.read(_cacheKeyFor(actor));
        if (!mounted || actor != ApiConfig.effectiveActorId) return;
        if (cached != null) {
          setState(() {
            _data = cached;
            _dataActor = actor;
            _loading = false;
            _reconcileLayout();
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
    if (_fetching) return;
    _fetching = true;
    final int gen = ++_fetchGeneration;
    final String actor = ApiConfig.effectiveActorId;
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/dynamics?userId=${Uri.encodeQueryComponent(actor)}");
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
      // 身份在请求期间变了：响应归属旧账号，丢弃不写缓存也不上屏。
      if (actor != ApiConfig.effectiveActorId || gen != _fetchGeneration) return;
      MobilePageCache.instance.write(_cacheKeyFor(actor), body);
      if (!mounted) return;
      setState(() {
        _data = body;
        _dataActor = actor;
        _loading = false;
        _error = null;
        _reconcileLayout();
      });
    } catch (e) {
      if (!mounted ||
          actor != ApiConfig.effectiveActorId ||
          gen != _fetchGeneration) {
        return;
      }
      // 静默刷新失败：已有数据保持展示（不闪错误页）；无数据才落到错误态。
      if (silent && _data.isNotEmpty) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    } finally {
      if (gen == _fetchGeneration) _fetching = false;
    }
  }

  // —— 解析 helpers（网络与缓存共用同一 _data 形状） ——

  List<Map<String, dynamic>> _listOf(String section, String key) {
    final Map<String, dynamic> sec =
        (_data[section] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    final List<dynamic> raw = (sec[key] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  /// 顶部账单卡轮播与月报明细页共用的月结数据（服务端 monthly 字段）。
  /// null = 台账未启用：账单卡退回最新一笔展示，月报明细不可进。
  Map<String, dynamic>? get _monthly {
    final Object? raw = _data["monthly"];
    return raw is Map<String, dynamic> && raw.isNotEmpty ? raw : null;
  }

  /// 月报明细页类目纠正用的可选类目列表（服务端 billTypes）。
  List<String> get _billTypes {
    final List<dynamic> raw =
        (_data["billTypes"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<String>().toList(growable: false);
  }

  Future<void> _loadLayout() async {
    final String actor = ApiConfig.effectiveActorId;
    final _DynamicsLayout layout = await _DynamicsLayoutStore.load(actor);
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    // 加载在途时用户已拖过（磁盘是旧值）：不覆盖用户刚做的操作。
    if (_layoutSavedThisSession) return;
    _layoutActor = actor;
    setState(() {
      _order = layout.order;
      _pinsTouched = layout.pinsTouched;
      _pins = _pinsTouched
          ? <String?>[
              layout.pins.isNotEmpty ? layout.pins[0] : null,
              layout.pins.length > 1 ? layout.pins[1] : null,
            ]
          : _kBillCardVisible
              ? const <String?>["bill", null]
              : const <String?>[null, null];
      _autoExcluded = layout.excluded.toSet();
      _reconcileLayout();
    });
  }

  /// 布局对账（2026-12-21，**非破坏式**）：
  /// 合法 id = 想法卡 + 顶部推荐故事（待取件 / 订阅将扣款）+ 中部大类卡
  /// （快递/物流、账单、订阅、价格监控）+ 消息要事卡。
  ///
  /// 只做两件事：
  ///  1. 清掉旧版本已永久下线的卡 id（mail / sms 等）；
  ///  2. 把「当前合法但还没进 [_order]」的新卡并进来（顶部类排最前、其余排末尾）。
  ///
  /// **不删**当前数据里暂时缺席的合法卡 id（想法建议暂时为空、价格监控暂时没数据、
  /// 待取件已取走、数据还没拉回来……）：它只从展示层过滤掉，位置/置顶/排除项
  /// 原样留在布局里，数据回来时回到用户摆放的位置。
  ///
  /// 数据未到位（[_dataActor] == null）时直接跳过：启动首帧 [_loadLayout] 先于
  /// 网络/缓存数据完成，此时 [_allCardIds] 只有固定大卡，拿它裁剪会把
  /// idea / priceWatches / parcel:* / tracked:* / sub:* 全部洗掉——这就是
  /// 「每次重启布局/顺序都回到默认」的根因（2026-12-21 修）。
  void _reconcileLayout() {
    if (_dataActor == null) return;
    final List<String> valid = _allCardIds();
    final Set<String> validSet = valid.toSet();
    bool known(String id) => validSet.contains(id) || _isKnownCardId(id);
    final Set<String> seen = <String>{};
    final List<String> kept = <String>[];
    for (final String id in _order) {
      if (known(id) && seen.add(id)) kept.add(id);
    }
    // 新出现的卡：顶部类（想法卡 / 推荐故事）插到信息流最前，其余补在末尾。
    final List<String> newTop = <String>[];
    final List<String> newTail = <String>[];
    for (final String id in valid) {
      if (!seen.add(id)) continue;
      if (_isTopSlotKind(id)) {
        newTop.add(id);
      } else {
        newTail.add(id);
      }
    }
    _order = <String>[...newTop, ...kept, ...newTail];

    // 置顶 / 排除项只剔除永久下线 id；当前无数据的合法卡保留，避免
    // 「移出的卡下次自动补位又抓回槽位 / 顶上去的卡重启后掉下来」。
    final Set<String> usedPins = <String>{};
    _pins = <String?>[
      for (int i = 0; i < 2; i++)
        if (i < _pins.length &&
            _pins[i] != null &&
            known(_pins[i]!) &&
            usedPins.add(_pins[i]!))
          _pins[i]
        else
          null,
    ];
    _autoExcluded = _autoExcluded.where(known).toSet();
  }

  /// 是否属于当前动态页的卡片 id 家族（含依赖服务端数据、可能暂时缺数据的卡）。
  /// 用于布局对账时区分「暂时没数据的合法卡」与「旧版本已下线的废 id」。
  static bool _isKnownCardId(String id) =>
      _isTopSlotKind(id) ||
      id == "parcel" ||
      id == "bill" ||
      id == "subscription" ||
      id == "priceWatches" ||
      id == "digest";

  // —— 2026-12-21 动态页新版布局（想法卡回顶部槽 + 全部卡片可拖动互换）——

  /// 想法建议（服务端 /api/dynamics 的 ideas 区块）：归一到 `{id,title,createdAt}`，
  /// 兼容旧字段 text。为空表示当前没有建议，不出想法卡。
  List<Map<String, dynamic>> get _ideaItems {
    final List<Map<String, dynamic>> out = <Map<String, dynamic>>[];
    for (final Map<String, dynamic> raw in _listOf("ideas", "items")) {
      final String title =
          ((raw["title"] ?? raw["text"] ?? "") as Object? ?? "").toString();
      if (title.trim().isEmpty) continue;
      out.add(<String, dynamic>{
        "id": raw["id"]?.toString() ?? "",
        "title": title,
        "createdAt": (raw["createdAt"] as num?)?.toInt() ?? 0,
      });
    }
    return out;
  }

  static bool _isTopSlotKind(String id) =>
      id == "idea" ||
      id.startsWith("parcel:") ||
      id.startsWith("tracked:") ||
      id.startsWith("sub:");

  /// 当前页面里全部卡片 id（默认顺序）：想法卡 → 顶部故事 → 大类卡 → 消息要事。
  List<String> _allCardIds() {
    final List<String> out = <String>[];
    if (_ideaItems.isNotEmpty) out.add("idea");
    for (final _TopStory s in _allStories()) {
      if (!out.contains(s.id)) out.add(s.id);
    }
    out.addAll(<String>["parcel", "bill", "subscription"]);
    if (_listOf("priceWatches", "items").isNotEmpty) out.add("priceWatches");
    out.add("digest");
    return out;
  }

  /// 顶部两个槽位：手动置顶优先；其余槽位由想法卡（永远占最前）和推荐故事
  /// 按优先级自动补位（排除用户拖出去的卡）。大类卡只在被用户拖进槽时才进槽。
  List<String?> get _layoutSlotIds {
    final Set<String> validSet = _allCardIds().toSet();
    final List<String?> slots = <String?>[null, null];
    final Set<String> used = <String>{};
    for (int i = 0; i < 2; i++) {
      final String? id = i < _pins.length ? _pins[i] : null;
      if (id != null && validSet.contains(id) && used.add(id)) slots[i] = id;
    }
    final List<_SlotCandidate> candidates = <_SlotCandidate>[];
    if (validSet.contains("idea") &&
        !used.contains("idea") &&
        !_autoExcluded.contains("idea")) {
      final List<Map<String, dynamic>> ideas = _ideaItems;
      final int at = ideas.isEmpty
          ? 0
          : ((ideas.first["createdAt"] as num?) ?? 0).toInt();
      candidates.add(_SlotCandidate("idea", 2000, 0, at));
    }
    for (final _TopStory s in _allStories()) {
      if (used.contains(s.id) ||
          _autoExcluded.contains(s.id) ||
          !validSet.contains(s.id)) {
        continue;
      }
      candidates.add(_SlotCandidate(s.id, s.priority, 0, s.at));
    }
    candidates.sort((_SlotCandidate a, _SlotCandidate b) {
      final int byPriority = b.priority.compareTo(a.priority);
      return byPriority != 0 ? byPriority : b.at.compareTo(a.at);
    });
    for (final _SlotCandidate c in candidates) {
      final int empty = slots.indexOf(null);
      if (empty < 0) break;
      slots[empty] = c.id;
      used.add(c.id);
    }
    return slots;
  }

  /// 信息流 = 全部卡 − 槽位占用的卡（同 id 不会既在槽里又在下面重复）。
  /// 以用户保存的 [_order] 为准；[_order] 里暂时缺席的合法卡（数据未落地、
  /// 刚并入等）按默认顺序兜底补在末尾，保证一张卡都不会漏显示。
  List<String> get _layoutFeedIds {
    final List<String?> slots = _layoutSlotIds;
    final List<String> valid = _allCardIds();
    final Set<String> validSet = valid.toSet();
    final Set<String> emitted = <String>{};
    final List<String> out = <String>[];
    for (final String id in _order) {
      if (validSet.contains(id) && !slots.contains(id) && emitted.add(id)) {
        out.add(id);
      }
    }
    for (final String id in valid) {
      if (!_order.contains(id) && !slots.contains(id) && emitted.add(id)) {
        out.add(id);
      }
    }
    return out;
  }

  _TopStory? _storyById(String id) {
    for (final _TopStory s in _allStories()) {
      if (s.id == id) return s;
    }
    return null;
  }

  /// 拼一张大类卡的顶部小卡形态（拖进顶部槽或被挤出槽后回落信息流用）。
  _TopStory _storyFromBig(_BigCardData d, String id) => _TopStory(
        id: id,
        eyebrow: d.label,
        title: d.headline,
        subtitle: d.subline,
        priority: 0,
        at: 0,
        onTap: d.onTap,
      );

  _TopStory _digestStory() {
    final List<Map<String, dynamic>> merged = _digestItems;
    final List<Map<String, dynamic>> mail = _mailItems;
    final List<Map<String, dynamic>> sms = _smsItems;
    final String cap = merged.isEmpty
        ? "暂无消息要事"
        : <String>[
            if (mail.isNotEmpty) "邮件 ${mail.length} 封",
            if (sms.isNotEmpty) "短信 ${sms.length} 条",
          ].join(" · ");
    final String first = merged.isEmpty
        ? ""
        : (merged.first["title"]?.toString() ?? "").trim();
    return _TopStory(
      id: "digest",
      eyebrow: "消息要事",
      title: cap,
      subtitle: first.isNotEmpty ? first : "点开查看全部消息",
      priority: 0,
      at: 0,
      onTap: () => _openMessageDigest(),
    );
  }

  /// 顶部/槽位里的小卡形态。
  Widget _buildCompactCard(MobilePalette p, String id) {
    if (id == "idea") {
      final List<Map<String, dynamic>> ideas = _ideaItems;
      if (ideas.isNotEmpty) {
        return _IdeaCompactCard(
          p: p,
          item: ideas.first,
          more: ideas.length - 1,
          onTap: () => unawaited(_openIdeas()),
        );
      }
    }
    final _TopStory? story = _storyById(id);
    if (story != null) return _TopStoryCard(p: p, story: story);
    if (id == "digest") return _TopStoryCard(p: p, story: _digestStory());
    final _BigCardData? big = _bigCardData()[id];
    if (big != null) return _TopStoryCard(p: p, story: _storyFromBig(big, id));
    return _TopStoryEmptySlot(p: p);
  }

  /// 信息流里的全宽卡形态（想法卡 = 单层圆角卡 MobileIdeasCard，不写名字、无按钮）。
  Widget _buildLargeCardFor(MobilePalette p, String id) {
    if (id == "idea") {
      final List<Map<String, dynamic>> ideas = _ideaItems;
      if (ideas.isEmpty) return const SizedBox.shrink();
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
        child: MobileIdeasCard(
          items: ideas,
          onOpen: () => unawaited(_openIdeas()),
        ),
      );
    }
    final _TopStory? story = _storyById(id);
    if (story != null) {
      final bool parcelStory =
          id.startsWith("parcel:") || id.startsWith("tracked:");
      return _LargeDynamicCard(
        p: p,
        icon: parcelStory
            ? Icons.local_shipping_outlined
            : Icons.autorenew_outlined,
        label: story.eyebrow,
        headline: story.title,
        subline: story.subtitle,
        onTap: story.onTap,
      );
    }
    final _BigCardData? big = _bigCardData()[id];
    if (big != null) {
      return _LargeDynamicCard(
        p: p,
        icon: big.icon,
        label: big.label,
        headline: big.headline,
        subline: big.subline,
        onTap: big.onTap,
      );
    }
    if (id == "digest") return _buildMessageDigestEntry(p);
    return const SizedBox.shrink();
  }

  Future<void> _openIdeas() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileIdeasPage(client: widget.client),
      ),
    );
    if (mounted) unawaited(_load(silent: true));
  }

  // —— 一类一卡：快递/物流、账单、邮件、短信、订阅各只有一张聚合卡 ——

  /// 已取件（服务端 `resolve()` 打的标记）：件已经拿走，不该再显示取件码，
  /// 也不该被算进「待取 N 件」。列表里仍保留它当历史（服务端 recent 故意不删），
  /// 所以「是否待取」必须由这里判，不能只看 pickupCode 有没有值。
  static bool isResolved(Map<String, dynamic> item) =>
      (item["resolvedAt"] as num?) != null;

  /// 待取件（有码且未取走）优先，同组内按时间新→旧；已取件的自然沉到后面。
  static List<Map<String, dynamic>> _sortParcels(
      List<Map<String, dynamic>> items) {
    return List<Map<String, dynamic>>.from(items)
      ..sort((Map<String, dynamic> a, Map<String, dynamic> b) {
        final bool aa = (a["pickupCode"]?.toString() ?? "").isNotEmpty &&
            !isResolved(a);
        final bool bb = (b["pickupCode"]?.toString() ?? "").isNotEmpty &&
            !isResolved(b);
        if (aa != bb) return aa ? -1 : 1;
        return ((b["occurredAt"] as num?) ?? 0)
            .compareTo((a["occurredAt"] as num?) ?? 0);
      });
  }

  /// 快递台账 + 购物/物流通知 → 同一张「快递/物流」卡。
  /// 通知归一成台账形状（occurredAt/pickupCode/resolvedAt/carrier），后续面板、
  /// 排序、优先级只面对一种数据形状。
  static List<Map<String, dynamic>> _mergeLogistics(
    List<Map<String, dynamic>> parcels,
    List<Map<String, dynamic>> shopping,
  ) {
    final List<Map<String, dynamic>> merged = <Map<String, dynamic>>[
      for (final Map<String, dynamic> p in parcels)
        <String, dynamic>{...p, "kind": "parcel"},
      for (final Map<String, dynamic> s in shopping)
        <String, dynamic>{
          "kind": "notification",
          "title": s["title"]?.toString() ?? "物流通知",
          "excerpt": s["text"]?.toString() ?? "",
          "carrier": s["platform"]?.toString() ?? "",
          "trackingNo": null,
          "pickupCode": null,
          "resolvedAt": null,
          "occurredAt": (s["at"] as num?)?.toInt() ?? 0,
        },
    ];
    return _sortParcels(merged);
  }

  static List<Map<String, dynamic>> _sortBills(
      List<Map<String, dynamic>> items) {
    return List<Map<String, dynamic>>.from(items)
      ..sort((a, b) => ((b["occurredAt"] as num?) ?? 0)
          .compareTo((a["occurredAt"] as num?) ?? 0));
  }

  /// 邮件列表统一排序（新→旧），卡面与详情页共用同一口径。
  static List<Map<String, dynamic>> sortMailByNewest(
      List<Map<String, dynamic>> items) {
    final List<Map<String, dynamic>> sorted = List<Map<String, dynamic>>.from(
        items)
      ..sort(
          (a, b) => ((b["at"] as num?) ?? 0).compareTo((a["at"] as num?) ?? 0));
    return sorted;
  }

  static int _maxTime(List<Map<String, dynamic>> items, String key) {
    int max = 0;
    for (final Map<String, dynamic> item in items) {
      final int at = ((item[key] as num?) ?? 0).toInt();
      if (at > max) max = at;
    }
    return max;
  }

  int _maxPriority(
    _DynamicsKind kind,
    List<Map<String, dynamic>> items,
    int now,
  ) {
    int max = 0;
    for (final Map<String, dynamic> item in items) {
      final int v = _cardPriority(kind, item, now);
      if (v > max) max = v;
    }
    return max;
  }

  static int _cardPriority(
    _DynamicsKind kind,
    Map<String, dynamic> item,
    int now,
  ) {
    // 订阅卡的时间锚是「下次扣款」（越近越该顶到前面），其余类用发生时间。
    final int at = kind == _DynamicsKind.mail || kind == _DynamicsKind.sms
        ? ((item["at"] as num?) ?? 0).toInt()
        : kind == _DynamicsKind.subscription
            ? ((item["nextRenewalAt"] as num?) ?? 0).toInt()
            : ((item["occurredAt"] as num?) ?? 0).toInt();
    final int age = at <= 0 ? 365 : (now - at).clamp(0, 365 * 86400000);
    final int recency = age <= 86400000
        ? 180
        : age <= 3 * 86400000
            ? 90
            : 0;
    return switch (kind) {
          // 有待取件的快递才是「优先事项」；已取走的（resolvedAt）不该继续占顶部槽位，
          // 否则驿站早就拿走的件会一直顶在最前面。
          _DynamicsKind.parcel =>
            (item["pickupCode"]?.toString().isNotEmpty ?? false) &&
                    (item["resolvedAt"] as num?) == null
                ? 1000
                : 280,
          _DynamicsKind.bill => 560,
          // 订阅：常驻但不压账单/邮件，临近扣款时靠 recency 顶上去。
          _DynamicsKind.subscription => 320,
          _DynamicsKind.mail =>
            item["salience"]?.toString() == "high" ? 860 : 680,
          // 短信要事与邮件同档：都是「世界观察到的事」，不压账单/待取快递。
          _DynamicsKind.sms => 660,
        } +
        recency;
  }

  List<_DynamicsCard> get _cards {
    final int now = DateTime.now().millisecondsSinceEpoch;
    final List<_DynamicsCard> cards = <_DynamicsCard>[];

    // 快递/物流：台账条目与手机通知派生的购物/物流通知合并成一张卡。
    // 服务端已按取件码/运单号去过重，这里只做形状归一 + 排序。
    // 2026-12-13 定调：暂不放出（[_kParcelCardVisible]），代码与合并逻辑保留。
    if (_kParcelCardVisible) {
      final List<Map<String, dynamic>> logistics = _mergeLogistics(
        _listOf("parcels", "recent"),
        sortMailByNewest(_listOf("shopping", "recent")),
      );
      cards.add(_DynamicsCard(
        id: "parcel",
        kind: _DynamicsKind.parcel,
        items: logistics,
        timestamp: _maxTime(logistics, "occurredAt"),
        priority: _maxPriority(_DynamicsKind.parcel, logistics, now),
      ));
    }

    // 账单卡（2026-12-02 定调：财务是默认置顶的主组件）：空态不是白占，
    // 而是给用户一个「导入 CSV / 连接邮箱」的接入入口。
    // 2026-12-08 用户定调：暂不放出（代码保留，等账单能力完善后打开
    // [_kBillCardVisible] 即恢复）。
    if (_kBillCardVisible) {
      final List<Map<String, dynamic>> bills =
          _sortBills(_listOf("bills", "recent"));
      cards.add(_DynamicsCard(
        id: "bill",
        kind: _DynamicsKind.bill,
        items: bills,
        timestamp: _maxTime(bills, "occurredAt"),
        priority: _maxPriority(_DynamicsKind.bill, bills, now),
      ));
    }

    final List<Map<String, dynamic>> mail =
        sortMailByNewest(_listOf("mail", "recent"));
    cards.add(_DynamicsCard(
      id: "mail",
      kind: _DynamicsKind.mail,
      items: mail,
      timestamp: _maxTime(mail, "at"),
      priority: _maxPriority(_DynamicsKind.mail, mail, now),
    ));

    // 短信要事：服务端已挡掉验证码/广告/寒暄，账单快递也有各自的卡；
    // 这里承接航班、酒店、预约、到账、个人消息等其余有用短信。
    final List<Map<String, dynamic>> sms =
        sortMailByNewest(_listOf("sms", "recent"));
    cards.add(_DynamicsCard(
      id: "sms",
      kind: _DynamicsKind.sms,
      items: sms,
      timestamp: _maxTime(sms, "at"),
      priority: _maxPriority(_DynamicsKind.sms, sms, now),
    ));

    // 订阅卡：confirmed 清单（服务端已按下次扣款近→远排好）。常驻，空态点开
    // 进订阅管理页绑定手机，直读本机会员/续费短信。
    // 2026-12-18 用户定调：先隐藏（[_kSubscriptionCardVisible]），添加订阅暂不做，
    // 卡片相关代码全部保留，能力完善后把这里改回 true 即恢复。
    if (_kSubscriptionCardVisible) {
      final List<Map<String, dynamic>> subs =
          _listOf("subscriptions", "items");
      cards.add(_DynamicsCard(
        id: "subscription",
        kind: _DynamicsKind.subscription,
        items: subs,
        timestamp: _maxTime(subs, "nextRenewalAt"),
        priority: _maxPriority(_DynamicsKind.subscription, subs, now),
      ));
    }
    return cards;
  }

  List<_DynamicsCard> get _orderedCards {
    final Map<String, _DynamicsCard> byId = <String, _DynamicsCard>{
      for (final _DynamicsCard card in _cards) card.id: card,
    };
    return <_DynamicsCard>[
      for (final String id in _order)
        if (byId[id] case final _DynamicsCard card) card,
    ];
  }

  /// 槽位占位：手动置顶优先，剩余按优先级自动补位（排除被用户移出的卡）。
  List<String?> get _slotIds {
    final Set<String> validIds =
        _cards.map((_DynamicsCard card) => card.id).toSet();
    final List<String?> slots = <String?>[null, null];
    final Set<String> used = <String>{};
    for (int i = 0; i < 2; i++) {
      final String? id = i < _pins.length ? _pins[i] : null;
      if (id != null && validIds.contains(id) && used.add(id)) slots[i] = id;
    }
    final List<_DynamicsCard> candidates = _orderedCards
        .where((_DynamicsCard card) =>
            card.items.isNotEmpty &&
            !used.contains(card.id) &&
            !_autoExcluded.contains(card.id))
        .toList()
      ..sort((_DynamicsCard a, _DynamicsCard b) {
        final int byPriority = b.priority.compareTo(a.priority);
        return byPriority != 0
            ? byPriority
            : b.timestamp.compareTo(a.timestamp);
      });
    for (final _DynamicsCard card in candidates) {
      final int emptyIndex = slots.indexOf(null);
      if (emptyIndex < 0) break;
      slots[emptyIndex] = card.id;
      used.add(card.id);
    }
    return slots;
  }

  /// 信息流 = 全部卡 − 槽位占用的卡（类型级互斥：槽里有的，下面绝不重复）。
  List<_DynamicsCard> get _feedCards {
    final List<String?> slots = _slotIds;
    return _orderedCards
        .where((_DynamicsCard card) => !slots.contains(card.id))
        .toList(growable: false);
  }

  void _saveLayout() {
    _layoutSavedThisSession = true;
    unawaited(_DynamicsLayoutStore.save(
      ApiConfig.effectiveActorId,
      _DynamicsLayout(
        order: List<String>.of(_order),
        pins: List<String?>.of(_pins),
        excluded: _autoExcluded.toList(),
        pinsTouched: _pinsTouched,
      ),
    ));
  }

  void _moveOrderBefore(String id, String targetId) {
    if (id == targetId) return;
    final List<String> next = List<String>.of(_order)..remove(id);
    final int target = next.indexOf(targetId);
    next.insert(target < 0 ? next.length : target, id);
    _order = next;
  }

  /// 信息流卡拖入槽位。原占位卡回落信息流并进入排除集——不排除的话它作为
  /// 最高优先级候选会在下一帧被自动补位抓回槽位，用户「移出」的意图就丢了。
  void _pinCard(String id, int slot) {
    if (slot < 0 || slot > 1 || _layoutSlotIds[slot] == id) return;
    final String? displaced = _layoutSlotIds[slot];
    setState(() {
      _pinsTouched = true;
      final List<String?> nextPins = List<String?>.of(_pins);
      final int existing = nextPins.indexOf(id);
      final bool displacedMoved = existing >= 0 && existing != slot;
      if (displacedMoved) nextPins[existing] = displaced;
      nextPins[slot] = id;
      _pins = nextPins;
      _autoExcluded.remove(id);
      if (displaced != null && !displacedMoved) _autoExcluded.add(displaced);
    });
    _saveLayout();
  }

  /// 槽位卡拖到另一个槽位：两槽互换。
  void _moveTopCardToSlot(String id, int targetSlot) {
    final int sourceSlot = _layoutSlotIds.indexOf(id);
    if (sourceSlot < 0 || sourceSlot == targetSlot) return;
    final String? displaced = _layoutSlotIds[targetSlot];
    setState(() {
      _pinsTouched = true;
      final List<String?> nextPins = List<String?>.of(_pins);
      nextPins[sourceSlot] = displaced;
      nextPins[targetSlot] = id;
      _pins = nextPins;
      _autoExcluded.remove(id);
    });
    _saveLayout();
  }

  /// 槽位卡拖到信息流卡上：移出置顶，插到目标卡前面，且不再被自动补位。
  void _moveTopCardToFeed(String id, String targetId) {
    setState(() {
      _pinsTouched = true;
      _pins = <String?>[
        for (final String? pin in _pins) pin == id ? null : pin,
      ];
      _autoExcluded.add(id);
      _moveOrderBefore(id, targetId);
    });
    _saveLayout();
  }

  /// 槽位卡拖到信息流空白处（卡与卡之间的缝、末尾或信息流已空）：
  /// 同样移出置顶，按落点位置插进信息流；落点在哪张卡上半区之前就插到它前面。
  void _unpinToFeed(String id, int index) {
    final List<String> feed = _layoutFeedIds;
    final String? beforeId =
        index >= 0 && index < feed.length ? feed[index] : null;
    setState(() {
      _pinsTouched = true;
      _pins = <String?>[
        for (final String? pin in _pins) pin == id ? null : pin,
      ];
      _autoExcluded.add(id);
      if (beforeId != null) {
        _moveOrderBefore(id, beforeId);
      } else {
        _order = <String>[
          ..._order.where((String cardId) => cardId != id),
          id,
        ];
      }
    });
    _saveLayout();
  }

  GlobalKey _feedKey(String id) =>
      _feedKeys[id] ??= GlobalKey(debugLabel: "dynamics-feed-$id");

  /// 以落点纵坐标定位插入下标：跳过上半区还在落点上方的卡。
  int _feedInsertIndexAt(Offset? position) {
    final List<_DynamicsCard> feed = _feedCards;
    if (position == null) return feed.length;
    for (int i = 0; i < feed.length; i++) {
      final RenderBox? box = _feedKey(feed[i].id)
          .currentContext
          ?.findRenderObject() as RenderBox?;
      if (box == null || !box.attached || !box.hasSize) continue;
      final double top = box.localToGlobal(Offset.zero).dy;
      if (position.dy < top + box.size.height / 2) return i;
    }
    return feed.length;
  }

  // —— 构建 ——

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Listener(
      behavior: HitTestBehavior.translucent,
      // 任何触摸都重置空闲计时：用户还在操作时不重拉，静置后才静默刷新。
      onPointerDown: (_) => _scheduleIdleRefresh(),
      child: Scaffold(
        backgroundColor: p.background,
        // 2026-12-20 顶部与主界面对齐：去掉「动态」玻璃 AppBar，页面从物理
        // 屏幕顶端铺满；悬浮顶栏（菜单 + 数字人头像/名字胶囊）由主壳统一
        // 叠加（MobileTabTopBar）。这里只给可滚动内容包上同款顶部渐隐。
        body: MobileTabFade(
          child: _loading
              ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
              : _error != null
                  ? _buildError(p)
                  : RefreshIndicator(
                      onRefresh: () => _load(silent: true),
                      child: _buildBody(p),
                    ),
        ),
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
              "动态获取失败\n请确认已连接服务器(${ApiConfig.httpBase})",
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

  Widget _buildBody(MobilePalette p) {
    final double screenW = MediaQuery.sizeOf(context).width;
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      // 顶部留白 = 状态栏 + 悬浮顶栏（128）+ 12 + 原有 10：默认内容起点在
      // 头像/名字胶囊下方一点；向上滚动穿过顶栏下方由 MobileTabFade 渐隐。
      padding: EdgeInsets.only(
        top: MediaQuery.paddingOf(context).top +
            kMobileTopBarHeight +
            kMobileTopContentGap +
            10,
        bottom: 24,
      ),
      children: <Widget>[
        _buildTopSlots(p, screenW),
        const SizedBox(height: 6),
        ..._buildFeedList(p, screenW),
        _buildFeedTail(p),
      ],
    );
  }

  // —— 新布局（2026-12-21）：顶部两槽（想法卡优先 + 推荐故事）+ 全宽卡信息流 ——
  // 所有卡片都长按可拖：槽位卡 ↔ 槽位卡互换、信息流卡拖进槽位置顶（原卡回落
  // 信息流）、槽位卡拖到信息流卡上或尾部移出置顶、信息流卡之间拖到目标卡上换序。

  Widget _buildTopSlots(MobilePalette p, double screenW) {
    final List<String?> slots = _layoutSlotIds;
    if (slots[0] == null && slots[1] == null) {
      return DragTarget<_TopDragData>(
        key: const ValueKey<String>("dynamics-slot-empty"),
        onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
            details.data.slot < 0,
        onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
          _pinCard(details.data.id, 0);
        },
        builder: (BuildContext context, List<_TopDragData?> candidateData,
            List<dynamic> rejectedData) {
          final bool highlighted = candidateData.isNotEmpty;
          return Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
            child: Container(
              height: 76,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: p.surface,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(
                  color: highlighted
                      ? p.textPrimary
                      : p.divider.withValues(alpha: 0.65),
                  width: highlighted ? 1.5 : 1,
                ),
              ),
              child: Text(
                "暂时没有新动态 · 有变化会出现在这里",
                style: TextStyle(color: p.textMuted, fontSize: 12),
              ),
            ),
          );
        },
      );
    }
    final double slotWidth = (screenW - 32 - 10) / 2;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
      child: SizedBox(
        height: 102,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Expanded(child: _buildSlotTarget(p, 0, slots[0], slotWidth)),
            const SizedBox(width: 10),
            Expanded(child: _buildSlotTarget(p, 1, slots[1], slotWidth)),
          ],
        ),
      ),
    );
  }

  Widget _buildSlotTarget(
      MobilePalette p, int slot, String? id, double width) {
    return DragTarget<_TopDragData>(
      key: ValueKey<String>("dynamics-slot-$slot"),
      onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
          details.data.id != id,
      onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
        if (details.data.slot >= 0) {
          _moveTopCardToSlot(details.data.id, slot);
        } else {
          _pinCard(details.data.id, slot);
        }
      },
      builder: (BuildContext context, List<_TopDragData?> candidateData,
          List<dynamic> rejectedData) {
        final bool highlighted = candidateData.isNotEmpty;
        if (id == null) {
          return AnimatedContainer(
            duration: const Duration(milliseconds: 180),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(16),
              border: Border.all(
                color: highlighted ? p.textMuted : Colors.transparent,
                width: 1.5,
              ),
            ),
            child: _TopStoryEmptySlot(p: p),
          );
        }
        return AnimatedScale(
          duration: const Duration(milliseconds: 160),
          scale: highlighted ? 1.015 : 1,
          child: LongPressDraggable<_TopDragData>(
            key: ValueKey<String>("dynamics-slot-card-$id"),
            data: _TopDragData(id, slot),
            delay: const Duration(milliseconds: 220),
            onDragStarted: () {
              _dragPause.value = true;
              _slotDrag.value = true;
            },
            onDragUpdate: (DragUpdateDetails details) {
              _dragGlobal = details.globalPosition;
            },
            onDragEnd: (_) {
              _dragPause.value = false;
              _slotDrag.value = false;
              _dragGlobal = null;
            },
            feedback: _dragFeedback(
              content: _buildCompactCard(p, id),
              width: width,
              height: 102,
            ),
            childWhenDragging:
                _dragPlaceholder(context, _buildCompactCard(p, id)),
            child: _buildCompactCard(p, id),
          ),
        );
      },
    );
  }

  List<Widget> _buildFeedList(MobilePalette p, double screenW) {
    return <Widget>[
      for (final String id in _layoutFeedIds)
        _wrapFeedCard(p, id, () => _buildLargeCardFor(p, id), screenW),
    ];
  }

  /// 信息流卡：长按拖动 + 作为落点接住其它卡（信息流卡换序 / 槽位卡移出置顶）。
  Widget _wrapFeedCard(
    MobilePalette p,
    String id,
    Widget Function() build,
    double width,
  ) {
    return DragTarget<_TopDragData>(
      key: ValueKey<String>("dynamics-feed-$id"),
      onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
          details.data.id != id,
      onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
        final _TopDragData data = details.data;
        if (data.slot >= 0) {
          _moveTopCardToFeed(data.id, id);
        } else {
          setState(() => _moveOrderBefore(data.id, id));
          _saveLayout();
        }
      },
      builder: (BuildContext context, List<_TopDragData?> candidateData,
          List<dynamic> rejectedData) {
        final bool highlighted = candidateData.isNotEmpty;
        return LongPressDraggable<_TopDragData>(
          data: _TopDragData(id, -1),
          delay: const Duration(milliseconds: 220),
          onDragStarted: () => _dragPause.value = true,
          onDragUpdate: (DragUpdateDetails details) {
            _dragGlobal = details.globalPosition;
          },
          onDragEnd: (_) {
            _dragPause.value = false;
            _slotDrag.value = false;
            _dragGlobal = null;
          },
          feedback: _dragFeedback(content: build(), width: width),
          childWhenDragging: _dragPlaceholder(context, build()),
          child: AnimatedScale(
            duration: const Duration(milliseconds: 160),
            scale: highlighted ? 1.015 : 1,
            child: build(),
          ),
        );
      },
    );
  }

  /// 拖拽槽位卡时，信息流末尾露出的「移出置顶」落点。
  Widget _buildFeedTail(MobilePalette p) {
    return ValueListenableBuilder<bool>(
      valueListenable: _slotDrag,
      builder: (BuildContext context, bool dragging, Widget? _) {
        if (!dragging) return const SizedBox.shrink();
        return DragTarget<_TopDragData>(
          key: const ValueKey<String>("dynamics-feed-drop"),
          onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
              details.data.slot >= 0,
          onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
            _unpinToFeed(details.data.id, _layoutFeedIds.length);
          },
          builder: (BuildContext context, List<_TopDragData?> candidateData,
              List<dynamic> rejectedData) {
            return _buildFeedDropTail(p, _layoutFeedIds.isEmpty);
          },
        );
      },
    );
  }

  // —— 当前卡片的展示数据与构建 ——

  List<Map<String, dynamic>> get _mailItems => _listOf("mail", "recent");
  List<Map<String, dynamic>> get _smsItems => _listOf("sms", "recent");

  static String _hm(DateTime t) =>
      "${t.hour.toString().padLeft(2, "0")}:${t.minute.toString().padLeft(2, "0")}";

  /// 顶部卡的时间锚：今天 HH:mm / 昨天 HH:mm / M月d日。
  static String _relativeDay(int ms) {
    if (ms <= 0) return "";
    final DateTime t = DateTime.fromMillisecondsSinceEpoch(ms);
    final DateTime now = DateTime.now();
    final int diff = DateTime(now.year, now.month, now.day)
        .difference(DateTime(t.year, t.month, t.day))
        .inDays;
    if (diff == 0) return "今天 ${_hm(t)}";
    if (diff == 1) return "昨天 ${_hm(t)}";
    return "${t.month}月${t.day}日";
  }

  static int _isoMs(Object? v) {
    if (v is num) return v.toInt();
    if (v is String) return DateTime.tryParse(v)?.millisecondsSinceEpoch ?? 0;
    return 0;
  }

  /// 推荐故事全集（待取件 / 订阅 7 天内将扣款），按优先级排；
  /// 顶部槽只取最靠前的（见 [_layoutSlotIds]），其余留作可拖回信息流的大卡。
  /// （邮件 / 短信不进顶部推荐，统一在底部合并的「消息要事」卡里。）
  List<_TopStory> _allStories() {
    final List<_TopStory> candidates = <_TopStory>[];
    final List<Map<String, dynamic>> parcels = _listOf("parcels", "recent");
    final List<Map<String, dynamic>> tracked = _listOf("parcels", "tracked");

    // 1) 待取件：有时限、要行动，排最前。
    for (final Map<String, dynamic> item in parcels) {
      final String code = item["pickupCode"]?.toString() ?? "";
      if (code.isEmpty || isResolved(item)) continue;
      final int at = ((item["occurredAt"] as num?) ?? 0).toInt();
      final String carrier = item["carrier"]?.toString() ?? "";
      candidates.add(_TopStory(
        id: "parcel:${item["id"] ?? code}",
        eyebrow: _relativeDay(at),
        title: "待取件",
        subtitle: <String>[
          if (carrier.isNotEmpty) carrier,
          "取件码 $code",
        ].join(" · "),
        priority: 1000,
        at: at,
        onTap: () => _openLogisticsDetail(context, parcels),
      ));
    }
    for (final Map<String, dynamic> t in tracked) {
      if (t["status"] != "awaiting_pickup" || t["pickedUp"] == true) continue;
      if ((t["pickupCode"]?.toString() ?? "").isNotEmpty) continue; // 台账条目已覆盖
      final String carrier = t["carrierName"]?.toString() ?? "快递";
      candidates.add(_TopStory(
        id: "tracked:${t["trackingNo"] ?? carrier}",
        eyebrow: "待取件",
        title: "包裹已到驿站",
        subtitle: "$carrier · ${t["statusLabel"] ?? "待取件"}",
        priority: 980,
        at: _isoMs(t["statusChangedAt"]),
        onTap: () => _openLogisticsDetail(context, parcels),
      ));
    }

    // 2) 订阅 7 天内将扣款。
    for (final Map<String, dynamic> s in _listOf("subscriptions", "items")) {
      final int at = ((s["nextRenewalAt"] as num?) ?? 0).toInt();
      if (at <= 0) continue;
      final int days = _daysUntil(at);
      if (days < 0 || days > 7) continue;
      final String merchant = s["merchant"]?.toString() ?? "订阅";
      final num amount = (s["amount"] as num?) ?? 0;
      candidates.add(_TopStory(
        id: "sub:${s["id"] ?? merchant}",
        eyebrow: days <= 0
            ? "今天扣款"
            : days == 1
                ? "明天扣款"
                : "$days 天后扣款",
        title: merchant,
        subtitle: "续费 ¥${_fmtAmount(amount)} · 每${s["period"]?.toString() ?? "月"}",
        priority: 900 - days,
        at: at,
        onTap: () => unawaited(_openSubscriptions(context)),
      ));
    }

    // 邮件 / 短信不进顶部推荐：消息统一合并成底部一张「消息要事」卡
    // （2026-12-20 用户定：消息不占顶部两个推荐位，也不按来源拆开）。

    candidates.sort((_TopStory a, _TopStory b) {
      final int byPriority = b.priority.compareTo(a.priority);
      return byPriority != 0 ? byPriority : b.at.compareTo(a.at);
    });
    final List<_TopStory> out = <_TopStory>[];
    final Set<String> seen = <String>{};
    for (final _TopStory s in candidates) {
      if (seen.add(s.id)) out.add(s);
    }
    return out;
  }

  /// 中部大类卡：快递 / 物流、账单、订阅、价格监控。每类一张全宽大卡，
  /// 卡面只放一句现状 + 一句变化，点开进各自的详情页。
  /// 中部大类卡的展示数据（快递 / 物流、账单、订阅、价格监控）。每类一张全宽
  /// 大卡，卡面只放一句现状 + 一句变化，点开进各自的详情页。同一份数据也用来
  /// 生成顶部小卡形态（用户把大类卡拖进顶部槽位时）。
  Map<String, _BigCardData> _bigCardData() {
    final Map<String, _BigCardData> out = <String, _BigCardData>{};

    // —— 快递 / 物流 ——
    final List<Map<String, dynamic>> recent = _listOf("parcels", "recent");
    final List<Map<String, dynamic>> tracked = _listOf("parcels", "tracked");
    final int trackedAwaiting = tracked
        .where((Map<String, dynamic> e) =>
            e["status"] == "awaiting_pickup" && e["pickedUp"] != true)
        .length;
    final int recentAwaiting = recent
        .where((Map<String, dynamic> e) =>
            (e["pickupCode"]?.toString() ?? "").isNotEmpty && !isResolved(e))
        .length;
    final int awaiting =
        trackedAwaiting > recentAwaiting ? trackedAwaiting : recentAwaiting;
    final List<Map<String, dynamic>> inTransit = tracked
        .where((Map<String, dynamic> e) {
      final String s = e["status"]?.toString() ?? "";
      return e["pickedUp"] != true &&
          s != "awaiting_pickup" &&
          s != "delivered" &&
          s != "returned";
    }).toList(growable: false);
    String parcelHeadline;
    String parcelSub;
    if (awaiting > 0) {
      parcelHeadline = "$awaiting 件待取";
      String detail = "";
      for (final Map<String, dynamic> e in recent) {
        final String code = e["pickupCode"]?.toString() ?? "";
        if (code.isEmpty || isResolved(e)) continue;
        final String carrier = e["carrier"]?.toString() ?? "";
        detail = <String>[
          if (carrier.isNotEmpty) carrier,
          "取件码 $code",
        ].join(" · ");
        break;
      }
      if (detail.isEmpty) {
        for (final Map<String, dynamic> t in tracked) {
          if (t["status"] == "awaiting_pickup" && t["pickedUp"] != true) {
            final String carrier = t["carrierName"]?.toString() ?? "快递";
            detail = "$carrier · ${t["statusLabel"] ?? "待取件"}";
            break;
          }
        }
      }
      parcelSub = detail.isEmpty ? "点开查看取件码" : detail;
    } else if (inTransit.isNotEmpty) {
      parcelHeadline = "${inTransit.length} 件在途";
      final Map<String, dynamic> first = inTransit.first;
      parcelSub = <String>[
        if ((first["carrierName"]?.toString() ?? "").isNotEmpty)
          first["carrierName"].toString(),
        if ((first["statusLabel"]?.toString() ?? "").isNotEmpty)
          first["statusLabel"].toString(),
        "点开看物流详情",
      ].join(" · ");
    } else if (tracked.isNotEmpty) {
      // 聊天里查过、还没进台账的单号（2026-12-31）：终态（已签收/退回）也要在
      // 大类卡上体现——否则追踪器有数据却显示「暂无快递动态」，看着像没进动态页。
      final Map<String, dynamic> first = tracked.first;
      final bool allDelivered =
          tracked.every((Map<String, dynamic> e) => e["status"] == "delivered");
      parcelHeadline =
          allDelivered ? "${tracked.length} 件已签收" : "${tracked.length} 个包裹";
      parcelSub = <String>[
        if ((first["carrierName"]?.toString() ?? "").isNotEmpty)
          first["carrierName"].toString(),
        if ((first["statusLabel"]?.toString() ?? "").isNotEmpty)
          first["statusLabel"].toString(),
        "点开看物流详情",
      ].join(" · ");
    } else if (recent.isNotEmpty) {
      parcelHeadline = "${recent.length} 条快递动态";
      parcelSub = "点开看物流详情";
    } else {
      parcelHeadline = "暂无快递动态";
      parcelSub = "有包裹变化会出现在这里";
    }
    out["parcel"] = _BigCardData(
      icon: Icons.local_shipping_outlined,
      label: "快递 / 物流",
      headline: parcelHeadline,
      subline: parcelSub,
      onTap: () => _openLogisticsDetail(context, recent),
    );

    // —— 账单 ——
    final _MonthlyView? m = _monthly == null ? null : _MonthlyView(_monthly!);
    final List<Map<String, dynamic>> bills = _sortBills(_listOf("bills", "recent"));
    String billHeadline;
    String billSub;
    if (m != null && m.count > 0) {
      billHeadline = "本月已花 ¥${_fmtAmount(m.totalAmount)}";
      billSub = "${m.count.toInt()} 笔 · ${m.momLine}";
    } else if (bills.isNotEmpty) {
      final Map<String, dynamic> item = bills.first;
      final num? amount = item["amount"] as num?;
      billHeadline = amount == null ? "最新一笔账单" : "最新一笔 ¥${_fmtAmount(amount)}";
      billSub = item["title"]?.toString() ?? "点开看账单明细";
    } else {
      billHeadline = "暂无账单";
      billSub = "连接邮箱后账单自动入账";
    }
    out["bill"] = _BigCardData(
      icon: Icons.receipt_outlined,
      label: "账单",
      headline: billHeadline,
      subline: billSub,
      onTap: () => unawaited(_openBillsPage(context)),
    );

    // —— 订阅 ——
    final List<Map<String, dynamic>> subs = _listOf("subscriptions", "items");
    final num subMonthly = _subMonthlyTotal(subs);
    Map<String, dynamic>? nextSub;
    for (final Map<String, dynamic> s in subs) {
      final int at = ((s["nextRenewalAt"] as num?) ?? 0).toInt();
      if (at <= 0) continue;
      if (nextSub == null ||
          at < (((nextSub["nextRenewalAt"] as num?) ?? 0).toInt())) {
        nextSub = s;
      }
    }
    String subHeadline;
    String subSub;
    if (subs.isNotEmpty) {
      subHeadline = "${subs.length} 项续费中";
      subSub = <String>[
        "月 ¥${_fmtAmount(subMonthly)}",
        if (nextSub != null)
          "下次 ${nextSub["merchant"]} ${_fmtDate((nextSub["nextRenewalAt"] as num?) ?? 0)}",
      ].join(" · ");
    } else {
      subHeadline = "暂无订阅";
      subSub = "点开管理订阅";
    }
    out["subscription"] = _BigCardData(
      icon: Icons.autorenew_outlined,
      label: "订阅",
      headline: subHeadline,
      subline: subSub,
      onTap: () => unawaited(_openSubscriptions(context)),
    );

    // —— 价格监控（有监控才出卡；没数据不占位）——
    final List<Map<String, dynamic>> watches = _listOf("priceWatches", "items");
    if (watches.isNotEmpty) {
      final Map<String, dynamic> first = watches.first;
      final String query = first["query"]?.toString() ?? "商品";
      final num? current = first["lastPriceCny"] as num?;
      final num? target = first["targetPrice"] as num?;
      final bool hit = current != null && target != null && current <= target;
      String watchHeadline;
      String watchSub;
      if (hit) {
        watchHeadline = "「$query」到价 ¥${_fmtAmount(current)}";
        watchSub = "已到目标价 ¥${_fmtAmount(target)} · ${watches.length} 个在盯";
      } else if (current != null) {
        watchHeadline = "「$query」当前 ¥${_fmtAmount(current)}";
        watchSub =
            "目标 ¥${_fmtAmount(target ?? 0)} · ${watches.length} 个在盯";
      } else {
        watchHeadline = "${watches.length} 个商品在盯价";
        watchSub = "「$query」目标 ¥${_fmtAmount(target ?? 0)}";
      }
      out["priceWatches"] = _BigCardData(
        icon: Icons.trending_down_rounded,
        label: "价格监控",
        headline: watchHeadline,
        subline: watchSub,
        onTap: () => _openPriceWatches(watches),
      );
    }
    return out;
  }

  void _openPriceWatches(List<Map<String, dynamic>> watches) {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: Theme.of(context).colorScheme.surface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (BuildContext ctx) {
        final MobilePalette p = MobileTheme.of(ctx);
        return SafeArea(
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
            children: <Widget>[
              Text(
                "价格监控",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 12),
              for (final Map<String, dynamic> w in watches)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        w["query"]?.toString() ?? "商品",
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        <String>[
                          if ((w["platform"]?.toString() ?? "").isNotEmpty)
                            w["platform"].toString(),
                          "目标 ¥${_fmtAmount((w["targetPrice"] as num?) ?? 0)}",
                          if (w["lastPriceCny"] != null)
                            "当前 ¥${_fmtAmount(w["lastPriceCny"] as num)}",
                        ].join(" · "),
                        style: TextStyle(color: p.textMuted, fontSize: 12),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        );
      },
    );
  }

  /// 底部「消息要事」：邮件 + 短信合并成**一张**全宽大卡（2026-12-20 用户定），
/// 卡内按时间新→旧平铺最新 3 条（每条带「邮件 / 短信」来源标），点卡进统一消息流。
/// 邮件 + 短信合并成一条按时间新→旧的消息流（消息要事大卡与顶部小卡共用）。
  List<Map<String, dynamic>> get _digestItems {
    final List<Map<String, dynamic>> mail = _mailItems;
    final List<Map<String, dynamic>> sms = _smsItems;
    return <Map<String, dynamic>>[
      for (final Map<String, dynamic> m in mail)
        <String, dynamic>{...m, "_source": "邮件"},
      for (final Map<String, dynamic> m in sms)
        <String, dynamic>{...m, "_source": "短信"},
    ]..sort((a, b) =>
        ((b["at"] as num?) ?? 0).compareTo((a["at"] as num?) ?? 0));
  }

  Widget _buildMessageDigestEntry(MobilePalette p) {
  final List<Map<String, dynamic>> mail = _mailItems;
  final List<Map<String, dynamic>> sms = _smsItems;
  final List<Map<String, dynamic>> merged = _digestItems;

  final List<Widget> children = <Widget>[
    Padding(
      padding: const EdgeInsets.fromLTRB(18, 8, 18, 6),
      child: Text(
        "消息要事",
        style: TextStyle(
          color: p.textSecondary,
          fontSize: 13,
          fontWeight: FontWeight.w500,
        ),
      ),
    ),
  ];

  if (merged.isEmpty) {
    children.add(Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.symmetric(vertical: 18),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: p.divider.withValues(alpha: 0.65)),
        ),
        child: Text(
          "暂无消息要事",
          style: TextStyle(color: p.textMuted, fontSize: 12),
        ),
      ),
    ));
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: children,
    );
  }

  final int rowCount = merged.length.clamp(1, 3);
  // 高度刚好收到第 3 条为止：每行 17 + 行距 5，即 22n − 5（3 行 = 61）。
  final double pageHeight = 22.0 * rowCount - 5.0;
  final String cap = <String>[
    if (mail.isNotEmpty) "邮件 ${mail.length} 封",
    if (sms.isNotEmpty) "短信 ${sms.length} 条",
  ].join(" · ");
  children.add(Padding(
    padding: const EdgeInsets.fromLTRB(16, 0, 16, 10),
    child: _AggregateCard(
      icon: Icons.mark_email_unread_outlined,
      cap: cap,
      pages: <Widget>[
        _MailStackPanel(items: merged.take(3).toList(growable: false)),
      ],
      pageHeight: pageHeight,
      onTap: () => _openMessageDigest(),
    ),
  ));
  return Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: children,
  );
}

void _openMessageDigest({String initialFilter = "全部"}) {
  unawaited(
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileMessageDigestPage(
          mail: List<Map<String, dynamic>>.of(_mailItems),
          sms: List<Map<String, dynamic>>.of(_smsItems),
          initialFilter: initialFilter,
        ),
      ),
    ),
  );
}

  /// 信息流区域整体作为槽位卡的落点：卡与卡之间的缝、列表末尾、以及信息流
  /// 已空时的留白都能接住拖拽。落在具体某张卡上时内层卡片的 DragTarget
  /// 优先命中（Flutter 取命中路径最深的 target），不会触发这里的兜底。
  Widget _buildFeedArea(
    MobilePalette p,
    List<_DynamicsCard> feed,
    double width,
  ) {
    return DragTarget<_TopDragData>(
      key: const ValueKey<String>("dynamics-feed-drop"),
      onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
          details.data.slot >= 0,
      onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
        _unpinToFeed(details.data.id, _feedInsertIndexAt(_dragGlobal));
      },
      builder: (BuildContext context, List<_TopDragData?> candidateData,
          List<dynamic> rejectedData) {
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            for (final _DynamicsCard card in feed)
              _buildFeedCard(p, card, width),
            ValueListenableBuilder<bool>(
              valueListenable: _slotDrag,
              builder: (BuildContext context, bool dragging, Widget? _) {
                if (!dragging) return const SizedBox.shrink();
                return _buildFeedDropTail(p, feed.isEmpty);
              },
            ),
          ],
        );
      },
    );
  }

  /// 拖拽槽位卡时，信息流末尾露出的落点提示。信息流为空时给足高度，
  /// 让「拖回下面」有明确去处。
  Widget _buildFeedDropTail(MobilePalette p, bool empty) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: CustomPaint(
        foregroundPainter: _DashRectPainter(
          color: p.textMuted.withValues(alpha: 0.45),
        ),
        child: SizedBox(
          height: empty ? 128 : 72,
          child: Center(
            child: Text(
              "拖到这里，移出置顶",
              style: TextStyle(color: p.textMuted, fontSize: 12),
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildTopArea(MobilePalette p, double slotWidth) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        const SizedBox(height: 14),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: SizedBox(
            height: 132,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Expanded(child: _buildTopSlot(p, 0, slotWidth)),
                const SizedBox(width: 10),
                Expanded(child: _buildTopSlot(p, 1, slotWidth)),
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
      ],
    );
  }

  Widget _buildTopSlot(MobilePalette p, int slot, double width) {
    final String? id = _slotIds[slot];
    _DynamicsCard? card;
    if (id != null) {
      for (final _DynamicsCard c in _cards) {
        if (c.id == id) {
          card = c;
          break;
        }
      }
    }
    return DragTarget<_TopDragData>(
      key: ValueKey<String>("dynamics-slot-$slot"),
      onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
          details.data.id != id,
      onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
        if (details.data.slot >= 0) {
          _moveTopCardToSlot(details.data.id, slot);
        } else {
          _pinCard(details.data.id, slot);
        }
      },
      builder: (BuildContext context, List<_TopDragData?> candidateData,
          List<dynamic> rejectedData) {
        final bool highlighted = candidateData.isNotEmpty;
        return AnimatedContainer(
          duration: const Duration(milliseconds: 180),
          padding: const EdgeInsets.all(3),
          decoration: BoxDecoration(
            color: highlighted ? p.innerFieldBackground : Colors.transparent,
            borderRadius: BorderRadius.circular(17),
            border: Border.all(
              color: highlighted ? p.textPrimary : Colors.transparent,
              width: 1.5,
            ),
          ),
          child: card == null
              ? _buildEmptySlot(p)
              : _buildTopDraggable(card, slot, width - 6),
        );
      },
    );
  }

  Widget _buildEmptySlot(MobilePalette p) {
    return CustomPaint(
      foregroundPainter: _DashRectPainter(
        color: p.textMuted.withValues(alpha: 0.45),
      ),
      child: _GlassCard(
        padding: EdgeInsets.zero,
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: <Widget>[
            Icon(Icons.add, size: 22, color: p.textMuted),
            const SizedBox(height: 6),
            Text(
              "暂无优先事项",
              style: TextStyle(color: p.textMuted, fontSize: 11),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTopDraggable(_DynamicsCard card, int slot, double width) {
    final _MonthlyView? monthly =
        _monthly == null ? null : _MonthlyView(_monthly!);
    final VoidCallback onTap = switch (card.kind) {
      _DynamicsKind.mail => () => _openMailDetail(context, card.items),
      _DynamicsKind.sms =>
        () => _openSmsDetail(context, card.items),
      // 快递/物流卡：详细内容（台账 + 通知）都在点进来的详情页里看。
      _DynamicsKind.parcel =>
        () => _openLogisticsDetail(context, card.items),
      // 账单卡（空/非空同路）：点进账单内容页，导入 CSV / 连邮箱都在页内做，
      // 卡面不放操作（2026-12-02 用户要求「操作进内容页，不放卡片表面」）。
      _DynamicsKind.bill => () => _openBillsPage(context),
      _DynamicsKind.subscription => () => _openSubscriptions(context),
    };
    final Widget child = _TopCard(
      card: card,
      billPages: card.kind == _DynamicsKind.bill && monthly != null
          ? _billSlotPages(monthly)
          : null,
      pause: _dragPause,
    );
    return LongPressDraggable<_TopDragData>(
      data: _TopDragData(card.id, slot),
      delay: const Duration(milliseconds: 220),
      onDragStarted: () {
        _dragPause.value = true;
        _slotDrag.value = true;
      },
      onDragUpdate: (DragUpdateDetails details) {
        _dragGlobal = details.globalPosition;
      },
      onDragEnd: (_) {
        _dragPause.value = false;
        _slotDrag.value = false;
        _dragGlobal = null;
      },
      feedback: _dragFeedback(
        content: child,
        width: width,
        height: 126,
      ),
      childWhenDragging: _dragPlaceholder(context, child),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(14),
          child: child,
        ),
      ),
    );
  }

  Widget _buildFeedCard(MobilePalette p, _DynamicsCard card, double width) {
    final _MonthlyView? monthly =
        _monthly == null ? null : _MonthlyView(_monthly!);
    final Widget content = SizedBox(
      width: width,
      child: switch (card.kind) {
        _DynamicsKind.parcel => _AggregateCard(
            icon: Icons.local_shipping_outlined,
            cap: _parcelCap(card),
            pages: card.items.isEmpty
                ? const <Widget>[
                    _EmptyBlock(
                      title: "暂无快递动态",
                      hint: "手机通知同步后自动出现",
                    ),
                  ]
                : <Widget>[
                    for (final Map<String, dynamic> item in card.items.take(8))
                      _ParcelPanel(item: item),
                  ],
            pageHeight: 48,
            pause: _dragPause,
            onTap: () => _openLogisticsDetail(context, card.items),
          ),
        _DynamicsKind.bill => _AggregateCard(
            icon: Icons.receipt_outlined,
            cap: monthly != null ? "账单 · ${monthly.monthLabel}" : "账单",
            pages: _billFeedPages(monthly, card.items),
            pageHeight: 72,
            pause: _dragPause,
            onTap: () => _openBillsPage(context),
          ),
        _DynamicsKind.mail => _AggregateCard(
            icon: Icons.mail_outline,
            cap: card.items.isEmpty
                ? "邮件 · 暂无要事"
                : "邮件 · ${card.items.length} 封要事",
            // 卡面平铺最近几封的单行摘要（标题 + 内容 + 时间），不再一次只露一封；
            // 每封的完整内容点卡进「邮件要事」详情页看（2026-12-04）。
            pages: card.items.isEmpty
                ? const <Widget>[
                    _EmptyBlock(
                      title: "暂无邮件要事",
                      hint: "连接邮箱后新邮件自动识别",
                    ),
                  ]
                : <Widget>[
                    _MailStackPanel(items: card.items.take(3).toList()),
                  ],
            // 2026-12-13：邮件卡此前排在槽 0 之后（槽 0 常是快递卡，邮件/短信在信息流里），
            // 快递卡不放出后邮件卡大概率成为**槽位卡**——槽位卡片内容区比信息流窄，
            // 三封平铺按 80 会溢出。按实际封数定高，1 封时回落到单行高度。
            pageHeight: 34.0 * card.items.take(3).length.clamp(1, 3),
            pause: _dragPause,
            onTap: () => _openMailDetail(context, card.items),
          ),
        _DynamicsKind.sms => _AggregateCard(
            icon: Icons.sms_outlined,
            cap: card.items.isEmpty
                ? "短信 · 暂无要事"
                : "短信 · ${card.items.length} 条要事",
            pages: card.items.isEmpty
                ? const <Widget>[
                    _EmptyBlock(
                      title: "暂无短信要事",
                      hint: "授权短信权限后自动同步",
                    ),
                  ]
                : <Widget>[_MailPanel(item: card.items.first)],
            pageHeight: 62,
            pause: _dragPause,
            onTap: () => _openSmsDetail(context, card.items),
          ),
        _DynamicsKind.subscription => _AggregateCard(
            icon: Icons.autorenew_outlined,
            // 卡面预告：临近扣款（≤7 天）直接顶出「x 天后 xxx 扣款」，日常回月总额。
            cap: card.items.isEmpty
                ? "订阅 · 暂无"
                : _subscriptionCardCap(card.items),
            pages: card.items.isEmpty
                ? const <Widget>[
                    _EmptyBlock(
                      title: "暂无订阅",
                      hint: "点开绑定手机，自动读取会员",
                    ),
                  ]
                : _subscriptionFeedPages(card.items),
            pageHeight: 62,
            pause: _dragPause,
            onTap: () => _openSubscriptions(context),
          ),
      },
    );
    return Padding(
      key: _feedKey(card.id),
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: DragTarget<_TopDragData>(
        onWillAcceptWithDetails: (DragTargetDetails<_TopDragData> details) =>
            details.data.id != card.id,
        onAcceptWithDetails: (DragTargetDetails<_TopDragData> details) {
          final _TopDragData data = details.data;
          if (data.slot >= 0) {
            _moveTopCardToFeed(data.id, card.id);
          } else {
            setState(() => _moveOrderBefore(data.id, card.id));
            _saveLayout();
          }
        },
        builder: (BuildContext context, List<_TopDragData?> candidateData,
            List<dynamic> rejectedData) {
          final bool highlighted = candidateData.isNotEmpty;
          return LongPressDraggable<_TopDragData>(
            data: _TopDragData(card.id, -1),
            delay: const Duration(milliseconds: 220),
            onDragStarted: () => _dragPause.value = true,
            onDragUpdate: (DragUpdateDetails details) {
              _dragGlobal = details.globalPosition;
            },
            onDragEnd: (_) {
              _dragPause.value = false;
              _dragGlobal = null;
            },
            feedback: _dragFeedback(content: content, width: width),
            childWhenDragging: _dragPlaceholder(context, content),
            child: AnimatedScale(
              duration: const Duration(milliseconds: 160),
              scale: highlighted ? 1.015 : 1,
              child: content,
            ),
          );
        },
      ),
    );
  }

  String _parcelCap(_DynamicsCard card) {
    // 追踪中的运单优先（2026-12-13）：待取件件数来自追踪器的状态，而不是台账里
    // 有没有取件码——「已入柜」也可能还没拿到取件码，但对用户一样是要去取的。
    final List<Map<String, dynamic>> tracked = _listOf("parcels", "tracked");
    final int trackedAwaiting = tracked
        .where((Map<String, dynamic> e) =>
            e["status"] == "awaiting_pickup" && e["pickedUp"] != true)
        .length;
    if (trackedAwaiting > 0) return "快递/物流 · $trackedAwaiting 件待取";
    final int awaiting = card.items
        .where((Map<String, dynamic> e) =>
            (e["pickupCode"]?.toString() ?? "").isNotEmpty &&
            !isResolved(e))
        .length;
    if (awaiting > 0) return "快递/物流 · $awaiting 件待取";
    if (tracked.isNotEmpty) {
      return "快递/物流 · ${tracked.length} 个在盯";
    }
    if (card.items.isEmpty) return "快递/物流 · 暂无动态";
    return "快递/物流 · ${card.items.length} 条动态";
  }

  /// 账单聚合卡轮播页：合计 / 订阅续费 / Top 类目 / 最大单笔（无月结退回最新一笔）。
  List<Widget> _billFeedPages(
    _MonthlyView? m,
    List<Map<String, dynamic>> bills,
  ) {
    if (m == null) {
      if (bills.isEmpty) {
        return <Widget>[
          _BillPanel(
              big: "—", tag: "本月合计", sub: "连接邮箱后账单自动入账"),
        ];
      }
      final Map<String, dynamic> item = bills.first;
      final num? amount = item["amount"] as num?;
      return <Widget>[
        _BillPanel(
          big: amount != null ? "¥${_fmtAmount(amount)}" : "—",
          tag: "最新一笔",
          sub: <String>[
            item["title"]?.toString() ?? "",
            switch (item["source"]?.toString()) {
              "email" => "邮件识别",
              "sms" => "短信识别",
              "csv" => "CSV导入",
              _ => "通知识别",
            },
            _fmtTime(((item["occurredAt"] as num?) ?? 0).toInt()),
          ].where((String s) => s.isNotEmpty).join(" · "),
        ),
      ];
    }
    final bool noData = m.count == 0;
    final List<Widget> pages = <Widget>[
      _BillPanel(
        big: noData ? "—" : "¥${_fmtAmount(m.totalAmount)}",
        tag: "本月合计",
        sub: noData ? "连接邮箱后账单自动入账" : "${m.count} 笔 · ${m.momLine}",
      ),
    ];
    final num chargedCount = _MonthlyView._n(m.subscriptions, "chargedCount");
    final num forecastCount =
        _MonthlyView._n(m.subscriptions, "forecastCount");
    if (!noData && chargedCount > 0) {
      String nextLine = "";
      if (m.forecast.isNotEmpty) {
        final Map<String, dynamic> f = m.forecast.first;
        nextLine =
            " · 下笔 ${f["merchant"]?.toString() ?? ""} ${_fmtTime(_MonthlyView._n(f, "expectedAt").toInt())}";
      }
      pages.add(_BillPanel(
        big:
            "¥${_fmtAmount(_MonthlyView._n(m.subscriptions, "chargedAmount"))}",
        tag: "订阅续费",
        sub: "已扣 $chargedCount 笔$nextLine",
      ));
    } else if (!noData && forecastCount > 0) {
      pages.add(_BillPanel(
        big:
            "¥${_fmtAmount(_MonthlyView._n(m.subscriptions, "forecastAmount"))}",
        tag: "下月预计",
        sub: "预计 $forecastCount 笔",
      ));
    }
    final List<Map<String, dynamic>> tops = m.topCategories;
    if (!noData && tops.isNotEmpty) {
      final Map<String, dynamic> top = tops.first;
      final String secondLine = tops.length > 1
          ? " · 其次 ${tops[1]["type"]?.toString() ?? "其他"} ${(_MonthlyView._n(tops[1], "ratio") * 100).round()}%"
          : "";
      pages.add(_BillPanel(
        big: "¥${_fmtAmount(_MonthlyView._n(top, "amount"))}",
        tag:
            "${top["type"]?.toString() ?? "其他"} · ${(_MonthlyView._n(top, "ratio") * 100).round()}%",
        barRatio: _MonthlyView._n(top, "ratio").toDouble(),
        sub: "本月最大类目$secondLine",
      ));
    }
    final Map<String, dynamic>? largest = m.largest;
    if (!noData && largest != null) {
      pages.add(_BillPanel(
        big: "¥${_fmtAmount(_MonthlyView._n(largest, "amount"))}",
        tag: "最大单笔",
        sub:
            "${largest["title"]?.toString() ?? ""} · ${_fmtTime(_MonthlyView._n(largest, "occurredAt").toInt())}",
      ));
    }
    return pages;
  }

  /// 订阅卡轮播页：月总额（含年折算）+ 下笔扣款倒计时预告。复用账单面板形状。
  List<Widget> _subscriptionFeedPages(List<Map<String, dynamic>> items) {
    final num monthly = _subMonthlyTotal(items);
    Map<String, dynamic>? next;
    for (final Map<String, dynamic> e in items) {
      if (((e["nextRenewalAt"] as num?) ?? 0) > 0) {
        next = e;
        break;
      }
    }
    final List<Widget> pages = <Widget>[
      _BillPanel(
        big: "¥${_fmtAmount(monthly)}",
        tag: "${items.length} 项 · 月总额",
        sub: "年 ¥${_fmtAmount(monthly * 12)} · 点开管理订阅",
      ),
    ];
    if (next != null) {
      final num amount = (next["amount"] as num?) ?? 0;
      // 倒计时预告：按本地零点算天数（今天=0），≤7 天的卡面直接「预告扣款」。
      final int days = _daysUntil(((next["nextRenewalAt"] as num?) ?? 0).toInt());
      final String dateText =
          _fmtDate(((next["nextRenewalAt"] as num?) ?? 0).toInt());
      final String dayText = days <= 0 ? "今天" : "$days 天后";
      final bool urgent = days <= 3;
      pages.add(_BillPanel(
        big: "¥${_fmtAmount(amount)}",
        tag: urgent ? "即将扣款 · ${next["merchant"]?.toString() ?? ""}" : "下笔扣款 · ${next["merchant"]?.toString() ?? ""}",
        sub: "$dayText · $dateText · 每${next["period"]?.toString() ?? ""}",
      ));
    }
    return pages;
  }

  /// 距目标日（本地零点）的天数：今天=0，明天=1。
  static int _daysUntil(int ms) {
    final DateTime now = DateTime.now();
    final int today = DateTime(now.year, now.month, now.day)
        .millisecondsSinceEpoch;
    final DateTime t = DateTime.fromMillisecondsSinceEpoch(ms);
    final int target =
        DateTime(t.year, t.month, t.day).millisecondsSinceEpoch;
    return ((target - today) / 86400000).round();
  }

  /// 订阅卡月总额：服务端逐条给了 monthlyCost（amount×30/periodDays），这里求和。
  static num _subMonthlyTotal(List<Map<String, dynamic>> items) {
    num sum = 0;
    for (final Map<String, dynamic> item in items) {
      sum += (item["monthlyCost"] as num?) ?? 0;
    }
    return sum;
  }

  /// 订阅卡卡面标题：≤7 天内有扣款就顶出倒计时预告（用户要的「表面提醒」），
  /// 其余时候维持「订阅 · 月 ¥xxx」。
  static String _subscriptionCardCap(List<Map<String, dynamic>> items) {
    for (final Map<String, dynamic> e in items) {
      final int at = ((e["nextRenewalAt"] as num?) ?? 0).toInt();
      if (at <= 0) continue;
      final int days = _daysUntil(at);
      if (days > 7) break; // 已按下次扣款近→远排，第一笔超过 7 天即全员远期
      final String dayText = days <= 0 ? "今天" : "$days 天后";
      final num amount = (e["amount"] as num?) ?? 0;
      return "订阅 · $dayText ${e["merchant"]?.toString() ?? ""} ¥${_fmtAmount(amount)}";
    }
    return "订阅 · 月 ¥${_fmtAmount(_subMonthlyTotal(items))}";
  }

  /// `M月d日`（ms 输入；≤0 返回空串）。订阅的下次扣款用日历日期，不带时分。
  static String _fmtDate(num ms) {
    final int v = ms.toInt();
    if (v <= 0) return "";
    final DateTime t = DateTime.fromMillisecondsSinceEpoch(v);
    return "${t.month}月${t.day}日";
  }

  /// 点订阅卡 → 订阅管理页。返回后静默重拉（管理页里退订/撤销批次后卡面要对上）。
  Future<void> _openSubscriptions(BuildContext context) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => const MobileSubscriptionsPage(),
      ),
    );
    if (mounted) unawaited(_load(silent: true));
  }


  /// 槽位账单卡小轮播：合计 + 订阅（两页以内，槽位空间有限）。
  List<Widget> _billSlotPages(_MonthlyView m) {    final bool noData = m.count == 0;
    final List<Widget> pages = <Widget>[
      _BillMiniPanel(
        amount: noData ? null : m.totalAmount,
        tag: "本月合计",
        sub: noData ? "连接邮箱后账单自动入账" : "${m.count} 笔 · ${m.momLine}",
      ),
    ];
    final num chargedCount = _MonthlyView._n(m.subscriptions, "chargedCount");
    final num forecastCount =
        _MonthlyView._n(m.subscriptions, "forecastCount");
    if (!noData && chargedCount > 0) {
      String nextLine = "";
      if (m.forecast.isNotEmpty) {
        final Map<String, dynamic> f = m.forecast.first;
        nextLine =
            " · 下笔 ${f["merchant"]?.toString() ?? ""} ${_fmtTime(_MonthlyView._n(f, "expectedAt").toInt())}";
      }
      pages.add(_BillMiniPanel(
        amount: _MonthlyView._n(m.subscriptions, "chargedAmount"),
        tag: "订阅续费",
        sub: "已扣 $chargedCount 笔$nextLine",
      ));
    } else if (!noData && forecastCount > 0) {
      pages.add(_BillMiniPanel(
        amount: _MonthlyView._n(m.subscriptions, "forecastAmount"),
        tag: "下月预计",
        sub: "预计 $forecastCount 笔",
      ));
    }
    return pages;
  }

  /// 拖拽浮起的卡：微倾 + 微放大。
  /// 投影已按用户要求移除（2026-12-12），浮起感由倾斜 + 放大承担。
  Widget _dragFeedback({
    required Widget content,
    required double width,
    double? height,
  }) {
    return Material(
      type: MaterialType.transparency,
      child: Transform(
        alignment: Alignment.center,
        transform: Matrix4.identity()
          ..rotateZ(0.035)
          ..scaleByDouble(1.02, 1.02, 1.02, 1.0),
        child: SizedBox(
          width: width,
          height: height,
          child: content,
        ),
      ),
    );
  }

  /// 拖拽原位虚线占位。
  Widget _dragPlaceholder(BuildContext context, Widget content) {
    final MobilePalette p = MobileTheme.of(context);
    return CustomPaint(
      foregroundPainter: _DashRectPainter(
        color: p.textMuted.withValues(alpha: 0.4),
      ),
      child: Opacity(opacity: 0.18, child: content),
    );
  }

  static String _fmtAmount(num v) {
    final double d = v.toDouble();
    if (d == d.roundToDouble()) return d.toStringAsFixed(0);
    return d.toStringAsFixed(2);
  }

  /// 相对时间：今天 → "HH:mm"；昨天 → "昨天 HH:mm"；更早 → "M月d日 HH:mm"。
  static String _fmtTime(num ms) {
    if (ms <= 0) return "";
    final DateTime t = DateTime.fromMillisecondsSinceEpoch(ms.toInt());
    final DateTime now = DateTime.now();
    final bool sameDay =
        t.year == now.year && t.month == now.month && t.day == now.day;
    final String hm =
        "${t.hour.toString().padLeft(2, "0")}:${t.minute.toString().padLeft(2, "0")}";
    if (sameDay) return hm;
    final DateTime yesterday = now.subtract(const Duration(days: 1));
    final bool isYesterday = t.year == yesterday.year &&
        t.month == yesterday.month &&
        t.day == yesterday.day;
    if (isYesterday) return "昨天 $hm";
    return "${t.month}月${t.day}日 $hm";
  }

  /// 点邮件卡 → 全屏详情页看全部。
  /// 数据直接复用本页已拉取的 mail 列表，不再发第二次请求。
  /// 按 at 降序（新→旧）传入，卡面与详情首条一致都是最新一封。
  void _openMailDetail(BuildContext context, List<Map<String, dynamic>> items) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MobileMailDetailPage(
            items: MobileDynamicsPageState.sortMailByNewest(items),
          ),
        ),
      ),
    );
  }

  /// 点短信卡 → 同一套详情页（换标题），展示全部短信要事。
  void _openSmsDetail(BuildContext context, List<Map<String, dynamic>> items) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MobileMailDetailPage(
            items: MobileDynamicsPageState.sortMailByNewest(items),
            title: "短信要事",
          ),
        ),
      ),
    );
  }

  /// 点快递/物流卡 → 快递/物流全页（2026-12-13 按设计稿图 2 重做）。
  /// 此前复用邮件详情页（把物流线索当邮件列出来）；现在独立成页：
  /// 派送中地图卡 + 每个运单一张卡（状态角标、取件码、节点时间轴、已取件）+ 取件通知。
  /// 数据直接用本页已经拉到的 `/api/dynamics`（同一个身份裁决、同一次唤醒扫描），
  /// 页面内仍会自己刷新一次对账。
  void _openLogisticsDetail(
      BuildContext context, List<Map<String, dynamic>> items) {
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MobileLogisticsPage(
            initial: LogisticsData.fromDynamics(_data),
          ),
        ),
      ),
    );
  }

  /// 点账单卡 → 账单内容页（空/非空同路）：页内有月小结 + 明细（类目可改）。
  /// 接入不做 UI 入口（2026-12-02 用户拍板）：邮箱在能力页连接后，账单邮件
  /// 由服务端自动识别入账，无需按钮；CSV 导入暂时下线（服务端端点保留）。
  /// [bills] 是服务端 `bills.recent`，已按 `monthly` 的同一个自然月窗口取好
  /// （2026-11-30）：明细与标题「X月小结」必须同月，不能再混进 30 天滚动窗里的上月末条目。
  /// 返回后静默重拉：类目纠正后卡面轮播要对上。
  Future<void> _openBillsPage(BuildContext context) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileMonthlyDetailPage(
          monthly: _monthly,
          bills: _listOf("bills", "recent"),
          billTypes: _billTypes,
        ),
      ),
    );
    if (mounted) unawaited(_load(silent: true));
  }
}

/// 一个消息来源（邮件 / 短信…）已在数据面用 `_source` 标记，这里不再单列来源类。

/// 中部大类卡的展示数据（全宽大卡与顶部小卡形态共用）。
class _BigCardData {
  const _BigCardData({
    required this.icon,
    required this.label,
    required this.headline,
    required this.subline,
    required this.onTap,
  });

  final IconData icon;
  final String label;
  final String headline;
  final String subline;
  final VoidCallback onTap;
}

/// 顶部槽位自动补位候选（想法卡 / 推荐故事）。
class _SlotCandidate {
  const _SlotCandidate(this.id, this.priority, this.tier, this.at);

  final String id;
  final int priority;

  /// 预留的层级位（目前按 priority 比较）。
  final int tier;
  final int at;
}

/// 顶部槽里的想法卡小卡形态（2026-12-21）：灯泡徽标 + 相对时间 + 正文最多 3 行，
/// 不写「想法」文案、不放「让它去办」按钮（它只是建议，不是待办）；点开看全部。
class _IdeaCompactCard extends StatelessWidget {
  const _IdeaCompactCard({
    required this.p,
    required this.item,
    required this.more,
    this.onTap,
  });

  final MobilePalette p;
  final Map<String, dynamic> item;
  final int more;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final String title = item["title"]?.toString() ?? "";
    final int at = (item["createdAt"] as num?)?.toInt() ?? 0;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 9, 12, 9),
          decoration: BoxDecoration(
            color: p.surface,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: p.divider.withValues(alpha: 0.65)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Icon(Icons.lightbulb_outline,
                      size: 15, color: p.textPrimary),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      _ideaAgo(at),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: p.textMuted, fontSize: 11),
                    ),
                  ),
                  if (more > 0)
                    Padding(
                      padding: const EdgeInsets.only(right: 2),
                      child: Text(
                        "还有 $more 条",
                        style: TextStyle(color: p.textMuted, fontSize: 11),
                      ),
                    ),
                  Icon(Icons.chevron_right_rounded,
                      size: 18, color: p.textMuted),
                ],
              ),
              const SizedBox(height: 6),
              Expanded(
                child: Text(
                  title,
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    height: 1.3,
                    letterSpacing: -0.1,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _ideaAgo(int at) {
  if (at <= 0) return "";
  final int min = (DateTime.now().millisecondsSinceEpoch - at) ~/ 60000;
  if (min < 1) return "刚刚";
  if (min < 60) return "$min 分钟前";
  final int hours = min ~/ 60;
  if (hours < 24) return "$hours 小时前";
  return "${hours ~/ 24} 天前";
}

/// 顶部小卡的展示数据（由当前动态数据自动算出，顶部槽位可拖拽换位、落盘）。
class _TopStory {
  const _TopStory({
    required this.id,
    required this.eyebrow,
    required this.title,
    required this.subtitle,
    required this.priority,
    required this.at,
    required this.onTap,
  });

  final String id;
  final String eyebrow;
  final String title;
  final String subtitle;
  final int priority;
  final int at;
  final VoidCallback onTap;
}

/// 顶部小卡：时间锚 + 一件事 + 一句上下文，点击进对应详情。
class _TopStoryCard extends StatelessWidget {
  const _TopStoryCard({required this.p, required this.story});

  final MobilePalette p;
  final _TopStory story;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: story.onTap,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
          decoration: BoxDecoration(
            color: p.surface,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: p.divider.withValues(alpha: 0.65)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                story.eyebrow,
                style: TextStyle(color: p.textMuted, fontSize: 11),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              const SizedBox(height: 4),
              Text(
                story.title,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15.5,
                  fontWeight: FontWeight.w600,
                  height: 1.2,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              const SizedBox(height: 4),
              Expanded(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        story.subtitle,
                        style: TextStyle(
                          color: p.textSecondary,
                          fontSize: 11.5,
                          height: 1.3,
                        ),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    Icon(Icons.chevron_right_rounded,
                        size: 18, color: p.textMuted),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 只有一件动态时右侧的占位小卡。
class _TopStoryEmptySlot extends StatelessWidget {
  const _TopStoryEmptySlot({required this.p});

  final MobilePalette p;

  @override
  Widget build(BuildContext context) {
    return Container(
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: p.divider.withValues(alpha: 0.65)),
      ),
      child: Text(
        "暂无其他动态",
        style: TextStyle(color: p.textMuted, fontSize: 11.5),
      ),
    );
  }
}

/// 中部全宽大卡：类型标签 + 大字状态 + 一行变化说明 + 右箭头。
class _LargeDynamicCard extends StatelessWidget {
  const _LargeDynamicCard({
    required this.p,
    required this.icon,
    required this.label,
    required this.headline,
    required this.subline,
    required this.onTap,
  });

  final MobilePalette p;
  final IconData icon;
  final String label;
  final String headline;
  final String subline;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: onTap,
          child: Container(
            padding: const EdgeInsets.fromLTRB(16, 11, 10, 11),
            decoration: BoxDecoration(
              color: p.surface,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: p.divider.withValues(alpha: 0.65)),
            ),
            child: Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Icon(icon, size: 15, color: p.textSecondary),
                          const SizedBox(width: 6),
                          Text(
                            label,
                            style: TextStyle(
                              color: p.textSecondary,
                              fontSize: 12,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        headline,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 19,
                          fontWeight: FontWeight.w600,
                          letterSpacing: -0.2,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      const SizedBox(height: 4),
                      Text(
                        subline,
                        style: TextStyle(color: p.textMuted, fontSize: 12.5),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 6),
                Icon(Icons.chevron_right_rounded, size: 20, color: p.textMuted),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 统一「消息要事」页：邮件 + 短信（后续微信等来源继续并入）合并成一条按时间排序的消息流。
class MobileMessageDigestPage extends StatefulWidget {
  const MobileMessageDigestPage({
    super.key,
    required this.mail,
    required this.sms,
    this.initialFilter = "全部",
  });

  final List<Map<String, dynamic>> mail;
  final List<Map<String, dynamic>> sms;

  /// 从某一来源的卡片点进来时直接定位到该来源（邮件 / 短信），默认「全部」。
  final String initialFilter;

  @override
  State<MobileMessageDigestPage> createState() =>
      _MobileMessageDigestPageState();
}

class _MobileMessageDigestPageState extends State<MobileMessageDigestPage> {
  String _filter = "全部";

  @override
  void initState() {
    super.initState();
    _filter = widget.initialFilter;
  }

  List<Map<String, dynamic>> get _all {
    final List<Map<String, dynamic>> all = <Map<String, dynamic>>[
      for (final Map<String, dynamic> m in widget.mail)
        <String, dynamic>{...m, "_source": "邮件"},
      for (final Map<String, dynamic> m in widget.sms)
        <String, dynamic>{...m, "_source": "短信"},
    ];
    all.sort((a, b) =>
        ((b["at"] as num?) ?? 0).compareTo((a["at"] as num?) ?? 0));
    return all;
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final List<Map<String, dynamic>> all = _all;
    final List<Map<String, dynamic>> shown = _filter == "全部"
        ? all
        : all
            .where((m) => m["_source"] == _filter)
            .toList(growable: false);
    final List<String> filters = <String>[
      "全部",
      for (final String source in const <String>["邮件", "短信", "微信"])
        if (all.any((m) => m["_source"] == source)) source,
    ];
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassAppBar(title: "消息要事"),
      body: Column(
        children: <Widget>[
          SizedBox(
            height: 44,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
              children: <Widget>[
                for (final String f in filters)
                  Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: _DigestFilterChip(
                      p: p,
                      label: f,
                      count: f == "全部"
                          ? all.length
                          : all.where((m) => m["_source"] == f).length,
                      selected: _filter == f,
                      onTap: () => setState(() => _filter = f),
                    ),
                  ),
              ],
            ),
          ),
          Expanded(
            child: shown.isEmpty
                ? Center(
                    child: Text(
                      "暂无消息要事",
                      style: TextStyle(color: p.textMuted, fontSize: 13),
                    ),
                  )
                : ListView.builder(
                    padding: const EdgeInsets.fromLTRB(16, 6, 16, 24),
                    itemCount: shown.length,
                    itemBuilder: (BuildContext ctx, int i) =>
                        _DigestRow(p: p, item: shown[i]),
                  ),
          ),
        ],
      ),
    );
  }
}

class _DigestFilterChip extends StatelessWidget {
  const _DigestFilterChip({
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
          children: <Widget>[
            Text(
              label,
              style: TextStyle(
                color: selected ? p.background : p.textSecondary,
                fontSize: 13,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              ),
            ),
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

/// 消息要事一行：来源徽标 + 标题 + 摘要 + 时间；点开看完整正文。
class _DigestRow extends StatelessWidget {
  const _DigestRow({required this.p, required this.item});

  final MobilePalette p;
  final Map<String, dynamic> item;

  @override
  Widget build(BuildContext context) {
    final String source = item["_source"]?.toString() ?? "消息";
    final String title = item["title"]?.toString() ?? "消息";
    final String text = item["text"]?.toString() ?? "";
    final num at = (item["at"] as num?) ?? 0;
    return InkWell(
      onTap: () => unawaited(
        Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => MobileMailFullPage(
              item: item,
              title: source == "短信" ? "短信要事" : "邮件要事",
            ),
          ),
        ),
      ),
      borderRadius: BorderRadius.circular(12),
      child: Container(
        width: double.infinity,
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: p.divider.withValues(alpha: 0.6)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Container(
                  margin: const EdgeInsets.only(right: 6),
                  padding:
                      const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(
                    color: p.innerFieldBackground,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    source,
                    style: TextStyle(color: p.textSecondary, fontSize: 10.5),
                  ),
                ),
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  MobileDynamicsPageState._fmtTime(at),
                  style: TextStyle(color: p.textMuted, fontSize: 11),
                ),
              ],
            ),
            if (text.isNotEmpty) ...<Widget>[
              const SizedBox(height: 4),
              Text(
                text,
                style: TextStyle(
                  color: p.textSecondary,
                  fontSize: 12,
                  height: 1.4,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

// —— 磨砂玻璃 —— //

/// 玻璃卡的深浅两套参数（填充/描边），对照设计稿 V3：
/// 半透明底（深 .02 / 浅 .10）+ 描边，背景保持纯色不动。
/// 顶部高光渐变已按用户要求移除，卡片不再有发光感。
/// 投影已按用户要求移除（2026-12-12）：纯色背景上大面积黑色投影
/// 会在卡外形成一圈黑晕（「重影」），属于多余渲染。
class _GlassTone {
  const _GlassTone({
    required this.fill,
    required this.stroke,
  });

  final Color fill;
  final Color stroke;

  factory _GlassTone.of(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    if (dark) {
      return _GlassTone(
        fill: Colors.white.withValues(alpha: 0.02),
        stroke: Colors.white.withValues(alpha: 0.12),
      );
    }
    return _GlassTone(
      fill: Colors.white.withValues(alpha: 0.10),
      stroke: const Color(0xFF000000).withValues(alpha: 0.06),
    );
  }
}

/// 玻璃卡容器。描边 + 预混合不透明底色。
///
/// 性能定稿（2026-12-07）：此前是 ClipRRect + BackdropFilter(sigma 26)。
/// 但本页 Scaffold 底色是纯色（浅 #F7F7F8 / 深 #121214），实时模糊采样到的
/// 永远是同一块纯色——模糊结果 = fill 与底色的固定混合，视觉零收益，成本
/// 却是每卡一个 saveLayer + 大半径高斯：滚动/轮播动画期间每帧全量重算，
/// 是动态页掉帧的根因。改为 [Color.alphaBlend] 预混合成不透明底色，
/// 像素级同观感，GPU 成本趋近于零。别再加回 BackdropFilter。
class _GlassCard extends StatelessWidget {
  const _GlassCard({
    required this.child,
    this.radius = 14,
    this.padding = const EdgeInsets.all(12),
  });

  final Widget child;
  final double radius;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    final _GlassTone tone = _GlassTone.of(context);
    final Color base = MobileTheme.of(context).background;
    return Container(
      padding: padding,
      decoration: BoxDecoration(
        color: Color.alphaBlend(tone.fill, base),
        borderRadius: BorderRadius.circular(radius),
        border: Border.all(color: tone.stroke),
      ),
      child: child,
    );
  }
}

/// 玻璃 AppBar：磨砂底 + 描边下沿，标题居中。
class _GlassAppBar extends StatelessWidget implements PreferredSizeWidget {
  const _GlassAppBar({required this.title});

  final String title;

  @override
  Size get preferredSize => const Size.fromHeight(kToolbarHeight);

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final _GlassTone tone = _GlassTone.of(context);
    return AppBar(
      backgroundColor: Colors.transparent,
      foregroundColor: p.textPrimary,
      elevation: 0,
      scrolledUnderElevation: 0,
      surfaceTintColor: Colors.transparent,
      centerTitle: true,
      title: Text(title),
      // 同 _GlassCard：AppBar 底下是纯色背景，实时模糊无视觉收益，
      // 预混合同色替代（2026-12-07 性能定稿）。
      flexibleSpace: Container(
        decoration: BoxDecoration(
          color: Color.alphaBlend(tone.fill, p.background),
          border: Border(bottom: BorderSide(color: tone.stroke)),
        ),
      ),
    );
  }
}

/// 虚线圆角矩形描边（拖拽占位 / 空槽提示）。
class _DashRectPainter extends CustomPainter {
  const _DashRectPainter({required this.color});

  final Color color;

  static const double _radius = 14;
  static const double _strokeWidth = 1.4;
  static const double _dash = 5;
  static const double _gap = 4;

  @override
  void paint(Canvas canvas, Size size) {
    final Path path = Path()
      ..addRRect(RRect.fromRectAndRadius(
        Offset.zero & size,
        Radius.circular(_radius),
      ));
    final Paint paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _strokeWidth
      ..color = color;
    for (final PathMetric metric in path.computeMetrics()) {
      double dist = 0;
      while (dist < metric.length) {
        final double end =
            (dist + _dash).clamp(0.0, metric.length).toDouble();
        canvas.drawPath(metric.extractPath(dist, end), paint);
        dist += _dash + _gap;
      }
    }
  }

  @override
  bool shouldRepaint(_DashRectPainter oldDelegate) =>
      oldDelegate.color != color;
}

// —— 轮播 —— //

/// 空态卡面：标题 + 一行接入/授权提示（五类卡常驻后，空态不再让整卡消失）。
class _EmptyBlock extends StatelessWidget {
  const _EmptyBlock({required this.title, required this.hint});

  final String title;
  final String hint;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          title,
          style: TextStyle(
            color: p.textPrimary,
            fontSize: 13.5,
            fontWeight: FontWeight.w600,
            letterSpacing: -0.2,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        const SizedBox(height: 3),
        Expanded(
          child: Text(
            hint,
            style: TextStyle(color: p.textMuted, fontSize: 11, height: 1.3),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ],
    );
  }
}

/// 信息流聚合卡：玻璃壳 + 卡头（图标/标题/指示点）+ 自动翻页的页体。
/// 自动 4s 一翻；任何翻页（含手动）都重置节奏；拖拽期间由 [pause] 挂起。
class _AggregateCard extends StatefulWidget {
  const _AggregateCard({
    required this.icon,
    required this.cap,
    required this.pages,
    required this.pageHeight,
    this.pause,
    this.onTap,
  });

  final IconData icon;
  final String cap;
  final List<Widget> pages;
  final double pageHeight;
  final ValueListenable<bool>? pause;
  final VoidCallback? onTap;

  @override
  State<_AggregateCard> createState() => _AggregateCardState();
}

class _AggregateCardState extends State<_AggregateCard> {
  PageController? _ctrl;
  Timer? _timer;
  int _index = 0;

  /// 本卡是否可见（宿主 IndexedStack + TickerMode 门控）：不可见时停掉
  /// 自动翻页 Timer，避免隐藏 tab 每 4s 空转一次 PageView 动画抢 UI 线程。
  bool _visible = true;

  bool get _multi => widget.pages.length > 1;

  bool get _paused => widget.pause?.value ?? false;

  @override
  void initState() {
    super.initState();
    widget.pause?.addListener(_onPauseChanged);
    if (_multi) _ctrl = PageController();
    _arm();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _visible = TickerMode.valuesOf(context).enabled;
    _arm();
  }

  @override
  void didUpdateWidget(_AggregateCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.pause, widget.pause)) {
      oldWidget.pause?.removeListener(_onPauseChanged);
      widget.pause?.addListener(_onPauseChanged);
    }
    if (_multi) {
      _ctrl ??= PageController();
      _arm();
    } else {
      _timer?.cancel();
      _timer = null;
      _index = 0;
    }
  }

  @override
  void dispose() {
    widget.pause?.removeListener(_onPauseChanged);
    _timer?.cancel();
    _ctrl?.dispose();
    super.dispose();
  }

  void _arm() {
    _timer?.cancel();
    _timer = null;
    if (_multi && !_paused && _visible) {
      _timer = Timer.periodic(const Duration(seconds: 4), (_) => _flip());
    }
  }

  void _onPauseChanged() {
    if (!mounted) return;
    if (_paused) {
      _timer?.cancel();
      _timer = null;
    } else {
      _arm();
    }
  }

  void _flip() {
    final PageController? ctrl = _ctrl;
    if (!mounted || ctrl == null || !ctrl.hasClients) return;
    final int next = (_index + 1) % widget.pages.length;
    ctrl.animateToPage(
      next,
      duration: const Duration(milliseconds: 450),
      curve: Curves.easeOutCubic,
    );
  }

  @override
  Widget build(BuildContext context) {
    final Widget body = _multi
        ? PageView(
            controller: _ctrl,
            onPageChanged: (int i) {
              setState(() => _index = i);
              _arm();
            },
            children: <Widget>[
              for (final Widget page in widget.pages)
                Align(alignment: Alignment.topLeft, child: page),
            ],
          )
        : Align(alignment: Alignment.topLeft, child: widget.pages.first);
    final Widget card = _GlassCard(
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          _CardHead(
            icon: widget.icon,
            cap: widget.cap,
            dots: _multi ? widget.pages.length : 0,
            current: _index,
          ),
          const SizedBox(height: 8),
          SizedBox(height: widget.pageHeight, child: body),
        ],
      ),
    );
    if (widget.onTap == null) return card;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: widget.onTap,
        borderRadius: BorderRadius.circular(14),
        child: card,
      ),
    );
  }
}

/// 聚合卡卡头：类型图标 + 标题 + 翻页指示点 + 右箭头。
class _CardHead extends StatelessWidget {
  const _CardHead({
    required this.icon,
    required this.cap,
    required this.dots,
    required this.current,
  });

  final IconData icon;
  final String cap;
  final int dots;
  final int current;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Row(
      children: <Widget>[
        Container(
          width: 24,
          height: 24,
          decoration: BoxDecoration(
            color: p.innerFieldBackground,
            borderRadius: BorderRadius.circular(7),
          ),
          child: Icon(icon, size: 14, color: p.textPrimary),
        ),
        const SizedBox(width: 7),
        Expanded(
          child: Text(
            cap,
            style: TextStyle(
              color: p.textSecondary,
              fontSize: 12,
              fontWeight: FontWeight.w600,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        if (dots > 1) ...<Widget>[
          const SizedBox(width: 8),
          _Dots(count: dots, current: current),
          const SizedBox(width: 8),
        ],
        Icon(Icons.chevron_right, size: 16, color: p.textMuted),
      ],
    );
  }
}

class _Dots extends StatelessWidget {
  const _Dots({required this.count, required this.current});

  final int count;
  final int current;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        for (int i = 0; i < count; i++)
          AnimatedContainer(
            duration: const Duration(milliseconds: 250),
            width: i == current ? 12 : 4,
            height: 4,
            margin: EdgeInsets.only(right: i < count - 1 ? 4 : 0),
            decoration: BoxDecoration(
              color: i == current
                  ? p.textPrimary
                  : p.textPrimary.withValues(alpha: 0.25),
              borderRadius: BorderRadius.circular(2),
            ),
          ),
      ],
    );
  }
}

/// 槽位卡内的小轮播（无卡头指示点，自动翻页节奏与聚合卡一致）。
class _MiniCarousel extends StatefulWidget {
  const _MiniCarousel({required this.pages, this.pause});

  final List<Widget> pages;
  final ValueListenable<bool>? pause;

  @override
  State<_MiniCarousel> createState() => _MiniCarouselState();
}

class _MiniCarouselState extends State<_MiniCarousel> {
  PageController? _ctrl;
  Timer? _timer;

  /// 与 _AggregateCardState 同一套可见性门控（详见其注释）。
  bool _visible = true;

  bool get _multi => widget.pages.length > 1;

  bool get _paused => widget.pause?.value ?? false;

  @override
  void initState() {
    super.initState();
    widget.pause?.addListener(_onPauseChanged);
    if (_multi) _ctrl = PageController();
    _arm();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _visible = TickerMode.valuesOf(context).enabled;
    _arm();
  }

  @override
  void didUpdateWidget(_MiniCarousel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.pause, widget.pause)) {
      oldWidget.pause?.removeListener(_onPauseChanged);
      widget.pause?.addListener(_onPauseChanged);
    }
    if (_multi) {
      _ctrl ??= PageController();
      _arm();
    } else {
      _timer?.cancel();
      _timer = null;
    }
  }

  @override
  void dispose() {
    widget.pause?.removeListener(_onPauseChanged);
    _timer?.cancel();
    _ctrl?.dispose();
    super.dispose();
  }

  void _arm() {
    _timer?.cancel();
    _timer = null;
    if (_multi && !_paused && _visible) {
      _timer = Timer.periodic(const Duration(seconds: 4), (_) => _flip());
    }
  }

  void _onPauseChanged() {
    if (!mounted) return;
    if (_paused) {
      _timer?.cancel();
      _timer = null;
    } else {
      _arm();
    }
  }

  void _flip() {
    final PageController? ctrl = _ctrl;
    if (!mounted || ctrl == null || !ctrl.hasClients) return;
    final Object? page = ctrl.page;
    final int current = page is num ? page.round() : 0;
    ctrl.animateToPage(
      (current + 1) % widget.pages.length,
      duration: const Duration(milliseconds: 450),
      curve: Curves.easeOutCubic,
    );
  }

  @override
  Widget build(BuildContext context) {
    if (!_multi) {
      return Align(alignment: Alignment.topLeft, child: widget.pages.first);
    }
    return PageView(
      controller: _ctrl,
      onPageChanged: (_) => _arm(),
      children: <Widget>[
        for (final Widget page in widget.pages)
          Align(alignment: Alignment.topLeft, child: page),
      ],
    );
  }
}

// —— 卡面面板 —— //

/// 快递页：标题 + 承运/时间，待取件在右侧放反白取件码块。
class _ParcelPanel extends StatelessWidget {
  const _ParcelPanel({required this.item});

  final Map<String, dynamic> item;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String title = item["title"]?.toString() ?? "包裹动态";
    final String pickup = item["pickupCode"]?.toString() ?? "";
    final bool resolved = MobileDynamicsPageState.isResolved(item);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: <Widget>[
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                title,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              const SizedBox(height: 4),
              Text(
                <String>[
                  if ((item["carrier"]?.toString() ?? "").isNotEmpty)
                    item["carrier"].toString(),
                  if ((item["trackingNo"]?.toString() ?? "").isNotEmpty)
                    "单号 ${item["trackingNo"]}",
                  MobileDynamicsPageState._fmtTime(
                    ((item["occurredAt"] as num?) ?? 0).toInt(),
                  ),
                ].join(" · "),
                style: TextStyle(color: p.textMuted, fontSize: 12),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ),
        ),
        if (pickup.isNotEmpty && !resolved) ...<Widget>[
          const SizedBox(width: 10),
          _PickupBlock(code: pickup),
        ] else if (resolved) ...<Widget>[
          const SizedBox(width: 10),
          const _ResolvedChip(),
        ],
      ],
    );
  }
}

/// 反白取件码块：置顶进槽位后同样保留。
class _PickupBlock extends StatelessWidget {
  const _PickupBlock({required this.code});

  final String code;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: p.accent,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(
            "取件码",
            style: TextStyle(
              color: p.onAccent.withValues(alpha: 0.75),
              fontSize: 9,
              letterSpacing: 1,
            ),
          ),
          Text(
            code,
            style: TextStyle(
              color: p.onAccent,
              fontSize: 13,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

/// 已取件标记：灰描边小标签，取代取件码块——件拿走了，码就没有意义，
/// 只留一个状态说明，避免用户以为还要去驿站。
class _ResolvedChip extends StatelessWidget {
  const _ResolvedChip();

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: p.textMuted.withValues(alpha: 0.45)),
      ),
      child: Text(
        "已取件",
        style: TextStyle(color: p.textMuted, fontSize: 11),
      ),
    );
  }
}

/// 账单页：大数字 + 类目进度条（可选）+ 说明行。
class _BillPanel extends StatelessWidget {
  const _BillPanel({
    required this.big,
    required this.tag,
    required this.sub,
    this.barRatio,
  });

  final String big;
  final String tag;
  final String sub;
  final double? barRatio;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: <Widget>[
            Text(
              big,
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 24,
                fontWeight: FontWeight.w600,
                letterSpacing: -0.3,
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                tag,
                style: TextStyle(color: p.textSecondary, fontSize: 12),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
        if (barRatio != null) ...<Widget>[
          const SizedBox(height: 8),
          Container(
            height: 5,
            width: double.infinity,
            decoration: BoxDecoration(
              color: p.innerFieldBackground,
              borderRadius: BorderRadius.circular(3),
            ),
            alignment: Alignment.centerLeft,
            child: FractionallySizedBox(
              widthFactor: barRatio!.clamp(0.0, 1.0).toDouble(),
              child: Container(
                decoration: BoxDecoration(
                  color: p.textPrimary,
                  borderRadius: BorderRadius.circular(3),
                ),
              ),
            ),
          ),
        ],
        const SizedBox(height: 6),
        Text(
          sub,
          style: TextStyle(color: p.textMuted, fontSize: 12),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );
  }
}

/// 槽位账单卡的小页：小号大数字 + 说明行。
class _BillMiniPanel extends StatelessWidget {
  const _BillMiniPanel({
    required this.amount,
    required this.tag,
    required this.sub,
  });

  final num? amount;
  final String tag;
  final String sub;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Row(
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: <Widget>[
            Text(
              amount == null ? "—" : "¥${MobileDynamicsPageState._fmtAmount(amount!)}",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 20,
                fontWeight: FontWeight.w600,
                letterSpacing: -0.3,
              ),
            ),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                tag,
                style: TextStyle(color: p.textSecondary, fontSize: 11),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Text(
          sub,
          style: TextStyle(color: p.textMuted, fontSize: 10),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ],
    );
  }
}

/// 邮件卡卡面：按 markdown 有序列表样式平铺最近几封要事，
/// 每封一行「序号 + 标题 + 内容摘要 + 时间」（如 `1. 标题 摘要`）。
/// 同屏并列展示最近 3 封而不是轮播一封；完整内容点卡进详情页看。
///
/// 高度自适应（2026-12-07 溢出根修）：槽位卡给面板的高度随屏高/窗口变化
/// （测试窗 600 高时只剩 65px，3 行放不下 → RenderFlex 溢出 7px 崩树）。
/// 行高改为固定口径（正文 12.5 × 1.35 ≈ 17 + 行距 5），按可用高度只渲染
/// 放得下的行数——最新一封永远在第一行，永不溢出。收紧后最小槽位也稳定 3 条。
class _MailStackPanel extends StatelessWidget {
  const _MailStackPanel({required this.items});

  final List<Map<String, dynamic>> items;

  /// 单行固定口径：标题行 17px + 行距 5px。
  /// 收紧行距是为了在槽位卡最小可用高度下也稳定放满行数。
  static const double _rowExtent = 17 + 5;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double h = constraints.maxHeight;
        // 2026-12-13 溢出根修：只按行数截断不够——文本缩放（系统字体放大）或
        // CJK 行高让每行实际高过 17px 时，RenderFlex 仍会溢出。
        // 这里再按**文本缩放**收紧行数，并用 ClipRect 兜底：宁可少露一行，不崩树。
        final double scale = MediaQuery.textScalerOf(context).scale(1.0);
        final double rowExtent = _rowExtent * (1 + (scale - 1) * 0.35);
        final int maxRows = h.isFinite
            ? ((h + 5) ~/ rowExtent).clamp(0, items.length)
            : items.length;
        final List<Map<String, dynamic>> shown =
            items.take(maxRows).toList(growable: false);
        // 按**实际可用高度**硬裁：Row 的自然高度是 min 约束的，Column 溢出内容照样
        // 按上面算出的行数撑高（CJK 字体中文字形高过 17px 时多出几十像素）——
        // OverflowBox 把 Column 的高压回 h，ClipRect 截掉超出的部分，稳定放行。
        return ClipRect(
          child: OverflowBox(
            alignment: Alignment.topLeft,
            minHeight: 0,
            maxHeight: double.infinity,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
            for (int i = 0; i < shown.length; i++)
              Padding(
                // 行距只在行与行之间，末行不占——配合 _rowExtent 口径整除。
                padding: EdgeInsets.only(
                  bottom: i == shown.length - 1 ? 0 : 5,
                ),
                child: Row(
                  children: <Widget>[
                    // 来源标（「邮件」/「短信」；合并卡里每条都要看得出从哪来）。
                    // 没有 _source 的旧数据回退成 markdown 有序列表标记（1. / 2.）。
                    Builder(builder: (BuildContext context) {
                      final String source =
                          shown[i]["_source"]?.toString() ?? "";
                      return SizedBox(
                        width: 26,
                        child: Text(
                          source.isEmpty ? "${i + 1}." : source,
                          style: TextStyle(
                            color: p.textMuted,
                            fontSize: source.isEmpty ? 11.5 : 10.5,
                            height: 1.35,
                            fontWeight: FontWeight.w500,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.clip,
                        ),
                      );
                    }),
                    Expanded(
                      child: Text.rich(
                        TextSpan(
                          children: <InlineSpan>[
                            TextSpan(
                              text: shown[i]["title"]?.toString() ?? "邮件",
                              style: TextStyle(
                                color: p.textPrimary,
                                fontSize: 12.5,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                            if ((shown[i]["text"]?.toString() ?? "").isNotEmpty)
                              TextSpan(
                                text: "  ${shown[i]["text"]}",
                                style: TextStyle(
                                  color: p.textSecondary,
                                  fontSize: 11.5,
                                ),
                              ),
                          ],
                        ),
                        // height 固定行高口径（12.5 × 1.35 ≈ 17），配合自适应行数。
                        style: const TextStyle(height: 1.35),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      MobileDynamicsPageState._fmtTime(
                        ((shown[i]["at"] as num?) ?? 0).toInt(),
                      ),
                      style: TextStyle(
                        color: p.textMuted,
                        fontSize: 10.5,
                        height: 1.35,
                      ),
                    ),
                  ],
                ),
              ),
          ],
            ),
          ),
        );
      },
    );
  }
}

/// 短信摘要面板：标题 / 摘要 / 时间。
class _MailPanel extends StatelessWidget {
  const _MailPanel({required this.item});

  final Map<String, dynamic> item;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String title = item["title"]?.toString() ?? "邮件";
    final String text = item["text"]?.toString() ?? "";
    final num at = (item["at"] as num?) ?? 0;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(
          title,
          style: TextStyle(
            color: p.textPrimary,
            fontSize: 14,
            fontWeight: FontWeight.w600,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        if (text.isNotEmpty) ...<Widget>[
          const SizedBox(height: 3),
          Text(
            text,
            style: TextStyle(color: p.textSecondary, fontSize: 12),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
        const SizedBox(height: 4),
        Text(
          MobileDynamicsPageState._fmtTime(at),
          style: TextStyle(color: p.textMuted, fontSize: 11),
        ),
      ],
    );
  }
}

// —— 数据模型 —— //

enum _DynamicsKind { parcel, bill, mail, sms, subscription }

/// 一类一张聚合卡：id 即类名，items 为该类全部条目。
class _DynamicsCard {
  const _DynamicsCard({
    required this.id,
    required this.kind,
    required this.items,
    required this.timestamp,
    required this.priority,
  });

  final String id;
  final _DynamicsKind kind;
  final List<Map<String, dynamic>> items;
  final int timestamp;
  final int priority;
}

class _TopDragData {
  const _TopDragData(this.id, this.slot);

  /// slot = -1 表示卡片来自信息流。
  final String id;
  final int slot;
}

class _DynamicsLayout {
  const _DynamicsLayout({
    this.order = const <String>[],
    this.pins = const <String?>[null, null],
    this.excluded = const <String>[],
    this.pinsTouched = false,
  });

  final List<String> order;
  final List<String?> pins;
  final List<String> excluded;

  /// true = 用户动过置顶；false 时客户端套默认置顶（账单卡放出时钉左槽）。
  final bool pinsTouched;
}

/// 动态页布局存储（2026-12-07 迁入统一设置入口）。
///
/// 落盘走 [UserSettingsStore]（key=`dynamics_layout`）：本地原子落盘 +
/// 按 key 增量同步服务端——Android 卸载重装清空私有存储后，登录同账号
/// 会从云侧拉回布局，不再归零。旧版独立文件
/// `mobile_dynamics_layout_<actor>.json` 在首次读取时迁移进统一入口。
class _DynamicsLayoutStore {
  static const String _settingsKey = "dynamics_layout";

  /// 旧版独立文件（统一入口上线前的落盘位置），迁移用。
  static const String _legacyFileName = "mobile_dynamics_layout";

  static Future<_DynamicsLayout> load(String actorId) async {
    final Map<String, dynamic>? stored =
        await UserSettingsStore.instance.read(_settingsKey, actorId: actorId);
    if (stored != null && stored.isNotEmpty) return _fromJson(stored);
    // 统一入口里还没有：尝试从旧文件迁移（升级安装场景；重装后旧文件
    // 也被清空，走云侧 pull 恢复，与这里的迁移不冲突）。
    final _DynamicsLayout legacy = await _loadLegacyFile(actorId);
    final bool hasLegacy = legacy.order.isNotEmpty ||
        legacy.excluded.isNotEmpty ||
        legacy.pinsTouched;
    if (hasLegacy) await save(actorId, legacy);
    return legacy;
  }

  static Future<void> save(String actorId, _DynamicsLayout layout) async {
    await UserSettingsStore.instance.write(
      _settingsKey,
      <String, dynamic>{
        "order": layout.order,
        "pins": layout.pins,
        "excluded": layout.excluded,
        "pinsTouched": layout.pinsTouched,
      },
      actorId: actorId,
    );
  }

  static _DynamicsLayout _fromJson(Map<String, dynamic> json) {
    final List<dynamic> rawPins =
        json["pins"] as List<dynamic>? ?? const <dynamic>[];
    // 老版本布局没有 pinsTouched 字段：存过非 null pin 就视为动过（迁移）
    final bool pinsTouched =
        json["pinsTouched"] == true || rawPins.any((dynamic e) => e is String);
    return _DynamicsLayout(
      order: (json["order"] as List<dynamic>? ?? const <dynamic>[])
          .whereType<String>()
          .toList(),
      pins: <String?>[
        for (int i = 0; i < 2; i++)
          i < rawPins.length && rawPins[i] is String
              ? rawPins[i] as String
              : null,
      ],
      excluded: (json["excluded"] as List<dynamic>? ?? const <dynamic>[])
          .whereType<String>()
          .toList(),
      pinsTouched: pinsTouched,
    );
  }

  static Future<_DynamicsLayout> _loadLegacyFile(String actorId) async {
    try {
      // 与旧实现同构：超时兜住整条链（path_provider 在 widget 测试 FakeAsync
      // 下永不回包）。不能用「超时返回兜底 File 再 exists()」的写法——exists()
      // 本身也会挂死，load 整体卡住后默认置顶永远设置不上（2026-12-07 教训）。
      final File file =
          await _legacyFile(actorId).timeout(const Duration(seconds: 1));
      if (!await file.exists()) return const _DynamicsLayout();
      final Map<String, dynamic> json =
          jsonDecode(await file.readAsString()) as Map<String, dynamic>;
      return _fromJson(json);
    } catch (_) {
      return const _DynamicsLayout();
    }
  }

  static Future<File> _legacyFile(String actorId) async {
    final Directory directory = await getApplicationSupportDirectory();
    final String safeActor = actorId.replaceAll(
      RegExp(r"[^A-Za-z0-9_.-]"),
      "_",
    );
    return File(
      "${directory.path}${Platform.pathSeparator}nextbot"
      "${Platform.pathSeparator}${_legacyFileName}_$safeActor.json",
    );
  }
}

// —— 槽位卡 —— //

/// 顶部槽位卡：玻璃壳 + 类型头 + 按类定制的主体。
/// 快递 = 标题/来源 + 反白取件码；账单 = 合计/订阅小轮播；
/// 邮件 = 最近几封标题 + 摘要平铺。
class _TopCard extends StatelessWidget {
  const _TopCard({
    required this.card,
    this.billPages,
    this.pause,
  });

  final _DynamicsCard card;
  final List<Widget>? billPages;
  final ValueListenable<bool>? pause;

  static const Map<_DynamicsKind, String> _labels = <_DynamicsKind, String>{
    _DynamicsKind.parcel: "快递/物流",
    _DynamicsKind.bill: "账单",
    _DynamicsKind.mail: "邮件",
    _DynamicsKind.sms: "短信",
    _DynamicsKind.subscription: "订阅",
  };

  static const Map<_DynamicsKind, IconData> _icons = <_DynamicsKind, IconData>{
    _DynamicsKind.parcel: Icons.local_shipping_outlined,
    _DynamicsKind.bill: Icons.receipt_outlined,
    _DynamicsKind.mail: Icons.mail_outline,
    _DynamicsKind.sms: Icons.sms_outlined,
    _DynamicsKind.subscription: Icons.autorenew_outlined,
  };

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Widget head = Row(
      children: <Widget>[
        Container(
          width: 24,
          height: 24,
          decoration: BoxDecoration(
            color: p.innerFieldBackground,
            borderRadius: BorderRadius.circular(7),
          ),
          child: Icon(_icons[card.kind], size: 14, color: p.textPrimary),
        ),
        const SizedBox(width: 7),
        Expanded(
          child: Text(
            _labels[card.kind]!,
            style: TextStyle(
              color: p.textSecondary,
              fontSize: 11,
              fontWeight: FontWeight.w500,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
      ],
    );

    Widget body;
    switch (card.kind) {
      case _DynamicsKind.parcel:
        if (card.items.isEmpty) {
          body = const _EmptyBlock(
            title: "暂无快递动态",
            hint: "手机通知同步后自动出现",
          );
          break;
        }
        final Map<String, dynamic> item = card.items.first;
        final String pickup = item["pickupCode"]?.toString() ?? "";
        final bool resolved = MobileDynamicsPageState.isResolved(item);
        final int awaiting = card.items
            .where((Map<String, dynamic> e) =>
                (e["pickupCode"]?.toString() ?? "").isNotEmpty &&
                !MobileDynamicsPageState.isResolved(e))
            .length;
        body = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              item["title"]?.toString() ?? "包裹动态",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 16,
                fontWeight: FontWeight.w600,
                letterSpacing: -0.2,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const Spacer(),
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: <Widget>[
                Expanded(
                  child: Text(
                    <String>[
                      if ((item["carrier"]?.toString() ?? "").isNotEmpty)
                        item["carrier"].toString(),
                      MobileDynamicsPageState._fmtTime(
                        ((item["occurredAt"] as num?) ?? 0).toInt(),
                      ),
                      if (awaiting > 1) "待取 $awaiting 件",
                    ].where((String s) => s.isNotEmpty).join(" · "),
                    style: TextStyle(color: p.textMuted, fontSize: 11),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                if (pickup.isNotEmpty && !resolved) ...<Widget>[
                  const SizedBox(width: 10),
                  _PickupBlock(code: pickup),
                ] else if (resolved) ...<Widget>[
                  const SizedBox(width: 10),
                  const _ResolvedChip(),
                ],
              ],
            ),
          ],
        );
        break;
      case _DynamicsKind.bill:
        final List<Widget>? pages = billPages;
        if (pages != null && pages.isNotEmpty) {
          body = _MiniCarousel(pages: pages, pause: pause);
          break;
        }
        if (card.items.isEmpty) {
          // 空账单卡：接入引导卡面，点卡进账单内容页（操作在页内做）。
          body = Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                "暂无账单",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 16,
                  fontWeight: FontWeight.w600,
                  letterSpacing: -0.2,
                ),
              ),
              const Spacer(),
              Text(
                "连接邮箱后账单自动入账",
                style: TextStyle(color: p.textMuted, fontSize: 11),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          );
          break;
        }
        final Map<String, dynamic> item = card.items.first;
        final num? amount = item["amount"] as num?;
        body = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              amount != null
                  ? "¥${MobileDynamicsPageState._fmtAmount(amount)}"
                  : (item["title"]?.toString() ?? "账单"),
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 16,
                fontWeight: FontWeight.w600,
                letterSpacing: -0.2,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 6),
            Text(
              <String>[
                item["title"]?.toString() ?? "",
                MobileDynamicsPageState._fmtTime(
                  ((item["occurredAt"] as num?) ?? 0).toInt(),
                ),
              ].where((String s) => s.isNotEmpty).join(" · "),
              style: TextStyle(color: p.textMuted, fontSize: 11),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        );
        break;
      case _DynamicsKind.mail:
        // 槽位与信息流同构：平铺最近几封的标题 + 一行内容摘要。
        if (card.items.isEmpty) {
          body = const _EmptyBlock(
            title: "暂无邮件要事",
            hint: "连接邮箱后新邮件自动识别",
          );
          break;
        }
        body = _MailStackPanel(items: card.items.take(3).toList());
        break;
      case _DynamicsKind.sms:
        // 短信槽位：号码/发件人 + 最新一条正文 + 时间。
        if (card.items.isEmpty) {
          body = const _EmptyBlock(
            title: "暂无短信要事",
            hint: "授权短信权限后自动同步",
          );
          break;
        }
        final Map<String, dynamic> item = card.items.first;
        body = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              item["title"]?.toString() ?? "短信",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 4),
            Expanded(
              child: Text(
                item["text"]?.toString() ?? "",
                style: TextStyle(
                  color: p.textSecondary,
                  fontSize: 12,
                  height: 1.3,
                ),
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            Text(
              MobileDynamicsPageState._fmtTime(
                ((item["at"] as num?) ?? 0).toInt(),
              ),
              style: TextStyle(color: p.textMuted, fontSize: 11),
            ),
          ],
        );
        break;
      case _DynamicsKind.subscription:
        // 槽位小轮播：月总额 + 下笔扣款（与信息流订阅卡同构，空间收紧）。
        if (card.items.isEmpty) {
          body = const _EmptyBlock(
            title: "暂无订阅",
            hint: "点开绑定手机，自动读取会员",
          );
          break;
        }
        final List<Map<String, dynamic>> items = card.items;
        final num monthly =
            MobileDynamicsPageState._subMonthlyTotal(items);
        final Widget monthlyPage = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              "¥${MobileDynamicsPageState._fmtAmount(monthly)}",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 20,
                fontWeight: FontWeight.w600,
                letterSpacing: -0.3,
              ),
            ),
            const Spacer(),
            Text(
              "${items.length} 项 · 月总额",
              style: TextStyle(color: p.textMuted, fontSize: 11),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        );
        Map<String, dynamic>? next;
        for (final Map<String, dynamic> e in items) {
          if (((e["nextRenewalAt"] as num?) ?? 0) > 0) {
            next = e;
            break;
          }
        }
        final Widget? nextPage = next == null
            ? null
            : Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    "¥${MobileDynamicsPageState._fmtAmount((next["amount"] as num?) ?? 0)}",
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 20,
                      fontWeight: FontWeight.w600,
                      letterSpacing: -0.3,
                    ),
                  ),
                  const Spacer(),
                  Text(
                    <String>[
                      next["merchant"]?.toString() ?? "",
                      MobileDynamicsPageState._fmtDate(
                        ((next["nextRenewalAt"] as num?) ?? 0).toInt(),
                      ),
                    ].where((String s) => s.isNotEmpty).join(" · "),
                    style: TextStyle(color: p.textMuted, fontSize: 11),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              );
        body = nextPage == null
            ? monthlyPage
            : _MiniCarousel(pages: <Widget>[monthlyPage, nextPage], pause: pause);
        break;
    }

    return _GlassCard(
      radius: 14,
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          head,
          const SizedBox(height: 8),
          Expanded(child: body),
        ],
      ),
    );
  }
}

// —— 邮件详情页 —— //

/// 邮件要事详情页：全屏列表展示全部高价值邮件（最新在前）。
/// 列表项是收紧的摘要卡（标题 + 一行摘要 + 时间，2026-12-04 用户要求
/// 「这一层卡片高度不能太高」），点卡片才进完整正文页。
class MobileMailDetailPage extends StatelessWidget {
  const MobileMailDetailPage({
    super.key,
    required this.items,
    this.title = "邮件要事",
  });

  final List<Map<String, dynamic>> items;

  /// 详情页标题：邮件卡用「邮件要事」，短信卡复用同页时传「短信要事」。
  final String title;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassAppBar(title: title),
      body: items.isEmpty
          ? Center(
              child: Text(
                "暂无内容",
                style: TextStyle(color: p.textMuted, fontSize: 13),
              ),
            )
          : ListView.builder(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
              itemCount: items.length,
              itemBuilder: (BuildContext context, int index) =>
                  _MailDetailRow(p: p, item: items[index], detailTitle: title),
            ),
    );
  }
}

/// 详情页单封邮件摘要卡：标题 + 一行摘要 + 时间，高度收紧不铺全文。
/// 点卡片 → [MobileMailFullPage] 看完整正文。
class _MailDetailRow extends StatelessWidget {
  const _MailDetailRow({
    required this.p,
    required this.item,
    required this.detailTitle,
  });

  final MobilePalette p;
  final Map<String, dynamic> item;

  /// 完整正文页沿用本页标题（邮件要事 / 短信要事）。
  final String detailTitle;

  @override
  Widget build(BuildContext context) {
    final String title = item["title"]?.toString() ?? "邮件";
    final String text = item["text"]?.toString() ?? "";
    final num at = (item["at"] as num?) ?? 0;
    return InkWell(
      onTap: () => unawaited(
        Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => MobileMailFullPage(
              item: item,
              title: detailTitle,
            ),
          ),
        ),
      ),
      borderRadius: BorderRadius.circular(12),
      child: Container(
        width: double.infinity,
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: p.divider.withValues(alpha: 0.6)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  MobileDynamicsPageState._fmtTime(at),
                  style: TextStyle(color: p.textMuted, fontSize: 11),
                ),
              ],
            ),
            if (text.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(
                text,
                style: TextStyle(
                  color: p.textSecondary,
                  fontSize: 12,
                  height: 1.4,
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// 单封邮件完整详情页：标题 + 完整正文 + 时间（从摘要卡点进来才看全文）。
class MobileMailFullPage extends StatelessWidget {
  const MobileMailFullPage({
    super.key,
    required this.item,
    this.title = "邮件要事",
  });

  final Map<String, dynamic> item;
  final String title;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String subject = item["title"]?.toString() ?? "邮件";
    final String text = item["text"]?.toString() ?? "";
    final num at = (item["at"] as num?) ?? 0;
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassAppBar(title: title),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
        children: <Widget>[
          Text(
            subject,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 18,
              fontWeight: FontWeight.w600,
              letterSpacing: -0.2,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            MobileDynamicsPageState._fmtTime(at),
            style: TextStyle(color: p.textMuted, fontSize: 12),
          ),
          if (text.isNotEmpty) ...<Widget>[
            const SizedBox(height: 16),
            Text(
              text,
              style: TextStyle(
                color: p.textSecondary,
                fontSize: 14,
                height: 1.6,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

// —— 月报 —— //

/// 卡片角标：区分「本月进行中」与「上月完整版」。
class _PhaseChip extends StatelessWidget {
  const _PhaseChip({required this.p, required this.label});

  final MobilePalette p;
  final String label;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: p.innerFieldBackground,
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        label,
        style: TextStyle(color: p.textMuted, fontSize: 10),
      ),
    );
  }
}

/// `/api/dynamics` 的 `monthly` 字段的类型化读法。
///
/// 原始 Map 只在这里解析一次：卡面与明细页共用同一份口径，UI 里不到处 cast。
/// 缺字段一律按零值渲染——服务端每个区块都可选，客户端不能因为少一段就崩。
class _MonthlyView {
  _MonthlyView(this.raw);

  final Map<String, dynamic> raw;

  Map<String, dynamic> _sub(String key) {
    final Object? v = raw[key];
    return v is Map<String, dynamic> ? v : const <String, dynamic>{};
  }

  List<Map<String, dynamic>> _list(String key) {
    final List<dynamic>? v = raw[key] as List<dynamic>?;
    return v?.whereType<Map<String, dynamic>>().toList(growable: false) ??
        const <Map<String, dynamic>>[];
  }

  static num _n(Map<String, dynamic> m, String key) => (m[key] as num?) ?? 0;

  Map<String, dynamic> get totals => _sub("totals");
  Map<String, dynamic> get previous => _sub("previous");
  Map<String, dynamic> get mom => _sub("mom");
  Map<String, dynamic> get subscriptions => _sub("subscriptions");
  Map<String, dynamic>? get largest {
    final Map<String, dynamic> v = _sub("largest");
    return v.isEmpty ? null : v;
  }

  List<Map<String, dynamic>> get topCategories => _list("topCategories");

  /// 本月已扣 / 下月预计扣款（都在 subscriptions 段里）
  List<Map<String, dynamic>> get charged {
    final Object? v = subscriptions["charged"];
    return v is List<dynamic>
        ? v.whereType<Map<String, dynamic>>().toList(growable: false)
        : const <Map<String, dynamic>>[];
  }

  List<Map<String, dynamic>> get forecast {
    final Object? v = subscriptions["forecast"];
    return v is List<dynamic>
        ? v.whereType<Map<String, dynamic>>().toList(growable: false)
        : const <Map<String, dynamic>>[];
  }

  String get monthLabel => raw["monthLabel"]?.toString() ?? "本月";
  bool get complete => raw["complete"] == true;
  String get coverageHint => raw["coverageHint"]?.toString() ?? "";

  num get totalAmount => _n(totals, "totalAmount");
  num get count => _n(totals, "count");
  num get amountCount => _n(totals, "amountCount");
  num get missingAmount => _n(totals, "missingAmount");

  /// 标题：「11月小结」
  String get title => "$monthLabel小结";
  String get phaseLabel => complete ? "上月完整版" : "本月进行中";

  /// 环比一句话。上月为 0 时服务端不给 ratio，此时只说绝对差额。
  String get momLine {
    final String delta =
        "¥${MobileDynamicsPageState._fmtAmount(_n(mom, "deltaAmount"))}";
    switch (mom["direction"]?.toString()) {
      case "up":
        return "比${_shortMonth()}多花 $delta${_momPct()}";
      case "down":
        return "比${_shortMonth()}少花 $delta${_momPct()}";
      default:
        return "与${_shortMonth()}持平";
    }
  }

  String _shortMonth() {
    // previous.month = "2026-10" → "10月"
    final List<String> parts =
        previous["month"]?.toString().split("-") ?? const [];
    if (parts.length == 2) {
      final int? n = int.tryParse(parts[1]);
      if (n != null) return "$n月";
    }
    return "上月";
  }

  String _momPct() {
    final Object? r = mom["ratio"];
    if (r is! num) return "";
    final int pct = (r.abs() * 100).round();
    return "（$pct%）";
  }

  /// 订阅/续费一句话：本月已扣 + 下月预计扣款
  String get subscriptionLine {
    final num charged = _n(subscriptions, "chargedCount");
    final num forecast = _n(subscriptions, "forecastCount");
    if (charged == 0 && forecast == 0) return "";
    final String a = charged == 0
        ? "本月订阅未扣款"
        : "本月已扣 $charged 笔 ¥${MobileDynamicsPageState._fmtAmount(_n(subscriptions, "chargedAmount"))}";
    final String b = forecast == 0
        ? "下月无预计扣款"
        : "下月预计 $forecast 笔 ¥${MobileDynamicsPageState._fmtAmount(_n(subscriptions, "forecastAmount"))}";
    return "$a · $b";
  }
}

/// 账单内容页：月小结块 + 类目筛选 + 全部明细，类目在这里改。
///
/// 改类目 → POST /api/dynamics/bills/category → 服务端回写台账并打纠正标记，
/// 下一次识别把这条当训练样本用（分类器反馈闭环）。改完只更新本地这一行，
/// 不回灌整页重拉：合计要变的是下一次打开动态页，用户当场看的是这条改对了。
///
/// 空态（2026-12-02）：动态页账单卡空/非空都点进本页；不做任何接入按钮——
/// 邮箱在能力页连接后账单邮件自动识别入账（服务端全自动），CSV 导入暂时
/// 下线（服务端端点保留，客户端无入口）。
class MobileMonthlyDetailPage extends StatefulWidget {
  const MobileMonthlyDetailPage({
    super.key,
    required this.monthly,
    required this.bills,
    required this.billTypes,
  });

  /// 月结数据；null = 服务端台账未启用（空态只给提示文案）。
  final Map<String, dynamic>? monthly;
  final List<Map<String, dynamic>> bills;
  final List<String> billTypes;

  @override
  State<MobileMonthlyDetailPage> createState() =>
      _MobileMonthlyDetailPageState();
}

class _MobileMonthlyDetailPageState extends State<MobileMonthlyDetailPage> {
  late List<Map<String, dynamic>> _bills = List<Map<String, dynamic>>.of(
    widget.bills,
  );
  bool _saving = false;
  String _filter = "全部";

  Future<void> _correctCategory(
    Map<String, dynamic> item,
    String current,
  ) async {
    final String? id = item["id"]?.toString();
    if (id == null) return;
    final List<String> options = <String>[
      ...widget.billTypes.where((String t) => t != current),
      if (current.isNotEmpty) current,
    ];
    final String? picked = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: MobileTheme.of(context).surface,
      builder: (BuildContext ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 6),
              child: Text(
                "这条账单归到哪一类？",
                style: TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                  color: MobileTheme.of(ctx).textPrimary,
                ),
              ),
            ),
            Flexible(
              child: ListView(
                shrinkWrap: true,
                children: [
                  for (final String t in options)
                    ListTile(
                      dense: true,
                      title: Text(t),
                      onTap: () => Navigator.of(ctx).pop(t),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
    if (picked == null || picked == current) return;
    setState(() => _saving = true);
    String? err;
    try {
      final Uri uri = Uri.parse(
        "${ApiConfig.httpBase}/api/dynamics/bills/category",
      );
      final http.Response res = await NbHttp.post(
        uri,
        headers: const <String, String>{"Content-Type": "application/json"},
        body: jsonEncode(<String, dynamic>{
          "userId": ApiConfig.effectiveActorId,
          "id": id,
          "billType": picked,
        }),
      ).timeout(const Duration(seconds: 15));
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (res.statusCode != 200 || body["ok"] != true) {
        err = body["error"]?.toString() ?? "HTTP ${res.statusCode}";
      } else {
        _bills = _bills
            .map(
              (Map<String, dynamic> e) => e["id"]?.toString() == id
                  ? <String, dynamic>{...e, "billType": picked}
                  : e,
            )
            .toList(growable: false);
      }
    } catch (e) {
      err = "$e";
    }
    if (!mounted) return;
    setState(() => _saving = false);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        duration: const Duration(seconds: 2),
        content: Text(err == null ? "已改成「$picked」，我会记住这个分类" : "改类目失败：$err"),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Map<String, dynamic>? monthly = widget.monthly;
    // 空 = 无月结数据且无明细：只给提示文案（邮箱连接后自动入账），无操作按钮。
    final bool noData = monthly == null && _bills.isEmpty;
    if (noData) {
      return Scaffold(
        backgroundColor: p.background,
        appBar: _GlassAppBar(title: "账单"),
        body: _BillEmptyHint(p: p),
      );
    }
    final _MonthlyView m = _MonthlyView(monthly!);
    final List<String> options = <String>["全部"];
    for (final Map<String, dynamic> b in _bills) {
      final String t = b["billType"]?.toString() ?? "";
      if (t.isNotEmpty && !options.contains(t)) options.add(t);
    }
    final List<Map<String, dynamic>> filtered =
        (_filter == "全部" || !options.contains(_filter))
            ? _bills
            : _bills
                .where((Map<String, dynamic> b) =>
                    (b["billType"]?.toString() ?? "") == _filter)
                .toList(growable: false);
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassAppBar(title: "账单"),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: <Widget>[
          _MonthlySummaryBlock(m: m),
          if (options.length > 1) ...<Widget>[
            const SizedBox(height: 12),
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: Row(
                children: <Widget>[
                  for (final String t in options)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: GestureDetector(
                        onTap: () => setState(() => _filter = t),
                        child: _FilterChip(p: p, label: t, selected: _filter == t),
                      ),
                    ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 16),
          Text(
            "账单明细（点一条改类目）",
            style: TextStyle(
              color: p.textSecondary,
              fontSize: 13,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 8),
          if (filtered.isEmpty)
            Text(
              "本月暂无明细",
              style: TextStyle(color: p.textMuted, fontSize: 13),
            )
          else
            for (final Map<String, dynamic> item in filtered)
              _MonthlyBillRow(
                p: p,
                item: item,
                busy: _saving,
                onCorrect: () => _correctCategory(
                  item,
                  item["billType"]?.toString() ?? "",
                ),
              ),
        ],
      ),
    );
  }
}

/// 账单空态：只有说明文案，无操作按钮（2026-12-02 用户拍板）。
/// 接入链路是全自动的——邮箱在能力页连接后，服务端扫描账单邮件自动入账；
/// CSV 导入暂时下线，服务端端点保留，客户端不做入口。
class _BillEmptyHint extends StatelessWidget {
  const _BillEmptyHint({required this.p});

  final MobilePalette p;

  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(24, 48, 24, 24),
      children: <Widget>[
        Icon(Icons.receipt_outlined, size: 44, color: p.textMuted),
        const SizedBox(height: 16),
        Center(
          child: Text(
            "还没有账单",
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 18,
              fontWeight: FontWeight.w600,
              letterSpacing: -0.2,
            ),
          ),
        ),
        const SizedBox(height: 8),
        Center(
          child: Text(
            "在能力页连接邮箱后，账单邮件会自动识别入账，\n不用手动导入",
            style: TextStyle(color: p.textMuted, fontSize: 13, height: 1.5),
            textAlign: TextAlign.center,
          ),
        ),
      ],
    );
  }
}

/// 月报小结块：合计 / 订阅 / 最大单笔 / Top3 类目，一眼看完这个月。
class _MonthlySummaryBlock extends StatelessWidget {
  const _MonthlySummaryBlock({required this.m});

  final _MonthlyView m;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Map<String, dynamic>? largest = m.largest;
    final bool noData = m.count == 0;
    final num chargedCount = _MonthlyView._n(m.subscriptions, "chargedCount");
    final num forecastCount =
        _MonthlyView._n(m.subscriptions, "forecastCount");

    String subValue;
    String subHint;
    if (chargedCount > 0) {
      subValue =
          "¥${MobileDynamicsPageState._fmtAmount(_MonthlyView._n(m.subscriptions, "chargedAmount"))}";
      final String nextLine = m.forecast.isNotEmpty
          ? " · 下笔 ${m.forecast.first["merchant"]?.toString() ?? ""} ${MobileDynamicsPageState._fmtTime(_MonthlyView._n(m.forecast.first, "expectedAt").toInt())}"
          : "";
      subHint = "已扣 $chargedCount 笔$nextLine";
    } else if (forecastCount > 0) {
      subValue =
          "¥${MobileDynamicsPageState._fmtAmount(_MonthlyView._n(m.subscriptions, "forecastAmount"))}";
      subHint = "下月预计 $forecastCount 笔";
    } else {
      subValue = "—";
      subHint = "暂无订阅扣款";
    }
    final String largestValue = largest == null
        ? "—"
        : "¥${MobileDynamicsPageState._fmtAmount(_MonthlyView._n(largest, "amount"))}";
    final String largestHint = largest == null
        ? "暂无带金额账单"
        : "${largest["title"]?.toString() ?? ""} · ${MobileDynamicsPageState._fmtTime(_MonthlyView._n(largest, "occurredAt").toInt())}";

    return _GlassCard(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Text(
                m.title,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(width: 6),
              _PhaseChip(p: p, label: m.phaseLabel),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: <Widget>[
              Text(
                noData
                    ? "—"
                    : "¥${MobileDynamicsPageState._fmtAmount(m.totalAmount)}",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 24,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  noData
                      ? "这个月还没有识别到账单"
                      : "${m.count} 笔 · ${m.momLine}",
                  style: TextStyle(color: p.textSecondary, fontSize: 12),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              Expanded(
                child: _MsItem(
                  p: p,
                  label: "订阅续费",
                  value: subValue,
                  hint: subHint,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _MsItem(
                  p: p,
                  label: "最大单笔",
                  value: largestValue,
                  hint: largestHint,
                ),
              ),
            ],
          ),
          if (m.topCategories.isNotEmpty) ...<Widget>[
            const SizedBox(height: 6),
            for (final Map<String, dynamic> c
                in m.topCategories.take(3))
              _MsCatRow(c: c),
          ],
          if (m.missingAmount > 0 && m.coverageHint.isNotEmpty) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              m.coverageHint,
              style: const TextStyle(color: Color(0xFFB45309), fontSize: 11),
            ),
          ],
        ],
      ),
    );
  }
}

/// 小结块里的两格指标（订阅续费 / 最大单笔）。
class _MsItem extends StatelessWidget {
  const _MsItem({
    required this.p,
    required this.label,
    required this.value,
    required this.hint,
  });

  final MobilePalette p;
  final String label;
  final String value;
  final String hint;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
      decoration: BoxDecoration(
        color: p.innerFieldBackground,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(label, style: TextStyle(color: p.textMuted, fontSize: 10)),
          const SizedBox(height: 4),
          Text(
            value,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 15,
              fontWeight: FontWeight.w600,
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
          const SizedBox(height: 2),
          Text(
            hint,
            style: TextStyle(color: p.textMuted, fontSize: 10),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ],
      ),
    );
  }
}

/// 小结块里的类目进度条一行。
class _MsCatRow extends StatelessWidget {
  const _MsCatRow({required this.c});

  final Map<String, dynamic> c;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final double ratio = _MonthlyView._n(c, "ratio").toDouble().clamp(0.0, 1.0);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Row(
        children: <Widget>[
          SizedBox(
            width: 64,
            child: Text(
              c["type"]?.toString() ?? "其他",
              style: TextStyle(color: p.textSecondary, fontSize: 12),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Container(
              height: 5,
              decoration: BoxDecoration(
                color: p.innerFieldBackground,
                borderRadius: BorderRadius.circular(3),
              ),
              alignment: Alignment.centerLeft,
              child: FractionallySizedBox(
                widthFactor: ratio,
                child: Container(
                  decoration: BoxDecoration(
                    color: p.textPrimary,
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(width: 8),
          Text(
            "¥${MobileDynamicsPageState._fmtAmount(_MonthlyView._n(c, "amount"))} · ${(_MonthlyView._n(c, "ratio") * 100).round()}%",
            style: TextStyle(color: p.textMuted, fontSize: 11),
          ),
        ],
      ),
    );
  }
}

/// 类目筛选 chip。
class _FilterChip extends StatelessWidget {
  const _FilterChip({
    required this.p,
    required this.label,
    required this.selected,
  });

  final MobilePalette p;
  final String label;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      decoration: BoxDecoration(
        color: selected ? p.textPrimary : p.innerFieldBackground,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        label,
        style: TextStyle(
          color: selected ? p.onAccent : p.textSecondary,
          fontSize: 12,
          fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
        ),
      ),
    );
  }
}

/// 明细页一条账单：摘要 + 金额 + 当前类目，点整行改类目。
class _MonthlyBillRow extends StatelessWidget {
  const _MonthlyBillRow({
    required this.p,
    required this.item,
    required this.busy,
    required this.onCorrect,
  });

  final MobilePalette p;
  final Map<String, dynamic> item;
  final bool busy;
  final VoidCallback onCorrect;

  @override
  Widget build(BuildContext context) {
    final String title = item["title"]?.toString() ?? "账单";
    final String? billType = item["billType"]?.toString();
    final num? amount = item["amount"] as num?;
    final num at = (item["occurredAt"] as num?) ?? 0;
    return InkWell(
      onTap: busy ? null : onCorrect,
      borderRadius: BorderRadius.circular(12),
      child: Container(
        width: double.infinity,
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: p.divider.withValues(alpha: 0.6)),
        ),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w500,
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 4),
                  Text(
                    <String>[
                      billType?.isNotEmpty == true ? "类目 $billType" : "未分类",
                      MobileDynamicsPageState._fmtTime(at),
                    ].join(" · "),
                    style: TextStyle(color: p.textMuted, fontSize: 11),
                  ),
                ],
              ),
            ),
            if (amount != null)
              Text(
                "¥${MobileDynamicsPageState._fmtAmount(amount)}",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
            const SizedBox(width: 4),
            Icon(Icons.edit_outlined, size: 15, color: p.textMuted),
          ],
        ),
      ),
    );
  }
}
