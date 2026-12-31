/// 手机端语音降噪 / AGC / 自适应底噪 的数值行为回归。
///
/// 用合成「类语音」信号 + 白噪声做客观验证：安静/嘈杂场景下 VAD 靠的
/// 降噪输出要明显压噪、保留语音；识别前 AGC 要把小声拉到目标电平且不削波。
library;

import "dart:math" as math;
import "dart:typed_data";

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/mobile_ui/voice_noise_suppressor.dart";

Float32List _speechLike(int samples, {int sampleRate = 16000}) {
  // 3 个共振峰谐波簇 + 4Hz 音节包络，近似人声的时频结构。
  final Float32List out = Float32List(samples);
  const List<List<double>> formants = <List<double>>[
    <double>[220.0, 0.5],
    <double>[700.0, 0.3],
    <double>[1300.0, 0.2],
    <double>[2600.0, 0.1],
  ];
  for (int i = 0; i < samples; i++) {
    final double t = i / sampleRate;
    final double env = 0.35 + 0.65 * (0.5 - 0.5 * math.cos(2 * math.pi * 4 * t));
    double v = 0;
    for (final List<double> f in formants) {
      for (int h = 1; h <= 3; h++) {
        v += f[1] / h * math.sin(2 * math.pi * f[0] * h * t + h);
      }
    }
    out[i] = v * env * 0.08;
  }
  return out;
}

Float32List _addNoise(Float32List clean, double noiseRms, int seed) {
  final math.Random rnd = math.Random(seed);
  final Float32List out = Float32List(clean.length);
  for (int i = 0; i < clean.length; i++) {
    // Box-Muller 高斯白噪
    final double u1 = (rnd.nextDouble() + 1e-9).clamp(1e-9, 1.0);
    final double u2 = rnd.nextDouble();
    final double g = math.sqrt(-2 * math.log(u1)) * math.cos(2 * math.pi * u2);
    out[i] = clean[i] + g * noiseRms;
  }
  return out;
}

double _rmsRange(Float32List x, int start, int end) {
  double sq = 0;
  for (int i = start; i < end; i++) {
    sq += x[i] * x[i];
  }
  return math.sqrt(sq / (end - start));
}

