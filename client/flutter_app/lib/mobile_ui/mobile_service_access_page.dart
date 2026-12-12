import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:url_launcher/url_launcher.dart";

import "../core/config/api_config.dart";
import "../core/services/access_auth_api.dart";
import "../core/services/cloud_model_binding_api.dart";
import "../core/services/cloud_model_binding_store.dart";
import "../core/services/ws_chat_service.dart";
import "mobile_theme.dart";
import "../core/services/nb_http.dart";

/// 手机端「服务接入」页（内测 byok）。
///
/// 服务端不代充模型/语音额度：用户在此自行填 API Key。单机形态经
/// PUT /api/service-config 持久化到服务端（非密钥字段进 data/service-config.json，
/// 密钥进加密仓）并即时热生效（主对话 provider 热替换、TTS 客户端按密钥重建，无需重启）；
/// 云端多租户形态（GET 回 mode=session-byok）由本机保存三元组、随 WebSocket
/// session.init 上送，服务端按用户加密落盘一份（离线期间的主动轮次要用用户自己的 key）。
/// 服务端从不下发完整密钥：GET 只回脱敏尾号，输入框不回填旧值——留空即沿用已存密钥，
/// 要换就重新填一次（状态角标带尾号，如 ****ab12）。
///
/// - 模型服务：从 /api/model-providers 目录选服务商（自动带出网关/默认模型），
///   或选「自定义」手填 OpenAI 兼容网关地址 + 模型名 + API Key
/// - 语音合成（TTS）：MiniMax（独立 Key）或「自定义」OpenAI 兼容语音端点
///   （独立网关/模型/音色/Key），保存后可点「试听测试」真实合成一小段语音验证连通性
///
/// 已移除（2026-12-01）：邮箱盯梢卡（邮箱授权统一走「能力连接」页）、
/// 设备配对卡（AccessPairingCard，暂不做）。
class MobileServiceAccessPage extends StatefulWidget {
  const MobileServiceAccessPage({super.key});

  @override
  State<MobileServiceAccessPage> createState() =>
      _MobileServiceAccessPageState();
}

class _MobileServiceAccessPageState extends State<MobileServiceAccessPage> {
  final TextEditingController _baseUrl = TextEditingController();
  final TextEditingController _model = TextEditingController();
  final TextEditingController _apiKey = TextEditingController();
  final TextEditingController _ttsApiKey = TextEditingController();
  final TextEditingController _ttsBaseUrl = TextEditingController();
  final TextEditingController _ttsModel = TextEditingController();
  final TextEditingController _ttsVoice = TextEditingController();

  bool _loading = true;
  String? _error;

  /// 服务商目录（GET /api/model-providers；加载失败时仍可手填自定义）。
  List<Map<String, dynamic>> _providers = const <Map<String, dynamic>>[];

  /// 当前选中的服务商 id（目录 id 或 "custom"）。
  String _providerId = "custom";

  /// TTS 提供商（minimax=独立 Key / custom=OpenAI 兼容语音端点）。
  String _ttsProvider = "minimax";

  /// 已配置状态（GET /api/service-config 回显；密钥只含尾号）。
  bool _modelConfigured = false;
  String? _modelKeyTail;
  String? _ttsKeyTail;
  bool _ttsConfigured = false;

  /// 云端多租户模式（mode=session-byok）：模型 Key 只存本机、随连接上送，
  /// 服务端不接受全站写入（PUT 返回 409），表单以本机 CloudModelBindingStore 为准。
  bool _sessionByok = false;

  bool _savingModel = false;
  bool _savingTts = false;
  bool _testingTts = false;
  String? _modelMessage;
  bool _modelMessageError = false;
  String? _ttsMessage;
  bool _ttsMessageError = false;

