import "dart:async";
import "dart:io";
import "dart:isolate";
import "dart:math" show sqrt;
import "dart:typed_data";

import "package:flutter/foundation.dart";
import "package:flutter/services.dart" show MethodChannel, MissingPluginException, rootBundle;
import "package:path_provider/path_provider.dart";
import "package:record/record.dart";
import "package:sherpa_onnx/sherpa_onnx.dart" as sherpa;

/// 手机端输入框「按住说话」的语音识别（2026-12-16 换 X-ASR 定稿，端侧离线）。
///
/// 链路：`record` 取 16k / 单声道 / PCM16 的实时流 → **UI isolate 只做转发**（给
/// 每片打上到达时间戳，原始字节零拷贝送进后台 isolate）→ 后台 isolate 里完成
/// 采样率实测/抽取、转 Float32、喂 sherpa-onnx 的 **Streaming Zipformer**
/// （X-ASR 480ms 中英双语 + 标点，Apache-2.0，可商用）流式解码：边说边出字幕
/// （[onPartial]），松手把最后一段尾部上下文解完再交最终文本（[onFinal]）。
/// 全程不联网、不依赖系统 ASR——用户机器上没有 `RecognitionService` 也照样
/// 能用（原系统识别链路已整体删除）。
///
/// 2026-12-16 提速改造（用户反馈「说完了还在慢慢识别」）：
///  1. 音频 DSP（采样率实测、抽取、PCM16→Float32、音量统计、诊断 wav 落盘）
///     全部挪进识别 isolate，UI 线程只剩转发与上屏，不再碰逐片 PCM；
///  2. 松手先发 `release`：积压音频继续解码但不再为中间态做整句 `getResult`，
///     等录音器停稳（最后一片尾部音频进来）再发 `finish`；
///  3. 推理线程数按**性能核数**（读 cpufreq，最高频 ≥ 80% 的核）而不是逻辑核数：
///     线程数超过大核数时多余线程会落到小核，ORT 每次同步都要等最慢的小核，
///     手机上反而更慢（2–4 线程，上限 4）；
///  4. 每句收尾把真实耗时/滞后写进 `voice_diag/last_voice_stats.txt`，不再只能靠
///     logcat 猜；识别为空时仍落盘 `last_voice_16k.wav` 便于定位。
///
/// 2026-12-16 句尾提前定稿（对齐 X-ASR 官方 live demo）：解码器本身不做端点
/// 检测，原实现要等松手才 finalize，慢机型上说完到出字积压一大段。现在后台
/// isolate 内跑能量 VAD：说过话 + 连续静音满 600ms 就提前 inputFinished 排空
/// 解码、把定稿文本上屏缓存；松手时若没再开口直接取缓存（零等待）。停顿后
/// 又持续说话（≥320ms）则开新流续写，不吞字。
///
/// 2026-12-16 换模型原因：上一版 zh-14M（24MB）是 2023 年的小模型，实测
/// 真实口音 / 嘈杂 / 中英混说场景错误率极高（「根本听不出来在说什么」）。
/// 现在随包的 `assets/asr/x-asr-480`（encoder/decoder/joiner int8 + tokens，
/// 约 169MB）能稳定出带标点的中文与英文词。解码放到独立 isolate，避免
/// 160MB 模型加载与逐块解码卡住 UI 线程；首次使用经原生通道把资源流式
/// 拷到应用目录（Dart rootBundle 一次性读 160MB 会顶高内存峰值）。
class MobileVoiceInput {
  MobileVoiceInput({
    required this.onPartial,
    required this.onFinal,
    required this.onError,
  });

  /// 边说边出的中间结果（最新一版全量文本，不是增量）。
  final ValueChanged<String> onPartial;

  /// 松手后的最终文本；说完没听清则走 [onError]，不会推空串。
  final ValueChanged<String> onFinal;

  /// 识别不可用或出错的人话提示。
  final ValueChanged<String> onError;

  final AudioRecorder _recorder = AudioRecorder();

  /// 模型 + 识别器只建一次：模型约 169MB，每次按住重建纯属浪费。
  Future<void>? _prepare;
  bool _disposed = false;

  /// 诊断文件目录（`voice_diag`）：由主线程解析好传给识别线程，后者自己写盘。
  String _diagDir = "";

  /// 独立识别 isolate：加载模型、建流、音频 DSP 与逐块解码都在里面跑，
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

