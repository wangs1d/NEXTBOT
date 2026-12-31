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
// 这里提供两级处理（不依赖额外原生库，识别 isolate 里直接跑）：
//   - VoiceNoiseSuppressor：流式 STFT 维纳滤波（最小统计噪声估计 +
//     判决引导先验 SNR + 增益平滑），逐帧压掉平稳/慢变底噪。输出只用于
//     VAD 判段、电平显示与降级兜底识别；原始 PCM 仍单独保留送后续强降噪。
//   - applyVoiceAgc：识别前的响度归一（RMS 对齐目标 + 峰值限幅），
//     把小声「放大」到模型训练分布内，已够响的信号不会被推到削波。
//   - AdaptiveNoiseFloor：未降噪信号的滑动分位数底噪估计，用来把 VAD
//     门限按环境噪声自适应抬高（安静场景仍回到原固定门限）。
//   - hasSpeechActivity：降噪后语音段的活动时长门禁，纯噪声段不进模型。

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

/// 识别前自动增益：把整段语音的 RMS 拉到 [targetRms]，并保证峰值不削波。
///
/// 返回实际施加的线性增益（1 表示未改）。原地修改 [samples]。
/// 增益上下限 [minGain]..[maxGain]：纯静音段不会被放大成噪声，已经很响的
/// 信号最多压到 [minGain]，峰值再受 [peakCeiling] 约束。
double applyVoiceAgc(
  Float32List samples, {
  double targetRms = 0.08,
  double maxGain = 8.0,
  double minGain = 0.5,
  double peakCeiling = 0.95,
}) {
  final int n = samples.length;
  if (n == 0) return 1;
  final double rms = computeRms(samples);
  if (rms < 1e-5) return 1;
  double gain = (targetRms / rms).clamp(minGain, maxGain);
  double peak = 0;
  for (int i = 0; i < n; i++) {
    final double a = samples[i].abs();
    if (a > peak) peak = a;
  }
  if (peak > 1e-6 && peak * gain > peakCeiling) {
    gain = peakCeiling / peak;
  }
  if ((gain - 1.0).abs() < 0.02) return 1;
  for (int i = 0; i < n; i++) {
    samples[i] = (samples[i] * gain).clamp(-0.99, 0.99);
  }
  return gain;
}

/// 判断降噪后的语音段里是否有足够时长的「真语音」。
///
/// 单看整段 RMS 会被开头几十毫秒未收敛的噪声带偏；按 [frameMs] 分帧统计
/// RMS ≥ [activeRms] 的累计时长，达到 [minActiveMs] 才算有效语音段。
bool hasSpeechActivity(
  Float32List denoised, {
  double activeRms = 0.010,
  int sampleRate = 16000,
  int frameMs = 20,
  int minActiveMs = 80,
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
  AdaptiveNoiseFloor({
    this.baseVoiceRms = 0.010,
    this.baseSilenceRms = 0.003,
    this.maxFloorRms = 0.06,
    this.voiceFactor = 2.0,
    this.silenceFactor = 1.25,
    this.windowSamples = 24000, // 1.5s @16k
    this.updateIntervalSamples = 2400, // 150ms
    this.percentile = 0.15,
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
