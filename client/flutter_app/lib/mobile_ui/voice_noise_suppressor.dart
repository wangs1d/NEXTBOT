import "dart:math" as math;
import "dart:typed_data";

// 手机端「按住说话」的轻量实时降噪 / 电平归一 / 自适应底噪（纯 Dart）。
//
// 背景：识别走的是端侧 SenseVoice，但嘈杂环境（餐馆、街道、商场）里原始
// 麦信号有两个硬伤：
//   1) 底噪 RMS 经常高过固定 VAD 门限（0.010），能量 VAD 永远判「在说话」，
//      句子切不开，整段噪声送进生成式模型 → 识别飘、乱补字/幻觉；
//   2) 远讲或小声时语音电平偏低，模型信噪比不够。
//
// 整条前端的数值统一收在 [VoiceFrontEndConfig]（唯一真源），监测链路统一收在
// [VoiceActivityMonitor]，调用方不再自己拼门限、拼判定：
//   - VoiceNoiseSuppressor：流式 STFT 维纳滤波（最小统计噪声估计 +
//     判决引导先验 SNR + 增益平滑），逐帧压掉平稳/慢变底噪。输出只用于
//     VAD 判段、电平显示与降级兜底识别；原始 PCM 仍单独保留送后续强降噪。
//   - VoiceActivityMonitor：一片降噪后样本进来，一次走完「原始/降噪两路
//     自适应底噪 → 流式监听 AGC → 三路 VAD 判定（原门限 / 降噪门限 /
//     连续确认后的软语音）」，对外只给一个 [VoiceActivity] 结果（含电平条
//     口径的放大后 RMS）。
//   - StreamingVoiceAgc：降噪后、VAD/电平**之前**的流式监听 AGC（WebRTC
//     AGC2 思路）：只放大语音帧、不放大噪声（噪声天花板 = 放大后底噪不许
//     越过 VAD 语音门限）、增益限速（attack/release）不抽吸、峰值限幅。
//   - applyVoiceAgc：送识别前的段级响度归一（活动帧 RMS 对齐目标 + 峰值
//     限幅），把小声「放大」到模型训练分布内，已够响的信号不会被推到削波；
//     只看活动帧，段首/段尾停顿不会把增益顶虚。
//   - AdaptiveNoiseFloor：滑动分位数底噪估计，用来把 VAD 门限按环境噪声
//     自适应抬高（安静场景仍回到原固定门限）。
//   - hasSpeechActivity：降噪后语音段的活动时长门禁，纯噪声段不进模型。
//
// 分工对应主流做法：实时链路（通话/对讲）用带 VAD 门控与限速的帧级 AGC
// 供监测；ASR 前端用整段/活动帧响度归一；系统层 autoGain 保持关闭（ROM
// 行为不可控，会和这里的 AGC 叠成两级）。

/// 语音前端统一参数（唯一真源）。
///
/// 「按住说话」整条链路的数值都从这里取：流式降噪后的 VAD 门限、原始/降噪
/// 两路自适应底噪、流式监听 AGC（噪声天花板 = [voiceRms] ×
/// [monitorNoiseCeilingFactor]）、软语音判定、识别前段级 AGC、静音活动门禁。
/// 组件与调用方不再各自写默认值或另算同一含义的门限——改这里全链路生效。
class VoiceFrontEndConfig {
  VoiceFrontEndConfig._();

  // ---- 能量 VAD 基础门限（16bit PCM 归一化到 [-1,1] 后的 RMS）----
  /// ≥ [voiceRms] 判语音、≤ [silenceRms] 判静音，中间滞回带不切换。
  static const double voiceRms = 0.010;
  static const double silenceRms = 0.003;

  // ---- 软语音（确认后的小声）判定 ----
  /// 放大前降噪信号 ≥ max([softVoiceRms], 降噪底噪 × [softVoiceFloorFactor])
  /// 且放大后 ≥ [voiceRms]、且流式 AGC 已连续确认真语音，才算语音。
  static const double softVoiceRms = 0.0045;
  static const double softVoiceFloorFactor = 1.8;

  // ---- 自适应底噪估计 ----
  static const double rawFloorVoiceFactor = 2.2;
  static const double rawFloorSilenceFactor = 1.8;
  static const double rawFloorMaxRms = 0.06;
  static const double cleanFloorVoiceFactor = 2.2;
  static const double cleanFloorSilenceFactor = 1.8;
  static const double cleanFloorMaxRms = 0.03;
  static const int floorWindowSamples = 24000; // 1.5s @16k
  static const int floorUpdateIntervalSamples = 2400; // 150ms
  static const double floorPercentile = 0.15;

  // ---- 流式监听 AGC ----
  static const int sampleRate = 16000;
  static const double monitorTargetRms = 0.08;
  static const double monitorMaxGainDb = 15.0;
  static const double monitorMinGain = 1.0;
  static const double monitorAttackDbPerSec = 24.0;
  static const double monitorReleaseDbPerSec = 6.0;

  /// 放大后底噪的上限 = [voiceRms] × 该系数（0.009，略低于语音门限留余量）。
  static const double monitorNoiseCeilingFactor = 0.9;
  static const double monitorNoiseCeilingRms =
      voiceRms * monitorNoiseCeilingFactor;
  static const double speechGateFactor = 2.5;
  static const double speechGateMinRms = 0.006;
  static const double speechConfirmMs = 160.0;
  static const double speechHoldMs = 150.0;

