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
    if (!mounted) return;
    setState(() {
      _smsBusy = false;
      _smsGranted = ok;
      _smsForever = forever;
    });
    // 点过「连接」即视为持久授权：桥接开关落盘，后续启动自动恢复
    if (ok) unawaited(PhoneBridgeService.instance.enable());
    // 永久拒绝后再弹窗无效，只能去系统设置
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    unawaited(CapabilityRestoreService.instance.recordIntent("sms", connected: ok));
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
    if (!mounted) return;
    setState(() {
      _callBusy = false;
      _callGranted = ok;
      _callForever = forever;
    });
    if (ok) unawaited(PhoneBridgeService.instance.enable());
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    unawaited(CapabilityRestoreService.instance.recordIntent("call_log", connected: ok));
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
      unawaited(CapabilityRestoreService.instance.recordIntent("mail", connected: true));
    }
  }

  String get _mailUser => (_mailStatus["user"] ?? "").toString();

  // ── 智能家居（Home Assistant）：mDNS 发现 → OAuth 授权（WebView 拦截回调）→ 厂商账号绑定 ──

  bool get _homeConnected => _homeStatus["connected"] == true;

  bool get _homeNeedsReauth => _homeStatus["needs_reauth"] == true;

  Future<void> _refreshHome() async {
    final Map<String, dynamic> st = await HomeSmartService.instance.status();
    if (!mounted) return;
    // 刷新失败（ok:false，网络抖动）保留已有状态，不把「已连接」冲掉
    if (st["ok"] == false) {
      if (!_homeReady) setState(() => _homeReady = true);
      return;
    }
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
    final List<HaDiscoveredInstance> found = await HomeSmartService.instance.discoverHa();
    if (!mounted) return;
    setState(() {
      _haDiscovered = found;
      _haDiscovering = false;
      if (found.isNotEmpty && (_haUrl.text.trim().isEmpty || _haUrl.text.contains("homeassistant.local"))) {
        _haUrl.text = found.first.url;
      }
    });
  }

  /// 两次点击之一：① 打开 HA OAuth 页 → 用户登录并点「允许」→ WebView 拦到 code → 服务端换票。
  Future<void> _connectHome({String? url}) async {
    if (_homeBusy) return;
    final String target = (url ?? _haUrl.text).trim();
    if (target.isEmpty) {
      setState(() {
        _homeMessage = "先填 Home Assistant 地址（如 http://192.168.1.10:8123）";
        _homeMessageError = true;
      });
      return;
    }
    setState(() {
      _homeBusy = true;
      _homeMessage = "正在连接 Home Assistant…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> started = await HomeSmartService.instance.startOAuth(target);
    if (!mounted) return;
    if (started["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (started["error"] ?? "连接失败").toString();
        _homeMessageError = true;
      });
      return;
    }
    final String authorizeUrl = (started["authorize_url"] ?? "").toString();
    setState(() => _homeBusy = false);
    if (authorizeUrl.isEmpty) {
      setState(() {
        _homeMessage = "服务端没有返回授权链接";
        _homeMessageError = true;
      });
      return;
    }
    final Object? popped = await Navigator.of(context).push<Object?>(
      MaterialPageRoute<Object?>(
        builder: (_) => HomeOAuthWebViewPage(initialUrl: authorizeUrl),
      ),
    );
    if (!mounted) return;
    if (popped is! HomeAuthCallback || popped.code == null || popped.code!.isEmpty) {
      setState(() {
        _homeMessage = "已取消 Home Assistant 授权";
        _homeMessageError = true;
      });
      return;
    }
    setState(() {
      _homeBusy = true;
      _homeMessage = "已允许，正在完成连接…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> done = await HomeSmartService.instance.exchangeCode(
          code: popped.code!,
          state: popped.state ?? (started["state"] ?? "").toString(),
        );
    if (!mounted) return;
    if (done["ok"] != true) {
      setState(() {
        _homeBusy = false;
        _homeMessage = (done["error"] ?? "换取令牌失败").toString();
        _homeMessageError = true;
      });
      return;
    }
    await _refreshHome();
    if (!mounted) return;
    setState(() {
      _homeBusy = false;
      final String loc = (done["location_name"] ?? "Home").toString();
      final Object? n = done["entity_count"];
      _homeMessage = "已连接「$loc」· ${n ?? 0} 个设备。接下来可绑定米家 / 美的等厂商账号";
      _homeMessageError = false;
    });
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
    final Map<String, dynamic> info = await HomeSmartService.instance.brand(brand);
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
    final Object? popped = await Navigator.of(context).push<Object?>(
      MaterialPageRoute<Object?>(
        builder: (_) => HomeOAuthWebViewPage(
          initialUrl: url,
          title: "绑定$label",
          waitForCallback: false,
        ),
      ),
    );
    if (!mounted) return;
    if (popped != true) return;
    setState(() {
      _homeBusy = true;
      _homeMessage = "正在确认「$label」绑定状态…";
      _homeMessageError = false;
    });
    final Map<String, dynamic> after = await HomeSmartService.instance.brand(brand);
    await _refreshHome();
    if (!mounted) return;
    setState(() {
      _homeBusy = false;
      if (after["linked"] == true) {
        _homeMessage = "「$label」已绑定成功，已同步设备";
        _homeMessageError = false;
      } else {
        _homeMessage = "还没检测到「$label」绑定完成：如果已经登录授权，稍等几秒再点一次「$label」查看";
        _homeMessageError = true;
      }
    });
  }

  Widget _homePanel(MobilePalette p) {
    final bool connected = _homeConnected;
    final String loc = (connected ? _homeStatus["location_name"] : null)?.toString() ?? "";
    final Object? count = connected ? _homeStatus["entity_count"] : null;
    final String haUrl = (_homeStatus["url"] ?? "").toString();
    final TextStyle fieldStyle = TextStyle(fontSize: 12.5, color: p.textPrimary);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Divider(height: 1, color: p.divider),
          const SizedBox(height: 12),
          if (!connected) ...<Widget>[
            Text(
              _homeNeedsReauth
                  ? "Home Assistant 授权已失效：重新连接一次（点下方链接授权即可，无需手贴令牌）。"
                  : "自动搜索同一 WiFi 下的 Home Assistant；没搜到就填地址。点「连接」后会打开登录页，登录你自己的 HA 账号并点一次「允许」即可。",
              style: TextStyle(fontSize: 12, height: 1.55, color: p.textSecondary),
            ),
            const SizedBox(height: 8),
            Row(
              children: <Widget>[
                OutlinedButton.icon(
                  onPressed: _haDiscovering ? null : () => unawaited(_discoverHa()),
                  icon: _haDiscovering
                      ? SizedBox(
                          width: 13,
                          height: 13,
                          child: CircularProgressIndicator(strokeWidth: 2, color: p.link),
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
                        avatar: Icon(Icons.home_outlined, size: 16, color: p.online),
                        label: Text("${d.name} · ${d.url}", style: const TextStyle(fontSize: 12)),
                        onPressed: _homeBusy ? null : () => unawaited(_connectHome(url: d.url)),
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
                contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
              ),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerLeft,
              child: FilledButton(
                onPressed: _homeBusy ? null : () => unawaited(_connectHome()),
                style: FilledButton.styleFrom(minimumSize: const Size(0, 36)),
                child: _homeBusy
                    ? SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2, color: p.onAccent),
                      )
                    : const Text("连接并授权"),
              ),
            ),
          ],
          if (connected) ...<Widget>[
            Text(
              "已连接「$loc」· ${count ?? 0} 个设备${haUrl.isNotEmpty ? "（$haUrl）" : ""}",
              style: TextStyle(fontSize: 12.5, height: 1.5, color: p.textSecondary),
            ),
            const SizedBox(height: 10),
            Text(
              "绑定厂商账号后，小米/米家、美的、海尔、格力等设备会自动同步进来：",
              style: TextStyle(fontSize: 12, height: 1.5, color: p.textMuted),
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                for (final String b in const <String>["米家", "美的", "海尔", "格力", "涂鸦"])
                  ActionChip(
                    avatar: Icon(Icons.add_link_outlined, size: 16, color: p.link),
                    label: Text("绑定$b", style: const TextStyle(fontSize: 12)),
                    onPressed: _homeBusy ? null : () => unawaited(_openBrand(b)),
                  ),
              ],
            ),
          ],
          if (_homeMessage != null) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              _homeMessage!,
              style: TextStyle(fontSize: 12, height: 1.45, color: _homeMessageError ? Colors.redAccent : p.online),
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
            desc: _smsGranted
                ? "Agent 可按需读取本机短信，识别账单与快递通知"
                : _smsForever
                    ? "已在系统中被拒绝，请到系统设置开启「短信」权限"
                    : "整理短信内容，提醒你关注重要信息",
            trailing: _trailing(
              p,
              granted: _smsGranted,
              busy: _smsBusy,
              onTap: _connectSms,
            ),
          ),
          const SizedBox(height: 12),
          _connectorCard(
            p: p,
            icon: Icons.call_outlined,
            iconColor: p.online,
            title: "通话记录",
            desc: _callGranted
                ? "Agent 可按需读取本机通话记录"
                : _callForever
                    ? "已在系统中被拒绝，请到系统设置开启「通话记录」权限"
                    : "查看你的通话记录",
            trailing: _trailing(
              p,
              granted: _callGranted,
              busy: _callBusy,
              onTap: _connectCallLog,
            ),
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
                ? (_mailUser.isNotEmpty
                    ? _mailUser
                    : "邮箱已连接，新邮件会实时同步到动态")
                : "连接邮箱，帮你盯重要邮件",
            trailing: _trailing(
              p,
              granted: _mailConnected,
              busy: false,
              loading: !_mailReady,
              onTap: () => setState(() => _mailExpanded = !_mailExpanded),
              onGrantedTap: () => setState(() => _mailExpanded = !_mailExpanded),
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
                    : "连接 Home Assistant，语音/对话控制米家、美的、海尔、格力等设备",
            trailing: _trailing(
              p,
              granted: _homeConnected,
              busy: _homeBusy,
              loading: !_homeReady,
              onTap: _toggleHomePanel,
              onGrantedTap: _toggleHomePanel,
            ),
            body: _homeExpanded ? _homePanel(p) : null,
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
        ],
      ),
    );
  }

  /// 右侧状态区：未就绪转圈，已连接显示绿色对勾，否则是「连接」。
  /// [onGrantedTap] 用于已连接后仍可操作（邮箱换授权码），未传则已连接时不可点。
  /// [loading] 覆盖全局就绪门（邮箱状态独立加载时用）。
  Widget _trailing(
    MobilePalette p, {
    required bool granted,
    required bool busy,
    required VoidCallback onTap,
    VoidCallback? onGrantedTap,
    bool loading = false,
  }) {
    if (!_ready || loading) {
      return SizedBox(
        width: 16,
        height: 16,
        child: CircularProgressIndicator(strokeWidth: 2, color: p.textMuted),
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
          Text("无需授权",
              style: TextStyle(fontSize: 12, color: p.textMuted)),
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
  }) {
    return MobileGlassPanel(
      radius: BorderRadius.circular(MobileTheme.bubbleRadius),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.all(16),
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
                onPressed: _mailSaving ? null : () => unawaited(_saveMailPass()),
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
