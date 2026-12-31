import "dart:async";
import "dart:io";
import "dart:isolate";
import "dart:math" show sqrt, log, ln10;
import "dart:typed_data";

import "package:flutter/foundation.dart";
import "package:flutter/services.dart"
    show MethodChannel, MissingPluginException, rootBundle;
import "package:path_provider/path_provider.dart";
import "package:record/record.dart";
import "package:sherpa_onnx/sherpa_onnx.dart" as sherpa;

import "voice_noise_suppressor.dart";

/// 手机端输入框「按住说话」的语音识别（2026-12-18 换 SenseVoice，端侧离线）。
///
/// 链路：`record` 取 16k / 单声道 / PCM16 的实时流 → **UI isolate 只做转发**
/// （原始字节零拷贝送后台 isolate）→ 后台 isolate 完成采样率实测/抽取、转
/// Float32、能量 VAD 切句 → 每个语音段整段喂 sherpa-onnx 的 **SenseVoice**
/// （非自回归，中英日韩粤 + 自带标点，FunASR License）离线识别：段一定稿就
/// 把文本追加缓存，松手把尾段解完交最终文本（[onFinal]）。全程不联网、不依赖
/// 系统 ASR。
///
/// 选非自回归整段识别的原因：真流式 transducer 首字要等首音节 + chunk 收满
/// （~1s 是机制下限），且逐块 decode 在慢机型上积压，「说完还在慢慢解」。
/// SenseVoice 非自回归整段识别，一段（≤8s）通常 100–400ms 出文本，配合 VAD
/// 把工作摊在说话过程中，松手基本零等待；精度也更高。
///
/// 工程调优（逐条都有回归锁，见 test/mobile_composer_voice_layout_test.dart）：
///  1. 音频 DSP（采样率实测、抽取、PCM16→Float32、音量统计、诊断 wav 落盘）
///     全在识别 isolate，UI 线程只转发与上屏；
///  2. **分段识别、文本只追加不改写**：每个语音段独立整段识别，定稿文本
///     `settledText` 只往后拼，已出的字不会被后文推翻（伪流式里跳变最小）；
///  3. 句尾静音 VAD 提前定稿（停 600ms 就切段识别），长句 8s 强制切段，
///     把识别工作摊在说话过程，松手只剩尾段；
///  4. 松手先发 `release`，尾段解完再发 `finish`，不为空闲态做多余识别；
///  5. 推理线程数按**性能核数**（读 cpufreq）选，不让多余线程落到小核拖慢
///     ORT 同步屏障；
///  6. 初始化后跑一次静音预热 decode，首段不掏 ORT 初始化开销；
///  7. 每句真实耗时/滞后写进 `voice_diag/last_voice_stats.txt`，识别为空时
///     落盘 `last_voice_16k.wav` 便于真机定位。
class MobileVoiceInput {
  MobileVoiceInput({
    required this.onPartial,
    required this.onFinal,
    required this.onError,
    this.onLevel,
  });

  /// 按住收音时的实时音量电平回调（0..1，识别 isolate 节流 ~30Hz 回传；
  /// 只读已有 VAD 的 RMS，不另开录音链路，松手/取消即停）。
  final ValueChanged<double>? onLevel;

  /// 边说边出的中间结果（最新一版全量文本，不是增量）。
  final ValueChanged<String> onPartial;

  /// 松手后的最终文本；说完没听清则不回调，不会推空串。
  final ValueChanged<String> onFinal;

  /// 识别不可用或出错时的内部回调（UI 不展示文案，只重置状态）。
  final ValueChanged<String> onError;

  final AudioRecorder _recorder = AudioRecorder();

  /// 模型 + 识别器只建一次：模型约 239MB，每次按住重建纯属浪费。
  Future<void>? _prepare;
  bool _disposed = false;

  /// 诊断文件目录（`voice_diag`）：由主线程解析好传给识别线程，后者自己写盘。
  String _diagDir = "";

  /// 独立识别 isolate：加载模型、建流、音频 DSP 与逐段解码都在里面跑，
  /// 主 isolate 只转发原始 PCM 与展示文本。
  Isolate? _worker;
  ReceivePort? _workerRx;
  SendPort? _workerTx;
  Completer<void>? _workerReady;
  Completer<SendPort>? _hello;
  Completer<String>? _pendingFinal;

  /// 每次按住用一条新的流（session 递增）：上一句的残留下文与在途回调不会串进这一句。
  int _session = 0;
  StreamSubscription<Uint8List>? _audioSub;

  bool _running = false;
  bool _finished = true;
  bool _audioClosed = true;
  String _latest = "";

  bool get isRunning => _running;

  /// 预热（页面 initState 里 unawaited 调用）：把模型资源流式抄到磁盘 +
  /// 在后台 isolate 建识别器；用户真正按下时不用再等 239MB 加载。
  Future<void> prepare() {
    if (!_supported) {
      return Future<void>.error(
        UnsupportedError("端侧语音识别只支持手机端"),
      );
    }
    if (_disposed) return Future<void>.error(StateError("已释放"));
    return _prepare ??= _prepareInternal();
  }

  Future<void> _prepareInternal() async {
    try {
      final String dir = await _ensureModelFiles();
      if (_disposed) throw StateError("已释放");
      _diagDir = await _resolveDiagDirQuietly();
      if (_disposed) throw StateError("已释放");
      await _ensureWorker(dir, _diagDir);
      if (_disposed) {
        _resetWorker();
        throw StateError("已释放");
      }
    } catch (e) {
      _prepare = null;
      _resetWorker();
      rethrow;
    }
  }

  /// 开麦。返回 null 表示已开麦；否则返回失败原因（仅内部日志用，不展示）。
  Future<String?> start() async {
    if (_running) return null;
    try {
      await prepare();
    } catch (e) {
      debugPrint("[voice-hold] 端侧识别模型准备失败: $e");
      // 下次再按重试一次：拷贝/建模失败可能是临时的（存储繁忙、内存吃紧）。
      _prepare = null;
      return "离线语音识别模型没准备好：$e";
    }
    final SendPort? tx = _workerTx;
    if (tx == null) {
      _prepare = null;
      return "离线语音识别初始化失败";
    }

    _session++;
    final int session = _session;
    _latest = "";
    _finished = false;
    _audioClosed = false;
    _running = true;
    tx.send(<String, dynamic>{
      "type": "start",
      "id": session,
      "tUs": _nowUs(),
    });

    try {
      final Stream<Uint8List> audio = await _recorder.startStream(
        const RecordConfig(
          encoder: AudioEncoder.pcm16bits,
          sampleRate: kMobileVoiceSampleRate,
          numChannels: 1,
          // 默认 MIC 音源：VOICE_RECOGNITION 在部分国产 ROM 上会被系统语音
          // 服务占用/静音或改采样率，导致整句识别为空。只开系统自带的降噪
          // 效果（机型支持才生效，不支持则无操作），不开 autoGain/echoCancel；
          // 更重的降噪在识别 isolate 里做 GTCRN + 谱减，不依赖 ROM 实现。
          noiseSuppress: true,
        ),
      );
      _audioSub = audio.listen(
        _onAudio,
        onError: (Object e) {
          debugPrint("[voice-hold] 收音流出错: $e");
          if (!_finished) {
            _finished = true;
            _running = false;
            _audioClosed = true;
            tx.send(<String, dynamic>{"type": "cancel", "id": session});
            unawaited(_stopAudio(discard: true));
            onError("收音中断了，再说一次");
          }
        },
      );
      return null;
    } catch (e) {
      debugPrint("[voice-hold] 开麦失败: $e");
      _running = false;
      _finished = true;
      _audioClosed = true;
      tx.send(<String, dynamic>{"type": "cancel", "id": session});
      return "麦克风打开失败：$e";
    }
  }