  /// 候选帧之间的允许间隙：音节间低谷（≤该时长）不扣确认证据，超时才按
  /// [speechEvidenceDecay] 衰减——避免说话时自然的音节起伏把确认卡死，
  /// 而单次短促噪声（<speechConfirmMs）照样攒不够。
  static const double speechGapMs = 200.0;
  static const double speechEvidenceDecay = 2.0;
  static const double speechLevelTauMs = 200.0;
  static const double speechLevelLeakMs = 900.0;
  static const double peakCeiling = 0.95;

  // ---- 识别前段级 AGC ----
  static const double segmentTargetRms = 0.08;
  static const double segmentMaxGain = 8.0;
  static const double segmentMinGain = 0.5;

  // ---- 识别静音门禁 ----
  static const int minActiveMs = 80;
  static const double activeGateMinFactor = 2.0; // silenceRms × 该系数
  static const double activeGateMaxFactor = 2.5; // voiceRms × 该系数

  /// 送识别时降噪音频至少保留原声 RMS 的比例，压过头就退回原声。
  static const double denoisedRetainRatio = 0.12;
}

/// 把 16bit PCM 小端字节解成 [-1, 1) 的 Float32（零拷贝不可行，按段分配）。
Float32List pcm16ToFloat32(Uint8List pcm16) {
  final int count = pcm16.length ~/ 2;
  final Float32List out = Float32List(count);
  if (count == 0) return out;
  final ByteData bd = ByteData.sublistView(pcm16);
  for (int i = 0; i < count; i++) {
    out[i] = bd.getInt16(i * 2, Endian.little) / 32768.0;
  }
  return out;
}

/// Float32 [-1, 1] 转 16bit PCM 小端字节（超界做硬限幅）。
Uint8List float32ToPcm16(Float32List samples) {
  final ByteData bd = ByteData(samples.length * 2);
  for (int i = 0; i < samples.length; i++) {
    final double v = samples[i];
    final int s = (v.clamp(-1.0, 1.0) * 32767.0).round();
    bd.setInt16(i * 2, s, Endian.little);
  }
  return bd.buffer.asUint8List();
}

/// 均方根（[-1,1] 归一化幅度）。
double computeRms(Float32List samples) {
  final int n = samples.length;
  if (n == 0) return 0;
  double sq = 0;
  for (int i = 0; i < n; i++) {
    final double v = samples[i];
    sq += v * v;
  }
  return math.sqrt(sq / n);
}

/// 识别前自动增益（段级响度归一）：把整段语音的**活动帧** RMS 拉到
/// [targetRms]（默认 [VoiceFrontEndConfig.segmentTargetRms]），并保证峰值
/// 不削波。
///
/// 只统计活动帧（帧 RMS ≥ 0.25 × 帧 RMS 的 90 分位）：按住说话常带段首
/// 停顿/气口，按整段 RMS 估会把停顿算进去、增益顶到上限顺带放大底噪；
/// 活动帧口径与整句响度一致，停顿不再拉低电平估计。
///
/// 参数都可省，省略时取 [VoiceFrontEndConfig] 的统一值。
/// 返回实际施加的线性增益（1 表示未改）。原地修改 [samples]。
/// 增益上下限 [minGain]..[maxGain]：纯静音段不会被放大成噪声，已经很响的
/// 信号最多压到 [minGain]，峰值再受 [peakCeiling] 约束。
double applyVoiceAgc(
  Float32List samples, {
  double? targetRms,
  double? maxGain,
  double? minGain,
  double? peakCeiling,
}) {
  final double target = targetRms ?? VoiceFrontEndConfig.segmentTargetRms;
  final double gainCap = maxGain ?? VoiceFrontEndConfig.segmentMaxGain;
  final double gainFloor = minGain ?? VoiceFrontEndConfig.segmentMinGain;
  final double ceiling = peakCeiling ?? VoiceFrontEndConfig.peakCeiling;
  final int n = samples.length;
  if (n == 0) return 1;
  // 20ms 帧活动电平估计（16k 域下 320 点；其它采样率只是窗口略变，不影响）。
  const int frameLen = 320;
  double activeRms = 0;
  if (n >= frameLen) {
    final List<double> frameRms = <double>[];
    for (int start = 0; start + frameLen <= n; start += frameLen) {
      double sq = 0;
      for (int i = start; i < start + frameLen; i++) {
        final double v = samples[i];
        sq += v * v;
      }
      frameRms.add(math.sqrt(sq / frameLen));
    }
    frameRms.sort();
    final double p90 = frameRms[((frameRms.length - 1) * 0.9).round()];
    if (p90 >= 1e-6) {
      final double gate = p90 * 0.25;
      double sqSum = 0;
      int activeFrames = 0;
      for (final double r in frameRms) {
        if (r >= gate) {
          sqSum += r * r;
          activeFrames++;
        }
      }
      if (activeFrames > 0) activeRms = math.sqrt(sqSum / activeFrames);
    }
  }
  if (activeRms < 1e-6) activeRms = computeRms(samples);
  if (activeRms < 1e-5) return 1;
  double gain = (target / activeRms).clamp(gainFloor, gainCap);
  double peak = 0;
  for (int i = 0; i < n; i++) {
    final double a = samples[i].abs();
    if (a > peak) peak = a;
  }
  if (peak > 1e-6 && peak * gain > ceiling) {
    gain = ceiling / peak;
  }
  if ((gain - 1.0).abs() < 0.02) return 1;
  for (int i = 0; i < n; i++) {
    samples[i] = (samples[i] * gain).clamp(-0.99, 0.99);
  }
  return gain;
}

