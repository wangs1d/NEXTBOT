import "dart:async";

import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";

import "../core/config/api_config.dart";
import "../core/services/alarm_access_service.dart";
import "../core/services/call_log_access_service.dart";
import "../core/services/capability_restore_service.dart";
import "../core/services/ha_mdns_discovery.dart";
import "../core/services/home_smart_service.dart";
import "../core/services/model_api_tester.dart";
import "../core/services/sms_access_service.dart";
import "../core/services/phone_data_probe_service.dart";
import "../core/services/phone_bridge_service.dart";
import "../features/alarm/alarm_engine.dart";
import "../features/home/home_oauth_webview_page.dart";
import "mobile_glass.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 手机端「能力连接」页。
///
/// 连接器统一成独立卡片（不拼成大列表），每张卡片带一圈淡白光晕：
/// - 短信 / 通话记录：点「连接」弹 Android 系统授权框，授权后转「已连接」。
///   这两项是系统权限，断开只能去系统设置，所以页脚写明。
/// - 闹钟：Android 12+ 的精确闹钟调度权（系统特殊权限，弹窗拉不起来，只能跳
///   系统「闹钟和提醒」设置页）。授权回前台重查到状态翻转时，让 [AlarmEngine]
///   全量重排——否则此前降级成 ±10min 窗口的存量闹钟不会升级成精确闹钟。
///   卡片内另给电池优化 / 全屏意图可靠性开关（不影响能否设钟，只影响准点率）。
/// - QQ 邮箱：当前走 IMAP 授权码，点「连接」在卡片内就地展开授权面板；
///   后续接 OAuth 的邮箱只需把展开面板换成拉起系统浏览器授权，卡片结构不变。
///
/// 已连接状态回显依赖 [SmsAccessService] / [CallLogAccessService] /
/// [AlarmAccessService] 与 [MailWatchApi.status]；从系统设置或浏览器返回时由
/// 生命周期回调重查。
class MobileCapabilitiesPage extends StatefulWidget {
  const MobileCapabilitiesPage({super.key});

  @override
  State<MobileCapabilitiesPage> createState() => _MobileCapabilitiesPageState();
}