  /// 松手：先通知识别线程「已松手」（尾段解完但不再取中间态）→ 停麦让缓冲的
  /// 最后一片音频也进来 → 通知输入结束 → 把尾段整段解完 → 交最终文本。
  Future<void> stopAndFinalize() async {
    if (_finished) return;
    _finished = true;
    _running = false;
    final int session = _session;

    // 先发 release：识别线程从这一刻起不再为分段定稿上屏，时间都留给尾段。
    _workerTx?.send(<String, dynamic>{
      "type": "release",
      "id": session,
      "tUs": _nowUs(),
    });

    // 停麦：停麦过程中流出的最后一片仍会计入收音订阅并转发给识别线程。
    await _stopRecorder();
    _audioClosed = true;

    String text = _latest;
    final SendPort? tx = _workerTx;
    Completer<String>? done;
    if (tx != null) {
      done = Completer<String>();
      _pendingFinal = done;
      tx.send(<String, dynamic>{"type": "finish", "id": session});
    }
    unawaited(_cancelAudioSub());
    if (done != null) {
      try {
        final String finalText =
            await done.future.timeout(const Duration(seconds: 8));
        if (finalText.isNotEmpty) text = finalText;
      } catch (e) {
        debugPrint("[voice-hold] 收尾解码失败: $e");
      }
      if (identical(_pendingFinal, done)) _pendingFinal = null;
    }

    text = text.trim();
    // 用户不要任何报错文案：没听清就静默不发送，不弹提示。
    if (text.isEmpty) return;
    onFinal(text);
  }

  /// 上滑取消：丢弃本次收音，不回调任何文本。
  Future<void> cancel() async {
    _finished = true;
    _running = false;
    _audioClosed = true;
    _latest = "";
    _session++; // 作废所有在途 partial / final 回调
    _failPendingFinal("");
    _workerTx?.send(<String, dynamic>{"type": "cancel", "id": _session});
    await _stopAudio(discard: true);
  }

  void dispose() {
    _disposed = true;
    _prepare = null;
    _finished = true;
    _running = false;
    _audioClosed = true;
    _session++;
    _failPendingFinal("");
    // 先停麦再释放录音器：直接 dispose 会留下一个还占着麦克风的会话音轨。
    unawaited(_stopAudio(discard: true).then((_) => _recorder.dispose()));
    _resetWorker();
  }

  bool get _supported => Platform.isAndroid || Platform.isIOS;

  Future<void> _ensureWorker(String dir, String diagDir) async {
    if (_workerTx != null) return;
    final ReceivePort rx = ReceivePort();
    _workerRx = rx;
    final Completer<SendPort> hello = Completer<SendPort>();
    final Completer<void> ready = Completer<void>();
    // 先挂吞错监听：若线程在 await 挂上之前就异常（completer 带错完成），
    // 不会变成未捕获异步异常；真正的失败仍由下面的 await 捕获并上报。
    unawaited(hello.future.then<void>((_) {}, onError: (Object _) {}));
    unawaited(ready.future.then<void>((_) {}, onError: (Object _) {}));
    _hello = hello;
    _workerReady = ready;
    rx.listen(_onWorkerMessage);
    _worker = await Isolate.spawn<SendPort>(
      _asrWorkerMain,
      rx.sendPort,
      onError: rx.sendPort,
      errorsAreFatal: true,
      debugName: "nextbot-asr-worker",
    );
    final SendPort tx = await hello.future;
    _workerTx = tx;
    tx.send(<String, dynamic>{
      "type": "init",
      "modelDir": dir,
      "files": _kModelFiles,
      "diagDir": diagDir,
    });
    await ready.future;
  }

  void _onWorkerMessage(dynamic msg) {
    // Isolate.spawn(onError:) 送来的是 [error, stackTrace]。
    if (msg is List) {
      final String detail = msg.isEmpty ? "unknown" : "${msg[0]}";
      _failWorker(StateError("识别线程异常: $detail"));
      return;
    }
    if (msg is! Map) return;
    final String type = "${msg["type"]}";
    switch (type) {
      case "hello":
        final SendPort? port = msg["port"] as SendPort?;
        final Completer<SendPort>? h = _hello;
        _hello = null;
        if (port != null && h != null && !h.isCompleted) h.complete(port);
        break;
      case "ready":
        final Completer<void>? r = _workerReady;
        _workerReady = null;
        if (r != null && !r.isCompleted) r.complete();
        break;
      case "initError":
        _failWorker(StateError("${msg["message"] ?? "模型初始化失败"}"));
        break;
      case "level":
        if (_running && !_finished && msg["id"] == _session) {
          final double rms = (msg["rms"] as num?)?.toDouble() ?? 0;
          // 与确认稿一致的映射：dB [-50, -16] → 0..1
          final double db = rms > 1e-7 ? 20 * (log(rms) / ln10) : -80;
          final double level = ((db + 50) / 34).clamp(0.0, 1.0);
          onLevel?.call(level);
        }
        break;
      case "partial":
        if (_running && !_finished && msg["id"] == _session) {
          final String text = "${msg["text"] ?? ""}".trim();
          if (text.isNotEmpty && text != _latest) {
            _latest = text;
            onPartial(text);
          }
        }
        break;
      case "decodeError":
        debugPrint("[voice-hold] 识别解码异常: ${msg["message"] ?? "unknown"}");
        break;
      case "final":
        if (msg["id"] == _session) {
          final Completer<String>? f = _pendingFinal;
          _pendingFinal = null;
          if (f != null && !f.isCompleted) {
            f.complete("${msg["text"] ?? ""}".trim());
          }
        }
        break;
    }
  }

  /// 识别线程异常：把等待方全部叫醒，清掉实例供下次重试。
  void _failWorker(Object error) {
    debugPrint("[voice-hold] $error");
    final Completer<SendPort>? h = _hello;
    _hello = null;
    if (h != null && !h.isCompleted) h.completeError(error);
    final Completer<void>? r = _workerReady;
    _workerReady = null;
    if (r != null && !r.isCompleted) r.completeError(error);
    _failPendingFinal("");
    final bool wasListening = !_finished;
    _finished = true;
    _running = false;
    _audioClosed = true;
    _prepare = null;
    _resetWorker();
    if (wasListening) {
      _session++;
      unawaited(_stopAudio(discard: true));
      onError("语音识别出错了，再说一次");
    }
  }

  void _failPendingFinal(String value) {
    final Completer<String>? f = _pendingFinal;
    _pendingFinal = null;
    if (f != null && !f.isCompleted) f.complete(value);
  }

  void _resetWorker() {
    final Isolate? iso = _worker;
    final ReceivePort? rx = _workerRx;
    final SendPort? tx = _workerTx;
    final Completer<SendPort>? h = _hello;
    final Completer<void>? r = _workerReady;
    _worker = null;
    _workerRx = null;
    _workerTx = null;
    _hello = null;
    _workerReady = null;
    final StateError gone = StateError("识别线程已退出");
    if (h != null && !h.isCompleted) h.completeError(gone);
    if (r != null && !r.isCompleted) r.completeError(gone);
    if (tx != null) {
      try {
        tx.send(<String, dynamic>{"type": "dispose"});
      } catch (_) {}
    }
    rx?.close();
    if (iso != null) {
      Future<void>.delayed(const Duration(milliseconds: 150), () {
        iso.kill(priority: Isolate.immediate);
      });
    }
  }