/// 流式监听 AGC（WebRTC AGC2 思路的纯 Dart 轻量实现，降噪后、VAD/电平前）。
///
/// 与段级 [applyVoiceAgc] 的分工：这里是**实时**链路（电平条 + VAD 软语音
/// 判定），要的是「真实说话才放大、且小声也看得见」；识别输入仍走段级
/// 归一，避免实时增益的限速/滞回拖累识别。只放大**确认为真语音**的信号：
///   0. **连续语音确认**（本轮硬约束：不能一点小声音就放大）：放大前帧
///      RMS ≥ max(底噪 × [speechGateFactor], [speechGateMinRms]) 只算
///      「候选帧」，候选证据须积满 [speechConfirmMs]（默认 160ms）才置
///      `speechConfirmed` 并允许抬增益；音节间 ≤ [speechGapMs] 的自然
///      低谷挂起不扣证据，超时才按 [speechEvidenceDecay] 衰减。点击、
///      磕碰、衣袖摩擦、呼吸这类几十 ms 的短促声攒不够时长，增益保持
///      1.0 不动。停声超过 [speechHoldMs] 立即撤销确认，再开口要重新
///      确认——句尾尾声不会靠着上一句的高增益被放大；
///   1. **语音门控**：确认后也只在候选帧上更新语音电平，噪声帧不涨增益，
///      增益只按 [releaseDbPerSec] 往回收——只放大语音、不放底噪；
///   2. **噪声天花板**（AGC2 的 max output noise level）：增益 ≤
///      [noiseCeilingRms] / 底噪（[VoiceFrontEndConfig.monitorNoiseCeilingRms]
///      = 语音门限 × 0.9），放大后的底噪不会越过 VAD 语音门限，监视放大
///      与 VAD 判段互不打架；
///   3. **限速**：[attackDbPerSec]（默认 24 dB/s，约 0.6s 到位）/
///      [releaseDbPerSec]（6 dB/s），逐块线性渐变，不抽吸、不爆音；
///   4. **峰值限幅**：[peakCeiling] 处硬限，不削波。
/// 增益上限 [maxGainDb]（默认 15 dB，手机近讲+降噪后足够；AGC2 的 30 dB
/// 是给远场通话的）。确认后首帧直接以该帧电平初始化，0.2s 左右到位。
class StreamingVoiceAgc {
  StreamingVoiceAgc({
    this.sampleRate = VoiceFrontEndConfig.sampleRate,
    this.targetRms = VoiceFrontEndConfig.monitorTargetRms,
    this.maxGainDb = VoiceFrontEndConfig.monitorMaxGainDb,
    this.minGain = VoiceFrontEndConfig.monitorMinGain,
    this.attackDbPerSec = VoiceFrontEndConfig.monitorAttackDbPerSec,
    this.releaseDbPerSec = VoiceFrontEndConfig.monitorReleaseDbPerSec,
    this.noiseCeilingRms = VoiceFrontEndConfig.monitorNoiseCeilingRms,
    this.peakCeiling = VoiceFrontEndConfig.peakCeiling,
    this.speechGateFactor = VoiceFrontEndConfig.speechGateFactor,
    this.speechGateMinRms = VoiceFrontEndConfig.speechGateMinRms,
    this.speechConfirmMs = VoiceFrontEndConfig.speechConfirmMs,
    this.speechHoldMs = VoiceFrontEndConfig.speechHoldMs,
    this.speechGapMs = VoiceFrontEndConfig.speechGapMs,
    this.speechEvidenceDecay = VoiceFrontEndConfig.speechEvidenceDecay,
    this.speechLevelTauMs = VoiceFrontEndConfig.speechLevelTauMs,
    this.speechLevelLeakMs = VoiceFrontEndConfig.speechLevelLeakMs,
  });

  final int sampleRate;
  final double targetRms;
  final double maxGainDb;

  /// 不衰减语音（≥1.0）；压响由段级 [applyVoiceAgc] 收尾。
  final double minGain;
  final double attackDbPerSec;
  final double releaseDbPerSec;

  /// 放大后底噪的上限（默认 = 语音门限 × 0.9 = 0.009，给噪声起伏留余量）。
  final double noiseCeilingRms;
  final double peakCeiling;

  /// 候选语音门控：放大前帧 RMS ≥ 底噪 × 该系数才算候选帧。
  final double speechGateFactor;

  /// 候选语音门控的绝对下限：安静房里底噪接近 0 时，低于此值的小声音
  /// （呼吸、摩擦）不算候选语音。
  final double speechGateMinRms;

  /// 确认为「真语音」所需的连续候选时长（ms）。
  final double speechConfirmMs;

  /// 停声多久（ms）撤销确认，再开口需重新确认。
  final double speechHoldMs;

  /// 候选帧间允许的间隙（ms），期间不扣确认证据。
  final double speechGapMs;

  /// 间隙超过 [speechGapMs] 后候选证据的衰减倍率（相对流逝时长）。
  final double speechEvidenceDecay;

  /// 语音电平估计的平滑时间常数。
  final double speechLevelTauMs;

  /// 非语音帧上语音电平记忆的衰减时间常数（AGC2 的 level estimator leak）。
  final double speechLevelLeakMs;

  double get maxGain => math.pow(10.0, maxGainDb / 20.0).toDouble();