  bool _obscureModelKey = true;
  bool _obscureTtsKey = true;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _baseUrl.dispose();
    _model.dispose();
    _apiKey.dispose();
    _ttsApiKey.dispose();
    _ttsBaseUrl.dispose();
    _ttsModel.dispose();
    _ttsVoice.dispose();
    super.dispose();
  }

  Map<String, String> get _headers => <String, String>{
        "Content-Type": "application/json",
        ...AccessCredentialStore.instance.authHeaders,
      };

  /// 带登录主体的服务配置地址：邮箱/密钥状态按 actor 隔离，未开周界鉴权（单机装机）
  /// 时这个 query 就是服务端唯一的身份来源。
  Uri _authed(String path) => Uri.parse("${ApiConfig.httpBase}$path")
      .replace(queryParameters: ApiConfig.accountAuthQuery);

  /// 脱敏尾号（与状态角标口径一致：**** + 末 4 位）。
  static String _tailOf(String key) =>
      "****${key.length > 4 ? key.substring(key.length - 4) : key}";

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await CloudModelBindingStore.instance.load();
      final http.Client client = NbClient();
      final List<http.Response> responses =
          await Future.wait(<Future<http.Response>>[
        client
            .get(_authed("/api/service-config"),
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15)),
        client
            // 强制鉴权下这个目录也过周界：必须带身份（登录态由同源 token 钉死，
            // 未登录带 inst_… 的 guest 身份），否则 403 IDENTITY_REQUIRED、
            // 目录加载失败只剩「自定义」手填。
            .get(_authed("/api/model-providers"),
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15)),
      ]);
      client.close();

      final Map<String, dynamic> cfg =
          jsonDecode(responses[0].body) as Map<String, dynamic>;
      if (cfg["ok"] != true) {
        throw Exception(cfg["error"]?.toString() ?? "读取服务配置失败");
      }
      final Map<String, dynamic> modelBlock =
          (cfg["model"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
      final Map<String, dynamic> ttsBlock =
          (cfg["tts"] as Map<String, dynamic>?) ?? const <String, dynamic>{};

      List<Map<String, dynamic>> providers = const <Map<String, dynamic>>[];
      if (responses[1].statusCode == 200) {
        final Map<String, dynamic> catalog =
            jsonDecode(responses[1].body) as Map<String, dynamic>;
        providers =
            ((catalog["providers"] as List<dynamic>?) ?? const <dynamic>[])
                .whereType<Map<String, dynamic>>()
                .toList();
      }

      if (!mounted) return;
      final bool sessionByok = cfg["mode"] == "session-byok";
      final CloudModelBindingStore binding = CloudModelBindingStore.instance;
      setState(() {
        _providers = providers;
        _sessionByok = sessionByok;
        _modelConfigured = modelBlock["configured"] == true;
        _modelKeyTail = modelBlock["keyTail"]?.toString();
        _ttsConfigured = ttsBlock["configured"] == true;
        _ttsKeyTail = ttsBlock["keyTail"]?.toString();
        // 预填：服务端已配置 → 带出网关/模型；否则带目录首项（DeepSeek 兜底）
        if ((modelBlock["baseUrl"]?.toString() ?? "").isNotEmpty) {
          _baseUrl.text = modelBlock["baseUrl"].toString();
          _model.text = modelBlock["model"]?.toString() ?? "";
          _providerId = modelBlock["providerId"]?.toString() ?? "custom";
        } else {
          _applyProvider(providers.isNotEmpty
              ? providers.first["id"].toString()
              : "custom");
        }
        if ((ttsBlock["provider"]?.toString() ?? "").isNotEmpty) {
          final String p = ttsBlock["provider"].toString();
          // 老 "openai" 通道已下线：归一到 minimax；breeze 等 env 直配原样保留
          _ttsProvider = p == "openai" ? "minimax" : p;
        }
        // custom 端点的网关/模型/音色为非密钥字段，回显供预填
        _ttsBaseUrl.text = ttsBlock["baseUrl"]?.toString() ?? "";
        _ttsModel.text = ttsBlock["model"]?.toString() ?? "";
        _ttsVoice.text = ttsBlock["voice"]?.toString() ?? "";
        // 密钥不回传：输入框保持空，占位文案讲清「留空=沿用已存 ****尾号，填了才更换」
        // 云端多租户：模型三元组的唯一副本在本机，表单与角标都以本机为准
        if (sessionByok) {
          _modelConfigured = binding.isConfigured;
          _modelKeyTail =
              binding.isConfigured ? _tailOf(binding.apiKey!) : null;
          if (binding.isConfigured) {
            _baseUrl.text = binding.baseUrl ?? "";
            _model.text = binding.model ?? "";
            _apiKey.text = binding.apiKey ?? "";
          }
        }
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  /// 选中目录服务商：带出网关地址与默认模型（custom 不动用户手填内容）。
  void _applyProvider(String id) {
    _providerId = id;
    if (id == "custom") return;
    final Map<String, dynamic>? p = _providers
        .where((Map<String, dynamic> e) => e["id"]?.toString() == id)
        .firstOrNull;
    if (p == null) return;
    _baseUrl.text = p["baseUrl"]?.toString() ?? "";
    _model.text = p["defaultModel"]?.toString() ?? "";
  }

  Map<String, dynamic>? get _selectedProvider => _providers
      .where((Map<String, dynamic> e) => e["id"]?.toString() == _providerId)
      .firstOrNull;

  /// 保存模型服务：单机形态 PUT /api/service-config（服务端持久化并热生效）；
  /// 云端多租户形态只写本机，随 session.init 上送（apiKey 留空 = 沿用已存密钥）。
  Future<void> _saveModel() async {
    final String baseUrl = _baseUrl.text.trim();
    final String model = _model.text.trim();
    if (!baseUrl.startsWith("http")) {
      _setModelMessage("网关地址必须是 http(s) 地址", error: true);
      return;
    }
    if (_sessionByok && !baseUrl.startsWith("https://")) {
      _setModelMessage("云端接入地址必须 https（服务器拒收明文来源的 Key）", error: true);
      return;
    }
    if (model.isEmpty) {
      _setModelMessage("请填写模型名（如 deepseek-flash）", error: true);
      return;
    }
    if (_apiKey.text.trim().isEmpty && !_modelConfigured) {
      _setModelMessage("首次接入请填写 API Key（服务商控制台可申请）", error: true);
      return;
    }
    setState(() {
      _savingModel = true;
      _modelMessage = null;
    });
    if (_sessionByok) {
      final CloudModelBindingStore binding = CloudModelBindingStore.instance;
      final String key = _apiKey.text.trim().isNotEmpty
          ? _apiKey.text.trim()
          : (binding.apiKey ?? "");
      // 保存前由服务端校验并绑定（2026-12-12）：无效 key 当场报错，不写本机。
      // 以前是先存本机再 reannounce，服务端拒绝只能在聊天里冒一条错误帧，
      // 用户以为已经配好了（实盘：36 位非 DeepSeek 格式的 key 被静默存下）。
      final CloudModelBindingResult verdict = await CloudModelBindingApi.save(
        baseUrl: baseUrl,
        apiKey: key,
        model: model,
      );
      if (!mounted) return;
      if (!verdict.ok && !verdict.unsupported) {
        setState(() {
          _savingModel = false;
          _modelMessage = verdict.error ?? "保存失败";
          _modelMessageError = true;
        });
        return;
      }
      String? err;
      try {
        await binding.save(baseUrl: baseUrl, apiKey: key, model: model);
      } catch (e) {
        err = "保存本机配置失败：$e";
      }
      if (!mounted) return;
      // 2026-11-11 根修：三元组只在 session.init 上送，保存后必须立刻补发
      // 一帧，否则当前连接上的服务端收不到新 key，用户会一直看到
      // 「模型服务还没配置好」。服务端允许同连接重复 init，无需断线重连。
      final bool announced =
          err == null && WsChatService.shared.reannounceSessionInit();
      setState(() {
        _savingModel = false;
        _modelConfigured = binding.isConfigured;
        _modelKeyTail = binding.isConfigured ? _tailOf(key) : null;
        if (err != null) {
          _modelMessage = err;
        } else if (verdict.ok) {
          _modelMessage = verdict.warning == null
              ? "已保存并生效，直接开聊即可"
              : "已保存并生效（${verdict.warning!}）";
        } else {
          // 旧服务端没有校验接口：降级为原来的本机保存语义
          _modelMessage = announced
              ? "已保存并即时生效，直接开聊即可"
              : "已存本机，连上服务器后自动生效（服务端会按你的账号加密保存）";
        }
        _modelMessageError = err != null;
      });
      return;
    }
    final String? err = await _putServiceConfig(<String, dynamic>{
      "model": <String, dynamic>{
        "providerId": _providerId,
        "baseUrl": baseUrl,
        "model": model,
        "apiKey": _apiKey.text.trim(),
      },
    });
    if (!mounted) return;
    final String typedKey = _apiKey.text.trim();
    setState(() {
      _savingModel = false;
      if (err == null) {
        _modelConfigured = true;
        // 填了新 key 就更新角标；留空沿用已存那份，尾号维持服务端报的
        if (typedKey.isNotEmpty) _modelKeyTail = _tailOf(typedKey);
        _modelMessage = "已保存并即时生效，直接开聊即可";
        _modelMessageError = false;
      } else {
        _modelMessage = err;
        _modelMessageError = true;
      }
    });
  }

  /// 停用自有模型（仅 session-byok 形态有本机三元组）：清本机 + 补发 init
  /// 让服务端当场撤绑，回到平台默认 provider。与保存路径同一套握手语义。
  Future<void> _clearModel() async {
    setState(() {
      _savingModel = true;
      _modelMessage = null;
    });
    await CloudModelBindingStore.instance.clear();
    if (!mounted) return;
    final bool announced =
        WsChatService.shared.reannounceSessionInit(clearModelBinding: true);
    setState(() {
      _savingModel = false;
      _modelConfigured = false;
      _modelKeyTail = null;
      _apiKey.clear();
      _modelMessage = announced
          ? "已停用自有模型，改用平台默认模型"
          : "已停用自有模型，连上服务器后生效";
      _modelMessageError = false;
    });
  }

  /// 保存 TTS：PUT /api/service-config（密钥留空 = 沿用已存密钥）。
  Future<void> _saveTts() async {
    final bool custom = _ttsProvider == "custom";
    if (_ttsProvider == "minimax" &&
        _ttsApiKey.text.trim().isEmpty &&
        !_ttsConfigured) {
      _setTtsMessage("首次接入请填写 MiniMax API Key", error: true);
      return;
    }
    final String ttsBaseUrl = _ttsBaseUrl.text.trim();
    if (custom && !ttsBaseUrl.startsWith("http")) {
      _setTtsMessage("自定义语音端点必须是 http(s) 网关地址", error: true);
      return;
    }
    if (custom && _ttsApiKey.text.trim().isEmpty && !_ttsConfigured) {
      _setTtsMessage("首次接入请填写语音端点的 API Key", error: true);
      return;
    }
    setState(() {
      _savingTts = true;
      _ttsMessage = null;
    });
    final String? err = await _putServiceConfig(<String, dynamic>{
      "tts": custom
          ? <String, dynamic>{
              "provider": _ttsProvider,
              "apiKey": _ttsApiKey.text.trim(),
              "baseUrl": ttsBaseUrl,
              "model": _ttsModel.text.trim(),
              "voice": _ttsVoice.text.trim(),
            }
          : <String, dynamic>{
              "provider": _ttsProvider,
              "apiKey": _ttsApiKey.text.trim(),
            },
    });
    if (!mounted) return;
    final String typedTtsKey = _ttsApiKey.text.trim();
    setState(() {
      _savingTts = false;
      if (err == null) {
        _ttsConfigured = true;
        if (typedTtsKey.isNotEmpty) {
          _ttsKeyTail = _tailOf(typedTtsKey);
        }
        _ttsMessage = "已保存，语音回复即刻生效";
        _ttsMessageError = false;
      } else {
        _ttsMessage = err;
        _ttsMessageError = true;
      }
    });
  }

  /// TTS 连通性测试：真实合成一小段语音（不落盘，仅验证密钥可用）。
  Future<void> _testTts() async {
    setState(() {
      _testingTts = true;
      _ttsMessage = null;
    });
    String? err;
    String okMsg = "测试通过：服务端已能合成语音";
    try {
      final http.Client client = NbClient();
      final http.Response res = await client
          .post(
            Uri.parse("${ApiConfig.httpBase}/api/service-config/tts-test"),
            headers: _headers,
            body: jsonEncode(<String, dynamic>{"text": "NEXTBOT 语音服务连接测试"}),
          )
          .timeout(const Duration(seconds: 30));
      client.close();
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (res.statusCode == 200 && body["ok"] == true) {
        okMsg = "测试通过（${body["provider"]}，${body["bytes"]} 字节音频）";
      } else {
        err = body["error"]?.toString() ?? "测试失败（HTTP ${res.statusCode}）";
      }
    } catch (e) {
      err = "测试请求失败：$e";
    }
    if (!mounted) return;
    setState(() {
      _testingTts = false;
      _ttsMessage = err ?? okMsg;
      _ttsMessageError = err != null;
    });
  }

  /// PUT /api/service-config；返回 null=成功，否则为错误信息。
  Future<String?> _putServiceConfig(Map<String, dynamic> payload) async {
    try {
      final http.Client client = NbClient();
      final http.Response res = await client
          .put(
            Uri.parse("${ApiConfig.httpBase}/api/service-config"),
            headers: _headers,
            body: jsonEncode(payload),
          )
          .timeout(const Duration(seconds: 15));
      client.close();
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (res.statusCode == 200 && body["ok"] == true) return null;
      return body["error"]?.toString() ?? "保存失败（HTTP ${res.statusCode}）";
    } catch (e) {
      return "保存请求失败：$e";
    }
  }

  void _setModelMessage(String text, {required bool error}) {
    setState(() {
      _modelMessage = text;
      _modelMessageError = error;
    });
  }

  void _setTtsMessage(String text, {required bool error}) {
    setState(() {
      _ttsMessage = text;
      _ttsMessageError = error;
    });
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(title: const Text("服务接入")),
      body: _buildBody(context, p),
    );
  }

  Widget _buildBody(BuildContext context, MobilePalette p) {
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
                "服务状态获取失败\n请确认已连接服务器(${ApiConfig.httpBase})",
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
    return ListView(
      // edge-to-edge 后补底部手势条 inset（原 12px 是按非全屏窗口底设计的）
      padding: EdgeInsets.fromLTRB(
        0,
        12,
        0,
        12 + MediaQuery.paddingOf(context).bottom,
      ),
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
          child: Text(
            "内测期服务端不代充额度：模型与语音需要你自己接入一次。"
            "密钥只保存在服务器本机并按尾号回显，保存后即刻生效，无需重启。",
            style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.5),
          ),
        ),
        _buildModelCard(p),
        const SizedBox(height: 16),
        _buildTtsCard(p),
        const SizedBox(height: 24),
      ],
    );
  }

  // ═══════════════════════════════════════════════
  // 模型服务卡
  // ═══════════════════════════════════════════════

  Widget _buildModelCard(MobilePalette p) {
    final Map<String, dynamic>? provider = _selectedProvider;
    final String? consoleUrl = provider?["consoleUrl"]?.toString();
    return _card(
      p,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.memory_outlined, color: p.textSecondary, size: 20),
            const SizedBox(width: 8),
            Expanded(
              child: Text("模型服务",
                  style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 16,
                      fontWeight: FontWeight.w600)),
            ),
            _statusChip(p, _modelConfigured, _modelKeyTail),
          ],
        ),
        const SizedBox(height: 14),
        // 服务商快选（目录 + 自定义）
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: <Widget>[
            for (final Map<String, dynamic> item in _providers)
              _providerChip(p, item["id"].toString(), item["name"].toString()),
            _providerChip(p, "custom", "自定义"),
          ],
        ),
        if (provider != null &&
            (provider["tagline"]?.toString() ?? "").isNotEmpty) ...<Widget>[
          const SizedBox(height: 10),
          Text(provider["tagline"].toString(),
              style: TextStyle(color: p.textMuted, fontSize: 12)),
        ],
        const SizedBox(height: 14),
        _fieldLabel(p, "网关地址（OpenAI 兼容）"),
        _buildField(p, controller: _baseUrl, hint: "https://api.deepseek.com"),
        const SizedBox(height: 12),
        _fieldLabel(p, "模型名"),
        _buildField(p, controller: _model, hint: "deepseek-flash"),
        // 目录模型的快捷选择
        if (provider != null &&
            (provider["models"] as List<dynamic>? ?? const <dynamic>[])
                .isNotEmpty) ...<Widget>[
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: <Widget>[
              for (final dynamic m in provider["models"] as List<dynamic>)
                _modelSuggestionChip(
                    p, (m as Map<String, dynamic>)["id"].toString()),
            ],
          ),
        ],
        const SizedBox(height: 12),
        _fieldLabel(p, "API Key${_modelConfigured ? "（已保存，可改）" : ""}"),
        _buildField(
          p,
          controller: _apiKey,
          hint: _modelConfigured ? "已配置 ${_modelKeyTail ?? ""}，留空不改" : "sk-...",
          obscure: _obscureModelKey,
          suffixIcon: IconButton(
            icon: Icon(
              _obscureModelKey
                  ? Icons.visibility_off_outlined
                  : Icons.visibility_outlined,
              size: 18,
              color: p.textMuted,
            ),
            onPressed: () =>
                setState(() => _obscureModelKey = !_obscureModelKey),
          ),
        ),
        if (consoleUrl != null && consoleUrl.isNotEmpty) ...<Widget>[
          const SizedBox(height: 8),
          GestureDetector(
            onTap: () => unawaited(launchUrl(Uri.parse(consoleUrl),
                mode: LaunchMode.externalApplication)),
            child: Text(
              "没有 Key？前往 ${provider?["name"] ?? "服务商"} 控制台申请 ↗",
              style: TextStyle(
                  color: Theme.of(context).colorScheme.primary, fontSize: 13),
            ),
          ),
        ],
        const SizedBox(height: 16),
        _actionButton(
          p,
          label: "保存模型接入",
          busy: _savingModel,
          onPressed: _saveModel,
        ),
        if (_sessionByok && _modelConfigured) ...<Widget>[
          const SizedBox(height: 4),
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton(
              onPressed: _savingModel ? null : _clearModel,
              child: const Text("停用自有模型，改用平台默认模型"),
            ),
          ),
        ],
        if (_modelMessage != null) ...<Widget>[
          const SizedBox(height: 10),
          Text(
            _modelMessage!,
            style: TextStyle(
              color: _modelMessageError
                  ? Theme.of(context).colorScheme.error
                  : p.textSecondary,
              fontSize: 13,
              height: 1.5,
            ),
          ),
        ],
      ],
    );
  }

  // ═══════════════════════════════════════════════
  // 语音合成（TTS）卡
  // ═══════════════════════════════════════════════

  Widget _buildTtsCard(MobilePalette p) {
    return _card(
      p,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(Icons.graphic_eq_outlined, color: p.textSecondary, size: 20),
            const SizedBox(width: 8),
            Expanded(
              child: Text("语音合成（TTS）",
                  style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 16,
                      fontWeight: FontWeight.w600)),
            ),
            _statusChip(p, _ttsConfigured, _ttsKeyTail),
          ],
        ),
        const SizedBox(height: 14),
        Wrap(
          spacing: 8,
          children: <Widget>[
            _ttsProviderChip(p, "minimax", "MiniMax"),
            _ttsProviderChip(p, "custom", "自定义（OpenAI 兼容）"),
          ],
        ),
        const SizedBox(height: 6),
        Text(
          _ttsProvider == "minimax"
              ? "中文拟真度最佳（speech-2.5，按字符计费），需要独立的 MiniMax API Key。"
              : "任意提供语音合成的 OpenAI 兼容端点（/audio/speech），填网关地址、模型名与音色，配对应的 API Key。",
          style: TextStyle(color: p.textMuted, fontSize: 12, height: 1.5),
        ),
        if (_ttsProvider == "custom") ...<Widget>[
          const SizedBox(height: 12),
          _fieldLabel(p, "语音网关地址（OpenAI 兼容）"),
          _buildField(p, controller: _ttsBaseUrl, hint: "https://api.example.com/v1"),
          const SizedBox(height: 12),
          _fieldLabel(p, "语音模型名"),
          _buildField(p, controller: _ttsModel, hint: "如 FunAudioLLM/CosyVoice2-0.5B 或 tts-1"),
          const SizedBox(height: 12),
          _fieldLabel(p, "音色 voice"),
          _buildField(p, controller: _ttsVoice, hint: "如 diana 或 alloy"),
        ],
        const SizedBox(height: 12),
        _fieldLabel(
          p,
          "${_ttsProvider == "minimax" ? "MiniMax" : "语音端点"} API Key${_ttsConfigured ? "（已保存，可改）" : ""}",
        ),
        _buildField(
          p,
          controller: _ttsApiKey,
          hint: _ttsConfigured ? "已配置 ${_ttsKeyTail ?? ""}，留空不改" : (_ttsProvider == "minimax" ? "eyJ..." : "sk-..."),
          obscure: _obscureTtsKey,
          suffixIcon: IconButton(
            icon: Icon(
              _obscureTtsKey
                  ? Icons.visibility_off_outlined
                  : Icons.visibility_outlined,
              size: 18,
              color: p.textMuted,
            ),
            onPressed: () => setState(() => _obscureTtsKey = !_obscureTtsKey),
          ),
        ),
        const SizedBox(height: 16),
        Row(
          children: <Widget>[
            Expanded(
              child: _actionButton(
                p,
                label: "保存",
                busy: _savingTts,
                onPressed: _saveTts,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: _actionButton(
                p,
                label: "试听测试",
                busy: _testingTts,
                onPressed: _ttsConfigured ? _testTts : null,
                secondary: true,
              ),
            ),
          ],
        ),
        if (_ttsMessage != null) ...<Widget>[
          const SizedBox(height: 10),
          Text(
            _ttsMessage!,
            style: TextStyle(
              color: _ttsMessageError
                  ? Theme.of(context).colorScheme.error
                  : p.textSecondary,
              fontSize: 13,
              height: 1.5,
            ),
          ),
        ],
      ],
    );
  }

  // ═══════════════════════════════════════════════
  // 通用小组件
  // ═══════════════════════════════════════════════

  Widget _card(MobilePalette p, {required List<Widget> children}) {
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: 16),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: children,
      ),
    );
  }

  /// 已配置状态角标：绿点 + 密钥尾号；未配置为灰「未配置」。
  Widget _statusChip(MobilePalette p, bool configured, String? keyTail) {
    final Color dot = configured ? const Color(0xFF34C759) : p.textMuted;
    final String label = configured ? "已配置 ${keyTail ?? ""}" : "未配置";
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: dot, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(label, style: TextStyle(color: p.textSecondary, fontSize: 12)),
      ],
    );
  }

  Widget _providerChip(MobilePalette p, String id, String label) {
    final bool selected = _providerId == id;
    return GestureDetector(
      onTap: () => setState(() => _applyProvider(id)),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
        decoration: BoxDecoration(
          color: selected ? p.accent : p.background,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: selected ? p.accent : p.divider),
        ),
        child: Text(
          label,
          style: TextStyle(
            color: selected ? p.onAccent : p.textSecondary,
            fontSize: 13,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
          ),
        ),
      ),
    );
  }

  Widget _ttsProviderChip(MobilePalette p, String id, String label) {
    final bool selected = _ttsProvider == id;
    return GestureDetector(
      onTap: () => setState(() => _ttsProvider = id),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
        decoration: BoxDecoration(
          color: selected ? p.accent : p.background,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: selected ? p.accent : p.divider),
        ),
        child: Text(
          label,
          style: TextStyle(
            color: selected ? p.onAccent : p.textSecondary,
            fontSize: 13,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
          ),
        ),
      ),
    );
  }

  Widget _modelSuggestionChip(MobilePalette p, String modelId) {
    final bool selected = _model.text.trim() == modelId;
    return GestureDetector(
      onTap: () => setState(() => _model.text = modelId),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? p.accent : p.background,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: selected ? p.accent : p.divider),
        ),
        child: Text(
          modelId,
          style: TextStyle(
            color: selected ? p.onAccent : p.textSecondary,
            fontSize: 12,
          ),
        ),
      ),
    );
  }

  Widget _fieldLabel(MobilePalette p, String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text(text,
          style: TextStyle(
              color: p.textPrimary, fontSize: 13, fontWeight: FontWeight.w600)),
    );
  }

  Widget _buildField(
    MobilePalette p, {
    required TextEditingController controller,
    required String hint,
    bool obscure = false,
    Widget? suffixIcon,
  }) {
    return TextField(
      controller: controller,
      obscureText: obscure,
      autocorrect: false,
      enableSuggestions: false,
      style: TextStyle(color: p.textPrimary, fontSize: 14),
      decoration: InputDecoration(
        hintText: hint,
        hintStyle: TextStyle(color: p.textMuted, fontSize: 14),
        filled: true,
        fillColor: p.background,
        contentPadding:
            const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        suffixIcon: suffixIcon,
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.divider),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.divider),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: p.textSecondary),
        ),
      ),
    );
  }

  Widget _actionButton(
    MobilePalette p, {
    required String label,
    required bool busy,
    required VoidCallback? onPressed,
    bool secondary = false,
  }) {
    return SizedBox(
      width: double.infinity,
      height: 44,
      child: secondary
          ? OutlinedButton(
              onPressed: busy ? null : onPressed,
              style: OutlinedButton.styleFrom(
                foregroundColor: p.textPrimary,
                side: BorderSide(color: p.divider),
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(22)),
              ),
              child: _buttonChild(label, busy, p.textSecondary),
            )
          : FilledButton(
              onPressed: busy ? null : onPressed,
              style: FilledButton.styleFrom(
                backgroundColor: p.accent,
                foregroundColor: p.onAccent,
                shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(22)),
              ),
              child: _buttonChild(label, busy, p.onAccent),
            ),
    );
  }

  Widget _buttonChild(String label, bool busy, Color spinnerColor) {
    return busy
        ? SizedBox(
            width: 18,
            height: 18,
            child:
                CircularProgressIndicator(strokeWidth: 2, color: spinnerColor),
          )
        : Text(label,
            style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600));
  }
}