  /// 登录页空档期预加载：只把 ~239MB 模型资源从 APK 落到应用目录，
  /// 不建识别器 isolate（不把模型加载进内存）。Android 原生在独立 IO
  /// 线程分块拷贝、幂等，已就绪秒过。
  static Future<void> prewarmModelFiles() async {
    if (!(Platform.isAndroid || Platform.isIOS)) return;
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    try {
      await _ensureModelFiles();
    } catch (e) {
      debugPrint("[voice-hold] 模型资源预落盘失败: $e");
    }
  }

  /// 模型资源落地：Android 走原生分块拷贝（避免 239MB 一次性进 Dart 堆）；
  /// iOS / 无原生通道时退回 rootBundle 拷贝。标记文件带版本号，换模型会自动重抄。
  static Future<String> _ensureModelFiles() async {
    final Directory support = await getApplicationSupportDirectory();
    final String dir = "${support.path}/asr/$_kModelDirName";
    // 旧模型缓存（含上一版流式模型与更早的小模型）在新模型就绪后静默清掉，
    // 免得用户磁盘上白占几百 MB。
    final List<String> legacyDirs = <String>[
      "${support.path}/asr/x-asr-480",
      "${support.path}/asr/zh-14M",
    ];
    if (Platform.isAndroid) {
      try {
        await const MethodChannel("nextbot/asr_model").invokeMethod<dynamic>(
          "ensureModel",
          <String, dynamic>{
            "assetDir": _kAsrAssetDir,
            "targetDir": dir,
            "files": _kModelFiles,
            "version": _kModelVersion,
          },
        );
        for (final String old in legacyDirs) {
          unawaited(_removeDirectoryQuietly(old));
        }
        return dir;
      } on MissingPluginException {
        // 旧壳子 / 单测环境没有原生通道：退回下面的 rootBundle 拷贝。
      }
    }

    final File marker = File("$dir/.ready");
    if (await marker.exists() &&
        (await marker.readAsString()).trim() == _kModelVersion) {
      bool intact = true;
      for (final String name in _kModelFiles) {
        final File f = File("$dir/$name");
        if (!await f.exists() || await f.length() == 0) {
          intact = false;
          break;
        }
      }
      if (intact) {
        for (final String old in legacyDirs) {
          unawaited(_removeDirectoryQuietly(old));
        }
        return dir;
      }
    }
    await Directory(dir).create(recursive: true);
    for (final String name in _kModelFiles) {
      final ByteData data = await rootBundle.load("$_kAsrAssetDir/$name");
      await File("$dir/$name").writeAsBytes(
        data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes),
        flush: true,
      );
    }
    await marker.writeAsString(_kModelVersion, flush: true);
    for (final String old in legacyDirs) {
      unawaited(_removeDirectoryQuietly(old));
    }
    return dir;
  }

  /// 诊断目录：Android 用应用外部私有目录（`Android/data/<包名>/files/voice_diag`，
  /// 文件管理器可取，无需存储权限）；取不到就退应用支持目录。
  Future<String> _resolveDiagDirQuietly() async {
    try {
      Directory? base;
      if (Platform.isAndroid) {
        try {
          base = await getExternalStorageDirectory();
        } catch (_) {}
      }
      base ??= await getApplicationSupportDirectory();
      return "${base.path}/voice_diag";
    } catch (_) {
      return "";
    }
  }

  static Future<void> _removeDirectoryQuietly(String path) async {
    try {
      final Directory d = Directory(path);
      if (await d.exists()) await d.delete(recursive: true);
    } catch (_) {}
  }

  /// 只停录音器（停麦过程中最后到达的分片仍走 [_onAudio]）。
  Future<void> _stopRecorder({bool discard = false}) async {
    try {
      if (discard) {
        await _recorder.cancel();
      } else {
        await _recorder.stop();
      }
    } catch (e) {
      debugPrint("[voice-hold] 关麦失败: $e");
    }
  }

  /// 取消收音订阅（不关录音器，收尾路径在发出 finish 后再做）。
  Future<void> _cancelAudioSub() async {
    final StreamSubscription<Uint8List>? sub = _audioSub;
    _audioSub = null;
    try {
      await sub?.cancel();
    } catch (e) {
      debugPrint("[voice-hold] 取消收音订阅失败: $e");
    }
  }

  Future<void> _stopAudio({bool discard = false}) async {
    await _stopRecorder(discard: discard);
    await _cancelAudioSub();
  }

  /// 每个音频分片：UI 线程只打时间戳并转发原始字节（零拷贝），一切 DSP 与
  /// 识别都在后台识别 isolate 里做。
  void _onAudio(Uint8List bytes) {
    final SendPort? tx = _workerTx;
    if (tx == null || _audioClosed || bytes.length < 2) return;
    tx.send(<String, dynamic>{
      "type": "audio",
      "id": _session,
      "tUs": _nowUs(),
      "bytes": bytes,
    });
  }

  int _nowUs() => DateTime.now().microsecondsSinceEpoch;
}

/// 把原生采集流按整数倍抽取回 16k（每 N 个样本取 1 个）。
/// 跨分片保持相位连续——分片样本数未必是倍率的整数倍，不能每片从头取。
class _Pcm16Decimator {
  _Pcm16Decimator(this.factor);

  final int factor;
  int _phase = 0;
  int? _oddByte;

  Uint8List feed(Uint8List chunk) {
    if (factor <= 1) return chunk;
    final BytesBuilder raw = BytesBuilder(copy: false);
    if (_oddByte != null) {
      raw.addByte(_oddByte!);
      _oddByte = null;
    }
    raw.add(chunk);
    final Uint8List bytes = raw.takeBytes();
    if (bytes.isEmpty) return Uint8List(0);
    if (bytes.length.isOdd) _oddByte = bytes.last;
    final int n = bytes.length ~/ 2;
    final ByteData inData = ByteData.sublistView(bytes);
    final ByteData outData = ByteData(n * 2);
    int m = 0;
    for (int i = 0; i < n; i++) {
      if (_phase == 0) {
        outData.setInt16(
          m * 2,
          inData.getInt16(i * 2, Endian.little),
          Endian.little,
        );
        m++;
      }
      _phase = (_phase + 1) % factor;
    }
    return Uint8List.sublistView(outData, 0, m * 2);
  }
}

/// 识别器与录音共用的采样率：16k 单声道是 SenseVoice 的训练分布。
const int kMobileVoiceSampleRate = 16000;

/// 句尾静音提前切段识别：说过话 + 连续静音满 [kTailSilenceMs] 就把当前段
/// 整段送 SenseVoice 定稿，把工作摊在说话过程中，而不是等松手才一次性识别。
const int kTailSilenceMs = 600;

/// 能量门限（16bit PCM 归一化到 [-1,1] 后的 RMS）：高于 [kVoiceRms] 视为
/// 有人在说话，低于 [kSilenceRms] 视为静音；中间滞回带不切换，避免气口/底噪
/// 反复抖动把一句话切碎。
const double kVoiceRms = 0.010;
const double kSilenceRms = 0.003;

/// RMS 幅度转 dBFS（仅诊断统计用，夹住 -100dB 防 log(0)）。
double _rmsToDb(double rms) {
  final double v = rms < 1e-5 ? 1e-5 : rms;
  return 20 * log(v) / ln10;
}

/// 提前定稿后仍可能继续说（用户按住只是停顿了一下）。若静音定稿后又检测到
/// 足够长的语音，就开新段继续识别，把文本续写在定稿后面，不吞字。
const int kResumeVoiceMs = 320;

/// 长句即使不停顿也要切段：SenseVoice 对过长音频识别质量与耗时都变差，
/// 满 [kMaxSegmentMs] 强制定稿当前段、开新段，文本仍连续拼接。
const int kMaxSegmentMs = 8000;