  /// 当前线性增益（1.0 = 未放大）。
  double gain = 1.0;

  /// 放大前的语音电平估计（RMS，0 = 还没听到语音）。
  double speechLevelRms = 0;

  bool _confirmed = false;
  double _candidateMs = 0;
  double _gapMs = 0;
  double _silenceMs = 0;

  /// 是否已确认为真语音（连续候选帧达标且未停声超时）。VAD 的软语音
  /// 分支只在确认后才允许生效，避免小声音把判段带敏感。
  bool get speechConfirmed => _confirmed;

  void reset() {
    gain = 1.0;
    speechLevelRms = 0;
    _confirmed = false;
    _candidateMs = 0;
    _gapMs = 0;
    _silenceMs = 0;
  }

  /// [clean] 是降噪后、放大前的样本；[noiseFloorRms] 是同一阶段的底噪估计
  /// （pre-AGC，通常传 `cleanFloor.floorRms`）。返回放大后的新列表。
  Float32List process(Float32List clean, {double noiseFloorRms = 0}) {
    final int n = clean.length;
    if (n == 0) return clean;
    final double dt = n / sampleRate;
    final double dtMs = dt * 1000;
    final double frameRms = computeRms(clean);

    // 0) 连续语音确认：候选帧积攒证据；音节间短低谷（≤ speechGapMs）挂起
    //    不扣证据（否则自然音节起伏会把确认卡死），间隙超时才快速衰减。
    final double speechGate =
        math.max(noiseFloorRms * speechGateFactor, speechGateMinRms);
    final bool candidate = frameRms >= speechGate;
    if (candidate) {
      _candidateMs += dtMs;
      _gapMs = 0;
      _silenceMs = 0;
      if (!_confirmed && _candidateMs >= speechConfirmMs) _confirmed = true;
    } else {
      _silenceMs += dtMs;
      _gapMs += dtMs;
      if (_gapMs > speechGapMs) {
        _candidateMs = math.max(0.0, _candidateMs - speechEvidenceDecay * dtMs);
      }
      if (_confirmed && _silenceMs >= speechHoldMs) {
        _confirmed = false;
        _candidateMs = 0;
      }
    }

    // 1) 语音门控：确认后仍只吃候选帧的电平；确认前 speechLevel 不更新，
    //    小声音不会把语音电平记忆垫高、也不会让增益起步。
    if (_confirmed && candidate) {
      if (speechLevelRms <= 1e-6) {
        speechLevelRms = frameRms;
      } else {
        final double a = 1 - math.exp(-dtMs / speechLevelTauMs);
        speechLevelRms += a * (frameRms - speechLevelRms);
      }
    } else if (speechLevelRms > 1e-6) {
      speechLevelRms *= math.exp(-dtMs / speechLevelLeakMs);
      if (speechLevelRms < 1e-5) speechLevelRms = 0;
    }

    // 2) 目标增益 + 噪声天花板：未确认 → desired=1，增益按 release 速率
    //    回落；已确认的停顿挂起期内保持目标增益（音节间 40~100ms 的谷不
    //    抽吸），挂起超时撤销确认后立即回落，不靠上一句的增益续放大。
    double desired = minGain;
    if (_confirmed && speechLevelRms > 1e-5) {
      desired = (targetRms / speechLevelRms).clamp(minGain, maxGain);
    }
    if (noiseFloorRms > 1e-6) {
      final double cap =
          (noiseCeilingRms / noiseFloorRms).clamp(1.0, maxGain).toDouble();
      if (desired > cap) desired = cap;
    }

    // 3) 限速：dB 域按每块时长限制步长，再变回线性。
    final double wantDb = 20 * (math.log(desired) / math.ln10);
    final double nowDb = 20 * (math.log(gain) / math.ln10);
    final double maxUp = attackDbPerSec * dt;
    final double maxDown = releaseDbPerSec * dt;
    double stepDb = wantDb - nowDb;
    if (stepDb > maxUp) stepDb = maxUp;
    if (stepDb < -maxDown) stepDb = -maxDown;
    final double oldGain = gain;
    gain = (gain * math.pow(10.0, stepDb / 20.0)).clamp(minGain, maxGain);

    // 4) 块内线性渐变施加 + 峰值限幅。
    final Float32List out = Float32List(n);
    final double span = n > 1 ? n - 1 : 1;
    final double dg = gain - oldGain;
    for (int i = 0; i < n; i++) {
      final double g = oldGain + dg * (i / span);
      final double v = clean[i] * g;
      out[i] = v.clamp(-peakCeiling, peakCeiling).toDouble();
    }
    return out;
  }
}

/// 判断降噪后的语音段里是否有足够时长的「真语音」。
///
/// 单看整段 RMS 会被开头几十毫秒未收敛的噪声带偏；按 [frameMs] 分帧统计
/// RMS ≥ [activeRms] 的累计时长，达到 [minActiveMs] 才算有效语音段。
bool hasSpeechActivity(
  Float32List denoised, {
  double activeRms = VoiceFrontEndConfig.voiceRms,
  int sampleRate = VoiceFrontEndConfig.sampleRate,
  int frameMs = 20,
  int minActiveMs = VoiceFrontEndConfig.minActiveMs,
}) {
  final int frameLen = sampleRate * frameMs ~/ 1000;
  if (frameLen <= 0 || denoised.length < frameLen) return false;
  int activeMs = 0;
  for (int start = 0; start + frameLen <= denoised.length; start += frameLen) {
    double sq = 0;
    for (int i = start; i < start + frameLen; i++) {
      final double v = denoised[i];
      sq += v * v;
    }
    if (math.sqrt(sq / frameLen) >= activeRms) {
      activeMs += frameMs;
      if (activeMs >= minActiveMs) return true;
    }
  }
  return false;
}