void main() {
  test("直通重建：floorGain=1 时稳态输出与输入一致（误差很小）", () {
    final int sr = 16000;
    final Float32List input = _speechLike(sr * 2);
    final VoiceNoiseSuppressor ns = VoiceNoiseSuppressor(floorGain: 1.0);
    // 置 1 的噪声估计不应压任何频率：mask 恒为 1。
    final Float32List out = ns.process(input);
    expect(out.length, greaterThan(sr));
    final int start = 1024;
    final int end = math.min(out.length, sr);
    double errSq = 0;
    double refSq = 0;
    for (int i = start; i < end; i++) {
      final double d = out[i] - input[i];
      errSq += d * d;
      refSq += input[i] * input[i];
    }
    final double relErr = math.sqrt(errSq / refSq);
    expect(relErr, lessThan(0.05), reason: "直通重建相对误差过大: $relErr");
  });

  test("降噪：嘈杂底噪下不说话的片段被压到 VAD 静音门限以下", () {
    final int sr = 16000;
    // 2s 纯噪声（RMS=0.03，接近嘈杂环境底噪，原固定门限 0.010 会被击穿）。
    final Float32List noise = _addNoise(Float32List(sr * 2), 0.03, 7);
    final VoiceNoiseSuppressor ns = VoiceNoiseSuppressor();
    final Float32List out = ns.process(noise);
    // 跳过前 200ms 收敛段，统计后段输出 RMS。
    final double inRms = _rmsRange(noise, sr ~/ 5, sr * 2);
    final double outRms = _rmsRange(out, sr ~/ 5, out.length);
    expect(outRms, lessThan(inRms * 0.25),
        reason: "噪声应至少被压掉 12dB：in=$inRms out=$outRms");
    expect(outRms, lessThan(0.010), reason: "降噪后底噪应低于固定语音门限");
    expect(
      hasSpeechActivity(out, activeRms: 0.010, minActiveMs: 80),
      isFalse,
      reason: "纯噪声段不应被判为有效语音段",
    );
  });

  test("降噪：0dB 噪声里的语音仍保留足够活动时长供 VAD 判段", () {
    final int sr = 16000;
    final Float32List clean = _speechLike(sr * 3);
    final double cleanRms = computeRms(clean);
    final Float32List noisy = _addNoise(clean, cleanRms, 11);
    final VoiceNoiseSuppressor ns = VoiceNoiseSuppressor();
    final Float32List out = ns.process(noisy);
    // 跳过收敛段，测量中段语音输出。
    final int a = sr ~/ 2;
    final int b = math.min(out.length, sr * 2);
    final double outRms = _rmsRange(out, a, b);
    final double noisyRms = _rmsRange(noisy, a, b);
    expect(outRms, greaterThan(0.010),
        reason: "0dB 噪声里的语音降噪后仍应高于语音门限");
    expect(outRms, greaterThan(noisyRms * 0.30),
        reason: "语音能量不应被过度抑制（out=$outRms noisy=$noisyRms）");
    expect(
      hasSpeechActivity(out, activeRms: 0.010, minActiveMs: 80),
      isTrue,
      reason: "降噪后语音段应被判为有效语音",
    );
  });

  test("AGC：小声被放大到目标电平，且峰值不削波", () {
    final int sr = 16000;
    final Float32List quiet = _speechLike(sr);
    // 压到 RMS≈0.01 的小声场景。
    final double scale = 0.01 / computeRms(quiet);
    for (int i = 0; i < quiet.length; i++) {
      quiet[i] *= scale;
    }
    final Float32List work = Float32List.fromList(quiet);
    final double gain = applyVoiceAgc(work, targetRms: 0.08);
    expect(gain, greaterThan(3.0), reason: "小声应被明显放大");
    final double outRms = computeRms(work);
    expect(outRms, closeTo(0.08, 0.02), reason: "放大约到目标 RMS");
    double peak = 0;
    for (final double v in work) {
      peak = math.max(peak, v.abs());
    }
    expect(peak, lessThanOrEqualTo(0.99), reason: "峰值不得削波");
  });

  test("AGC：已经很响的信号不被推过峰值上限", () {
    final int sr = 16000;
    final Float32List loud = _speechLike(sr);
    final double scale = 0.7 / computeRms(loud);
    for (int i = 0; i < loud.length; i++) {
      loud[i] = (loud[i] * scale).clamp(-0.98, 0.98);
    }
    final Float32List work = Float32List.fromList(loud);
    applyVoiceAgc(work, targetRms: 0.08);
    double peak = 0;
    for (final double v in work) {
      peak = math.max(peak, v.abs());
    }
    expect(peak, lessThanOrEqualTo(0.96));
  });

  test("自适应底噪：噪声环境抬高 VAD 门限，安静环境维持原门限", () {
    final AdaptiveNoiseFloor floor = AdaptiveNoiseFloor();
    expect(floor.voiceThreshold, closeTo(0.010, 1e-9));
    expect(floor.silenceThreshold, closeTo(0.003, 1e-9));

    // 喂 1.5s 稳定的 0.03 RMS 底噪（20ms/片）。
    for (int i = 0; i < 75; i++) {
      floor.push(0.03, 320);
    }
    expect(floor.floorRms, closeTo(0.03, 0.005));
    expect(floor.voiceThreshold, closeTo(0.06, 0.01));
    expect(floor.silenceThreshold, closeTo(0.0375, 0.01));

    // 安静房间：底噪回落到 0 附近后门限恢复固定值。
    floor.reset();
    for (int i = 0; i < 75; i++) {
      floor.push(0.0008, 320);
    }
    expect(floor.voiceThreshold, closeTo(0.010, 1e-6));
  });

  test("静音活动门禁：只有 1 帧噪声尖峰不通过，持续 80ms 以上语音才通过", () {
    final int sr = 16000;
    // 30ms 的响噪声 + 后面全是静音。
    final Float32List spike = Float32List(sr ~/ 2);
    final math.Random rnd = math.Random(3);
    for (int i = 0; i < 480; i++) {
      spike[i] = (rnd.nextDouble() * 2 - 1) * 0.05;
    }
    expect(
      hasSpeechActivity(spike, activeRms: 0.010, minActiveMs: 80),
      isFalse,
    );
    final Float32List speech = _speechLike(sr ~/ 2);
    expect(
      hasSpeechActivity(speech, activeRms: 0.010, minActiveMs: 80),
      isTrue,
    );
  });
}