  /// 最近一句收尾时识别线程回传的统计（耗时/解码/滞后/诊断路径）。
  Map<Object?, Object?>? _finalStats;

  bool get isRunning => _running;

  /// 预热（页面 initState 里 unawaited 调用）：把模型资源流式抄到磁盘 +
  /// 在后台 isolate 建识别器；用户真正按下时不用再等 160MB 加载。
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

  /// 开麦。返回 null 表示已开麦；否则返回「为什么开不了」的人话原因，
  /// 调用方直接展示——不要把这层信息吃掉，否则只能靠猜机型。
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
    _finalStats = null;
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
          // 2026-12-16：改回默认 MIC 音源（不设 androidConfig）。VOICE_RECOGNITION
          // 在部分国产 ROM 上会被系统语音服务占用/静音或改采样率，导致整句识别
          // 为空；默认 MIC 兼容性最好。也不开 autoGain/echoCancel，保持原始 16k PCM。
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

  /// 松手：先通知识别线程「已松手」（积压音频继续解码但不再取中间结果）→
  /// 停麦让缓冲的最后一片音频也进来 → 通知解码器输入结束 → 把尾部上下文解完
  /// → 交最终文本。最终结果为空时退回已累积的中间结果。
  Future<void> stopAndFinalize() async {
    if (_finished) return;
    _finished = true;
    _running = false;
    final int session = _session;

    // 先发 release：识别线程若还在解积压分片，从这一刻起不再为中间态做
    // getResult；松手后的时间只花在把剩余音频解完上。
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

    final Map<Object?, Object?>? stats = _finalStats;
    _finalStats = null;

    text = text.trim();
    if (text.isEmpty) {
      final double secs = _statDouble(stats, "secs");
      final int chunks = _statInt(stats, "chunks");
      final double peakPct = _statDouble(stats, "peakPct");
      final double rmsPct = _statDouble(stats, "rmsPct");
      final int rate = _statInt(stats, "measuredRate");
      final int factor = _statInt(stats, "factor");
      final String decodeError = "${stats?["decodeError"] ?? ""}";
      final String diagPath = "${stats?["diagPath"] ?? ""}";
      final StringBuffer why = StringBuffer(
        "没听清（录音 ${secs.toStringAsFixed(1)}s，分片 $chunks，"
        "峰值 ${peakPct.toStringAsFixed(1)}%，均方根 ${rmsPct.toStringAsFixed(1)}%",
      );
      if (rate >= 0) {
        why.write("，实测采集 ${rate}Hz→归一${factor}x");
      }
      if (decodeError.isNotEmpty) why.write("，解码异常：$decodeError");
      why.write(diagPath.isEmpty ? "）" : "，诊断音频：$diagPath）");
      final String msg = why.toString();
      debugPrint("[voice-hold] $msg");
      onError(msg);
      return;
    }
    onFinal(text);
  }

