import "dart:async";

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";
import "package:url_launcher/url_launcher.dart";

import "../../core/config/api_config.dart";
import "../../core/services/app_auto_start.dart";
import "../../core/services/local_runtime_config.dart";
import "../../core/services/local_runtime_manager.dart";
import "../../core/services/cloud_model_binding_store.dart";
import "../../core/services/model_api_tester.dart";
import "../../core/services/ongoing_status_service.dart";
import "../../core/services/phone_bridge_service.dart";
import "../../core/services/phone_capture_service.dart";
import "../../core/services/profile_manage_api.dart";
import "../../core/services/keep_alive_service.dart";
import "../../core/services/sms_access_service.dart";
import "../../core/services/user_preferences_api.dart";
import "../../core/services/ws_chat_service.dart";
import "../../core/theme/app_theme.dart";
import "access_pairing_card.dart";
import "../model_config/model_provider_card.dart";
import "../model_config/model_provider_catalog.dart";
import "../../widgets/app_window_titlebar.dart";

/// 设置分区（左侧侧栏一项对应右侧一块内容）。
enum _SettingsSection { general, model, serviceAccess, pairing, phoneBridge, keepAlive, proactive, memory }

/// 「设置」页 —— 全屏独立页（类似扣子的设置布局）：
/// 左侧分区侧栏 + 右侧内容区，顶部铺自绘标题栏保证窗口可拖拽/可关闭。
///
/// 分区：
///  - 通用（仅 Windows）：开机自动启动（本地注册表，不依赖服务器）
///  - 模型（仅 Windows）：主对话模型接入
///  - 服务接入（仅 Windows）：需用户自行接入的外部服务，一样一个胶囊组件
///  - 手机桥接（仅 Android）：Agent 远程访问本机 / 消息捕捉 / 定位回传
/// （「它眼里的你」2026-09-30 迁往 Agent 主页。）
class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage>
    with WidgetsBindingObserver {
  /// 当前选中的分区（Android 默认「手机桥接」，其余平台「通用」）。
  _SettingsSection _section = _SettingsSection.general;

  // —— Windows 本机设置（注册表，与服务器无关） ——
  /// 开机自动启动（「通用」分区）。
  bool _autoStart = false;
  bool get _isWindows =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.windows;

  // —— 消息捕捉（通知使用权 / 落盘队列 / 定位回传） ——
  bool _listenerEnabled = false;
  int _captureQueueSize = 0;
  bool _captureLoading = true;
  bool _captureAll = false; // 未识别包全量捕捉兜底（默认关）
  List<CapturePackageRule> _captureRules = const []; // 自定义包名规则（回显用）

  // —— 后台保活（电池优化豁免 / 厂商应用启动管理） ——
  bool _batteryExempt = false;
  bool _keepAliveChecking = true;

  /// 常驻通知内容模式（§5.2）：full / minimal / off。存在原生偏好里，这里只是回显。
  String _ongoingMode = "full";

  // —— 短信读取权限（READ_SMS；Agent「看我的短信」工具的前置条件） ——
  bool _smsGranted = false;
  bool _smsPermanentlyDenied = false;

  // —— 模型分区 ——
  // 模型接入 UI/收集/测试全部在 ModelProviderCard（与首启向导共用），这里只存
  // 预填值与落盘回调。
  String _modelInitialKey = "";
  String? _modelInitialBase;
  String? _modelInitialModel;

  // —— 云端连接版「用户自有模型」（BYOK over cloud，!isBundled 时替代 byok 卡） ——
  // 收集 UI 全在一键更换弹窗内的 ModelProviderCard（与首启向导共用），这里只存
  // 状态与落盘回调。
  String? _cloudMsg;
  bool _cloudConfigured = false;

  // —— 邮箱接入（邮箱盯梢授权码） ——
  final TextEditingController _mailPassCtrl = TextEditingController();
  Map<String, dynamic>? _mailStatus;
  bool _mailSaving = false;
  String? _mailSaveMsg;
  bool _obscureMailPass = true;
  final TextEditingController _memoryForgetCtrl = TextEditingController();
  bool _memoryForgetting = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
      _section = _SettingsSection.phoneBridge;
    }
    _loadLocalDeviceSettings();
    _refreshCaptureState();
    _refreshKeepAliveState();
    _loadModelConfig();
    _loadCloudModelConfig();
    _refreshMailStatus();
    _loadFrequencyTier();
  }

  @override
  void dispose() {
    _memoryForgetCtrl.dispose();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// 从系统「通知使用权」设置页授权回来时自动回检刷新状态
  /// （替代固定延时轮询：用户在系统设置里操作时长不可预估）。
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return;
    unawaited(_refreshCaptureState());
    unawaited(_refreshKeepAliveState());
  }

  /// 加载 Windows 本机设置：开机自启（注册表）。
  Future<void> _loadLocalDeviceSettings() async {
    if (!_isWindows) return;
    try {
      final bool autoStart = await AppAutoStart.isEnabled();
      if (!mounted) return;
      setState(() => _autoStart = autoStart);
    } catch (_) {
      // 本地设置加载失败不阻塞设置页
    }
  }

  Future<void> _toggleAutoStart(bool v) async {
    final bool ok = await AppAutoStart.setEnabled(v);
    if (!mounted) return;
    setState(() => _autoStart = ok ? v : _autoStart);
    _snack(ok
        ? (v ? "已开启开机自动启动" : "已关闭开机自动启动")
        : "设置失败，请重试");
  }

  void _snack(String text) {
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text(text), duration: const Duration(seconds: 2)),
    );
  }

  // ------------------------------------------------------------------ //
  // 全屏布局：标题栏 + 左侧分区侧栏 + 右侧内容区
  // ------------------------------------------------------------------ //

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Theme.of(context).colorScheme.surface,
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          const AppWindowTitleBar(),
          Expanded(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                _buildSidebar(),
                VerticalDivider(
                  width: 1,
                  thickness: 1,
                  color: AppPalette.resolveSidebarSeparator(
                    AppThemeController.instance.value,
                  ),
                ),
                Expanded(child: MainPanel(child: _buildSectionContent())),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 左侧分区侧栏：背景与主界面左侧边栏同色（resolveSidebarPanel）。
  Widget _buildSidebar() {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Color bg = AppPalette.resolveSidebarPanel(
      AppThemeController.instance.value,
    );
    // 版本闸：手机桥接为内测独占能力，开源版（PAI_EDITION=oss）不出现该分区
    final bool showPhoneBridge = !kIsWeb &&
        defaultTargetPlatform == TargetPlatform.android &&
        !ApiConfig.isOssEdition;
    final List<(_SettingsSection, IconData, String)> sections = <(
      _SettingsSection,
      IconData,
      String
    )>[
      if (_isWindows)
        (_SettingsSection.general, Icons.tune_outlined, "通用"),
      if (_isWindows)
        (_SettingsSection.model, Icons.graphic_eq_outlined, "模型"),
      if (_isWindows)
        (_SettingsSection.serviceAccess, Icons.hub_outlined, "服务接入"),
      if (_isWindows)
        (_SettingsSection.pairing, Icons.key_outlined, "设备配对"),
      if (showPhoneBridge)
        (_SettingsSection.phoneBridge, Icons.smartphone_outlined, "手机桥接"),
      if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android)
        (_SettingsSection.keepAlive, Icons.battery_saver_outlined, "后台保活"),
      // 主动性（§3.10）：手机与桌面都要能调，不受 Windows 分区闸限制
      if (!kIsWeb)
        (_SettingsSection.proactive, Icons.campaign_outlined, "主动性"),
      if (!kIsWeb)
        (_SettingsSection.memory, Icons.psychology_outlined, "记忆管理"),
    ];
    return ColoredBox(
      color: bg,
      child: SizedBox(
        width: 232,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 16, 16, 8),
              child: Row(
                children: <Widget>[
                  IconButton(
                    icon: const Icon(Icons.arrow_back, size: 20),
                    tooltip: "返回对话",
                    visualDensity: VisualDensity.compact,
                    onPressed: () => Navigator.of(context).maybePop(),
                  ),
                  const SizedBox(width: 4),
                  Text(
                    "设置",
                    style: Theme.of(context)
                        .textTheme
                        .titleMedium
                        ?.copyWith(fontWeight: FontWeight.w600),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Column(
                children: <Widget>[
                  for (final (
                      _SettingsSection section,
                      IconData icon,
                      String label
                    ) in sections)
                    _navItem(cs, section, icon, label),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 侧栏导航项：选中时填充胶囊底 + 加重文字，未选中弱化。
  Widget _navItem(
    ColorScheme cs,
    _SettingsSection section,
    IconData icon,
    String label,
  ) {
    final bool selected = _section == section;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Material(
        color:
            selected ? cs.onSurface.withValues(alpha: 0.08) : Colors.transparent,
        borderRadius: BorderRadius.circular(10),
        child: InkWell(
          borderRadius: BorderRadius.circular(10),
          onTap: () => setState(() => _section = section),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            child: Row(
              children: <Widget>[
                Icon(
                  icon,
                  size: 18,
                  color: selected ? cs.onSurface : cs.onSurfaceVariant,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                          color: selected ? cs.onSurface : cs.onSurfaceVariant,
                          fontWeight:
                              selected ? FontWeight.w600 : FontWeight.w400,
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

  /// 右侧内容区：分区大标题 + 对应表单卡片（限宽，避免超宽屏拉太长）。
  Widget _buildSectionContent() {
    final String title = switch (_section) {
      _SettingsSection.general => "通用",
      _SettingsSection.model => "模型",
      _SettingsSection.serviceAccess => "服务接入",
      _SettingsSection.pairing => "设备配对",
      _SettingsSection.phoneBridge => "手机桥接",
      _SettingsSection.keepAlive => "后台保活",
      _SettingsSection.proactive => "主动性",
      _SettingsSection.memory => "记忆管理",
    };
    final Widget card = switch (_section) {
      _SettingsSection.general => _buildGeneralCard(),
      _SettingsSection.model => _buildModelSection(),
      _SettingsSection.serviceAccess => _buildServiceAccessSection(),
      _SettingsSection.pairing => const AccessPairingCard(),
      _SettingsSection.phoneBridge => _buildPhoneBridgeCard(),
      _SettingsSection.keepAlive => _buildKeepAliveCard(),
      _SettingsSection.proactive => _buildProactiveCard(),
      _SettingsSection.memory => _buildMemoryCard(),
    };
    return SingleChildScrollView(
      // key 随分区变化：切换分区时滚动位置复位到顶部。
      key: ValueKey<_SettingsSection>(_section),
      padding: const EdgeInsets.fromLTRB(32, 28, 32, 40),
      child: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 760),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(
                title,
                style: Theme.of(context)
                    .textTheme
                    .titleLarge
                    ?.copyWith(fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 16),
              card,
            ],
          ),
        ),
      ),
    );
  }

  // ------------------------------------------------------------------ //
  // 模型
  // ------------------------------------------------------------------ //

  Future<void> _loadModelConfig() async {
    final Map<String, String> cfg = LocalRuntimeConfig.readSync();
    _modelInitialKey = cfg["OPENAI_API_KEY"] ?? "";
    _modelInitialBase = cfg["OPENAI_BASE_URL"];
    _modelInitialModel = cfg["OPENAI_MODEL"];
  }

  // ------------------------------------------------------------------ //
  // 云端连接版「用户自有模型」（BYOK over cloud）
  // ------------------------------------------------------------------ //

  /// 云端连接版形态：非捆绑（无本地 runtime）的 Windows 发行包。
  bool get _isCloudEdition =>
      !kIsWeb && _isWindows && !LocalRuntimeManager.isBundled;

  Future<void> _loadCloudModelConfig() async {
    await CloudModelBindingStore.instance.load();
    if (!mounted) return;
    setState(() => _cloudConfigured = CloudModelBindingStore.instance.isConfigured);
  }

  /// 一键更换模型弹窗：复用与首启向导共用的 [ModelProviderCard]（目录式选型，
  /// 接口地址由服务端目录自动匹配下发，不再让用户手填）。保存即写本机
  /// CloudModelBindingStore，下一次 WS 连接建立（session.init 上送）生效。
  Future<void> _showCloudModelDialog() async {
    await showDialog<void>(
      context: context,
      builder: (BuildContext dialogContext) {
        final NavigatorState nav = Navigator.of(dialogContext);
        return AlertDialog(
          title: const Text(
            "更换模型",
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
          ),
          contentPadding: const EdgeInsets.fromLTRB(20, 12, 20, 0),
          content: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 520),
            child: SingleChildScrollView(
              child: ModelProviderCard(
                initialBaseUrl: CloudModelBindingStore.instance.baseUrl,
                initialModel: CloudModelBindingStore.instance.model,
                initialApiKey: CloudModelBindingStore.instance.apiKey,
                autofocusKey: !_cloudConfigured,
                saveLabel: _cloudConfigured ? "保存并更换" : "保存并接入",
                onSave: _saveCloudBinding,
                onSaved: () {
                  nav.pop();
                  if (mounted) {
                    setState(() {
                      _cloudConfigured = true;
                      _cloudMsg = "已更换模型，重连服务器后生效（重启应用立即生效）";
                    });
                  }
                },
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: nav.pop, child: const Text("取消")),
          ],
        );
      },
    );
  }

  /// 落盘本机 BYOK 三元组（baseUrl 由目录自动匹配而来）；https 门禁与原表单一致。
  /// 抛异常由 ModelProviderCard 捕获并展示「保存失败」。
  Future<void> _saveCloudBinding(ModelConfigDraft draft) async {
    final String base = draft.baseUrl.trim();
    if (!base.startsWith("https://")) {
      throw Exception("接口地址必须以 https:// 开头（服务器拒绝明文来源的 Key）");
    }
    await CloudModelBindingStore.instance.save(
      baseUrl: base,
      apiKey: draft.apiKey.trim(),
      model: draft.model.trim(),
    );
    // 三元组只在 session.init 上送：保存后立刻补发一帧，当前连接上的服务端
    // 当场绑定（否则要等断线重连，用户会以为配置没生效）。
    WsChatService.shared.reannounceSessionInit();
  }

  Future<void> _clearCloudModelConfig() async {
    await CloudModelBindingStore.instance.clear();
    // 显式撤绑：服务端对「modelProvider 字段缺失」是保留绑定，只有空对象
    // 才撤——不传这个标记，云端绑定撤不掉，重装后会幽灵复活。
    WsChatService.shared.reannounceSessionInit(clearModelBinding: true);
    if (!mounted) return;
    setState(() {
      _cloudConfigured = false;
      _cloudMsg = "已停用自有模型，恢复使用平台默认模型";
    });
  }

  Future<void> _refreshMailStatus() async {
    final Map<String, dynamic> res = await MailWatchApi.status();
    if (!mounted) return;
    setState(
      () => _mailStatus =
          res["status"] is Map ? res["status"] as Map<String, dynamic> : null,
    );
  }

  /// 授权码保存：POST /api/mail-watch/pass（绑本机登录主体）——服务端加密留存并
  /// 即刻启动 IMAP 轮询（无需重启 runtime）。主机没配主密钥时服务端拒写盘，
  /// 如实回 persisted:false，这里照实说，不含糊成"已保存"。
  Future<void> _saveMailPass() async {
    if (_mailSaving) return;
    final String pass = _mailPassCtrl.text.trim();
    if (pass.isEmpty) {
      setState(() => _mailSaveMsg = "授权码不能为空");
      return;
    }
    setState(() {
      _mailSaving = true;
      _mailSaveMsg = null;
    });
    try {
      final Map<String, dynamic> saved = await MailWatchApi.savePass(pass);
      if (saved["ok"] != true) {
        if (!mounted) return;
        setState(() => _mailSaveMsg = saved["error"]?.toString() ?? "保存失败");
        return;
      }
      // 即刻生效后的真实状态（running/reason）以服务端快照为准
      final Map<String, dynamic> res = await MailWatchApi.status();
      final Map<String, dynamic> st =
          res["status"] is Map ? res["status"] as Map<String, dynamic> : <String, dynamic>{};
      final bool persisted = saved["persisted"] == true;
      if (!mounted) return;
      setState(() {
        _mailStatus = st;
        _mailSaveMsg = st["running"] == true
            ? (persisted
                ? "已接通，正在盯邮箱"
                : "已接通，但未持久化：服务端没配主密钥，授权码只在这次运行内有效，重启后需重填")
            : "已保存，但未启动：${st["reason"] ?? "未知原因"}";
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _mailSaveMsg = "保存失败：$e");
    } finally {
      if (mounted) setState(() => _mailSaving = false);
    }
  }

  /// 落盘由 ModelProviderCard 校验后回调；这里写 config.env 并重启本地引擎生效。
  Future<void> _saveModelConfig(ModelConfigDraft draft) async {
    await LocalRuntimeConfig.writeModelConfig(
      apiKey: draft.apiKey,
      baseUrl: draft.baseUrl,
      model: draft.model,
    );
    if (!kIsWeb && LocalRuntimeManager.isBundled) {
      await LocalRuntimeManager.restart().timeout(const Duration(seconds: 30));
    }
  }

  Widget _buildMemoryCard() {
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text("忘掉一段记忆", style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 6),
            const Text(
              "输入人物、地点或事件关键词。会同时清除相关的档案事实、理解、语义记忆与关键词索引；聊天原文保留，但不会再被主动引用。",
              style: TextStyle(fontSize: 12.5, height: 1.5),
            ),
            const SizedBox(height: 14),
            TextField(
              controller: _memoryForgetCtrl,
              minLines: 1,
              maxLines: 3,
              decoration: const InputDecoration(
                hintText: "例如：望京科技园",
                border: OutlineInputBorder(),
                isDense: true,
              ),
            ),
            const SizedBox(height: 12),
            FilledButton.tonalIcon(
              onPressed: _memoryForgetting ? null : () async {
                final String target = _memoryForgetCtrl.text.trim();
                if (target.length < 2) {
                  _snack("请至少输入 2 个字符");
                  return;
                }
                final bool? confirmed = await showDialog<bool>(
                  context: context,
                  builder: (BuildContext ctx) => AlertDialog(
                    title: const Text("确认遗忘"),
                    content: Text("忘掉与「$target」相关的长期记忆？此操作不会删除聊天原文。"),
                    actions: <Widget>[
                      TextButton(
                        onPressed: () => Navigator.of(ctx).pop(false),
                        child: const Text("取消"),
                      ),
                      FilledButton(
                        onPressed: () => Navigator.of(ctx).pop(true),
                        child: const Text("确认遗忘"),
                      ),
                    ],
                  ),
                );
                if (confirmed != true || !mounted || _memoryForgetting) return;
                setState(() => _memoryForgetting = true);
                final Map<String, dynamic>? result =
                    await ProfileManageApi().forget(target);
                if (!mounted) return;
                setState(() => _memoryForgetting = false);
                if (result == null) {
                  _snack("遗忘失败，请稍后重试");
                  return;
                }
                final int total = <String>[
                  "facts", "understandings", "memories", "graphNodes",
                ].fold<int>(0, (int sum, String key) => sum + ((result[key] as num?)?.toInt() ?? 0));
                _memoryForgetCtrl.clear();
                _snack(total > 0 ? "已忘掉相关长期记忆" : "没有找到相关长期记忆");
              },
              icon: const Icon(Icons.delete_outline, size: 18),
              label: const Text("遗忘"),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildModelSection() => _buildModelCard();

  /// 「服务接入」分区：每个需要用户自行接入的外部服务一块胶囊组件
  /// （邮箱盯梢 → 填 IMAP 授权码；后续新增接入方在此追加胶囊）。
  Widget _buildServiceAccessSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(
          "这些服务需要你自己接入一次，接好后 Agent 才能用上对应能力。",
          style: Theme.of(context).textTheme.bodySmall,
        ),
        const SizedBox(height: 14),
        _buildMailCapsule(),
      ],
    );
  }

  Widget _buildMailCapsule() {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final bool running = _mailStatus?["running"] == true;
    final String user = String.fromCharCodes(
      ((_mailStatus?["user"] ?? "") as String).codeUnits,
    );
    final String reason = (_mailStatus?["reason"] ?? "") as String;
    final String? guideUrl = mailGuideUrl(user);
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.mark_email_unread_outlined, size: 18),
                const SizedBox(width: 8),
                Text("邮箱盯梢", style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                Text(
                  running ? "盯梢中" : "未接通",
                  style: TextStyle(
                    fontSize: 12,
                    color: running ? cs.primary : cs.onSurfaceVariant,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              "登录用的邮箱已自动接入。只需填一次 IMAP 授权码（邮箱网页版设置里生成，"
              "不是登录密码），agent 即可帮你盯重要邮件、自动把车票/酒店行程记进日程。",
              style: Theme.of(context).textTheme.bodySmall,
            ),
            if (user.isNotEmpty) ...<Widget>[
              const SizedBox(height: 8),
              Text("已接入邮箱：$user", style: const TextStyle(fontSize: 12.5)),
            ],
            if (!running && reason.isNotEmpty) ...<Widget>[
              const SizedBox(height: 4),
              Text(reason, style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
            ],
            const SizedBox(height: 10),
            // 授权码获取引导：按邮箱域给官方入口直达 + 三步说明
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: cs.surfaceContainerHighest.withValues(alpha: 0.5),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  const Text(
                    "如何获取授权码？",
                    style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    mailGuideSteps(user),
                    style: const TextStyle(fontSize: 12, height: 1.5),
                  ),
                  if (guideUrl != null) ...<Widget>[
                    const SizedBox(height: 6),
                    InkWell(
                      onTap: () => launchUrl(
                        Uri.parse(guideUrl),
                        mode: LaunchMode.externalApplication,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Icon(Icons.open_in_new, size: 13, color: cs.primary),
                          const SizedBox(width: 4),
                          Text(
                            "打开邮箱设置页",
                            style: TextStyle(
                              fontSize: 12,
                              color: cs.primary,
                              decoration: TextDecoration.underline,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
            const SizedBox(height: 14),
            TextField(
              controller: _mailPassCtrl,
              obscureText: _obscureMailPass,
              style: const TextStyle(fontSize: 13),
              decoration: InputDecoration(
                labelText: "IMAP 授权码",
                hintText: "邮箱设置里生成的授权码",
                isDense: true,
                suffixIcon: IconButton(
                  icon: Icon(_obscureMailPass ? Icons.visibility_off_outlined : Icons.visibility_outlined, size: 18),
                  onPressed: () => setState(() => _obscureMailPass = !_obscureMailPass),
                ),
              ),
            ),
            const SizedBox(height: 14),
            Row(
              children: <Widget>[
                FilledButton(
                  onPressed: _mailSaving ? null : _saveMailPass,
                  child: _mailSaving
                      ? const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2))
                      : const Text("保存并接通", style: TextStyle(fontSize: 13)),
                ),
                if (_mailSaveMsg != null) ...<Widget>[
                  const SizedBox(width: 12),
                  Expanded(child: Text(_mailSaveMsg!, style: const TextStyle(fontSize: 12), overflow: TextOverflow.ellipsis)),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildModelCard() {
    // 云端连接版：模型跑在云端服务器，byok 卡（写本地 config.env + 重启本地
    // 引擎）不适用——展示用户自有模型三元组表单，随 session.init 上送。
    if (_isCloudEdition) return _buildCloudModelCard();
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.memory_outlined, size: 18),
                const SizedBox(width: 8),
                Text("模型服务", style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                Text(
                  LocalRuntimeConfig.hasApiKey ? "已配置" : "未配置",
                  style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              "选模型服务商，按引导获取 API Key 后填入。仅保存在本机，保存后自动重启本地引擎生效。",
              style: Theme.of(context).textTheme.bodySmall,
            ),
            const SizedBox(height: 14),
            ModelProviderCard(
              initialApiKey: _modelInitialKey,
              initialBaseUrl: _modelInitialBase,
              initialModel: _modelInitialModel,
              onSave: _saveModelConfig,
              onSaved: () {
                if (mounted) setState(() {}); // 刷新头部「已配置」状态
              },
            ),
          ],
        ),
      ),
    );
  }

  /// 云端连接版模型卡：一键更换模型（弹窗内目录式选型）。
  /// 接口地址由服务端 /api/model-providers 目录自动匹配下发，不再让用户手填；
  /// Key 只落本机 JSON（与应用凭据同目录），仅 wss 连接时随 session.init 上送。
  Widget _buildCloudModelCard() {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final String? currentModel = CloudModelBindingStore.instance.model;
    final String? currentBase = CloudModelBindingStore.instance.baseUrl;
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.memory_outlined, size: 18),
                const SizedBox(width: 8),
                Text("模型服务", style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                Text(
                  _cloudConfigured
                      ? "已配置 · ${currentModel ?? ""}"
                      : "未配置（用平台默认模型）",
                  style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              "选服务商、填 API Key 即可一键更换模型，接口地址由服务端目录自动匹配，无需手填。"
              "API Key 只保存在本机，仅在加密（wss）连接时上送服务器使用。",
              style: Theme.of(context).textTheme.bodySmall,
            ),
            const SizedBox(height: 12),
            if (_cloudConfigured) ...<Widget>[
              Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
                decoration: BoxDecoration(
                  color: cs.surfaceContainerHighest.withValues(alpha: 0.45),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: cs.outlineVariant),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      "当前模型：${currentModel ?? "-"}",
                      style: const TextStyle(
                          fontSize: 13, fontWeight: FontWeight.w600),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      "接口地址 ${currentBase ?? "-"}（自动匹配）",
                      style: TextStyle(
                          fontSize: 12, color: cs.onSurfaceVariant),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
            ],
            Row(
              children: <Widget>[
                FilledButton.icon(
                  onPressed: _showCloudModelDialog,
                  icon: const Icon(Icons.swap_horiz_rounded, size: 16),
                  label: Text(
                    _cloudConfigured ? "一键更换模型" : "一键接入模型",
                    style: const TextStyle(fontSize: 13),
                  ),
                ),
                if (_cloudConfigured) ...<Widget>[
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: _clearCloudModelConfig,
                    child: const Text("停用", style: TextStyle(fontSize: 13)),
                  ),
                ],
              ],
            ),
            if (_cloudMsg != null) ...<Widget>[
              const SizedBox(height: 8),
              Text(_cloudMsg!, style: const TextStyle(fontSize: 12)),
            ],
          ],
        ),
      ),
    );
  }

  // ------------------------------------------------------------------ //
  // 手机桥接
  // ------------------------------------------------------------------ //

  /// 手机桥接卡：仅 Android 显示。开启后本机作为该用户的「手机执行器」
  /// 接收 Agent 的远程指令（当前支持拨号，拨号前必弹确认窗）。
  Widget _buildPhoneBridgeCard() {
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.smartphone_outlined, size: 18),
                const SizedBox(width: 8),
                Text("手机桥接", style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                ValueListenableBuilder<PhoneBridgeStatus>(
                  valueListenable: PhoneBridgeService.instance.status,
                  builder: (BuildContext context, PhoneBridgeStatus st, _) {
                    final (String text, Color color) = switch (st) {
                      PhoneBridgeStatus.online => ("已连接", const Color(0xFF22C55E)),
                      PhoneBridgeStatus.connecting => ("连接中", const Color(0xFFF59E0B)),
                      PhoneBridgeStatus.offline => ("未连接", const Color(0xFF9E9E9E)),
                      PhoneBridgeStatus.disabled => ("已关闭", const Color(0xFF9E9E9E)),
                    };
                    return Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Container(
                          width: 8,
                          height: 8,
                          decoration: BoxDecoration(
                            color: color,
                            shape: BoxShape.circle,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Text(text, style: Theme.of(context).textTheme.bodySmall),
                      ],
                    );
                  },
                ),
              ],
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text("允许 Agent 远程访问本机"),
              subtitle: const Text(
                "开启后 Agent 可查询本机信息；远程拨打电话前会先弹出确认窗，由你最终决定是否拨打。",
              ),
              value: PhoneBridgeService.instance.isEnabled,
              onChanged: (bool v) {
                setState(() {});
                unawaited(
                  v
                      ? PhoneBridgeService.instance.enable()
                      : PhoneBridgeService.instance.disable(),
                );
              },
            ),
            _buildCaptureTiles(),
          ],
        ),
      ),
    );
  }

  /// 消息捕捉与定位回传设置（仅桥接开启时展示）。
  Widget _buildCaptureTiles() {
    if (!PhoneBridgeService.instance.isEnabled) {
      return const SizedBox.shrink();
    }
    final String captureSubtitle;
    if (_captureLoading) {
      captureSubtitle = "正在检查通知使用权…";
    } else if (_listenerEnabled) {
      captureSubtitle = _captureQueueSize > 0
          ? "微信/QQ/飞书/短信/邮箱/电商物流等通知将汇总给 Agent（待补报 $_captureQueueSize 条）"
          : "微信/QQ/飞书/短信/邮箱/电商物流等通知将汇总给 Agent，Agent 仅在你询问或重要事项时查看";
    } else {
      captureSubtitle = "需要授予系统「通知使用权」后才能捕捉消息";
    }
    return Column(
      children: <Widget>[
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text("消息捕捉"),
          subtitle: Text(captureSubtitle),
          value: _listenerEnabled,
          onChanged: _listenerEnabled
              ? null // 已授权：捕捉随桥接开关生效，无需单独切换
              : (bool _) async {
                  await PhoneCaptureService.instance.openListenerSettings();
                },
        ),
        if (!_listenerEnabled && !_captureLoading)
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: () async {
                await PhoneCaptureService.instance.openListenerSettings();
                // 授权结果回来后由 didChangeAppLifecycleState(resumed) 自动回检
              },
              child: const Text("去系统设置授权"),
            ),
          ),
        if (_listenerEnabled)
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text("扩展捕捉全部应用"),
            subtitle: const Text(
              "白名单外（如银行 App）的通知也捕捉给 Agent，按「其他应用」归类；默认关闭，避免营销通知噪音。",
            ),
            value: _captureAll,
            onChanged: (bool v) {
              setState(() => _captureAll = v);
              unawaited(
                PhoneCaptureService.instance
                    .setCaptureConfig(extraRules: _captureRules, captureAll: v)
                    .then((ok) {
                  if (!ok && mounted) setState(() => _captureAll = !v);
                }),
              );
            },
          ),
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text("定位低频回传"),
          subtitle: const Text("约 15 分钟一次向服务端回传当前位置，供 Agent 主动感知你的位置；关闭后仅按需定位。"),
          value: PhoneBridgeService.instance.isLocationReportEnabled,
          onChanged: (bool v) {
            setState(() {});
            unawaited(PhoneBridgeService.instance.setLocationReportEnabled(v));
          },
        ),
        // 短信读取权限（2026-11-13）：Manifest 声明了 READ_SMS，但运行时权限从不申请，
        // 原生读取恒被系统拒绝 —— 这里给出明确的授权入口与状态回显。
        SwitchListTile(
          contentPadding: EdgeInsets.zero,
          title: const Text("读取短信"),
          subtitle: Text(
            _smsGranted
                ? "已授权：Agent 可按需读取本机短信（用于识别账单与快递通知）"
                : _smsPermanentlyDenied
                    ? "已拒绝且不再询问：请在系统设置里为本应用开启「短信」权限"
                    : "未授权：Agent 将无法按需读取短信（通知捕捉不受影响）",
          ),
          value: _smsGranted,
          onChanged: (_) => unawaited(_requestSmsPermission()),
        ),
      ],
    );
  }

  Future<void> _refreshCaptureState() async {
    try {
      final bool enabled = await PhoneCaptureService.instance.isListenerEnabled();
      final int queueSize = await PhoneCaptureService.instance.queueSize();
      final config = enabled ? await PhoneCaptureService.instance.getCaptureConfig() : null;
      final bool smsGranted = await SmsAccessService.instance.isGranted();
      final bool smsForever = await SmsAccessService.instance.isPermanentlyDenied();
      if (!mounted) return;
      setState(() {
        _listenerEnabled = enabled;
        _captureQueueSize = queueSize;
        _captureAll = config?.captureAll ?? false;
        _captureRules = config?.extraRules ?? const [];
        _captureLoading = false;
        _smsGranted = smsGranted;
        _smsPermanentlyDenied = smsForever;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _captureLoading = false;
        _listenerEnabled = false;
      });
    }
  }

  /// 申请短信读取权限（首次弹系统授权窗；永久拒绝则引导去系统设置）。
  Future<void> _requestSmsPermission() async {
    final bool ok = await SmsAccessService.instance.ensureGranted();
    if (!mounted) return;
    final bool forever = await SmsAccessService.instance.isPermanentlyDenied();
    setState(() {
      _smsGranted = ok;
      _smsPermanentlyDenied = forever;
    });
    // 授权状态变更立即上报服务端（register），服务端随即拉一次短信；
    // 同步完成后会推 phone.data.updated，动态页的短信卡无需手动刷新。
    unawaited(PhoneBridgeService.instance.refreshCapabilities());
    if (!ok && forever) {
      // 再 request 也不会弹窗了，只能去系统设置
      await SmsAccessService.instance.openSettings();
    }
  }

  // ------------------------------------------------------------------ //
  // 通用（Windows 本机行为）
  // ------------------------------------------------------------------ //

  /// 通用卡：开机自动启动。注册表直读直写，不依赖任何服务器加载状态，
  /// 进页即可切；失败回滚开关并 toast。
  // ------------------------------------------------------------------ //
  // 主动性（需求 §3.10：频率与用户控制）
  // ------------------------------------------------------------------ //

  /// 主动消息频率档：quiet=只在有事时 / normal=正常（默认）/ chatty=多聊点。
  /// 真值在服务端 prefs（频控与触点计划都读它），这里只是设置页的读写面。
  String _frequencyTier = "normal";
  bool _frequencySaving = false;

  /// 五档标定值与服务端 frequency-policy.ts 保持一致（对齐 Muse）：
  /// 安静 3 / 克制 6 / 标准 15 / 主动 24 / 黏人不设上限；
  /// 后台扫描合并窗口 60 / 30 / 15 / 8 / 3 分钟。额度只是上限，实际开口看牵挂账本。
  static const List<(String, String, String)> _tierOptions =
      <(String, String, String)>[
    (
      "quiet",
      "安静",
      "每天最多 2 条。后台扫到的事先攒 2 小时，再挑值得说的合成一条。"
    ),
    (
      "reserved",
      "克制",
      "每天最多 5 条。后台扫到的事先攒 1 小时，再一起说。"
    ),
    (
      "normal",
      "标准",
      "每天最多 10 条。后台扫到的事先攒 30 分钟，合成一条再说。"
    ),
    (
      "chatty",
      "主动",
      "每天最多 18 条。后台扫到的事先攒 15 分钟，仍会合并。"
    ),
    (
      "clingy",
      "黏人",
      "不设上限。后台扫到的事也会先攒 10 分钟，不会来一条推一条。"
    ),
  ];

  Future<void> _loadFrequencyTier() async {
    if (kIsWeb) return;
    try {
      final Map<String, dynamic> prefs = await UserPreferencesApi(
        baseUrl: ApiConfig.httpBase,
      ).getPreferences(ApiConfig.effectiveActorId);
      final Object? proactivity = prefs["proactivity"];
      final String tier = proactivity is Map
          ? proactivity["frequencyTier"]?.toString() ?? "normal"
          : "normal";
      if (mounted) setState(() => _frequencyTier = tier);
    } catch (_) {
      // 拉不到就按「正常」显示；用户改动仍会写回服务端
    }
  }

  Future<void> _setFrequencyTier(String tier) async {
    setState(() {
      _frequencyTier = tier;
      _frequencySaving = true;
    });
    try {
      await UserPreferencesApi(baseUrl: ApiConfig.httpBase).updatePreferences(
        ApiConfig.effectiveActorId,
        frequencyTier: tier,
      );
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text("频率档位保存失败：$e")),
        );
      }
    } finally {
      if (mounted) setState(() => _frequencySaving = false);
    }
  }

  /// 主动性卡（§3.10）：三档频率 + 这一档实际会怎么做，写进一句话而不是让用户猜。
  Widget _buildProactiveCard() {
    final TextStyle sub = TextStyle(
      fontSize: 12,
      color: Theme.of(context).colorScheme.onSurfaceVariant,
    );
    final (String, String, String) selected = _tierOptions.firstWhere(
      (o) => o.$1 == _frequencyTier,
      orElse: () => _tierOptions[1],
    );
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.campaign_outlined, size: 18),
                const SizedBox(width: 8),
                Text("它主动找你的频率",
                    style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                if (_frequencySaving)
                  const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            // Muse 同款「带档位名的轨道控件」：拖动即选档，档位名在轨道下方。
            Slider(
              value: _tierOptions
                  .indexWhere((o) => o.$1 == selected.$1)
                  .clamp(0, _tierOptions.length - 1)
                  .toDouble(),
              min: 0,
              max: (_tierOptions.length - 1).toDouble(),
              divisions: _tierOptions.length - 1,
              label: selected.$2,
              onChanged: _frequencySaving
                  ? null
                  : (double v) {
                      final (String, String, String) next =
                          _tierOptions[v.round()];
                      if (next.$1 == _frequencyTier) return;
                      unawaited(_setFrequencyTier(next.$1));
                    },
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: _tierOptions
                    .map((o) => Text(
                          o.$2,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: o.$1 == selected.$1
                                ? FontWeight.w600
                                : FontWeight.w400,
                            color: o.$1 == selected.$1
                                ? Theme.of(context).colorScheme.onSurface
                                : Theme.of(context)
                                    .colorScheme
                                    .onSurfaceVariant,
                          ),
                        ))
                    .toList(),
              ),
            ),
            const SizedBox(height: 10),
            Text(selected.$3, style: sub),
            const SizedBox(height: 12),
            Text(
              "对任何一条它主动发来的消息长按「为什么」，能看到它为什么挑这个时刻说。"
              "同一类话你连着几条都没看，它会自动少说这类；想彻底安静就拖到「安静」。"
              "这些数字是上限不是目标，实际开口由它记下的「想问你的事」决定；"
              "闹钟、日程提醒和紧急消息不受这里限制。",
              style: sub,
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildGeneralCard() {
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.tune_outlined, size: 18),
                const SizedBox(width: 8),
                Text("本机行为", style: Theme.of(context).textTheme.titleMedium),
              ],
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text("开机自动启动"),
              subtitle: const Text(
                "登录 Windows 时自动启动应用",
              ),
              value: _autoStart,
              onChanged: _toggleAutoStart,
            ),
          ],
        ),
      ),
    );
  }

  // ------------------------------------------------------------------ //
  // 后台保活
  // ------------------------------------------------------------------ //

  /// 后台保活卡（仅 Android）：进程被系统回收是手机端「连接断开」的根因。
  ///
  /// 2026-11-22 生产日志实证：断开那一秒进程消失（死前 0.4s 仍在写存活心跳），
  /// 2~4s 后进程重启；`batteryExempt` 全程 false。这层由系统策略控制，App 唯一
  /// 能做的是把开关入口送到用户面前，并说清「不做会怎样」。
  Widget _buildKeepAliveCard() {
    final bool exempt = _batteryExempt;
    final Color okColor = const Color(0xFF22C55E);
    final Color warnColor = const Color(0xFFF59E0B);
    final TextStyle? sub = Theme.of(context).textTheme.bodySmall;
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                const Icon(Icons.battery_saver_outlined, size: 18),
                const SizedBox(width: 8),
                Text("后台保活", style: Theme.of(context).textTheme.titleMedium),
                const Spacer(),
                if (!_keepAliveChecking)
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Container(
                        width: 8,
                        height: 8,
                        decoration: BoxDecoration(
                          color: exempt ? okColor : warnColor,
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(exempt ? "已豁免" : "未豁免", style: sub),
                    ],
                  ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              "系统回收 App 进程时会直接掐断连接——这是「用着用着就断开」的真正原因，"
              "不是网络，也不是服务器。下面三项都处理好，被杀的概率会明显下降。",
              style: sub,
            ),
            const Divider(height: 24),
            Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text("① 电池优化豁免"),
                      const SizedBox(height: 2),
                      Text(
                        exempt
                            ? "已豁免：系统不会再因省电在后台回收本应用"
                            : "未豁免：系统随时可以在后台回收本应用",
                        style: sub,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                if (exempt)
                  Icon(Icons.check_circle, size: 20, color: okColor)
                else
                  FilledButton(
                    onPressed: _requestBatteryExempt,
                    child: const Text("去豁免", style: TextStyle(fontSize: 13)),
                  ),
              ],
            ),
            const Divider(height: 24),
            Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text("② 应用启动管理"),
                      const SizedBox(height: 2),
                      Text(
                        "在厂商的「应用启动管理」里关闭自动管理，允许自启动 / 关联启动 / 后台活动。"
                        "这一层不受 Android 原生规则约束，是前台服务在跑却仍被杀的关键。",
                        style: sub,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                OutlinedButton(
                  onPressed: _openAppStartupSettings,
                  child: const Text("去设置", style: TextStyle(fontSize: 13)),
                ),
              ],
            ),
            const Divider(height: 24),
            Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text("③ 通知使用权"),
                      const SizedBox(height: 2),
                      Text(
                        _captureLoading
                            ? "正在检查…"
                            : (_listenerEnabled
                                ? "已授权：系统会保持绑定，进程更不容易被回收"
                                : "未授权：授权后系统会保持绑定，进程更不容易被回收"),
                        style: sub,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                if (_listenerEnabled)
                  Icon(Icons.check_circle, size: 20, color: okColor)
                else
                  OutlinedButton(
                    onPressed: () => unawaited(
                        PhoneCaptureService.instance.openListenerSettings()),
                    child: const Text("去开启", style: TextStyle(fontSize: 13)),
                  ),
              ],
            ),
            const Divider(height: 24),
            Row(
              children: <Widget>[
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text("④ 常驻通知内容"),
                      const SizedBox(height: 2),
                      Text(
                        _ongoingMode == "off"
                            ? "已关闭内容：这条通知仍在（前台服务必须挂一条通知才能保活），"
                              "只是不再显示今天的事项。"
                            : "把这条躲不掉的保活通知换成今日状态：下一件事、待取件、今天到期。"
                              "「极简」只留管家名字，不展示事项内容。",
                        style: sub,
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 12),
                PopupMenuButton<String>(
                  initialValue: _ongoingMode,
                  tooltip: "常驻通知内容",
                  onSelected: (String mode) => unawaited(_setOngoingMode(mode)),
                  itemBuilder: (BuildContext context) =>
                      const <PopupMenuEntry<String>>[
                    PopupMenuItem<String>(value: "full", child: Text("完整显示")),
                    PopupMenuItem<String>(value: "minimal", child: Text("极简")),
                    PopupMenuItem<String>(value: "off", child: Text("关闭内容")),
                  ],
                  child: Container(
                    padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                          color: Theme.of(context).colorScheme.outlineVariant),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(_ongoingModeLabel, style: const TextStyle(fontSize: 13)),
                        const Icon(Icons.arrow_drop_down, size: 18),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  String get _ongoingModeLabel => switch (_ongoingMode) {
        "minimal" => "极简",
        "off" => "关闭内容",
        _ => "完整显示",
      };

  /// 切换常驻通知的内容模式：即刻写进原生偏好并重画，不用等下一次看板推送。
  Future<void> _setOngoingMode(String mode) async {
    setState(() => _ongoingMode = mode);
    await OngoingStatusService.instance.setMode(mode);
  }

  /// 弹系统「电池优化豁免」框；回来后由 resumed 回检刷新状态。
  Future<void> _requestBatteryExempt() async {
    await KeepAliveService.requestBatteryExempt();
    await _refreshKeepAliveState();
  }

  Future<void> _openAppStartupSettings() async {
    await KeepAliveService.openAppStartupSettings();
  }

  Future<void> _refreshKeepAliveState() async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) {
      if (mounted) setState(() => _keepAliveChecking = false);
      return;
    }
    final bool exempt = await KeepAliveService.isBatteryExempt();
    final String ongoingMode = await OngoingStatusService.instance.mode();
    if (!mounted) return;
    setState(() {
      _batteryExempt = exempt;
      _ongoingMode = ongoingMode;
      _keepAliveChecking = false;
    });
  }
}