/// 每段识别尾部补的静音样本数（120ms @16k）：给非自回归模型一个干净的
/// 句尾上下文，避免切段太紧把最后半字吃掉。
const int kTailPadSamples = 1920;

/// 读 cpufreq 估算「性能核」数量：最高频 ≥ 全局最高频 80% 的核。
/// 读不到（权限/内核不暴露）返回 0，由 [recommendedAsrThreads] 退回逻辑核数。
int detectPerformanceCores() {
  try {
    final List<int> freqs = <int>[];
    int maxFreq = 0;
    for (int i = 0; i < 32; i++) {
      final File f = File(
        "/sys/devices/system/cpu/cpu$i/cpufreq/cpuinfo_max_freq",
      );
      if (!f.existsSync()) continue;
      final int? khz = int.tryParse(f.readAsStringSync().trim());
      if (khz == null || khz <= 0) continue;
      freqs.add(khz);
      if (khz > maxFreq) maxFreq = khz;
    }
    if (freqs.isEmpty || maxFreq <= 0) return 0;
    int perf = 0;
    for (final int khz in freqs) {
      if (khz * 10 >= maxFreq * 8) perf++;
    }
    return perf;
  } catch (_) {
    return 0;
  }
}

/// 推理线程数：线程数一旦超过可用性能核数（还要留核给 UI/录音/音频通道），
/// 多出来的线程落到小核；ORT 每个并行算子要等最慢线程（同步屏障），一条慢
/// 线程就拖垮整步。故按性能核数选：≥6 核→4，4~5 核→3，其余→2；读不到时
/// 退回逻辑核数保守估算（8 核→4、6 核→3、其余→2）。
int recommendedAsrThreads(int cores, {int performanceCores = 0}) {
  if (performanceCores > 0) {
    if (performanceCores >= 6) return 4;
    if (performanceCores >= 4) return 3;
    return 2;
  }
  if (cores >= 8) return 4;
  if (cores >= 6) return 3;
  return 2;
}

/// 模型资源目录（pubspec `assets` 里登记的同一路径）。
const String _kAsrAssetDir = "assets/asr/sense-voice";

/// 应用私有目录下的模型子目录名。
const String _kModelDirName = "sense-voice";

/// 缓存标记版本：换模型时改这里，旧的磁盘缓存会被整份重抄。
/// 2026-12-30：加入 GTCRN 流式 AI 降噪模型（denoise_gtcrn.onnx，约 0.5MB）。
const String _kModelVersion =
    "sense-voice-zh-en-ja-ko-yue-2024-07-17-int8-2026-12-30-denoise";

/// SenseVoice int8 模型两件套（模型 + tokens）+ GTCRN 降噪模型。
/// GTCRN 来自 sherpa-onnx `speech-enhancement-models` 发布的 gtcrn_simple.onnx
/// （16k 单声道、约 33 万参数，Apache-2.0）。
const List<String> _kModelFiles = <String>[
  "model.int8.onnx",
  "tokens.txt",
  "denoise_gtcrn.onnx",
];