  /// 上滑取消：丢弃本次收音，不回调任何文本。
  Future<void> cancel() async {
    _finished = true;
    _running = false;
    _audioClosed = true;
    _latest = "";
    _finalStats = null;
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
    _finalStats = null;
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
          _finalStats = msg;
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

  /// 登录页空档期预加载（2026-12-16）：只把 ~169MB 模型资源从 APK 落到应用目录，
  /// 不建识别器 isolate（不把 160MB 模型加载进内存）。Android 原生在独立 IO
  /// 线程分块拷贝、幂等，已就绪秒过；这样登录进主壳后聊天页 prepare() 只剩
  /// 建识别器那一步，首次按住说话更快。
  static Future<void> prewarmModelFiles() async {
    if (!(Platform.isAndroid || Platform.isIOS)) return;
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    try {
      await _ensureModelFiles();
    } catch (e) {
      debugPrint("[voice-hold] 模型资源预落盘失败: $e");
    }
  }

  /// 模型资源落地：Android 走原生分块拷贝（避免 160MB 一次性进 Dart 堆）；
  /// iOS / 无原生通道时退回 rootBundle 拷贝。标记文件带版本号，换模型会自动重抄。
  static Future<String> _ensureModelFiles() async {
    final Directory support = await getApplicationSupportDirectory();
    final String dir = "${support.path}/asr/$_kModelDirName";
    final String legacy = "${support.path}/asr/zh-14M";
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
        unawaited(_removeDirectoryQuietly(legacy));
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
        unawaited(_removeDirectoryQuietly(legacy));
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
    unawaited(_removeDirectoryQuietly(legacy));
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
  /// 解码都在后台识别 isolate 里做。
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

  static int _statInt(Map<Object?, Object?>? m, String key) {
    final Object? v = m?[key];
    if (v is num) return v.toInt();
    return -1;
  }

  static double _statDouble(Map<Object?, Object?>? m, String key) {
    final Object? v = m?[key];
    if (v is num) return v.toDouble();
    return 0;
  }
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

/// 识别器与录音共用的采样率：16k 单声道是这套模型的训练分布。
const int kMobileVoiceSampleRate = 16000;

/// 句尾静音提前定稿（对齐 X-ASR 官方 live demo 的 tail-probe 参数）。
///
/// 官方明确说明「解码器本身不做端点检测，不知道一句话在哪结束」，方案是在
/// 前面接一层能量 VAD：检测到说过话、随后连续静音满 [kTailSilenceMs] 就提前
/// 收句 finalize，把工作摊在说话过程中，而不是等用户松手才一次性排空积压——
/// 这正是「说完了还在慢慢识别」的根因。
const int kTailSilenceMs = 600;

/// 能量门限（16bit PCM 归一化到 [-1,1] 后的 RMS）：高于 [kVoiceRms] 视为
/// 有人在说话，低于 [kSilenceRms] 视为静音；中间滞回带不切换，避免气口/底噪
/// 反复抖动把一句话切碎。官方 tail-probe 用 speech 0.010 / low 0.003。
const double kVoiceRms = 0.010;
const double kSilenceRms = 0.003;

/// 提前定稿后仍可能继续说（用户按住只是停顿了一下）。若静音定稿后又检测到
/// 足够长的语音，就丢弃提前定稿、重新开流从定稿文本继续往后解，避免把后半句
/// 吞掉。用较长的语音窗避免单个字/咳嗽误触发。
const int kResumeVoiceMs = 320;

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

/// 推理线程数：X-ASR 480ms int8 的 encoder 155MB，线程太少追不上实时，但线程数
/// 也**不是越多越好**——线程数一旦超过可用性能核数（还要留核给 UI/录音/音频
/// 通道线程），多出来的线程就会落到小核或被抢占；ORT 的每个并行算子都要等
/// 最慢的那条线程（同步屏障），一条慢线程就能把整步耗时拖垮。故按**性能核数**
/// 选：≥6 核→4，4~5 核→3，其余→2；性能核读不到（SELinux/内核不暴露）时退回
/// 逻辑核数保守估算（8 核→4、6 核→3、其余→2）。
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
const String _kAsrAssetDir = "assets/asr/x-asr-480";

/// 应用私有目录下的模型子目录名。
const String _kModelDirName = "x-asr-480";

/// 缓存标记版本：换模型时改这里，旧的磁盘缓存会被整份重抄。
const String _kModelVersion = "x-asr-480-zh-en-punct-int8-2026-06-05";

/// X-ASR 480ms 流式中英模型四件套（顺序：encoder / decoder / joiner / tokens）。
const List<String> _kModelFiles = <String>[
  "encoder.int8.onnx",
  "decoder.onnx",
  "joiner.int8.onnx",
  "tokens.txt",
];

/// 识别 worker isolate：独占 sherpa-onnx 识别器与流，音频 DSP、采样率实测、
/// 逐块解码、诊断落盘全部在这里跑，UI isolate 不碰 PCM。
///
/// 协议（SendPort 消息 Map）：
///   main → worker: init / start / audio / release / finish / cancel / dispose
///   worker → main: hello / ready / initError / partial / decodeError / final
/// 同一 SendPort 上的消息严格 FIFO：松手时 release → finish、后发的音频不会插队。
Future<void> _asrWorkerMain(SendPort mainPort) async {
  final ReceivePort rx = ReceivePort();
  mainPort.send(<String, dynamic>{"type": "hello", "port": rx.sendPort});

  sherpa.OnlineRecognizer? recognizer;
  sherpa.OnlineStream? stream;
  int currentId = 0;
  String lastPartial = "";
  String diagDir = "";
  int threads = 2;
  int logicalCores = 0;
  int perfCores = 0;

  // 逐句状态
  int startedAtUs = 0;
  int releaseAtUs = 0;
  int lastAudioTUs = 0;
  int? firstPartialAtUs;
  int partialCount = 0;
  int audioChunkCount = 0;
  int decodeUs = 0;
  int decodeSteps = 0;
  int maxStepUs = 0;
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

  // 句尾静音提前定稿（VAD）：只统计归一化后的分片 RMS，不碰 UI isolate。
  bool voiceSeen = false; // 本次按住是否已经出现过语音
  int silenceMs = 0; // 连续静音毫秒（声学时间，按喂进识别器的样本数算）
  int voiceMs = 0; // 连续语音毫秒（定稿后判断是否继续说）
  bool settled = false; // 已提前定稿：松手时直接取缓存文本，不再重复解码
  String settledText = ""; // 已定稿文本前缀，后续流的假设拼在它后面
  int settledAtUs = 0;
  final BytesBuilder postSettleBuf = BytesBuilder(copy: false); // 定稿后的语音缓存

  void releaseStream() {
    stream?.free();
    stream = null;
  }

  void resetSession(int id, int tUs) {
    currentId = id;
    lastPartial = "";
    startedAtUs = tUs > 0 ? tUs : DateTime.now().microsecondsSinceEpoch;
    releaseAtUs = 0;
    lastAudioTUs = 0;
    firstPartialAtUs = null;
    partialCount = 0;
    audioChunkCount = 0;
    decodeUs = 0;
    decodeSteps = 0;
    maxStepUs = 0;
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
    voiceSeen = false;
    silenceMs = 0;
    voiceMs = 0;
    settled = false;
    settledText = "";
    settledAtUs = 0;
    postSettleBuf.clear();
  }

  /// 检测本片 RMS 并推进句尾 VAD 状态。返回本片是否含语音。
  /// RMS 用归一化 float（[−1,1]）算，与官方 tail-probe 的 speech/low 门限一致。
  bool updateVad(Float32List samples) {
    if (samples.isEmpty) return false;
    double sq = 0;
    for (int i = 0; i < samples.length; i++) {
      final double v = samples[i];
      sq += v * v;
    }
    final double rms = sqrt(sq / samples.length);
    final bool voiced = rms >= kVoiceRms;
    if (voiced) {
      voiceSeen = true;
      voiceMs += (samples.length * 1000) ~/ kMobileVoiceSampleRate;
      silenceMs = 0;
    } else if (rms <= kSilenceRms && voiceSeen) {
      silenceMs += (samples.length * 1000) ~/ kMobileVoiceSampleRate;
      voiceMs = 0;
    }
    return voiced;
  }

  /// 句尾静音达标：提前把当前流 inputFinished + 排空解码，取定稿文本上屏并缓存。
  /// 松手时若没有再开口，直接用这份文本，不再重复解码（零积压）。
  void settleTailNow() {
    final sherpa.OnlineRecognizer? r = recognizer;
    final sherpa.OnlineStream? s = stream;
    if (r == null || s == null || settled) return;
    try {
      s.inputFinished();
      while (r.isReady(s)) {
        final Stopwatch step = Stopwatch()..start();
        r.decode(s);
        step.stop();
        decodeUs += step.elapsedMicroseconds;
        if (step.elapsedMicroseconds > maxStepUs) {
          maxStepUs = step.elapsedMicroseconds;
        }
        decodeSteps++;
      }
      final String text = r.getResult(s).text.trim();
      // 续说场景：settledText 是上一段的定稿，本段拼在后面。
      settledText = settledText.isEmpty ? text : "$settledText$text";
      settled = true;
      settledAtUs = DateTime.now().microsecondsSinceEpoch;
      debugPrint(
        "[voice-hold] 句尾静音 ${silenceMs}ms → 提前定稿「$settledText」"
        "（距按住 ${(settledAtUs - startedAtUs) ~/ 1000}ms）",
      );
      if (settledText.isNotEmpty && settledText != lastPartial) {
        lastPartial = settledText;
        partialCount++;
        firstPartialAtUs ??= settledAtUs;
        mainPort.send(<String, dynamic>{
          "type": "partial",
          "id": currentId,
          "text": settledText,
        });
      }
    } catch (e) {
      lastDecodeError = "$e";
      mainPort.send(<String, dynamic>{
        "type": "decodeError",
        "id": currentId,
        "message": "$e",
      });
    }
  }

  /// 归一后的 16k PCM：累计音量统计/诊断音频 → 转 Float32 → 喂识别器 →
  /// 只在真的解了步（未松手）时取中间文本。
  void feedNormalized(Uint8List pcm16) {
    if (pcm16.isEmpty) return;
    pcmDiag.add(pcm16);
    final int count = pcm16.length ~/ 2;
    final Float32List out = Float32List(count);
    final ByteData data = ByteData.sublistView(pcm16);
    for (int i = 0; i < count; i++) {
      final int s = data.getInt16(i * 2, Endian.little);
      out[i] = s / 32768.0;
      final int a = s.abs();
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    sampleTotal += count;
    final bool voiced = updateVad(out);

    // 已提前定稿：静音片不喂解码（流已 inputFinished）；持续说话则视为
    // 「用户按住中途停顿后又开口」，缓存的语音接上、开新流继续解，文本续写。
    if (settled) {
      if (voiced) {
        postSettleBuf.add(pcm16);
        if (voiceMs >= kResumeVoiceMs) {
          final Uint8List resumed = postSettleBuf.takeBytes();
          settled = false;
          settledAtUs = 0;
          voiceMs = 0;
          silenceMs = 0;
          releaseStream();
          stream = recognizer?.createStream();
          if (resumed.isNotEmpty) feedNormalized(resumed);
        }
      }
      return;
    }

    final sherpa.OnlineRecognizer? r = recognizer;
    final sherpa.OnlineStream? s = stream;
    if (r == null || s == null) return;
    try {
      s.acceptWaveform(
        samples: out,
        sampleRate: kMobileVoiceSampleRate,
      );
      bool decoded = false;
      while (r.isReady(s)) {
        final Stopwatch step = Stopwatch()..start();
        r.decode(s);
        step.stop();
        decodeUs += step.elapsedMicroseconds;
        if (step.elapsedMicroseconds > maxStepUs) {
          maxStepUs = step.elapsedMicroseconds;
        }
        decodeSteps++;
        decoded = true;
      }
      // 只有真的解了一步才去取结果；已松手（release）后不再做中间态整句
      // getResult（它在 C++ 侧把 tokens/timestamps 整句序列化），把时间都留给
      // 把积压音频解完。
      if (decoded && !released) {
        final String text = r.getResult(s).text.trim();
        final String shown =
            settledText.isEmpty ? text : "$settledText$text";
        if (shown.isNotEmpty && shown != lastPartial) {
          lastPartial = shown;
          partialCount++;
          firstPartialAtUs ??= DateTime.now().microsecondsSinceEpoch;
          mainPort.send(<String, dynamic>{
            "type": "partial",
            "id": currentId,
            "text": shown,
          });
        }
      }
      // 官方 tail-probe：说过话 + 连续静音满阈值 → 提前收句定稿，把收尾
      // 工作摊到说话过程中，而不是堆到松手那一刻。
      if (!released && voiceSeen && silenceMs >= kTailSilenceMs) {
        settleTailNow();
      }
    } catch (e) {
      lastDecodeError = "$e";
      mainPort.send(<String, dynamic>{
        "type": "decodeError",
        "id": currentId,
        "message": "$e",
      });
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
  /// 主线程在收包瞬间打 tUs 时间戳，不受识别线程排队/积压影响。
  void tryDecideRate({required bool finalize}) {
    if (rateDecided) return;
    final int? t0 = tFirstChunkUs;
    final int chunks = rawChunkCount;
    if (t0 == null || chunks < 2 || tLastChunkUs <= t0) {
      if (finalize) applyFactor(1, null);
      return;
    }
    final double elapsed = (tLastChunkUs - t0) / 1000000.0;
    // 窗口放宽到 ≥0.45s / ≥4 片：平台通道偶发合并投递会让短窗口速率虚高，
    // 0.45s 以上的均值才能压住抖动（16k 误判成 2x 会把语音裁成倍速）。
    if (!finalize && (chunks < 4 || elapsed < 0.45)) return;
    final int chunkSamples = firstChunkBytes ~/ 2;
    final int totalSamples = rawPending.length ~/ 2;
    final int between = totalSamples - chunkSamples;
    if (elapsed <= 0 || between <= 0) {
      if (finalize) applyFactor(1, null);
      return;
    }
    final double rate = between / elapsed;
    // 16k / 32k / 48k 是整数倍关系：按 1.5×16k 分界归到最近的整数倍
    // （夹在 2×–3×）。旧写法要求速率落进窄区间，抖动出界就被当成 1×，
    // 那会把 32k 音频按 16k 喂给模型导致整句报废。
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
        releaseStream();
        recognizer?.free();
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
        final sherpa.OnlineRecognizer rec = sherpa.OnlineRecognizer(
          sherpa.OnlineRecognizerConfig(
            feat: const sherpa.FeatureConfig(
              sampleRate: kMobileVoiceSampleRate,
              featureDim: 80,
            ),
            model: sherpa.OnlineModelConfig(
              transducer: sherpa.OnlineTransducerModelConfig(
                encoder: "$dir/${files[0]}",
                decoder: "$dir/${files[1]}",
                joiner: "$dir/${files[2]}",
              ),
              tokens: "$dir/${files[3]}",
              // X-ASR 是 zipformer2 导出的：写 "zipformer" 会走老加载器并直接抛
              // 「'attention_dims' does not exist in the metadata」。
              modelType: "zipformer2",
              numThreads: threads,
              debug: false,
            ),
            decodingMethod: "greedy_search",
            // 什么时候算说完由「松手」决定，不让端点规则自己切句。
            enableEndpoint: false,
          ),
        );
        recognizer = rec;
        // 预热一步：首次 decode 要初始化 ORT 内存池/算子内核（手机上可达
        // 数百 ms），在页面预热阶段做掉，第一次按住不用额外等。
        try {
          final sherpa.OnlineStream warm = rec.createStream();
          warm.acceptWaveform(
            samples: Float32List(kMobileVoiceSampleRate * 3 ~/ 5),
            sampleRate: kMobileVoiceSampleRate,
          );
          while (rec.isReady(warm)) {
            rec.decode(warm);
          }
          warm.free();
        } catch (_) {}
        mainPort.send(<String, dynamic>{"type": "ready"});
      } catch (e) {
        releaseStream();
        recognizer?.free();
        recognizer = null;
        mainPort.send(<String, dynamic>{
          "type": "initError",
          "message": "$e",
        });
      }
    } else if (type == "start") {
      releaseStream();
      resetSession(
        (raw["id"] as int?) ?? 0,
        (raw["tUs"] as num?)?.toInt() ?? 0,
      );
      stream = recognizer?.createStream();
    } else if (type == "audio") {
      final int id = (raw["id"] as int?) ?? 0;
      if (id != currentId) continue;
      final Object? bytesRaw = raw["bytes"];
      if (bytesRaw is! Uint8List || bytesRaw.length < 2) continue;
      final int tUs =
          (raw["tUs"] as num?)?.toInt() ?? DateTime.now().microsecondsSinceEpoch;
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
        releaseAtUs =
            (raw["tUs"] as num?)?.toInt() ?? DateTime.now().microsecondsSinceEpoch;
      }
    } else if (type == "finish") {
      final int id = (raw["id"] as int?) ?? 0;
      // 极短按住（不足判定窗口）收尾前也要落定倍率并把暂存音频补喂进去。
      if (id == currentId && !rateDecided) {
        tryDecideRate(finalize: true);
      }
      String text = "";
      final sherpa.OnlineRecognizer? r = recognizer;
      final sherpa.OnlineStream? s = stream;
      if (id == currentId && r != null && s != null) {
        try {
          if (settled) {
            // 句尾静音时已定稿并上屏：松手不再重复解码，直接取缓存文本。
            // 只有「定稿后又开口、但不足续说阈值就松手」的尾音需要补解。
            text = settledText;
            final Uint8List tail = postSettleBuf.takeBytes();
            if (tail.isNotEmpty) {
              final sherpa.OnlineStream tailStream = r.createStream();
              final int n = tail.length ~/ 2;
              final Float32List smp = Float32List(n);
              final ByteData bd = ByteData.sublistView(tail);
              for (int i = 0; i < n; i++) {
                final int v = bd.getInt16(i * 2, Endian.little);
                smp[i] = v / 32768.0;
                final int a = v.abs();
                if (a > peak) peak = a;
                sumSq += v * v;
              }
              sampleTotal += n;
              tailStream.acceptWaveform(
                samples: smp,
                sampleRate: kMobileVoiceSampleRate,
              );
              tailStream.inputFinished();
              while (r.isReady(tailStream)) {
                final Stopwatch step = Stopwatch()..start();
                r.decode(tailStream);
                step.stop();
                decodeUs += step.elapsedMicroseconds;
                if (step.elapsedMicroseconds > maxStepUs) {
                  maxStepUs = step.elapsedMicroseconds;
                }
                decodeSteps++;
              }
              final String extra = r.getResult(tailStream).text.trim();
              if (extra.isNotEmpty) {
                text = text.isEmpty ? extra : "$text$extra";
              }
              tailStream.free();
            }
          } else {
            s.inputFinished();
            while (r.isReady(s)) {
              final Stopwatch step = Stopwatch()..start();
              r.decode(s);
              step.stop();
              decodeUs += step.elapsedMicroseconds;
              if (step.elapsedMicroseconds > maxStepUs) {
                maxStepUs = step.elapsedMicroseconds;
              }
              decodeSteps++;
            }
            text = r.getResult(s).text.trim();
          }
        } catch (e) {
          lastDecodeError = "$e";
          mainPort.send(<String, dynamic>{
            "type": "decodeError",
            "id": id,
            "message": "$e",
          });
        }
        releaseStream();
      }
      final int endUs = DateTime.now().microsecondsSinceEpoch;
      final double secs = sampleTotal / kMobileVoiceSampleRate;
      final double peakPct = peak / 32768.0 * 100;
      final double rmsPct = sampleTotal == 0
          ? 0
          : sqrt(sumSq / sampleTotal) / 32768.0 * 100;
      final int avgStepMs =
          decodeSteps == 0 ? 0 : (decodeUs ~/ 1000) ~/ decodeSteps;
      final int firstPartialMs = firstPartialAtUs == null || startedAtUs <= 0
          ? -1
          : (firstPartialAtUs! - startedAtUs) ~/ 1000;
      final int releaseToFinalMs =
          releaseAtUs <= 0 ? -1 : (endUs - releaseAtUs) ~/ 1000;
      final int lagMs = lastAudioTUs <= 0 ? -1 : (endUs - lastAudioTUs) ~/ 1000;
      final int holdMs =
          startedAtUs <= 0 ? 0 : (endUs - startedAtUs) ~/ 1000;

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
        "steps": decodeSteps,
        "avgStepMs": avgStepMs,
        "maxStepMs": maxStepUs ~/ 1000,
        "threads": threads,
        "cores": logicalCores,
        "perfCores": perfCores,
        "holdMs": holdMs,
        "firstPartialMs": firstPartialMs,
        "releaseToFinalMs": releaseToFinalMs,
        "lagMs": lagMs,
        "chunks": audioChunkCount,
        "partials": partialCount,
        "measuredRate": measuredRate?.round() ?? -1,
        "factor": captureFactor,
        "secs": double.parse(secs.toStringAsFixed(2)),
        "peakPct": double.parse(peakPct.toStringAsFixed(1)),
        "rmsPct": double.parse(rmsPct.toStringAsFixed(1)),
        "earlySettled": settled ? 1 : 0,
        "settledMs": settledAtUs <= 0 || startedAtUs <= 0
            ? -1
            : (settledAtUs - startedAtUs) ~/ 1000,
        "decodeError": lastDecodeError,
        "diagPath": diagPath,
      };
      mainPort.send(stats);
      debugPrint(
        "[voice-hold] 耗时：按住 ${holdMs}ms，"
        "首字 ${firstPartialMs < 0 ? "-" : "${firstPartialMs}ms"}，"
        "松手后 $releaseToFinalMs" "ms，"
        "解码 ${decodeUs ~/ 1000}ms/$decodeSteps步(单步均${avgStepMs}ms/最大${maxStepUs ~/ 1000}ms)，"
        "线程 $threads(性能核$perfCores/总核$logicalCores)，"
        "倍率 ${captureFactor}x，滞后 ${lagMs}ms，"
        "提前定稿 ${settled ? "是(${(settledAtUs - startedAtUs) ~/ 1000}ms)" : "否"}",
      );
      // 成功路径也写一份小统计文件（异步，不挡回包）：真机慢的时候直接取文件看
      // 是「解码追不上（decodeMs/步、lagMs 大）」还是「收尾握手慢」。
      unawaited(_writeStatsFile(diagDir, stats));
    } else if (type == "cancel") {
      currentId = (raw["id"] as int?) ?? 0;
      releaseStream();
      rawPending.clear();
      pcmDiag.clear();
      rateDecided = true;
      released = true;
    } else if (type == "dispose") {
      releaseStream();
      recognizer?.free();
      recognizer = null;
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
    sb.writeln("model=x-asr-480");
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