/// 原始（未降噪）信号的滑动底噪估计：最近 [windowSamples] 内 RMC 的
/// [percentile] 分位，每 [updateIntervalSamples] 重算一次。
///
/// 用分位数而不是最小值/均值：既不会被偶发远小于底噪的静默片带偏，
/// 也不会被持续说话拉高（语音有音节起伏，分位数仍落在底噪附近）。
class AdaptiveNoiseFloor {
  /// 原始（未降噪）信号一路：默认参数取 [VoiceFrontEndConfig.rawFloor*]。
  AdaptiveNoiseFloor({
    this.baseVoiceRms = VoiceFrontEndConfig.voiceRms,
    this.baseSilenceRms = VoiceFrontEndConfig.silenceRms,
    this.maxFloorRms = VoiceFrontEndConfig.rawFloorMaxRms,
    this.voiceFactor = VoiceFrontEndConfig.rawFloorVoiceFactor,
    this.silenceFactor = VoiceFrontEndConfig.rawFloorSilenceFactor,
    this.windowSamples = VoiceFrontEndConfig.floorWindowSamples,
    this.updateIntervalSamples = VoiceFrontEndConfig.floorUpdateIntervalSamples,
    this.percentile = VoiceFrontEndConfig.floorPercentile,
  });

  /// 降噪后一路：上限更低（[VoiceFrontEndConfig.cleanFloorMaxRms]）、倍率单独
  /// 标定（降噪后底噪更平稳），其余窗口/分位与原始路一致。
  AdaptiveNoiseFloor.clean({
    this.baseVoiceRms = VoiceFrontEndConfig.voiceRms,
    this.baseSilenceRms = VoiceFrontEndConfig.silenceRms,
    this.maxFloorRms = VoiceFrontEndConfig.cleanFloorMaxRms,
    this.voiceFactor = VoiceFrontEndConfig.cleanFloorVoiceFactor,
    this.silenceFactor = VoiceFrontEndConfig.cleanFloorSilenceFactor,
    this.windowSamples = VoiceFrontEndConfig.floorWindowSamples,
    this.updateIntervalSamples = VoiceFrontEndConfig.floorUpdateIntervalSamples,
    this.percentile = VoiceFrontEndConfig.floorPercentile,
  });

  final double baseVoiceRms;
  final double baseSilenceRms;
  final double maxFloorRms;
  final double voiceFactor;
  final double silenceFactor;
  final int windowSamples;
  final int updateIntervalSamples;
  final double percentile;

  final List<double> _values = <double>[];
  final List<int> _weights = <int>[];
  int _totalSamples = 0;
  int _sinceUpdate = 0;

  /// 当前估计的原始底噪 RMS（0 表示尚未估出/安静）。
  double floorRms = 0;

  double get voiceThreshold => math.max(baseVoiceRms, floorRms * voiceFactor);
  double get silenceThreshold =>
      math.max(baseSilenceRms, floorRms * silenceFactor);

  void reset() {
    _values.clear();
    _weights.clear();
    _totalSamples = 0;
    _sinceUpdate = 0;
    floorRms = 0;
  }

  /// 喂入一片原始信号的 RMS 与其样本数；到间隔自动重算分位数。
  void push(double rms, int sampleCount) {
    if (sampleCount <= 0 || rms.isNaN || rms.isInfinite) return;
    _values.add(rms.clamp(0.0, 1.0));
    _weights.add(sampleCount);
    _totalSamples += sampleCount;
    _sinceUpdate += sampleCount;
    while (_totalSamples > windowSamples && _values.length > 1) {
      _totalSamples -= _weights.removeAt(0);
      _values.removeAt(0);
    }
    if (_sinceUpdate < updateIntervalSamples) return;
    _sinceUpdate = 0;
    _recompute();
  }

  void _recompute() {
    if (_values.isEmpty) return;
    final List<double> sorted = List<double>.of(_values)..sort();
    final int idx = ((sorted.length - 1) * percentile).round();
    final double p = sorted[idx.clamp(0, sorted.length - 1)];
    floorRms = p.clamp(0.0, maxFloorRms);
  }
}

/// 一片降噪后样本的监测结果（[VoiceActivityMonitor.process] 返回）。
class VoiceActivity {
  const VoiceActivity({
    required this.rawRms,
    required this.cleanRms,
    required this.levelRms,
    required this.voiced,
    required this.quiet,
    required this.softVoiced,
    required this.speechConfirmed,
    required this.streamAgcGain,
    required this.sampleCount,
    this.boosted = const <double>[],
  });

  /// 原始片 RMS（未降噪）。
  final double rawRms;

  /// 降噪后、放大前的 RMS。
  final double cleanRms;

  /// 流式 AGC 放大后的 RMS：电平条口径，小声也被抬到看得见的范围。
  final double levelRms;

  /// 是否判为语音（原门限 / 降噪门限 / 确认后的软语音三路取或）。
  final bool voiced;

  /// 是否落入静音带（两路放大前口径都低于各自静音门限）。
  final bool quiet;