/// 识别 worker isolate：独占 sherpa-onnx 离线识别器，音频 DSP、采样率实测、
/// 分段 VAD、逐段整句识别、诊断落盘全部在这里跑，UI isolate 不碰 PCM。
///
/// 协议（SendPort 消息 Map）：
///   main → worker: init / start / audio / release / finish / cancel / dispose
///   worker → main: hello / ready / initError / partial / decodeError / final
/// 同一 SendPort 上的消息严格 FIFO：松手时 release → finish，后发的音频不会插队。
Future<void> _asrWorkerMain(SendPort mainPort) async {
  final ReceivePort rx = ReceivePort();
  mainPort.send(<String, dynamic>{"type": "hello", "port": rx.sendPort});

  sherpa.OfflineRecognizer? recognizer;
  int currentId = 0;
  String diagDir = "";
  int threads = 2;
  int logicalCores = 0;
  int perfCores = 0;

  // 逐句状态
  int startedAtUs = 0;
  int releaseAtUs = 0;
  int lastAudioTUs = 0;
  int audioChunkCount = 0;
  int segments = 0;
  int decodeUs = 0;
  String lastDecodeError = "";
  bool released = false;
  bool rateDecided = false;
  int captureFactor = 1;
  double? measuredRate;
  int rawChunkCount = 0;
  int firstChunkBytes = 0;
  int? tFirstChunkUs;
  int tLastChunkUs = 0;
  final BytesBuilder rawPending = BytesBuilder(copy: false);
  _Pcm16Decimator? decimator;
  final BytesBuilder pcmDiag = BytesBuilder(copy: false);
  int peak = 0;
  int sumSq = 0;
  int sampleTotal = 0;
  int lastLevelSentAtUs = 0;

  // 分段伪流式状态：一段语音独立整段识别，定稿文本只追加不改写。
  bool voiceSeen = false; // 当前段是否已经出现过语音
  int silenceMs = 0; // 连续静音毫秒（按喂进的 16k 样本数算）
  int voiceMs = 0; // 连续语音毫秒（定稿后判断是否继续说）
  int segmentMs = 0; // 当前段累计时长（长句强制切段）
  bool settled = false; // 当前段已定稿：松手直接取缓存，静音片不再识别
  String settledText = ""; // 所有已定稿段拼接的最终文本前缀
  String lastSentPartial = ""; // 上一次上屏的全量文本（去重）
  int settledAtUs = 0;
  int firstTextAtUs = 0;
  final BytesBuilder segmentPcm = BytesBuilder(copy: false); // 当前段 16k PCM16
  final BytesBuilder postSettleBuf = BytesBuilder(copy: false); // 定稿后续说的语音
  // 与上面两路原始 PCM 同步攒的「已降噪 PCM」（GTCRN 流式或纯 Dart 谱减），
  // 用于送识别前的静音门禁与作为 ASR 输入；原始 PCM 保留作回退。
  final BytesBuilder segmentDenoisePcm = BytesBuilder(copy: false);
  final BytesBuilder postSettleDenoiseBuf = BytesBuilder(copy: false);

  // 实时降噪链路：GTCRN 流式（OnlineSpeechDenoiser，按帧喂保持状态）优先，
  // 模型缺失/加载失败/运行异常时降级为纯 Dart 流式谱减 [dspSuppressor]。
  sherpa.OnlineSpeechDenoiser? onlineDenoiser;
  int denoiseFrameShift = 256;
  bool denoiseBroken = false;
  final List<double> denoiseInput = <double>[];
  final List<double> denoiseOutput = <double>[];
  final VoiceNoiseSuppressor dspSuppressor = VoiceNoiseSuppressor();
  // 原始信号与降噪后信号的滑动底噪：把固定 VAD 门限按环境噪声自适应抬高，
  // 安静环境仍落回 kVoiceRms/kSilenceRms 原阈值（行为不变）。
  final AdaptiveNoiseFloor rawFloor = AdaptiveNoiseFloor(
    baseVoiceRms: kVoiceRms,
    baseSilenceRms: kSilenceRms,
  );
  final AdaptiveNoiseFloor cleanFloor = AdaptiveNoiseFloor(
    baseVoiceRms: kVoiceRms,
    baseSilenceRms: kSilenceRms,
    maxFloorRms: 0.03,
    voiceFactor: 2.2,
    silenceFactor: 1.8,
  );
  double lastAgcGain = 1.0;
  int denoisedSegments = 0;
  String lastDenoiseEngine = "off";

  void resetSession(int id, int tUs) {
    currentId = id;
    startedAtUs = tUs > 0 ? tUs : DateTime.now().microsecondsSinceEpoch;
    releaseAtUs = 0;
    lastAudioTUs = 0;
    audioChunkCount = 0;
    segments = 0;
    decodeUs = 0;
    lastDecodeError = "";
    released = false;
    rateDecided = false;
    captureFactor = 1;
    measuredRate = null;
    rawChunkCount = 0;
    firstChunkBytes = 0;
    tFirstChunkUs = null;
    tLastChunkUs = 0;
    rawPending.clear();
    decimator = null;
    pcmDiag.clear();
    peak = 0;
    sumSq = 0;
    sampleTotal = 0;
    lastLevelSentAtUs = 0;
    voiceSeen = false;
    silenceMs = 0;
    voiceMs = 0;
    segmentMs = 0;
    settled = false;
    settledText = "";
    lastSentPartial = "";
    settledAtUs = 0;
    firstTextAtUs = 0;
    segmentPcm.clear();
    postSettleBuf.clear();
    segmentDenoisePcm.clear();
    postSettleDenoiseBuf.clear();
    denoiseInput.clear();
    denoiseOutput.clear();
    dspSuppressor.reset();
    rawFloor.reset();
    cleanFloor.reset();
    lastAgcGain = 1.0;
    denoisedSegments = 0;
    lastDenoiseEngine = "off";
    try {
      onlineDenoiser?.reset();
    } catch (_) {}
  }

  /// 流式降噪：在线 GTCRN 优先，缺失/异常时退回纯 Dart 谱减。
  /// 返回本次能取到的降噪样本（可能少于输入，差值是模型内部延迟，收尾由
  /// [flushDenoise] 补齐）。
  Float32List streamDenoise(Float32List raw) {
    final sherpa.OnlineSpeechDenoiser? d = onlineDenoiser;
    if (d == null || denoiseBroken) {
      lastDenoiseEngine = "dsp";
      return dspSuppressor.process(raw);
    }
    try {
      for (int i = 0; i < raw.length; i++) {
        denoiseInput.add(raw[i]);
      }
      final int shift = denoiseFrameShift > 0 ? denoiseFrameShift : 256;
      int consumed = 0;
      while (denoiseInput.length - consumed >= shift) {
        final Float32List chunk = Float32List(shift);
        for (int i = 0; i < shift; i++) {
          chunk[i] = denoiseInput[consumed + i];
        }
        consumed += shift;
        final sherpa.DenoisedAudio res = d.run(
          samples: chunk,
          sampleRate: kMobileVoiceSampleRate,
        );
        if (res.samples.isNotEmpty) {
          for (int i = 0; i < res.samples.length; i++) {
            denoiseOutput.add(res.samples[i]);
          }
        }
      }
      if (consumed > 0) denoiseInput.removeRange(0, consumed);
      lastDenoiseEngine = "gtcrn";
      if (denoiseOutput.isEmpty) return Float32List(0);
      final Float32List out = Float32List(denoiseOutput.length);
      for (int i = 0; i < out.length; i++) {
        out[i] = denoiseOutput[i];
      }
      denoiseOutput.clear();
      return out;
    } catch (e) {
      denoiseBroken = true;
      denoiseInput.clear();
      denoiseOutput.clear();
      lastDenoiseEngine = "dsp";
      debugPrint("[voice-hold] GTCRN 流式降噪异常，降级纯 Dart 谱减: $e");
      return dspSuppressor.process(raw);
    }
  }

  /// 收尾：补喂不足一帧的残留样本并 flush 出模型内部延迟的尾部，返回降噪
  /// PCM16（可能为空）。
  Uint8List flushDenoise() {
    final sherpa.OnlineSpeechDenoiser? d = onlineDenoiser;
    if (d == null || denoiseBroken) return Uint8List(0);
    try {
      final int shift = denoiseFrameShift > 0 ? denoiseFrameShift : 256;
      if (denoiseInput.isNotEmpty) {
        final Float32List chunk = Float32List(shift);
        for (int i = 0; i < denoiseInput.length && i < shift; i++) {
          chunk[i] = denoiseInput[i];
        }
        denoiseInput.clear();
        final sherpa.DenoisedAudio res = d.run(
          samples: chunk,
          sampleRate: kMobileVoiceSampleRate,
        );
        if (res.samples.isNotEmpty) {
          for (int i = 0; i < res.samples.length; i++) {
            denoiseOutput.add(res.samples[i]);
          }
        }
      }
      final sherpa.DenoisedAudio tail = d.flush();
      if (tail.samples.isNotEmpty) {
        for (int i = 0; i < tail.samples.length; i++) {
          denoiseOutput.add(tail.samples[i]);
        }
      }
      if (denoiseOutput.isEmpty) return Uint8List(0);
      final Float32List out = Float32List(denoiseOutput.length);
      for (int i = 0; i < out.length; i++) {
        out[i] = denoiseOutput[i];
      }
      denoiseOutput.clear();
      return float32ToPcm16(out);
    } catch (e) {
      denoiseBroken = true;
      return Uint8List(0);
    }
  }

  /// 用本片降噪后的样本推进 VAD 状态（同时参考原始片 RMS），返回是否含语音。
  ///
  /// 门限两路取「或 / 与」：噪声环境下原始底噪被 [rawFloor] 抬高、降噪后
  /// 底噪被 [cleanFloor] 抬高，任一路判到语音就算有声；只有两路都落到底噪
  /// 以下才累计静音，中间滞回带维持原语义不切换。安静房间两个 floor 都接近
  /// 0，阈值退化回 kVoiceRms / kSilenceRms，与原行为一致。
  bool updateVad(Float32List samples, double rawRms) {
    if (samples.isEmpty) return false;
    final double rms = computeRms(samples);
    if (!released) {
      final int nowUs = DateTime.now().microsecondsSinceEpoch;
      if (nowUs - lastLevelSentAtUs >= 33000) {
        lastLevelSentAtUs = nowUs;
        mainPort.send(<String, dynamic>{
          "type": "level",
          "id": currentId,
          "rms": rms,
        });
      }
    }
    final bool voiced =
        rawRms >= rawFloor.voiceThreshold || rms >= cleanFloor.voiceThreshold;
    final bool quiet = rawRms <= rawFloor.silenceThreshold &&
        rms <= cleanFloor.silenceThreshold;
    if (voiced) {
      voiceSeen = true;
      voiceMs += (samples.length * 1000) ~/ kMobileVoiceSampleRate;
      silenceMs = 0;
    } else if (quiet && voiceSeen) {
      silenceMs += (samples.length * 1000) ~/ kMobileVoiceSampleRate;
      voiceMs = 0;
    }
    return voiced;
  }

  /// 把一段 16k PCM16 整段送 SenseVoice 识别，返回去空白后的文本。
  /// [denoisedPcm] 是同段经 GTCRN/谱减处理的音频（可选）：用于静音门禁和
  /// 优先作为识别输入。每段独立 16k 短音频，非自回归一次 decode 出文本。
  String recognizePcm(Uint8List pcm, {Uint8List? denoisedPcm}) {
    final sherpa.OfflineRecognizer? r = recognizer;
    if (r == null || pcm.isEmpty) return "";
    // 静音幻觉门禁：SenseVoice 是生成式模型，喂纯静音/底噪会"幻觉"出
    // 「yeah」等填充词——按住不说话再松手就会误发。嘈杂环境里原始 RMS 会被
    // 底噪顶过线，所以用同段「降噪后」的音频判：整段 RMS 低于静音门限直接
    // 返回空，根本不进模型；再要求有足够时长的有效语音帧（≥80ms），拦住
    // 开头未收敛的噪声尖峰和偶然的底噪波动。
    final Uint8List gatePcm =
        (denoisedPcm != null && denoisedPcm.isNotEmpty) ? denoisedPcm : pcm;
    final Float32List gateSamples = pcm16ToFloat32(gatePcm);
    final double segRms = computeRms(gateSamples);
    if (segRms < kSilenceRms) return "";
    final double activeGate =
        (cleanFloor.floorRms * 1.8).clamp(kSilenceRms * 2.0, kVoiceRms * 2.5);
    if (!hasSpeechActivity(
      gateSamples,
      activeRms: activeGate,
      sampleRate: kMobileVoiceSampleRate,
      minActiveMs: 80,
    )) {
      return "";
    }
    try {
      // 优先用降噪后的语音送识别；降噪把它压得过狠（大概率环境里并没有语音
      // 或模型误伤）时退回原声，宁可让 ASR 自己判也不吞字。
      Float32List smp = pcm16ToFloat32(pcm);
      if (denoisedPcm != null && denoisedPcm.isNotEmpty) {
        final Float32List clean = pcm16ToFloat32(denoisedPcm);
        final double cleanRms = computeRms(clean);
        final double rawRms = computeRms(smp);
        if (cleanRms >= rawRms * 0.12) {
          smp = clean;
          denoisedSegments++;
        }
      }
      // 识别前 AGC：把远讲/小声的语音拉回模型熟悉的电平（目标 RMS 0.08），
      // 峰值限幅不削波；已够响的信号不会被推过满量程。
      lastAgcGain = applyVoiceAgc(
        smp,
        targetRms: 0.08,
        maxGain: 6.0,
        minGain: 0.5,
        peakCeiling: 0.95,
      );
      // 尾部补静音：给句尾一个干净上下文，防切段太紧丢字。
      final Float32List smpPadded = Float32List(smp.length + kTailPadSamples);
      smpPadded.setRange(0, smp.length, smp);
      final sherpa.OfflineStream s = r.createStream();
      try {
        s.acceptWaveform(
            samples: smpPadded, sampleRate: kMobileVoiceSampleRate);
        final Stopwatch sw = Stopwatch()..start();
        r.decode(s);
        sw.stop();
        decodeUs += sw.elapsedMicroseconds;
        segments++;
        return r.getResult(s).text.trim();
      } finally {
        s.free();
      }
    } catch (e) {
      lastDecodeError = "$e";
      mainPort.send(<String, dynamic>{
        "type": "decodeError",
        "id": currentId,
        "message": "$e",
      });
      return "";
    }
  }

  /// 句尾静音 / 长句到时：把当前段整段识别，定稿文本追加到 [settledText]，
  /// 通过 partial 上屏（UI 层可选择是否展示）。文本只追加不改写。
  void settleSegmentNow() {
    if (settled) return;
    final Uint8List pcm = segmentPcm.takeBytes();
    final Uint8List denoised = segmentDenoisePcm.takeBytes();
    segmentMs = 0;
    final String text = recognizePcm(pcm, denoisedPcm: denoised);
    if (text.isNotEmpty) {
      settledText = settledText.isEmpty ? text : "$settledText$text";
      settledAtUs = DateTime.now().microsecondsSinceEpoch;
      if (firstTextAtUs == 0) firstTextAtUs = settledAtUs;
      debugPrint(
        "[voice-hold] 段定稿「$text」→ 累计「$settledText」"
        "（距按住 ${(settledAtUs - startedAtUs) ~/ 1000}ms，"
        "静音 ${silenceMs}ms）",
      );
      // 松手（release）后不再上屏中间态，把时间留给尾段收尾。
      if (!released && settledText != lastSentPartial) {
        lastSentPartial = settledText;
        mainPort.send(<String, dynamic>{
          "type": "partial",
          "id": currentId,
          "text": settledText,
        });
      }
    }
    settled = true;
    silenceMs = 0;
    voiceMs = 0;
  }

  /// 归一后的 16k PCM：累计音量统计/诊断音频 → 实时降噪（GTCRN/谱减）→
  /// 用降噪后信号推进 VAD → 原始 PCM 与降噪 PCM 同步攒进当前段，静音达标
  /// 或长句到时即整段定稿（识别优先吃降噪后的音频）。
  void feedNormalized(Uint8List pcm16) {
    if (pcm16.isEmpty) return;
    pcmDiag.add(pcm16);
    final int count = pcm16.length ~/ 2;
    final Float32List out = pcm16ToFloat32(pcm16);
    // 音量统计保持原始麦信号口径（诊断/电平兼容旧口径）。
    final ByteData data = ByteData.sublistView(pcm16);
    for (int i = 0; i < count; i++) {
      final int s = data.getInt16(i * 2, Endian.little);
      final int a = s.abs();
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    sampleTotal += count;
    final double rawRms = computeRms(out);
    rawFloor.push(rawRms, count);

    // 实时降噪：GTCRN 流式优先，模型缺失/异常时自动降级纯 Dart 谱减。
    final Float32List clean = streamDenoise(out);
    final double cleanRms = computeRms(clean);
    final Uint8List cleanBytes =
        clean.isEmpty ? Uint8List(0) : float32ToPcm16(clean);
    final bool voiced = clean.isNotEmpty ? updateVad(clean, rawRms) : false;
    // 降噪后的底噪只在「非语音帧」更新：持续说话时不能让 p15 被语音抬高，
    // 否则嘈杂/小声说话时 cleanFloor 会跟着涨、把门限抬到语音头上。
    if (clean.isNotEmpty && !voiced) {
      cleanFloor.push(cleanRms, clean.length);
    }

    // 已定稿：静音片不攒不识别；持续说话则视为「按住中途停顿后又开口」，
    // 缓存的语音（原始+降噪两路）接上、开新段继续识别，文本续写在已定稿后面。
    if (settled) {
      if (voiced) {
        postSettleBuf.add(pcm16);
        if (cleanBytes.isNotEmpty) postSettleDenoiseBuf.add(cleanBytes);
        if (voiceMs >= kResumeVoiceMs) {
          final Uint8List resumed = postSettleBuf.takeBytes();
          final Uint8List resumedClean = postSettleDenoiseBuf.takeBytes();
          settled = false;
          settledAtUs = 0;
          voiceMs = 0;
          silenceMs = 0;
          segmentMs = 0;
          segmentPcm.add(resumed);
          segmentDenoisePcm.add(resumedClean);
          segmentMs += resumed.length ~/ 2 ~/ 16;
        }
      }
      return;
    }

    segmentPcm.add(pcm16);
    if (cleanBytes.isNotEmpty) segmentDenoisePcm.add(cleanBytes);
    segmentMs += count ~/ 16;
    // 说过话 + 连续静音满阈值 → 提前定稿，把收尾工作摊到说话过程中。
    if (voiceSeen && silenceMs >= kTailSilenceMs) {
      settleSegmentNow();
    } else if (voiceSeen && segmentMs >= kMaxSegmentMs) {
      // 长句强制切段，避免一段过长拖慢识别/掉精度。
      settleSegmentNow();
    }
  }

  void applyFactor(int factor, double? measured) {
    rateDecided = true;
    captureFactor = factor;
    measuredRate = measured;
    decimator = _Pcm16Decimator(factor);
    debugPrint(
      "[voice-hold] 采集速率实测 "
      "${measured == null ? "未知" : measured.toStringAsFixed(0)}Hz → "
      "归一系数 $factor（目标 $kMobileVoiceSampleRate Hz）",
    );
    if (rawPending.isNotEmpty) {
      final Uint8List pending = rawPending.takeBytes();
      final Uint8List normalized = decimator!.feed(pending);
      if (normalized.isNotEmpty) feedNormalized(normalized);
    }
  }

  /// 实测采集速率（按满片到达节奏）：第 1 片到第 N 片经过 t 秒、共 N 片，
  /// 这段时间装进 N-1 片音频，故 rate ≈ (总样本数 - 单片样本数) / t。
  void tryDecideRate({required bool finalize}) {
    if (rateDecided) return;
    final int? t0 = tFirstChunkUs;
    final int chunks = rawChunkCount;
    if (t0 == null || chunks < 2 || tLastChunkUs <= t0) {
      if (finalize) applyFactor(1, null);
      return;
    }
    final double elapsed = (tLastChunkUs - t0) / 1000000.0;
    // 窗口放宽到 ≥0.45s / ≥4 片：平台通道偶发合并投递会让短窗口速率虚高。
    if (!finalize && (chunks < 4 || elapsed < 0.45)) return;
    final int chunkSamples = firstChunkBytes ~/ 2;
    final int totalSamples = rawPending.length ~/ 2;
    final int between = totalSamples - chunkSamples;
    if (elapsed <= 0 || between <= 0) {
      if (finalize) applyFactor(1, null);
      return;
    }
    final double rate = between / elapsed;
    // 16k / 32k / 48k 是整数倍关系：按 1.5×16k 分界归到最近的整数倍。
    int factor = 1;
    if (rate >= 1.5 * kMobileVoiceSampleRate) {
      factor = (rate / kMobileVoiceSampleRate).round().clamp(2, 3);
    }
    applyFactor(factor, rate);
  }

  await for (final dynamic raw in rx) {
    if (raw is! Map) continue;
    final String type = "${raw["type"]}";
    if (type == "init") {
      try {
        final String dir = "${raw["modelDir"]}";
        final List<String> files =
            (raw["files"] as List<dynamic>).cast<String>();
        diagDir = "${raw["diagDir"] ?? ""}";
        logicalCores = Platform.numberOfProcessors;
        perfCores = detectPerformanceCores();
        threads = recommendedAsrThreads(
          logicalCores,
          performanceCores: perfCores,
        );
        debugPrint(
          "[voice-hold] 识别器初始化：线程 $threads（性能核 $perfCores / 逻辑核 $logicalCores）",
        );
        sherpa.initBindings();
        recognizer?.free();
        final sherpa.OfflineRecognizer rec = sherpa.OfflineRecognizer(
          sherpa.OfflineRecognizerConfig(
            feat: const sherpa.FeatureConfig(
              sampleRate: kMobileVoiceSampleRate,
              featureDim: 80,
            ),
            model: sherpa.OfflineModelConfig(
              senseVoice: sherpa.OfflineSenseVoiceModelConfig(
                model: "$dir/${files[0]}",
                // 空串 = 模型自动检测语种（zh/en/ja/ko/yue），保留中英混说。
                language: "",
                // ITN：数字/标点规范化，语音输入直接可用。
                useInverseTextNormalization: true,
              ),
              tokens: "$dir/${files[1]}",
              numThreads: threads,
              debug: false,
            ),
          ),
        );
        recognizer = rec;
        // 预热一步：首次 decode 要初始化 ORT 内存池/算子内核（手机上可达
        // 数百 ms），在页面预热阶段做掉，第一段语音不用额外等。
        try {
          final sherpa.OfflineStream warm = rec.createStream();
          warm.acceptWaveform(
            samples: Float32List(kMobileVoiceSampleRate ~/ 2),
            sampleRate: kMobileVoiceSampleRate,
          );
          rec.decode(warm);
          warm.free();
        } catch (_) {}
        // GTCRN 流式 AI 降噪（与识别同一个 sherpa-onnx 原生库，单线程即可）。
        // 放在识别器之后加载：模型缺失/加载失败只降级（不会挡住语音输入），
        // 运行时由纯 Dart 谱减兜底。
        try {
          String denoiseFile = "";
          for (final String f in files) {
            if (f.contains("denoise")) {
              denoiseFile = f;
              break;
            }
          }
          final String denoisePath = "$dir/$denoiseFile";
          if (denoiseFile.isNotEmpty && File(denoisePath).existsSync()) {
            sherpa.initBindings();
            onlineDenoiser?.free();
            final sherpa.OnlineSpeechDenoiser den = sherpa.OnlineSpeechDenoiser(
              sherpa.OnlineSpeechDenoiserConfig(
                model: sherpa.OfflineSpeechDenoiserModelConfig(
                  gtcrn: sherpa.OfflineSpeechDenoiserGtcrnModelConfig(
                    model: denoisePath,
                  ),
                  numThreads: 1,
                  debug: false,
                ),
              ),
            );
            try {
              final int shift = den.frameShiftInSamples;
              if (shift > 0) denoiseFrameShift = shift;
            } catch (_) {}
            // 预热一帧：把 ORT 内存池/算子内核初始化摊到页面预热阶段。
            try {
              den.run(
                samples: Float32List(denoiseFrameShift),
                sampleRate: kMobileVoiceSampleRate,
              );
              den.reset();
            } catch (_) {}
            onlineDenoiser = den;
            denoiseBroken = false;
            debugPrint(
              "[voice-hold] GTCRN 流式降噪就绪（frameShift=$denoiseFrameShift）",
            );
          } else {
            debugPrint("[voice-hold] 未找到 GTCRN 降噪模型，使用纯 Dart 谱减兜底");
          }
        } catch (e) {
          onlineDenoiser?.free();
          onlineDenoiser = null;
          debugPrint("[voice-hold] GTCRN 降噪初始化失败，降级纯 Dart 谱减: $e");
        }
        lastSentPartial = "";
        mainPort.send(<String, dynamic>{"type": "ready"});
      } catch (e) {
        recognizer?.free();
        recognizer = null;
        mainPort.send(<String, dynamic>{
          "type": "initError",
          "message": "$e",
        });
      }
    } else if (type == "start") {
      resetSession(
        (raw["id"] as int?) ?? 0,
        (raw["tUs"] as num?)?.toInt() ?? 0,
      );
    } else if (type == "audio") {
      final int id = (raw["id"] as int?) ?? 0;
      if (id != currentId) continue;
      final Object? bytesRaw = raw["bytes"];
      if (bytesRaw is! Uint8List || bytesRaw.length < 2) continue;
      final int tUs = (raw["tUs"] as num?)?.toInt() ??
          DateTime.now().microsecondsSinceEpoch;
      lastAudioTUs = tUs;
      audioChunkCount++;
      if (!rateDecided) {
        if (rawChunkCount == 0) {
          firstChunkBytes = bytesRaw.length;
          tFirstChunkUs = tUs;
        }
        rawChunkCount++;
        tLastChunkUs = tUs;
        rawPending.add(bytesRaw);
        tryDecideRate(finalize: false);
      } else {
        final Uint8List normalized = decimator!.feed(bytesRaw);
        if (normalized.isNotEmpty) feedNormalized(normalized);
      }
    } else if (type == "release") {
      if (((raw["id"] as int?) ?? 0) == currentId) {
        released = true;
        releaseAtUs = (raw["tUs"] as num?)?.toInt() ??
            DateTime.now().microsecondsSinceEpoch;
      }
    } else if (type == "finish") {
      final int id = (raw["id"] as int?) ?? 0;
      // 极短按住（不足判定窗口）收尾前也要落定倍率并把暂存音频补喂进去。
      if (id == currentId && !rateDecided) {
        tryDecideRate(finalize: true);
      }
      String text = settledText;
      if (id == currentId) {
        // 尾段：当前未定稿段 + 定稿后续说的语音，合并整段识别一次。
        // 整段从没检测到语音（按住不说话）直接跳过：既省一次无谓 decode，
        // 也杜绝生成式模型对纯静音幻觉出「yeah」导致误发。
        // 先把流式降噪模型内部缓着的尾部样本冲出来，补进对应缓冲。
        final Uint8List flushClean = flushDenoise();
        if (flushClean.isNotEmpty) {
          if (settled) {
            postSettleDenoiseBuf.add(flushClean);
          } else {
            segmentDenoisePcm.add(flushClean);
          }
        }
        final BytesBuilder tail = BytesBuilder(copy: false);
        tail.add(segmentPcm.takeBytes());
        tail.add(postSettleBuf.takeBytes());
        final BytesBuilder tailClean = BytesBuilder(copy: false)
          ..add(segmentDenoisePcm.takeBytes())
          ..add(postSettleDenoiseBuf.takeBytes());
        final Uint8List tailBytes = tail.toBytes();
        final Uint8List tailCleanBytes = tailClean.toBytes();
        if (tailBytes.isNotEmpty && (voiceSeen || settledText.isNotEmpty)) {
          final String extra = recognizePcm(
            tailBytes,
            denoisedPcm: tailCleanBytes,
          );
          if (extra.isNotEmpty) {
            text = text.isEmpty ? extra : "$text$extra";
          }
        }
      }
      final int endUs = DateTime.now().microsecondsSinceEpoch;
      final double secs = sampleTotal / kMobileVoiceSampleRate;
      final double peakPct = peak / 32768.0 * 100;
      final double rmsPct =
          sampleTotal == 0 ? 0 : sqrt(sumSq / sampleTotal) / 32768.0 * 100;
      final int firstPartialMs = firstTextAtUs <= 0 || startedAtUs <= 0
          ? -1
          : (firstTextAtUs - startedAtUs) ~/ 1000;
      final int releaseToFinalMs =
          releaseAtUs <= 0 ? -1 : (endUs - releaseAtUs) ~/ 1000;
      final int lagMs = lastAudioTUs <= 0 ? -1 : (endUs - lastAudioTUs) ~/ 1000;
      final int holdMs = startedAtUs <= 0 ? 0 : (endUs - startedAtUs) ~/ 1000;

      // 诊断 wav 只在识别为空时落盘：成功路径不等磁盘 I/O，文本直出。
      String diagPath = "";
      if (text.isEmpty && id == currentId && pcmDiag.isNotEmpty) {
        diagPath = await _writeDiagWav(diagDir, pcmDiag.toBytes());
      }

      final Map<String, Object?> stats = <String, Object?>{
        "type": "final",
        "id": id,
        "text": text,
        "decodeMs": decodeUs ~/ 1000,
        "segments": segments,
        "threads": threads,
        "cores": logicalCores,
        "perfCores": perfCores,
        "holdMs": holdMs,
        "firstPartialMs": firstPartialMs,
        "releaseToFinalMs": releaseToFinalMs,
        "lagMs": lagMs,
        "chunks": audioChunkCount,
        "measuredRate": measuredRate?.round() ?? -1,
        "factor": captureFactor,
        "secs": double.parse(secs.toStringAsFixed(2)),
        "peakPct": double.parse(peakPct.toStringAsFixed(1)),
        "rmsPct": double.parse(rmsPct.toStringAsFixed(1)),
        "settledMs": settledAtUs <= 0 || startedAtUs <= 0
            ? -1
            : (settledAtUs - startedAtUs) ~/ 1000,
        "decodeError": lastDecodeError,
        "diagPath": diagPath,
        "denoise": lastDenoiseEngine,
        "denoisedSegments": denoisedSegments,
        "agcGain": double.parse(lastAgcGain.toStringAsFixed(2)),
        "rawFloorDb": double.parse(
          _rmsToDb(rawFloor.floorRms).toStringAsFixed(1),
        ),
        "cleanFloorDb": double.parse(
          _rmsToDb(cleanFloor.floorRms).toStringAsFixed(1),
        ),
      };
      mainPort.send(stats);
      debugPrint(
        "[voice-hold] 耗时：按住 ${holdMs}ms，"
        "首字 ${firstPartialMs < 0 ? "-" : "${firstPartialMs}ms"}，"
        "松手后 $releaseToFinalMs"
        "ms，"
        "整段解码 ${decodeUs ~/ 1000}ms/$segments 段，"
        "线程 $threads(性能核$perfCores/总核$logicalCores)，"
        "倍率 ${captureFactor}x，滞后 ${lagMs}ms",
      );
      unawaited(_writeStatsFile(diagDir, stats));
    } else if (type == "cancel") {
      currentId = (raw["id"] as int?) ?? 0;
      segmentPcm.clear();
      postSettleBuf.clear();
      segmentDenoisePcm.clear();
      postSettleDenoiseBuf.clear();
      denoiseInput.clear();
      denoiseOutput.clear();
      rawPending.clear();
      pcmDiag.clear();
      rateDecided = true;
      released = true;
    } else if (type == "dispose") {
      recognizer?.free();
      recognizer = null;
      try {
        onlineDenoiser?.free();
      } catch (_) {}
      onlineDenoiser = null;
      rx.close();
      break;
    }
  }
}

/// 把本次按住的归一后 16k/mono/16bit PCM 写成 wav（识别为空时供真机定位）。
Future<String> _writeDiagWav(String dir, Uint8List pcm) async {
  if (dir.isEmpty || pcm.isEmpty) return "";
  try {
    final Directory d = Directory(dir);
    await d.create(recursive: true);
    final File f = File("${d.path}/last_voice_16k.wav");
    final int len = pcm.length;
    final ByteData h = ByteData(44);
    void ascii(int off, String s) {
      for (int i = 0; i < s.length; i++) {
        h.setUint8(off + i, s.codeUnitAt(i));
      }
    }

    ascii(0, "RIFF");
    h.setUint32(4, 36 + len, Endian.little);
    ascii(8, "WAVE");
    ascii(12, "fmt ");
    h.setUint32(16, 16, Endian.little);
    h.setUint16(20, 1, Endian.little); // PCM
    h.setUint16(22, 1, Endian.little); // mono
    h.setUint32(24, kMobileVoiceSampleRate, Endian.little);
    h.setUint32(28, kMobileVoiceSampleRate * 2, Endian.little);
    h.setUint16(32, 2, Endian.little);
    h.setUint16(34, 16, Endian.little);
    ascii(36, "data");
    h.setUint32(40, len, Endian.little);
    final BytesBuilder wav = BytesBuilder(copy: false)
      ..add(h.buffer.asUint8List())
      ..add(pcm);
    await f.writeAsBytes(wav.takeBytes(), flush: true);
    return f.path;
  } catch (e) {
    debugPrint("[voice-hold] 诊断音频保存失败: $e");
    return "";
  }
}

/// 写最近一句的耗时/统计到 `voice_diag/last_voice_stats.txt`，供真机取证。
Future<void> _writeStatsFile(String dir, Map<String, Object?> stats) async {
  if (dir.isEmpty) return;
  try {
    final Directory d = Directory(dir);
    await d.create(recursive: true);
    final StringBuffer sb = StringBuffer();
    sb.writeln("time=${DateTime.now().toIso8601String()}");
    sb.writeln("model=sense-voice-int8");
    stats.forEach((String k, Object? v) {
      if (k == "type" || k == "text") return;
      sb.writeln("$k=$v");
    });
    await File("${d.path}/last_voice_stats.txt").writeAsString(
      sb.toString(),
    );
  } catch (e) {
    debugPrint("[voice-hold] 统计文件写入失败: $e");
  }
}