class _MobileCapabilitiesPageState extends State<MobileCapabilitiesPage>
    with WidgetsBindingObserver {
  final TextEditingController _mailPass = TextEditingController();

  bool _ready = false;
  bool _smsGranted = false;
  bool _smsForever = false;
  bool _callGranted = false;
  bool _callForever = false;
  bool _smsBusy = false;
  bool _callBusy = false;

  /// 授权通过后的真实可读性探测结果（2026-12-31）。
  ///
  /// 纯血鸿蒙的卓易通容器里权限检查会通过、授权窗也能点允许，但短信/通话记录
  /// ContentProvider 恒返回 0 行——只看权限态会误亮「已连接」。这里以原生探测
  /// 结果区分「已连接（真能读到）」与「授权了但读不到数据」。
  PhoneDataProbeResult _smsProbe = PhoneDataProbeResult.unknown;
  PhoneDataProbeResult _callProbe = PhoneDataProbeResult.unknown;

  /// 短信是否真正可读（权限 + 探测到数据）。
  bool get _smsReadable => _smsGranted && _smsProbe.readable;

  /// 短信已授权但读不到数据（系统未返回任何行或查询失败）。
  bool get _smsNoData => _smsGranted && !_smsProbe.readable;

  bool get _callReadable => _callGranted && _callProbe.readable;
  bool get _callNoData => _callGranted && !_callProbe.readable;

  /// 用户点了「连接」但被永久拒绝、已跳系统设置：返回后补做桥接持久化。
  bool _bridgeAwaitingGrant = false;

  /// 闹钟权限（精确闹钟调度权）：platform 不支持时卡片显示「无需授权」。
  bool _alarmSupported = false;
  bool _alarmGranted = false;
  bool _alarmBusy = false;
  bool _alarmBatteryIgnored = true;

  Map<String, dynamic> _mailStatus = <String, dynamic>{};

  /// 智能家居（Home Assistant）连接状态与面板（2026-12-22）：
  /// 连接 = 服务端已存 HA OAuth 令牌（或长期令牌）+ 读数成功。
  final TextEditingController _haUrl =
      TextEditingController(text: "http://homeassistant.local:8123");
  Map<String, dynamic> _homeStatus = <String, dynamic>{};
  bool _homeReady = false;
  bool _homeExpanded = false;
  bool _homeBusy = false;
  String? _homeMessage;
  bool _homeMessageError = false;
  List<HaDiscoveredInstance> _haDiscovered = <HaDiscoveredInstance>[];
  bool _haDiscovering = false;
  String? _selectedHomeBrand;
  static const List<String> _homeBrands = <String>[
    "米家",
    "美的",
    "海尔",
    "格力",
    "涂鸦",
  ];

  /// 邮箱状态是否已就绪（缓存或网络任一来源到达）。与 [_ready] 分离：
  /// 邮箱走网络，不让它拖住本地权限卡片的转圈门。
  bool _mailReady = false;
  bool _mailExpanded = false;
  bool _mailSaving = false;
  bool _mailObscure = true;
  String? _mailMessage;
  bool _mailMessageError = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_refresh());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _mailPass.dispose();
    _haUrl.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 从系统权限设置页 / 浏览器授权页返回后重查，状态自愈。
    if (state == AppLifecycleState.resumed) unawaited(_refresh());
  }

  Future<void> _refresh() async {
    // 六项本地权限检查并行拉起：都是毫秒级 platform channel，决定整页转圈门。
    // 邮箱状态是网络请求（超时上限 5s），不进这道门——否则网络一慢，
    // 已连接的短信/通话/闹钟也跟着全页转圈（2026-12-01 根因修复）。
    final List<bool> local = await Future.wait(<Future<bool>>[
      SmsAccessService.instance.isGranted(),
      SmsAccessService.instance.isPermanentlyDenied(),
      CallLogAccessService.instance.isGranted(),
      CallLogAccessService.instance.isPermanentlyDenied(),
      AlarmAccessService.instance.isGranted(),
      AlarmAccessService.instance.isBatteryOptimizationIgnored(),
    ]);
    // 权限通过后立即核对数据源是否真的读得到（limit=1 的只读探测，毫秒级）。
    // 鸿蒙容器会「假授权」：这里探测到 0 行时卡片不亮「已连接」，改显「未读到数据」。
    final PhoneDataProbeSnapshot probe =
        await PhoneDataProbeService.instance.probe();
    if (!mounted) return;
    final bool alarm = local[4];
    // 权限从未授予翻到已授予（用户刚在系统设置里开了精确闹钟）→ 必须全量
    // 重排：存量闹钟此前被原生降级成 setWindow(±10min)，不重排就一直不准。
    // 只在「本次进入页面时未授予、这次查到已授予」时触发，避免每次回前台空跑。
    final bool alarmJustGranted = _ready && !_alarmGranted && alarm;
    setState(() {
      _smsGranted = local[0];
      _smsForever = local[1];
      _callGranted = local[2];
      _callForever = local[3];
      _smsProbe =
          local[0] ? probe.sms : PhoneDataProbeResult.unknown;
      _callProbe =
          local[2] ? probe.callLog : PhoneDataProbeResult.unknown;
      _alarmSupported = AlarmAccessService.instance.isSupported;
      _alarmGranted = alarm;
      _alarmBatteryIgnored = local[5];
      _ready = true;
    });
    if (alarmJustGranted) unawaited(AlarmEngine.instance.rescheduleAll());
    // 用户点了「连接」→ 跳系统设置授权 → 返回后在这里补做持久化，不需要再点一次。
    if (_bridgeAwaitingGrant && (local[0] || local[2])) {
      _bridgeAwaitingGrant = false;
      unawaited(PhoneBridgeService.instance.enable());
    }
    // 闹钟授权状态进统一设置意图（recordIntent 内部按变化去重，不会反复落盘）；
    // 闹钟是系统特殊权限弹不出授权窗，重装后只能靠能力页指引，但意图仍要记。
    unawaited(
      CapabilityRestoreService.instance.recordIntent("alarm", connected: alarm),
    );
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    unawaited(_refreshMail());
    unawaited(_refreshHome());
  }

  /// 邮箱绑定状态按账号分桶：缓存里有邮箱地址，换号后绝不能复用上一账号的。
  static String _mailCacheKeyFor(String actor) => "mail-watch-status_$actor";

  /// 邮箱状态：缓存先上屏（秒进），网络后台静默刷新。
  ///
  /// 首次进入无缓存时，邮箱卡片右侧短暂转圈只影响自己这一张卡片；
  /// 刷新失败（ok:false）保留当前/缓存状态，不把已连接回显冲掉。
  Future<void> _refreshMail() async {
    final String actor = ApiConfig.effectiveActorId;
    final Map<String, dynamic>? cached =
        await MobilePageCache.instance.read(_mailCacheKeyFor(actor));
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    if (cached != null) {
      setState(() {
        _mailStatus = cached;
        _mailReady = true;
      });
    }
    final Map<String, dynamic> mail = await MailWatchApi.status();
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    if (mail["ok"] != false) {
      final Map<String, dynamic> st = _unwrapMailStatus(mail);
      MobilePageCache.instance.write(_mailCacheKeyFor(actor), st);
      setState(() {
        _mailStatus = st;
        _mailReady = true;
      });
    } else if (!_mailReady) {
      setState(() => _mailReady = true);
    }
  }

  /// 服务端多租户改造后响应是 { ok, actorId, status: {...} } 包装结构，
  /// 本页状态字段（running/user）都在内层 status 里。缓存落的是解包后的
  /// 内层，旧缓存如果存的是包装结构也在这里兼容解包。
  Map<String, dynamic> _unwrapMailStatus(Map<String, dynamic> res) {
    final Object? inner = res["status"];
    if (inner is Map<String, dynamic>) return inner;
    return res;
  }

  Future<void> _connectSms() async {
    if (_smsBusy) return;
    setState(() => _smsBusy = true);
    final bool ok = await SmsAccessService.instance.ensureGranted();
    final bool forever = await SmsAccessService.instance.isPermanentlyDenied();
    // 授权通过后立刻探测数据源是否真能读到：鸿蒙容器假授权会在这里现形。
    final PhoneDataProbeResult probe = ok
        ? (await PhoneDataProbeService.instance.probe()).sms
        : PhoneDataProbeResult.unknown;
    if (!mounted) return;
    setState(() {
      _smsBusy = false;
      _smsGranted = ok;
      _smsForever = forever;
      _smsProbe = probe;
    });
    // 点过「连接」即视为持久授权：桥接开关落盘，后续启动自动恢复
    if (ok) unawaited(PhoneBridgeService.instance.enable());
    // 永久拒绝后再弹窗无效，只能去系统设置
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    unawaited(
        CapabilityRestoreService.instance.recordIntent("sms", connected: ok));
    if (!ok && forever) {
      _bridgeAwaitingGrant = true;
      await SmsAccessService.instance.openSettings();
    }
  }

  Future<void> _connectCallLog() async {
    if (_callBusy) return;
    setState(() => _callBusy = true);
    final bool ok = await CallLogAccessService.instance.ensureGranted();
    final bool forever =
        await CallLogAccessService.instance.isPermanentlyDenied();
    final PhoneDataProbeResult probe = ok
        ? (await PhoneDataProbeService.instance.probe()).callLog
        : PhoneDataProbeResult.unknown;
    if (!mounted) return;
    setState(() {
      _callBusy = false;
      _callGranted = ok;
      _callForever = forever;
      _callProbe = probe;
    });
    if (ok) unawaited(PhoneBridgeService.instance.enable());
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    unawaited(CapabilityRestoreService.instance
        .recordIntent("call_log", connected: ok));
    if (!ok && forever) {
      _bridgeAwaitingGrant = true;
      await CallLogAccessService.instance.openSettings();
    }
  }

  /// 闹钟授权：精确闹钟是系统特殊权限，无法用运行时弹窗申请，只能跳系统
  /// 「闹钟和提醒」设置页。返回后由 didChangeAppLifecycleState → _refresh 重查；
  /// 这里也主动查一次，覆盖部分机型返回时不回调 resumed 的情况。
  Future<void> _connectAlarm() async {
    if (_alarmBusy) return;
    setState(() => _alarmBusy = true);
    await AlarmAccessService.instance.openSettings();
    await _refresh();
    if (!mounted) return;
    setState(() => _alarmBusy = false);
  }

  /// 可靠性增强：Android 14+ 全屏意图 / 电池优化白名单。与能否设钟无关，
  /// 只决定锁屏能否响、后台会不会被冻结，故放在卡片内次级入口，不阻塞主授权。
  Future<void> _openAlarmReliability() async {
    await AlarmAccessService.instance.openReliabilitySettings();
    await _refresh();
  }

  Future<void> _saveMailPass() async {
    final String pass = _mailPass.text.trim();
    if (pass.isEmpty) {
      setState(() {
        _mailMessage = "授权码不能为空";
        _mailMessageError = true;
      });
      return;
    }
    if (_mailSaving) return;
    setState(() {
      _mailSaving = true;
      _mailMessage = null;
    });
    final String actor = ApiConfig.effectiveActorId;
    final Map<String, dynamic> saved = await MailWatchApi.savePass(pass);
    final Map<String, dynamic> status = await MailWatchApi.status();
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    final bool ok = saved["ok"] != false;
    Map<String, dynamic> st = const <String, dynamic>{};
    if (status["ok"] != false) st = _unwrapMailStatus(status);
    if (ok && st.isNotEmpty) {
      MobilePageCache.instance.write(_mailCacheKeyFor(actor), st);
    }
    final bool notPersisted = saved["persisted"] == false;
    final bool mailConnected =
        st["configured"] == true && st["enabled"] != false;
    final bool mailRunning = st["running"] == true;
    setState(() {
      _mailSaving = false;
      _mailReady = true;
      if (st.isNotEmpty) _mailStatus = st;
      _mailMessageError = !ok;
      _mailMessage = ok
          ? (notPersisted
              ? "已接通，但未持久化：服务端没配主密钥，重启后需重填"
              : (mailRunning ? "已接通，正在盯邮箱" : "邮箱已连接，新邮件会实时同步"))
          : (saved["error"]?.toString() ?? "保存失败");
      if (ok) _mailPass.clear();
    });
    if (ok && mailConnected) {
      // 邮箱凭据在服务端本就跨安装存活，记意图只为状态页口径统一
      unawaited(CapabilityRestoreService.instance
          .recordIntent("mail", connected: true));
    }
  }

  String get _mailUser => (_mailStatus["user"] ?? "").toString();

  // ── 智能家居（Home Assistant）：mDNS 发现 → OAuth 授权（WebView 拦截回调）→ 厂商账号绑定 ──

  bool get _homeConnected => _homeStatus["connected"] == true;

  bool get _homeNeedsReauth => _homeStatus["needs_reauth"] == true;

  Future<void> _refreshHome({bool force = false}) async {
    final String actor = ApiConfig.effectiveActorId;
    final String cacheKey = "home-smart-status_$actor";
    if (!force) {
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(cacheKey);
      if (!mounted || actor != ApiConfig.effectiveActorId) return;
      if (cached != null) {
        setState(() {
          _homeStatus = cached;
          _homeReady = true;
        });
      }
    }
    final Map<String, dynamic> st =
        await HomeSmartService.instance.status(force: force);
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    // 刷新失败保留当前/缓存状态，不把「已连接」误清成未连接。
    if (st["ok"] == false) {
      if (!_homeReady) setState(() => _homeReady = true);
      return;
    }
    MobilePageCache.instance.write(cacheKey, st);
    setState(() {
      _homeStatus = st;
      _homeReady = true;
    });
  }

  void _toggleHomePanel() {
    setState(() {
      _homeExpanded = !_homeExpanded;
      _homeMessage = null;
    });
    if (_homeExpanded && !_homeConnected && _haDiscovered.isEmpty) {
      unawaited(_discoverHa());
    }
  }

  Future<void> _discoverHa() async {
    if (_haDiscovering) return;
    setState(() => _haDiscovering = true);
    final List<HaDiscoveredInstance> found =
        await HomeSmartService.instance.discoverHa();
    if (!mounted) return;
    setState(() {
      _haDiscovered = found;
      _haDiscovering = false;
      if (found.isNotEmpty &&
          (_haUrl.text.trim().isEmpty ||
              _haUrl.text.contains("homeassistant.local"))) {
        _haUrl.text = found.first.url;
      }
    });
  }

  /// 两次点击之一：① 打开 HA OAuth 页 → 用户登录并点「允许」→ WebView 拦到 code → 服务端换票。
  Future<bool> _connectHome({String? url}) async {
    if (_homeBusy) return false;
    final String target = (url ?? _haUrl.text).trim();
    if (target.isEmpty) {
      setState(() {
        _homeMessage = "先填 Home Assistant 地址（如 http://192.168.1.10:8123）";
        _homeMessageError = true;
      });
      return false;
    }
    setState(() {
      _homeBusy = true;
      _homeMessage = "正在连接 Home Assistant…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> started =
        await HomeSmartService.instance.startOAuth(target);
    if (!mounted) return false;
    if (started["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (started["error"] ?? "连接失败").toString();
        _homeMessageError = true;
      });
      return false;
    }
    final String authorizeUrl = (started["authorize_url"] ?? "").toString();
    setState(() => _homeBusy = false);
    if (authorizeUrl.isEmpty) {
      setState(() {
        _homeMessage = "服务端没有返回授权链接";
        _homeMessageError = true;
      });
      return false;
    }
    final Object? popped = await Navigator.of(context).push<Object?>(
      MaterialPageRoute<Object?>(
        builder: (_) => HomeOAuthWebViewPage(initialUrl: authorizeUrl),
      ),
    );
    if (!mounted) return false;
    if (popped is! HomeAuthCallback ||
        popped.code == null ||
        popped.code!.isEmpty) {
      setState(() {
        _homeMessage = "已取消 Home Assistant 授权";
        _homeMessageError = true;
      });
      return false;
    }
    setState(() {
      _homeBusy = true;
      _homeMessage = "已允许，正在完成连接…";
      _homeMessageError = false;
    });
    Map<String, dynamic> done = await HomeSmartService.instance.exchangeCode(
      code: popped.code!,
      state: popped.state ?? (started["state"] ?? "").toString(),
    );
    if (done["retryable"] == true) {
      await Future<void>.delayed(const Duration(milliseconds: 800));
      if (!mounted) return false;
      done = await HomeSmartService.instance.exchangeCode(
        code: popped.code!,
        state: popped.state ?? (started["state"] ?? "").toString(),
      );
    }
    if (!mounted) return false;
    if (done["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (done["error"] ?? "换取令牌失败").toString();
        _homeMessageError = true;
      });
      return false;
    }
    await _refreshHome(force: true);
    if (!mounted) return false;
    setState(() {
      _homeBusy = false;
      final String loc = (done["location_name"] ?? "Home").toString();
      final Object? n = done["entity_count"];
      _homeMessage = n == null
          ? "已连接「$loc」。设备列表正在同步，接下来可绑定米家 / 美的等厂商账号"
          : "已连接「$loc」· $n 个设备。接下来可绑定米家 / 美的等厂商账号";
      _homeMessageError = false;
    });
    return true;
  }

  /// 两次点击之二：厂商账号绑定（米家/美的/海尔/格力/涂鸦）——在同一个 HA 登录态的 WebView 里
  /// 打开一步直达配置向导深链，完成后由服务端复查绑定状态。
  Future<void> _openBrand(String brand) async {
    if (_homeBusy) return;
    setState(() {
      _homeBusy = true;
      _homeMessage = "正在准备「$brand」绑定…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> info =
        await HomeSmartService.instance.brand(brand);
    if (!mounted) return;
    if (info["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (info["error"] ?? "查询绑定状态失败").toString();
        _homeMessageError = true;
      });
      return;
    }
    final String label = (info["label"] ?? brand).toString();
    if (info["linked"] == true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = "「$label」已绑定，可以直接在对话里让它控制设备";
        _homeMessageError = false;
      });
      return;
    }
    final String url = (info["url"] ?? "").toString();
    if (url.isEmpty) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (info["summary"] ?? "暂时拿不到「$label」的配置向导链接").toString();
        _homeMessageError = true;
      });
      return;
    }
    setState(() => _homeBusy = false);
    await Navigator.of(context).push<Object?>(
      MaterialPageRoute<Object?>(
        builder: (_) => HomeOAuthWebViewPage(
          initialUrl: url,
          title: "绑定$label",
          waitForCallback: false,
        ),
      ),
    );
    if (!mounted) return;
    // 用户关闭向导后立即自动检测，不再要求点第二次「绑定」复查。
    Map<String, dynamic> after = <String, dynamic>{};
    for (int attempt = 0; attempt < 10; attempt += 1) {
      if (!mounted) return;
      setState(() {
        _homeBusy = true;
        _homeMessage = attempt == 0
            ? "正在确认「$label」绑定状态…"
            : "正在等待 HA 同步「$label」…（${attempt + 1}/10）";
        _homeMessageError = false;
      });
      after = await HomeSmartService.instance.brand(brand);
      if (!mounted) return;
      if (after["linked"] == true) break;
      if (attempt < 9) await Future<void>.delayed(const Duration(seconds: 3));
    }
    await _refreshHome(force: true);
    if (!mounted) return;
    setState(() {
      _homeBusy = false;
      if (after["linked"] == true) {
        _homeMessage = "「$label」已绑定成功，设备已自动同步";
        _homeMessageError = false;
      } else {
        _homeMessage = "暂时还没检测到「$label」绑定完成。可重新打开向导继续，或稍后再点「$label」重新检测。";
        _homeMessageError = true;
      }
    });
  }

  /// 卡片里选中厂商后的唯一下一步按钮：
  /// - 尚未连接 HA：先完成 HA OAuth，成功后自动继续打开所选厂商的官方绑定向导；
  /// - 已连接 HA：直接进入该厂商的绑定/授权向导。
  Future<void> _connectSelectedBrand() async {
    final String? brand = _selectedHomeBrand;
    if (brand == null) {
      setState(() {
        _homeMessage = "先在下拉列表里选择要连接的家居厂商";
        _homeMessageError = true;
      });
      return;
    }
    if (!_homeConnected) {
      final bool ok = await _connectHome();
      if (!ok || !mounted) return;
    }
    await _openBrand(brand);
  }

  /// 智能家居卡片底部的展开/收起按钮：折叠时卡片高度与前面几张连接器卡片接近，
                                  /// 点它才展开厂商下拉和连接面板。
  Widget _homeExpandToggle(MobilePalette p) {
    final bool expanded = _homeExpanded;
    return Center(
      child: TextButton.icon(
        key: const ValueKey<String>("home-expand-toggle"),
        onPressed: _toggleHomePanel,
        icon: Icon(
          expanded
              ? Icons.keyboard_arrow_up_rounded
              : Icons.keyboard_arrow_down_rounded,
          size: 18,
        ),
        label: Text(
          expanded ? "收起" : "展开选择厂商",
          style: const TextStyle(fontSize: 12),
        ),
        style: TextButton.styleFrom(
          foregroundColor: p.link,
          minimumSize: const Size(0, 24),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 0),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
    );
  }

  Widget _homeBrandPicker(MobilePalette p, {required bool connected}) {
    final String? brand = _selectedHomeBrand;
    final String actionLabel = brand == null
        ? (connected ? "进入厂商授权" : "连接并绑定")
        : (connected ? "进入「$brand」授权" : "连接 HA 并绑定「$brand」");
    final TextStyle? baseTextStyle =
        Theme.of(context).textTheme.bodyMedium;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        InputDecorator(
          decoration: InputDecoration(
            isDense: true,
            contentPadding:
                const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
            border: const OutlineInputBorder(),
            prefixIcon: Icon(Icons.home_work_outlined, size: 18, color: p.link),
            prefixIconConstraints:
                const BoxConstraints(minWidth: 34, minHeight: 34),
          ),
          child: DropdownButtonHideUnderline(
            child: DropdownButton<String>(
              key: const ValueKey<String>("home-brand-dropdown"),
              value: brand,
              isExpanded: true,
              hint: Text(
                "选择家居厂商（米家 / 美的 / 海尔…）",
                style: baseTextStyle?.copyWith(
                        fontSize: 12.5, color: p.textMuted) ??
                    TextStyle(fontSize: 12.5, color: p.textMuted),
              ),
              icon: const Icon(Icons.expand_more_rounded, size: 20),
              dropdownColor: p.surface,
              style: baseTextStyle?.copyWith(
                      fontSize: 12.5, color: p.textPrimary) ??
                  TextStyle(fontSize: 12.5, color: p.textPrimary),
              items: <DropdownMenuItem<String>>[
                for (final String b in _homeBrands)
                  DropdownMenuItem<String>(value: b, child: Text(b)),
              ],
              onChanged: _homeBusy
                  ? null
                  : (String? value) =>
                      setState(() => _selectedHomeBrand = value),
            ),
          ),
        ),
        const SizedBox(height: 10),
        FilledButton(
          key: const ValueKey<String>("home-brand-connect-button"),
          onPressed: (_homeBusy || brand == null)
              ? null
              : () => unawaited(_connectSelectedBrand()),
          style: FilledButton.styleFrom(
            minimumSize: const Size.fromHeight(38),
            backgroundColor: p.accent,
            foregroundColor: p.onAccent,
            disabledBackgroundColor: p.innerFieldBackground,
            disabledForegroundColor: p.textMuted,
          ),
          child: _homeBusy
              ? SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(
                      strokeWidth: 2, color: p.onAccent),
                )
              : Text(actionLabel),
        ),
      ],
    );
  }

  Future<void> _disconnectHome() async {
    if (_homeBusy) return;
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("断开智能家居？"),
        content: const Text(
            "将删除本账号保存的 Home Assistant 授权，并尝试撤销 HA 侧刷新令牌。厂商账号和设备不会被删除。"),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: const Text("取消")),
          FilledButton(
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: const Text("断开")),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _homeBusy = true;
      _homeMessage = "正在断开 Home Assistant…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> res =
        await HomeSmartService.instance.disconnect();
    if (!mounted) return;
    if (res["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (res["error"] ?? "断开失败").toString();
        _homeMessageError = true;
      });
      return;
    }
    await _refreshHome(force: true);
    if (!mounted) return;
    setState(() {
      _homeBusy = false;
      _homeStatus = <String, dynamic>{"ok": true, "configured": false};
      _homeMessage = (res["warning"] ?? "已断开，本账号的 HA 授权已删除").toString();
      _homeMessageError = res["warning"] != null;
    });
  }

  Widget _homePanel(MobilePalette p) {
    final bool connected = _homeConnected;
    final String loc =
        (connected ? _homeStatus["location_name"] : null)?.toString() ?? "";
    final Object? count = connected ? _homeStatus["entity_count"] : null;
    final String haUrl = (_homeStatus["url"] ?? "").toString();
    final TextStyle fieldStyle =
        TextStyle(fontSize: 12.5, color: p.textPrimary);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Divider(height: 1, color: p.divider),
          const SizedBox(height: 12),
          if (!connected) ...<Widget>[
            Text(
              _homeNeedsReauth
                  ? "Home Assistant 授权已失效：重新连接一次（点下方按钮授权即可，无需手贴令牌）。"
                  : "自动搜索同一 WiFi 下的 Home Assistant；没搜到就填地址。选择要连接的家居厂商后点下方按钮，按页面提示完成登录授权即可。",
              style:
                  TextStyle(fontSize: 12, height: 1.55, color: p.textSecondary),
            ),
            const SizedBox(height: 8),
            Row(
              children: <Widget>[
                OutlinedButton.icon(
                  onPressed:
                      _haDiscovering ? null : () => unawaited(_discoverHa()),
                  icon: _haDiscovering
                      ? SizedBox(
                          width: 13,
                          height: 13,
                          child: CircularProgressIndicator(
                              strokeWidth: 2, color: p.link),
                        )
                      : const Icon(Icons.wifi_find_outlined, size: 17),
                  label: Text(_haDiscovering ? "搜索中…" : "搜索附近的 Home Assistant"),
                  style: OutlinedButton.styleFrom(
                    foregroundColor: p.link,
                    minimumSize: const Size(0, 36),
                    padding: const EdgeInsets.symmetric(horizontal: 12),
                  ),
                ),
              ],
            ),
            if (_haDiscovered.isNotEmpty) ...<Widget>[
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: _haDiscovered
                    .map(
                      (HaDiscoveredInstance d) => ActionChip(
                        avatar: Icon(Icons.home_outlined,
                            size: 16, color: p.online),
                        label: Text("${d.name} · ${d.url}",
                            style: const TextStyle(fontSize: 12)),
                        onPressed: _homeBusy
                            ? null
                            : () => unawaited(_connectHome(url: d.url)),
                      ),
                    )
                    .toList(),
              ),
            ],
            const SizedBox(height: 10),
            TextField(
              controller: _haUrl,
              enabled: !_homeBusy,
              style: fieldStyle,
              keyboardType: TextInputType.url,
              autocorrect: false,
              decoration: InputDecoration(
                isDense: true,
                hintText: "Home Assistant 地址，如 http://192.168.1.10:8123",
                hintStyle: TextStyle(fontSize: 12.5, color: p.textMuted),
                border: const OutlineInputBorder(),
                contentPadding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
              ),
            ),
            const SizedBox(height: 12),
            _homeBrandPicker(p, connected: false),
          ],
          if (connected) ...<Widget>[
            Text(
              "已连接「$loc」· ${count == null ? "设备列表暂未更新" : "$count 个设备"}${haUrl.isNotEmpty ? "（$haUrl）" : ""}",
              style: TextStyle(
                  fontSize: 12.5, height: 1.5, color: p.textSecondary),
            ),
            const SizedBox(height: 12),
            Text(
              "选择要绑定的家居厂商，进入后按页面提示完成官方账号授权，完成后自动检测并同步设备：",
              style: TextStyle(fontSize: 12, height: 1.5, color: p.textMuted),
            ),
            const SizedBox(height: 8),
            _homeBrandPicker(p, connected: true),
            if (_homeStatus["warning"] != null) ...<Widget>[
              const SizedBox(height: 6),
              Text(
                _homeStatus["warning"].toString(),
                style: const TextStyle(
                    fontSize: 11.5, height: 1.45, color: Colors.orange),
              ),
            ],
            Align(
              alignment: Alignment.centerRight,
              child: TextButton.icon(
                onPressed:
                    _homeBusy ? null : () => unawaited(_disconnectHome()),
                icon: const Icon(Icons.link_off_outlined, size: 16),
                label: const Text("断开连接"),
              ),
            ),
          ],
          if (_homeMessage != null) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              _homeMessage!,
              style: TextStyle(
                  fontSize: 12,
                  height: 1.45,
                  color: _homeMessageError ? Colors.redAccent : p.online),
            ),
          ],
        ],
      ),
    );
  }

  /// 已连接 = 授权码已绑定（configured），而不是盯梢进程是否在跑：
  /// 部署侧盯梢开关不该让「已连接」回显消失（与订阅页口径一致）。
  bool get _mailConnected =>
      _mailStatus["configured"] == true && _mailStatus["enabled"] != false;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        title: const Text("能力连接"),
        centerTitle: true,
        leading: IconButton(
          tooltip: "返回",
          icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 20),
          onPressed: () => unawaited(Navigator.of(context).maybePop()),
        ),
      ),
      body: ListView(
        padding: EdgeInsets.fromLTRB(
          16,
          8,
          16,
          16 + MediaQuery.paddingOf(context).bottom,
        ),
        children: <Widget>[
          Text(
            "连接后 Agent 才能读取对应内容，随时可断开。",
            style: TextStyle(
              fontSize: 12.5,
              height: 1.45,
              color: p.textSecondary,
            ),
          ),
          const SizedBox(height: 16),
          _connectorCard(
            p: p,
            icon: Icons.sms_outlined,
            iconColor: p.online,
            title: "短信",
            desc: _smsReadable
                ? "Agent 可按需读取本机短信，识别账单与快递通知"
                : _smsNoData
                    ? (_smsProbe.containerSuspected
                        ? "系统未开放短信数据（鸿蒙/容器环境）"
                        : (_smsProbe.queryOk
                            ? "已授权，系统暂未返回短信数据"
                            : "读取短信失败，点右侧状态重试"))
                    : _smsForever
                        ? "已在系统中被拒绝，请到系统设置开启「短信」权限"
                        : "整理短信内容，提醒你关注重要信息",
            trailing: _trailing(
              p,
              granted: _smsGranted,
              noData: _smsNoData,
              busy: _smsBusy,
              onTap: _connectSms,
              onNoDataTap: () => unawaited(_refresh()),
            ),
            footer: _smsNoData ? _noDataNote(p, _smsProbe, "短信") : null,
          ),
          const SizedBox(height: 12),
          _connectorCard(
            p: p,
            icon: Icons.call_outlined,
            iconColor: p.online,
            title: "通话记录",
            desc: _callReadable
                ? "Agent 可按需读取本机通话记录"
                : _callNoData
                    ? (_callProbe.containerSuspected
                        ? "系统未开放通话记录（鸿蒙/容器环境）"
                        : (_callProbe.queryOk
                            ? "已授权，系统暂未返回通话记录"
                            : "读取通话记录失败，点右侧重试"))
                    : _callForever
                        ? "已在系统中被拒绝，请到系统设置开启「通话记录」权限"
                        : "查看你的通话记录",
            trailing: _trailing(
              p,
              granted: _callGranted,
              noData: _callNoData,
              busy: _callBusy,
              onTap: _connectCallLog,
              onNoDataTap: () => unawaited(_refresh()),
            ),
            footer: _callNoData
                ? _noDataNote(p, _callProbe, "通话记录")
                : null,
          ),
          const SizedBox(height: 12),
          _connectorCard(
            p: p,
            icon: Icons.alarm_on_outlined,
            iconColor: p.online,
            title: "闹钟",
            desc: !_alarmSupported
                ? "当前设备无需单独授权，提醒由本地通知承载"
                : _alarmGranted
                    ? "精确闹钟已开启，Agent 可帮你设定时叫醒，到点真响铃"
                    : "授权后 Agent 才能设到点真响的闹钟，否则只会弹普通提醒",
            trailing: _alarmTrailing(p),
            body: _alarmSupported && _alarmGranted
                ? _alarmReliabilityPanel(p)
                : null,
          ),
          const SizedBox(height: 12),
          _connectorCard(
            p: p,
            icon: Icons.mail_outline,
            iconColor: p.link,
            title: "邮箱",
            desc: _mailConnected
                ? (_mailUser.isNotEmpty ? _mailUser : "邮箱已连接，新邮件会实时同步到动态")
                : "连接邮箱，帮你盯重要邮件",
            trailing: _trailing(
              p,
              granted: _mailConnected,
              busy: false,
              loading: !_mailReady,
              onTap: () => setState(() => _mailExpanded = !_mailExpanded),
              onGrantedTap: () =>
                  setState(() => _mailExpanded = !_mailExpanded),
            ),
            body: _mailExpanded ? _mailPanel(p) : null,
          ),
          const SizedBox(height: 12),
          _connectorCard(
            p: p,
            icon: Icons.home_outlined,
            iconColor: p.link,
            title: "智能家居",
            desc: _homeConnected
                ? "${(_homeStatus["location_name"] ?? "Home").toString()} · ${_homeStatus["entity_count"] ?? 0} 个设备，支持米家 / 美的 / 海尔 / 格力等"
                : _homeNeedsReauth
                    ? "Home Assistant 授权已过期，点「连接」重新授权"
                    : "连接后控制米家、美的、海尔等设备",
            trailing: _trailing(
              p,
              granted: _homeConnected,
              busy: _homeBusy,
              loading: !_homeReady,
              onTap: _toggleHomePanel,
              onGrantedTap: _toggleHomePanel,
            ),
            body: _homeExpanded ? _homePanel(p) : null,
            footer: _homeExpandToggle(p),
            headerBottomPadding: _homeExpanded ? 16 : 0,
          ),
          const SizedBox(height: 16),
          Text(
            "短信、通话记录、闹钟均为系统权限，断开或关闭需前往系统设置。",
            style: TextStyle(
              fontSize: 12,
              height: 1.45,
              color: p.textMuted,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            "纯血鸿蒙（卓易通容器）内系统不向三方应用开放短信与通话记录，安卓真机不受影响。",
            style: TextStyle(
              fontSize: 12,
              height: 1.45,
              color: p.textMuted,
            ),
          ),
        ],
      ),
    );
  }

  /// 已授权但读不到数据时的说明（短信 / 通话记录卡片底部）。
  ///
  /// 纯血鸿蒙 + 卓易通容器是典型场景：系统允许授权但不开放数据源；安卓真机
  /// 只有手机里确实没有数据时才走到这里。文案如实说明原因，不再假装已连接。
  Widget _noDataNote(
    MobilePalette p,
    PhoneDataProbeResult probe,
    String kind,
  ) {
    final String text;
    if (probe.containerSuspected) {
      text = "当前设备疑似运行在纯血鸿蒙 / 卓易通等容器中：系统允许授权但不向本应用开放$kind数据源，安卓真机不受影响。";
    } else if (!probe.queryOk) {
      text = "$kind查询失败（${probe.reason ?? "未知原因"}），可点右侧状态重新检测。";
    } else {
      text = "已获得权限，但系统没有返回任何$kind。如果手机里确实有$kind却读不到，可能是系统未向本应用开放数据源。";
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Icon(Icons.info_outline_rounded, size: 14, color: p.textMuted),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                fontSize: 11.5,
                height: 1.45,
                color: p.textMuted,
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// 右侧状态区：未就绪转圈，已连接显示绿色对勾，否则是「连接」。
  /// [onGrantedTap] 用于已连接后仍可操作（邮箱换授权码），未传则已连接时不可点。
  /// [loading] 覆盖全局就绪门（邮箱状态独立加载时用）。
  /// [noData] 已授权但探测不到数据：显示琥珀色「未读到数据」，点击 [onNoDataTap] 重新探测。
  Widget _trailing(
    MobilePalette p, {
    required bool granted,
    required bool busy,
    required VoidCallback onTap,
    VoidCallback? onGrantedTap,
    VoidCallback? onNoDataTap,
    bool loading = false,
    bool noData = false,
  }) {
    if (!_ready || loading) {
      return SizedBox(
        width: 16,
        height: 16,
        child: CircularProgressIndicator(strokeWidth: 2, color: p.textMuted),
      );
    }
    if (noData) {
      final Widget chip = Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          const Icon(Icons.error_outline_rounded, size: 15, color: Colors.orange),
          const SizedBox(width: 4),
          const Text(
            "未读到数据",
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w500,
              color: Colors.orange,
            ),
          ),
        ],
      );
      if (onNoDataTap == null) return chip;
      return InkWell(
        onTap: onNoDataTap,
        borderRadius: BorderRadius.circular(MobileTheme.bubbleRadius),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
          child: chip,
        ),
      );
    }
    if (granted) {
      final Widget chip = Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.check_circle, size: 15, color: p.online),
          const SizedBox(width: 4),
          Text(
            "已连接",
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: FontWeight.w500,
              color: p.online,
            ),
          ),
        ],
      );
      if (onGrantedTap == null) return chip;
      return InkWell(
        onTap: onGrantedTap,
        borderRadius: BorderRadius.circular(MobileTheme.bubbleRadius),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
          child: chip,
        ),
      );
    }
    return TextButton(
      onPressed: busy ? null : onTap,
      style: TextButton.styleFrom(
        minimumSize: const Size(0, 32),
        padding: const EdgeInsets.symmetric(horizontal: 8),
        foregroundColor: p.link,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
      child: busy
          ? SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(strokeWidth: 2, color: p.link),
            )
          : const Text(
              "连接",
              style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500),
            ),
    );
  }

  /// 闹钟卡片右侧状态区：不支持平台显示「无需授权」；支持平台沿用通用连接器
  /// 状态（未就绪转圈 / 已连接绿勾 / 未连接「连接」按钮）。
  Widget _alarmTrailing(MobilePalette p) {
    if (!_alarmSupported) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Icon(Icons.info_outline, size: 14, color: p.textMuted),
          const SizedBox(width: 4),
          Text("无需授权", style: TextStyle(fontSize: 12, color: p.textMuted)),
        ],
      );
    }
    return _trailing(
      p,
      granted: _alarmGranted,
      busy: _alarmBusy,
      onTap: _connectAlarm,
    );
  }

  /// 闹钟已授权后展开的可靠性开关（电池优化白名单 / 全屏意图）。
  ///
  /// 这两项不决定「能否设闹钟」，只决定锁屏能否响、后台会不会被冻结，所以
  /// 收在卡片内次级面板，不让主授权入口变复杂。Android 14+ 的跳转由原生桥
  /// 先走全屏意图、否则走电池优化白名单，这里只回显「是否已忽略电池优化」。
  Widget _alarmReliabilityPanel(MobilePalette p) {
    final bool ok = _alarmBatteryIgnored;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Divider(height: 1, color: p.divider),
          const SizedBox(height: 10),
          Row(
            children: <Widget>[
              Icon(
                ok ? Icons.check_circle_outline : Icons.battery_saver_outlined,
                size: 15,
                color: ok ? p.online : p.textMuted,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  ok ? "后台运行不受限，闹钟更准点" : "电池优化开启中，后台可能延迟响铃",
                  style: TextStyle(fontSize: 12.5, color: p.textSecondary),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              onPressed: () => unawaited(_openAlarmReliability()),
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                foregroundColor: p.link,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: Text(
                ok ? "检查全屏意图设置" : "忽略电池优化，提升准点率",
                style: const TextStyle(fontSize: 12.5),
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// 单张连接器卡片：独立圆角卡片 + 淡白光晕（静态，无动画）。
  Widget _connectorCard({
    required MobilePalette p,
    required IconData icon,
    required Color iconColor,
    required String title,
    required String desc,
    required Widget trailing,
    Widget? body,
    Widget? footer,
    double headerBottomPadding = 16,
  }) {
    return MobileGlassPanel(
      radius: BorderRadius.circular(MobileTheme.bubbleRadius),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: EdgeInsets.fromLTRB(16, 16, 16, headerBottomPadding),
            child: Row(
              children: <Widget>[
                Container(
                  width: 40,
                  height: 40,
                  decoration: BoxDecoration(
                    color: iconColor.withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Icon(icon, size: 21, color: iconColor),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        title,
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                          color: p.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        desc,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.35,
                          color: p.textSecondary,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                trailing,
              ],
            ),
          ),
          if (body != null) body,
          if (footer != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 2),
              child: footer,
            ),
        ],
      ),
    );
  }

  /// 邮箱授权面板：就地展开，先跑通 IMAP 授权码；接 OAuth 时换掉这一块即可。
  Widget _mailPanel(MobilePalette p) {
    final String user = _mailUser;
    final String? guideUrl = mailGuideUrl(user);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Divider(height: 1, color: p.divider),
          const SizedBox(height: 12),
          Text(
            mailGuideSteps(user),
            style: TextStyle(
              fontSize: 12,
              height: 1.55,
              color: p.textSecondary,
            ),
          ),
          if (guideUrl != null) ...<Widget>[
            const SizedBox(height: 6),
            InkWell(
              onTap: () => unawaited(
                launchUrl(
                  Uri.parse(guideUrl),
                  mode: LaunchMode.externalApplication,
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(Icons.open_in_new, size: 13, color: p.link),
                  const SizedBox(width: 4),
                  Text(
                    "打开邮箱设置页",
                    style: TextStyle(
                      fontSize: 12,
                      color: p.link,
                      decoration: TextDecoration.underline,
                    ),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 12),
          TextField(
            controller: _mailPass,
            obscureText: _mailObscure,
            style: const TextStyle(fontSize: 13.5),
            decoration: InputDecoration(
              labelText: "IMAP 授权码",
              hintText: "邮箱设置里生成的授权码",
              isDense: true,
              filled: true,
              fillColor: p.innerFieldBackground,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: p.divider),
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(12),
                borderSide: BorderSide(color: p.divider),
              ),
              suffixIcon: IconButton(
                icon: Icon(
                  _mailObscure
                      ? Icons.visibility_off_outlined
                      : Icons.visibility_outlined,
                  size: 18,
                ),
                onPressed: () => setState(() => _mailObscure = !_mailObscure),
              ),
            ),
          ),
          const SizedBox(height: 12),
          Row(
            children: <Widget>[
              FilledButton(
                onPressed:
                    _mailSaving ? null : () => unawaited(_saveMailPass()),
                style: FilledButton.styleFrom(
                  minimumSize: const Size(0, 40),
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                ),
                child: _mailSaving
                    ? const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Text("保存并接通", style: TextStyle(fontSize: 13.5)),
              ),
              if (_mailMessage != null) ...<Widget>[
                const SizedBox(width: 12),
                Expanded(
                  child: Text(
                    _mailMessage!,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12,
                      color: _mailMessageError
                          ? Theme.of(context).colorScheme.error
                          : p.online,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

/// 带淡白光晕的圆角卡片（静态）。
///
/// 不做任何动画：一层柔和的白色外发光 + 近乎不可见的白色细描边，
/// 形成卡片「浮起一点白光」的效果。