  /// 是否由「软语音」分支判为语音（连续确认后的小声）。
  final bool softVoiced;

  /// 流式 AGC 当前是否已连续确认真语音。
  final bool speechConfirmed;

  /// 流式 AGC 当前线性增益（1.0 = 未放大）。
  final double streamAgcGain;

  /// 本片降噪样本数（0 = 本片没有降噪输出，未做任何判定）。
  final int sampleCount;

  /// 流式 AGC 放大后的样本（与输入等长，仅诊断/扩展用，不参与识别输入）。
  final List<double> boosted;

  bool get hasSignal => sampleCount > 0;
}

/// 手机端「按住说话」统一语音前端监测器。
///
/// 封装整条监测链路，调用方只喂（原始片、降噪后未放大片）拿一个
/// [VoiceActivity]：
///   1. 原始片推进原始路自适应底噪 [rawFloor]；
///   2. 降噪片过流式监听 AGC [agc]（噪声天花板用降噪路底噪，放大后底噪
///      不会越过语音门限）；
///   3. 三路 VAD：原始路 [rawFloor.voiceThreshold]、降噪路
///      [cleanFloor.voiceThreshold]、以及「连续确认真语音 + 放大后过语音
///      门限 + 放大前仍显著高于降噪底噪」的软语音分支；
///   4. 静音带只认放大前两路口径（放大后的底噪不会把静音判断带偏）；
///   5. 非语音片才更新降噪路底噪 [cleanFloor]（持续说话不能把底噪顶高）。
/// 所有数值均来自 [VoiceFrontEndConfig]。
class VoiceActivityMonitor {
  final AdaptiveNoiseFloor rawFloor = AdaptiveNoiseFloor();
  final AdaptiveNoiseFloor cleanFloor = AdaptiveNoiseFloor.clean();
  final StreamingVoiceAgc agc = StreamingVoiceAgc();

  void reset() {
    rawFloor.reset();
    cleanFloor.reset();
    agc.reset();
  }

  /// 识别静音门禁的活动电平门限：随降噪路底噪上浮，夹在
  /// [VoiceFrontEndConfig.silenceRms]×2 ~ [VoiceFrontEndConfig.voiceRms]×2.5。
  double get segmentActiveRms =>
      (cleanFloor.floorRms * VoiceFrontEndConfig.cleanFloorSilenceFactor).clamp(
        VoiceFrontEndConfig.silenceRms *
            VoiceFrontEndConfig.activeGateMinFactor,
        VoiceFrontEndConfig.voiceRms * VoiceFrontEndConfig.activeGateMaxFactor,
      );

  /// [raw] 是原始片（可为空，仅用于底噪），[clean] 是降噪后、放大前的片
  /// （为空表示本片还没有可判定的降噪输出）。
  VoiceActivity process({
    required Float32List raw,
    required Float32List clean,
  }) {
    final double rawRms = raw.isEmpty ? 0.0 : computeRms(raw);
    if (raw.isNotEmpty) rawFloor.push(rawRms, raw.length);
    if (clean.isEmpty) {
      return VoiceActivity(
        rawRms: rawRms,
        cleanRms: 0,
        levelRms: 0,
        voiced: false,
        quiet: false,
        softVoiced: false,
        speechConfirmed: agc.speechConfirmed,
        streamAgcGain: agc.gain,
        sampleCount: 0,
      );
    }
    final Float32List boosted =
        agc.process(clean, noiseFloorRms: cleanFloor.floorRms);
    final double cleanRms = computeRms(clean);
    final double levelRms = computeRms(boosted);
    // 软语音：必须已连续确认真语音（≥ speechConfirmMs 候选帧）才生效，
    // 短促小声音不放大、也不能借放大后的电平把 VAD 带敏感。
    final bool softVoiced = agc.speechConfirmed &&
        levelRms >= VoiceFrontEndConfig.voiceRms &&
        cleanRms >=
            math.max(
              VoiceFrontEndConfig.softVoiceRms,
              cleanFloor.floorRms * VoiceFrontEndConfig.softVoiceFloorFactor,
            );
    final bool voiced = rawRms >= rawFloor.voiceThreshold ||
        cleanRms >= cleanFloor.voiceThreshold ||
        softVoiced;
    final bool quiet = rawRms <= rawFloor.silenceThreshold &&
        cleanRms <= cleanFloor.silenceThreshold;
    if (!voiced) cleanFloor.push(cleanRms, clean.length);
    return VoiceActivity(
      rawRms: rawRms,
      cleanRms: cleanRms,
      levelRms: levelRms,
      voiced: voiced,
      quiet: quiet,
      softVoiced: softVoiced,
      speechConfirmed: agc.speechConfirmed,
      streamAgcGain: agc.gain,
      sampleCount: clean.length,
      boosted: boosted,
    );
  }
}

