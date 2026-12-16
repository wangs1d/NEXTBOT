import "dart:async";
import "dart:convert";
import "dart:io";

import "package:audioplayers/audioplayers.dart";
import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:url_launcher/url_launcher.dart";

import "../core/config/api_config.dart";
import "../core/services/access_auth_api.dart";
import "../core/services/cloud_model_binding_api.dart";
import "../core/services/cloud_model_binding_store.dart";
import "../core/services/ws_chat_service.dart";
import "mobile_service_access_cache.dart";
import "mobile_theme.dart";
import "../core/services/nb_http.dart";

/// 手机端「服务接入」页（内测 byok）。
///
/// 模型服务：用户自行填 API Key。单机形态经 PUT /api/service-config 持久化到
/// 服务端（非密钥字段进 data/service-config.json，密钥进加密仓）并即时热生效；
/// 云端多租户形态（GET 回 mode=session-byok）由本机保存三元组、随 WebSocket
/// session.init 上送，服务端按用户加密落盘一份。服务端从不下发完整密钥：
/// GET 只回脱敏尾号，输入框不回填旧值——留空即沿用已存密钥。
///
/// - 模型服务：从 /api/model-providers 目录选服务商（自动带出网关/默认模型），
///   或选「自定义」手填 OpenAI 兼容网关地址 + 模型名 + API Key
/// - 语音合成（TTS，2026-12-16 收口）：由平台统一提供 Breeze 音色，用户不需要
///   配置任何 API Key；从 GET /api/tts/voices 拉取可选音色（带 Breeze 试听链接），
///   点声音直接试听，选中后 PUT /api/tts/voice 按当前用户账号隔离保存，
///   对话中发出的语音消息即使用该音色。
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

  /// 音色试听播放器（只服务本页，与对话语音气泡播放器互不干扰）。
  final AudioPlayer _previewPlayer = AudioPlayer();
  StreamSubscription<void>? _previewCompleteSub;
  int _previewRequestSeq = 0;
  bool _previewLoading = false;

  bool _loading = true;
  bool _hasLoadedData = false;
  String? _error;
  String? _appliedBaseUrl;
  String? _appliedModel;

  /// 服务商目录（GET /api/model-providers；加载失败时仍可手填自定义）。
  List<Map<String, dynamic>> _providers = const <Map<String, dynamic>>[];

  /// 当前选中的服务商 id（目录 id 或 "custom"）。
  String _providerId = "custom";

  /// 平台提供的 Breeze 音色列表（GET /api/tts/voices，含 previewUrl）。
  List<Map<String, dynamic>> _ttsVoices = const <Map<String, dynamic>>[];

  /// 服务端记录的本用户已保存音色。
  String? _ttsSavedVoiceId;

  /// 本页当前勾选的音色（点保存后才写入服务端）。
  String? _ttsDraftVoiceId;

  /// 正在试听的音色 id（null=未试听）。
  String? _playingPreviewVoiceId;

  /// 已配置状态（GET /api/service-config 回显；密钥只含尾号）。
  bool _modelConfigured = false;
  String? _modelKeyTail;

  /// 云端多租户模式（mode=session-byok）：模型 Key 只存本机、随连接上送，
  /// 服务端不接受全站写入（PUT 返回 409），表单以本机 CloudModelBindingStore 为准。
  bool _sessionByok = false;

  /// 服务端已确认的音色（保存失败回滚用）。
  String? _ttsLastConfirmedVoiceId;

  /// 后台保存的待发送音色（连续切换只保留最新一个，串行写服务端防止乱序覆盖）。
  String? _ttsPendingSaveVoiceId;
  bool _ttsBackgroundSaving = false;
  bool _ttsSavedLocally = false;

  bool _savingModel = false;
  bool _savingTts = false;
  String? _modelMessage;
  bool _modelMessageError = false;
  String? _ttsMessage;
  bool _ttsMessageError = false;

  bool _obscureModelKey = true;

  @override
  void initState() {
    super.initState();
    _previewCompleteSub = _previewPlayer.onPlayerComplete.listen((_) {
      if (!mounted) return;
      setState(() {
        _playingPreviewVoiceId = null;
        _previewLoading = false;
      });
    });
    // 首帧直接用本机缓存秒开，网络刷新在后台静默进行（不转圈阻塞）。
    final ServiceAccessSnapshot? cached =
        MobileServiceAccessPrefetch.instance.snapshotForCurrentActor();
    if (cached != null) {
      _applySnapshot(cached, clobberForm: true, notify: false);
    }
    unawaited(_load());
  }

  @override
  void dispose() {
    _previewRequestSeq += 1;
    _baseUrl.dispose();
    _model.dispose();
    _apiKey.dispose();
    _previewCompleteSub?.cancel();
    unawaited(_previewPlayer.stop());
    unawaited(_previewPlayer.dispose());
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
    if (!_hasLoadedData) {
      ServiceAccessSnapshot? cached =
          MobileServiceAccessPrefetch.instance.snapshotForCurrentActor();
      cached ??= await MobileServiceAccessPrefetch.instance.loadDisk();
      if (cached != null &&
          mounted &&
          cached.actorId == ApiConfig.effectiveActorId) {
        _applySnapshot(cached, clobberForm: true);
      }
    }
    if (!_hasLoadedData && mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final Future<ServiceAccessSnapshot?> snapFuture =
          MobileServiceAccessPrefetch.instance.fetchAndStore();
      await CloudModelBindingStore.instance.load();
      final ServiceAccessSnapshot? snap = await snapFuture;
      if (!mounted || snap == null) return;
      // 请求期间切换账号：丢弃本次结果，不把上一账号数据写进当前页面。
      if (snap.actorId != ApiConfig.effectiveActorId) return;
      _applySnapshot(snap, clobberForm: !_hasLoadedData);
    } catch (e) {
      if (!mounted) return;
      if (_hasLoadedData) {
        debugPrint("[ServiceAccess] 后台刷新失败（保留缓存页面）: $e");
        return;
      }
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  /// 把快照应用到页面状态。clobberForm=true 时连表单一起预填；静默刷新时
  /// 若用户已经改过输入框则只更新状态/列表，不覆盖用户正在输入的内容。
  void _applySnapshot(
    ServiceAccessSnapshot snap, {
    required bool clobberForm,
    bool notify = true,
  }) {
    final Map<String, dynamic> cfg = snap.serviceConfig;
    final Map<String, dynamic> modelBlock =
        (cfg["model"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    final CloudModelBindingStore binding = CloudModelBindingStore.instance;
    final bool sessionByok = cfg["mode"] == "session-byok";
    final String? oldSaved = _ttsSavedVoiceId;

    _providers = snap.providers;
    _sessionByok = sessionByok;
    _modelConfigured = modelBlock["configured"] == true;
    _modelKeyTail = modelBlock["keyTail"]?.toString();
    _ttsVoices = snap.ttsVoices;
    if (!_ttsSavedLocally &&
        !_ttsBackgroundSaving &&
        _ttsPendingSaveVoiceId == null) {
      _ttsSavedVoiceId = snap.selectedVoiceId;
      _ttsLastConfirmedVoiceId = snap.selectedVoiceId;
      if (clobberForm ||
          _ttsDraftVoiceId == null ||
          _ttsDraftVoiceId == oldSaved) {
        _ttsDraftVoiceId = snap.selectedVoiceId;
      }
    }
    if (snap.ttsError != null) {
      _ttsMessage = snap.ttsError;
      _ttsMessageError = true;
    } else if (_ttsMessageError) {
      _ttsMessage = null;
      _ttsMessageError = false;
    }
    // 旧版缓存/首次启动兜底：音色列表在就顺手预加载试听音频（已缓存会秒过）。
    if (snap.ttsVoices.isNotEmpty) {
      unawaited(MobileServiceAccessPrefetch.instance.preloadPreviews(
        snap.ttsVoices
            .map((Map<String, dynamic> v) => v["voiceId"]?.toString() ?? ""),
      ));
    }

    final bool formUntouched = clobberForm ||
        (_baseUrl.text == (_appliedBaseUrl ?? "") &&
            _model.text == (_appliedModel ?? ""));
    if (formUntouched) {
      if ((modelBlock["baseUrl"]?.toString() ?? "").isNotEmpty) {
        _baseUrl.text = modelBlock["baseUrl"].toString();
        _model.text = modelBlock["model"]?.toString() ?? "";
        _providerId = modelBlock["providerId"]?.toString() ?? "custom";
      } else {
        _applyProvider(snap.providers.isNotEmpty
            ? snap.providers.first["id"].toString()
            : "custom");
      }
    }
    // 密钥不回传：输入框保持空，占位文案讲清「留空=沿用已存 ****尾号，填了才更换」
    // 云端多租户：模型三元组的唯一副本在本机，表单与角标都以本机为准
    if (sessionByok) {
      _modelConfigured = binding.isConfigured;
      _modelKeyTail = binding.isConfigured ? _tailOf(binding.apiKey!) : null;
      if (formUntouched && binding.isConfigured) {
        _baseUrl.text = binding.baseUrl ?? "";
        _model.text = binding.model ?? "";
        _apiKey.text = binding.apiKey ?? "";
      }
    }
    _appliedBaseUrl = _baseUrl.text;
    _appliedModel = _model.text;
    _hasLoadedData = true;
    _loading = false;
    _error = null;

    if (notify && mounted) {
      setState(() {});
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

  /// 保存音色选择：界面立即生效并写入本机快照，PUT /api/tts/voice 放后台串行同步；
/// 同步失败且期间没有更新的选择时回滚到服务端已确认音色并提示。
  Future<void> _saveTts() async {
    final String? voiceId = _ttsDraftVoiceId;
    if (voiceId == null || voiceId.isEmpty) {
      _setTtsMessage("请先选择一个音色", error: true);
      return;
    }
    if (voiceId == _ttsSavedVoiceId &&
        _ttsPendingSaveVoiceId == null &&
        !_ttsBackgroundSaving) {
      setState(() {
        _ttsMessage = "已保存，对话中的语音将使用这个音色";
        _ttsMessageError = false;
      });
      return;
    }
    // 乐观更新：点击即视为已保存，不转圈等待网络。
    _ttsSavedLocally = true;
    setState(() {
      _savingTts = false;
      _ttsSavedVoiceId = voiceId;
      _ttsMessage = "已保存，对话中的语音将使用这个音色";
      _ttsMessageError = false;
    });
    unawaited(
      MobileServiceAccessPrefetch.instance.rememberSelectedVoice(voiceId),
    );
    _ttsPendingSaveVoiceId = voiceId;
    unawaited(_flushTtsSave());
  }

  Future<void> _flushTtsSave() async {
    if (_ttsBackgroundSaving) return;
    _ttsBackgroundSaving = true;
    try {
      while (true) {
        final String? voiceId = _ttsPendingSaveVoiceId;
        if (voiceId == null) break;
        _ttsPendingSaveVoiceId = null;
        String? err;
        final http.Client client = NbClient();
        try {
          final http.Response res = await client
              .put(
                _authed("/api/tts/voice"),
                headers: _headers,
                body: jsonEncode(<String, dynamic>{"voiceId": voiceId}),
              )
              .timeout(const Duration(seconds: 10));
          final Map<String, dynamic> body =
              jsonDecode(res.body) as Map<String, dynamic>;
          if (!(res.statusCode == 200 && body["ok"] == true)) {
            err =
                body["error"]?.toString() ?? "保存失败（HTTP ${res.statusCode}）";
          }
        } catch (e) {
          err = "保存请求失败：$e";
        } finally {
          client.close();
        }
        if (!mounted) return;
        if (err == null) {
          _ttsLastConfirmedVoiceId = voiceId;
          continue;
        }
        // 期间用户又选了更新的音色：这次失败作废，继续同步最新选择。
        if (_ttsPendingSaveVoiceId != null) continue;
        if (_ttsSavedVoiceId != voiceId) continue;
        final String? rollback = _ttsLastConfirmedVoiceId;
        _ttsSavedLocally = false;
        setState(() {
          _ttsSavedVoiceId = rollback;
          if (_ttsDraftVoiceId == voiceId) {
            _ttsDraftVoiceId = rollback;
          }
          _ttsMessage = rollback == null
              ? "保存失败：$err"
              : "保存失败：$err（已恢复为之前的音色）";
          _ttsMessageError = true;
        });
        if (rollback != null) {
          unawaited(
            MobileServiceAccessPrefetch.instance.rememberSelectedVoice(rollback),
          );
        }
      }
    } finally {
      _ttsBackgroundSaving = false;
    }
  }

  /// 试听音色：音频优先从本机持久缓存直接播放（已预加载），未命中再经本服务
  /// `/api/tts/voices/:id/preview` 拉回并落盘；本地文件播放与语音条同路径。
  Future<void> _togglePreview(String voiceId, String previewUrl) async {
    final int seq = ++_previewRequestSeq;
    if (_playingPreviewVoiceId == voiceId && !_previewLoading) {
      try {
        await _previewPlayer.stop();
      } catch (_) {}
      if (mounted) {
        setState(() {
          _playingPreviewVoiceId = null;
          _previewLoading = false;
        });
      }
      return;
    }
    try {
      await _previewPlayer.stop();
    } catch (_) {}
    if (previewUrl.isEmpty) {
      _setTtsMessage("该音色暂无试听音频", error: true);
      return;
    }
    setState(() {
      _playingPreviewVoiceId = voiceId;
      _previewLoading = true;
      _ttsMessage = null;
    });
    // 按音色 id 持久化到本机缓存：已预加载的音频直接本地播放（无网络等待）。
    try {
      final MobileServiceAccessPrefetch cache =
          MobileServiceAccessPrefetch.instance;
      final File? file = await cache.cachedPreviewFile(voiceId) ??
          await cache.downloadPreview(voiceId);
      if (!mounted || seq != _previewRequestSeq) return;
      if (file == null) throw Exception("试听音频缓存失败");
      await _previewPlayer.play(DeviceFileSource(file.path));
      if (!mounted || seq != _previewRequestSeq) return;
      setState(() => _previewLoading = false);
    } catch (e) {
      if (!mounted || seq != _previewRequestSeq) return;
      setState(() {
        _playingPreviewVoiceId = null;
        _previewLoading = false;
        _ttsMessage = "试听播放失败：$e";
        _ttsMessageError = true;
      });
    }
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
    if (_error != null && !_hasLoadedData) {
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
        if (_loading && !_hasLoadedData)
          const Padding(
            padding: EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: LinearProgressIndicator(minHeight: 2),
          ),
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
          child: Text(
            "模型服务可自行接入；语音合成由平台统一提供，无需配置 API Key，"
            "选一个喜欢的音色即可在对话中使用。",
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
    final bool ready = _ttsVoices.isNotEmpty;
    final bool dirty = _ttsDraftVoiceId != null &&
        _ttsDraftVoiceId != _ttsSavedVoiceId;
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
            _ttsPlatformChip(p, ready),
          ],
        ),
        const SizedBox(height: 10),
        Text(
          "音色由平台提供，无需填写 API Key。点右侧喇叭可试听，"
          "选中后保存，对话里发出的语音就会使用这个音色（仅对当前账号生效）。",
          style: TextStyle(color: p.textMuted, fontSize: 12, height: 1.5),
        ),
        const SizedBox(height: 14),
        if (!ready)
          Row(
            children: <Widget>[
              if (_loading) ...<Widget>[
                const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
                const SizedBox(width: 8),
              ],
              Expanded(
                child: Text(
                  _loading ? "正在加载音色…" : (_ttsMessage ?? "暂无可选音色，请稍后重试"),
                  style: TextStyle(
                    color: _ttsMessageError && !_loading
                        ? Theme.of(context).colorScheme.error
                        : p.textMuted,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
              ),
            ],
          )
        else ...<Widget>[
          for (final Map<String, dynamic> voice in _ttsVoices)
            _voiceTile(p, voice),
          const SizedBox(height: 6),
          _actionButton(
            p,
            label: dirty ? "保存选中的音色" : "保存音色",
            busy: _savingTts,
            onPressed: _ttsDraftVoiceId == null ? null : _saveTts,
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
      ],
    );
  }

  /// 单个音色选项：点整行勾选，右侧按钮试听 Breeze 自带试听音频。
  Widget _voiceTile(MobilePalette p, Map<String, dynamic> voice) {
    final String voiceId = voice["voiceId"]?.toString() ?? "";
    final String name = voice["name"]?.toString() ?? "";
    final String description = voice["description"]?.toString() ?? "";
    final String previewUrl = voice["previewUrl"]?.toString() ?? "";
    final bool selected = _ttsDraftVoiceId == voiceId;
    final bool saved = _ttsSavedVoiceId == voiceId;
    final bool playing = _playingPreviewVoiceId == voiceId;
    final bool loading = playing && _previewLoading;
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () => setState(() => _ttsDraftVoiceId = voiceId),
        child: Container(
          padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
          decoration: BoxDecoration(
            color: selected
                ? p.accent.withValues(alpha: 0.08)
                : p.background,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: selected ? p.accent : p.divider),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              Icon(
                selected
                    ? Icons.radio_button_checked
                    : Icons.radio_button_unchecked,
                size: 20,
                color: selected ? p.accent : p.textMuted,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            name,
                            style: TextStyle(
                              color: p.textPrimary,
                              fontSize: 14,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        if (saved) ...<Widget>[
                          const SizedBox(width: 6),
                          Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 6, vertical: 1),
                            decoration: BoxDecoration(
                              color: p.accent.withValues(alpha: 0.14),
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              "当前使用",
                              style: TextStyle(color: p.accent, fontSize: 10),
                            ),
                          ),
                        ],
                      ],
                    ),
                    if (description.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 3),
                      Text(
                        description,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: p.textMuted,
                          fontSize: 12,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              IconButton(
                tooltip: loading ? "加载试听" : (playing ? "停止试听" : "试听"),
                onPressed: previewUrl.isEmpty
                    ? null
                    : () => unawaited(_togglePreview(voiceId, previewUrl)),
                icon: loading
                    ? SizedBox(
                        width: 22,
                        height: 22,
                        child: CircularProgressIndicator(
                          strokeWidth: 2.2,
                          color: p.accent,
                        ),
                      )
                    : Icon(
                        playing
                            ? Icons.stop_circle_outlined
                            : Icons.play_circle_outline,
                        color: playing ? p.accent : p.textSecondary,
                        size: 28,
                      ),
              ),
            ],
          ),
        ),
      ),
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

  /// 语音合成状态角标：平台统一提供（无用户密钥概念）。
  Widget _ttsPlatformChip(MobilePalette p, bool ready) {
    final Color dot = ready ? const Color(0xFF34C759) : p.textMuted;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: dot, shape: BoxShape.circle),
        ),
        const SizedBox(width: 6),
        Text(ready ? "平台提供" : "暂不可用",
            style: TextStyle(color: p.textSecondary, fontSize: 12)),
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