/// 流式功率谱减降噪器：512 点 STFT（8ms hop，16ms 重叠）+ 带语音门控的
/// 递归底噪跟踪 + 过减功率谱减法 + 频域/时域增益平滑，OLA 重建。
///
/// 纯 Dart，单声道 16k 下一个 8ms hop 约 2 次 512 点 FFT，识别 isolate 里
/// 开销可忽略。只做「让 VAD 判得准」这一层，送识别前还会过 AI 降噪（GTCRN）。
class VoiceNoiseSuppressor {
  VoiceNoiseSuppressor({
    this.sampleRate = 16000,
    this.fftSize = 512,
    this.hopSize = 128,
    this.floorGain = 0.04,
    this.noiseSpeechGate = 2.2,
    this.overSubtraction = 2.5,
  })  : assert(fftSize >= 64 && _isPowerOfTwo(fftSize)),
        assert(hopSize > 0 && fftSize % hopSize == 0),
        _bins = fftSize ~/ 2 + 1,
        _window = _buildHann(fftSize),
        _fft = _FftPlan(fftSize),
        _re = Float64List(fftSize),
        _im = Float64List(fftSize),
        _ola = Float64List(fftSize),
        _outBuf = Float64List(fftSize) {
    _noisePsd = Float32List(_bins);
    _psdSmoothed = Float32List(_bins);
    _gainBuf = Float32List(_bins);
    _prevMask = Float32List(_bins)..fillRange(0, _bins, 1.0);
    // Hann 窗分析 + 合成、任意 hop 划分下 OLA 稳态增益是常数：
    // (fftSize / hopSize) * mean(hann^2) = (N / hop) * 3 / 8。
    _olaNorm = (fftSize / hopSize) * 0.375;
    reset();
  }

  final int sampleRate;
  final int fftSize;
  final int hopSize;

  /// 增益下限（约 -26dB）：噪声再大也至少压到 1/20，但完全静音带不切死。
  final double floorGain;

  /// 高于当前底噪多少倍以内仍视作噪声起伏（可缓慢上跟底噪），超过则判语音、
  /// 底噪不再上移，避免持续说话把底噪估到语音电平、反把语音压掉。
  final double noiseSpeechGate;

  /// 过减系数（功率域）：>=1，越大底噪压得越干净、语音边缘损失略增。
  final double overSubtraction;

  static const List<double> _psdSmoothKernel = <double>[
    0.1,
    0.2,
    0.4,
    0.2,
    0.1
  ];

  final int _bins;
  final Float64List _window;
  final _FftPlan _fft;
  final Float64List _re;
  final Float64List _im;
  final Float64List _ola;
  final Float64List _outBuf;
  late final double _olaNorm;

  late final Float32List _noisePsd;
  late final Float32List _psdSmoothed;
  late final Float32List _gainBuf;
  late final Float32List _prevMask;

  final List<double> _inQueue = <double>[];
  bool _ringPrimed = false;

  /// 新的一次按住开始时清空全部状态，避免上一句的噪声估计/增益残留。
  void reset() {
    _inQueue.clear();
    _ola.fillRange(0, fftSize, 0.0);
    _noisePsd.fillRange(0, _bins, 0.0);
    _psdSmoothed.fillRange(0, _bins, 0.0);
    _gainBuf.fillRange(0, _bins, 1.0);
    _prevMask.fillRange(0, _bins, 1.0);
    _ringPrimed = false;
  }

  /// 喂入任意长度原始样本，返回已能重建的降噪样本（长度是 hopSize 的整数倍；
  /// 前几帧有 OLA 淡入，随后与输入等速对齐，整体延迟约一个窗长 32ms）。
  Float32List process(Float32List samples) {
    if (samples.isEmpty) return Float32List(0);
    for (int i = 0; i < samples.length; i++) {
      _inQueue.add(samples[i]);
    }
    final int available = _inQueue.length;
    if (available < fftSize) return Float32List(0);
    final int frames = 1 + (available - fftSize) ~/ hopSize;
    final Float32List out = Float32List(frames * hopSize);
    for (int f = 0; f < frames; f++) {
      _processFrameAt(f * hopSize);
      final int outOff = f * hopSize;
      for (int j = 0; j < hopSize; j++) {
        out[outOff + j] = (_ola[j] / _olaNorm).clamp(-1.0, 1.0).toDouble();
      }
      // OLA 缓冲左移一个 hop，尾部清零。
      _ola.setRange(0, fftSize - hopSize, _ola, hopSize);
      _ola.fillRange(fftSize - hopSize, fftSize, 0.0);
    }
    _inQueue.removeRange(0, frames * hopSize);
    return out;
  }

  void _processFrameAt(int offset) {
    final int n = fftSize;
    final int bins = _bins;
    for (int i = 0; i < n; i++) {
      _re[i] = _inQueue[offset + i] * _window[i];
      _im[i] = 0.0;
    }
    _fft.transform(_re, _im, inverse: false);

    // 当前帧功率谱 + 最小统计噪声估计。
    _updateNoiseEstimate();

    final double eps = 1e-12;
    // 过减功率谱减法：gain = sqrt(max(0, 1 - beta * N / P))，beta 给噪声
    // 起伏留余量（噪声帧功率会随机波动到均值数倍）。
    for (int k = 0; k < bins; k++) {
      final double power = _psdSmoothed[k].toDouble();
      final double noise = _noisePsd[k] > eps ? _noisePsd[k] : eps;
      final double gamma = power / noise;
      double g = gamma > 1e-6
          ? math.sqrt(math.max(0.0, 1.0 - overSubtraction / gamma))
          : 0.0;
      if (g < floorGain) g = floorGain;
      if (g > 1.0) g = 1.0;
      _gainBuf[k] = g.toDouble();
    }
    // 频域 3 点平滑 + 时域平滑，抑制音乐噪声。
    for (int k = 0; k < bins; k++) {
      final double center = _gainBuf[k].toDouble();
      final double left = k > 0 ? _gainBuf[k - 1].toDouble() : center;
      final double right = k + 1 < bins ? _gainBuf[k + 1].toDouble() : center;
      final double gSmoothed =
          (0.25 * left + 0.5 * center + 0.25 * right).clamp(
        floorGain,
        1.0,
      );
      final double prevMask = _prevMask[k].toDouble();
      final double mask = prevMask + 0.55 * (gSmoothed - prevMask);
      final double clamped = mask.clamp(floorGain, 1.0).toDouble();
      _prevMask[k] = clamped;
      _outBuf[k] = clamped;
    }
    for (int k = 0; k < bins; k++) {
      final double g = _outBuf[k];
      _re[k] *= g;
      _im[k] *= g;
    }
    // 共轭对称拼回实信号频谱（含 Nyquist 虚部清零）。
    for (int k = 1; k < bins - 1; k++) {
      final int mirror = n - k;
      _re[mirror] = _re[k];
      _im[mirror] = -_im[k];
    }
    _im[0] = 0.0;
    _im[n ~/ 2] = 0.0;
    _fft.transform(_re, _im, inverse: true);

    for (int i = 0; i < n; i++) {
      _ola[i] += _re[i] * _window[i];
    }
  }

  void _updateNoiseEstimate() {
    final int bins = _bins;
    // 当前帧功率谱写到 _outBuf，再做 5 点频域平滑（约 156Hz）到 _gainBuf。
    // 单帧周期图空间方差大，不平滑时噪声帧常冒出高增益尖刺；5 点平滑后
    // 噪声增益逼近下限，语音共振峰邻域仍远高于底噪。
    for (int k = 0; k < bins; k++) {
      final double r = _re[k];
      final double im = _im[k];
      _outBuf[k] = r * r + im * im;
    }
    for (int k = 0; k < bins; k++) {
      double s = 0;
      for (int d = -2; d <= 2; d++) {
        final int idx = (k + d).clamp(0, bins - 1);
        s += _outBuf[idx] * _psdSmoothKernel[d + 2];
      }
      _gainBuf[k] = s.toDouble();
    }
    if (!_ringPrimed) {
      // 首帧直接作为初始底噪：嘈杂环境 30ms 内就收敛；若按下即开口，
      // 底噪初值偏高，但后续语音间隙会快速把它拉回真实底噪。
      for (int k = 0; k < bins; k++) {
        final double p = _gainBuf[k].toDouble();
        _psdSmoothed[k] = p.toDouble();
        _noisePsd[k] = (p > 1e-12 ? p : 1e-12).toDouble();
      }
      _ringPrimed = true;
      return;
    }
    for (int k = 0; k < bins; k++) {
      final double p = _gainBuf[k].toDouble();
      final double ps = 0.8 * _psdSmoothed[k] + 0.2 * p;
      _psdSmoothed[k] = ps.toDouble();
      final double n = _noisePsd[k].toDouble();
      double next;
      if (ps < n) {
        // 能量回落到当前底噪以下：快速跟下去（说话间隙/环境变安静）。
        next = n + 0.3 * (ps - n);
      } else if (ps < n * noiseSpeechGate) {
        // 略高于底噪、仍在噪声起伏范围内：缓慢上跟（环境变吵）。
        next = n + 0.012 * (ps - n);
      } else {
        // 明显高于底噪：判定为语音，绝不让语音抬高底噪估计。
        next = n;
      }
      _noisePsd[k] = (next > 1e-12 ? next : 1e-12).toDouble();
    }
  }

  static bool _isPowerOfTwo(int v) => v > 0 && (v & (v - 1)) == 0;

  static Float64List _buildHann(int n) {
    final Float64List w = Float64List(n);
    for (int i = 0; i < n; i++) {
      w[i] = 0.5 - 0.5 * math.cos(2 * math.pi * i / n);
    }
    return w;
  }
}

/// 定长 radix-2 复数 FFT（预计算位反转与旋转因子）。
class _FftPlan {
  _FftPlan(this.n)
      : _bitRev = Int32List(n),
        _cos = Float64List(n ~/ 2),
        _sin = Float64List(n ~/ 2) {
    int bits = 0;
    while ((1 << bits) < n) {
      bits++;
    }
    for (int i = 0; i < n; i++) {
      int r = 0;
      int x = i;
      for (int b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      _bitRev[i] = r;
    }
    for (int i = 0; i < n ~/ 2; i++) {
      final double a = 2 * math.pi * i / n;
      _cos[i] = math.cos(a);
      _sin[i] = math.sin(a);
    }
  }

  final int n;
  final Int32List _bitRev;
  final Float64List _cos;
  final Float64List _sin;

  void transform(Float64List re, Float64List im, {required bool inverse}) {
    final int len = n;
    for (int i = 0; i < len; i++) {
      final int j = _bitRev[i];
      if (j > i) {
        final double tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        final double ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (int size = 2; size <= len; size <<= 1) {
      final int half = size >> 1;
      final int step = len ~/ size;
      for (int i = 0; i < len; i += size) {
        for (int k = 0; k < half; k++) {
          final int idx = k * step;
          final double wr = _cos[idx];
          final double wi = inverse ? _sin[idx] : -_sin[idx];
          final int a = i + k;
          final int b = a + half;
          final double tr = wr * re[b] - wi * im[b];
          final double ti = wr * im[b] + wi * re[b];
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
    if (inverse) {
      final double inv = 1.0 / len;
      for (int i = 0; i < len; i++) {
        re[i] *= inv;
        im[i] *= inv;
      }
    }
  }
}
