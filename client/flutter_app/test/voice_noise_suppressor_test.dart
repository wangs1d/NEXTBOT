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
    expect(floor.voiceThreshold, closeTo(0.066, 0.01),
        reason: "原始路语音门限 = 底噪 × VoiceFrontEndConfig.rawFloorVoiceFactor(2.2)");
    expect(floor.silenceThreshold, closeTo(0.054, 0.01),
        reason: "原始路静音门限 = 底噪 × rawFloorSilenceFactor(1.8)");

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

  test("段级 AGC：段首长静音不虚抬增益（活动帧 RMS）", () {
    final int sr = 16000;
    final Float32List speech = _speechLike(sr ~/ 2);
    final double scale = 0.03 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    // 前 1.5s 停顿（近似静音）+ 后 0.5s 说话。按整段 RMS 估增益会把停顿
    // 算进去、增益虚高到约 5.9x，把说话段推到 0.18 还顺带放大停顿里的噪声。
    final Float32List work = Float32List(sr * 2);
    work.setRange(sr * 3 ~/ 2, sr * 2, speech);
    final double gain = applyVoiceAgc(work, targetRms: 0.08, maxGain: 8.0);
    expect(gain, closeTo(0.08 / 0.03, 0.4), reason: "增益应按活动帧估计");
    expect(gain, lessThan(4.0), reason: "不能被段首停顿虚抬");
    final Float32List outSpeech = Float32List.sublistView(work, sr * 3 ~/ 2, sr * 2);
    expect(computeRms(outSpeech), closeTo(0.08, 0.02));
    double peak = 0;
    for (final double v in work) {
      peak = math.max(peak, v.abs());
    }
    expect(peak, lessThanOrEqualTo(0.99));
  });

  test("流式 AGC：持续小声 0.6s 内被抬过监测门限，峰值不削波", () {
    final int sr = 16000;
    final Float32List speech = _speechLike(sr * 2);
    final double scale = 0.008 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    final Float32List out = _runStreamAgc(agc, speech, noiseFloor: 0.0005);
    final double tailRms = _rmsRange(out, sr, sr * 2);
    expect(tailRms, greaterThan(0.012),
        reason: "原信号 0.008 低于 kVocieRms=0.010，放大后应过监测门限");
    expect(agc.speechConfirmed, isTrue);
    expect(agc.gain, greaterThan(4.0));
    expect(agc.gain, lessThanOrEqualTo(agc.maxGain + 1e-6));
    double peak = 0;
    for (final double v in out) {
      peak = math.max(peak, v.abs());
    }
    expect(peak, lessThanOrEqualTo(0.95 + 1e-6));
  });

  test("流式 AGC：纯噪声不被放大（不放底噪）", () {
    final int sr = 16000;
    final Float32List noise = _addNoise(Float32List(sr * 2), 0.003, 5);
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    final Float32List out = _runStreamAgc(agc, noise, noiseFloor: 0.003);
    expect(agc.gain, closeTo(1.0, 1e-6), reason: "底噪没到语音门控，增益不动");
    expect(_rmsRange(out, sr, sr * 2), lessThanOrEqualTo(0.0035));

    // 响噪声（高于语音门控、可能被当成语音帧）：噪声天花板把它按住。
    agc.reset();
    final Float32List loudNoise = _addNoise(Float32List(sr), 0.02, 9);
    final Float32List out2 = _runStreamAgc(agc, loudNoise, noiseFloor: 0.02);
    expect(agc.gain, lessThanOrEqualTo(1.0 + 1e-6));
    expect(_rmsRange(out2, 0, sr), lessThanOrEqualTo(0.021));
  });

  test("流式 AGC：嘈杂底噪限制增益（噪声天花板），放大后不越过语音门限", () {
    final int sr = 16000;
    final Float32List speech = _speechLike(sr * 3);
    final double scale = 0.008 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    // 底噪 0.002 时期望增益 0.08/0.008=10x，但天花板 0.009/0.002=4.5x 封顶。
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    final Float32List out = _runStreamAgc(agc, speech, noiseFloor: 0.002);
    expect(agc.gain, closeTo(0.009 / 0.002, 0.15));
    expect(agc.gain, lessThan(agc.maxGain - 0.5));
    final double tailRms = _rmsRange(out, sr * 2, sr * 3);
    expect(tailRms, closeTo(0.008 * agc.gain, 0.006));
  });

  test("流式 AGC：增益限速（确认前不动，单块 20ms 变化不超过 attack 上限）", () {
    final Float32List frame = _speechLike(320);
    final double scale = 0.008 / computeRms(frame);
    for (int i = 0; i < frame.length; i++) {
      frame[i] *= scale;
    }
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    for (int i = 0; i < 7; i++) {
      agc.process(frame);
    }
    expect(agc.speechConfirmed, isFalse, reason: "140ms 未满 160ms 确认窗");
    expect(agc.gain, closeTo(1.0, 1e-9), reason: "确认前进增益应保持 1.0");
    final double maxStep = math.pow(10.0, 24.0 * 0.02 / 20.0).toDouble();
    agc.process(frame);
    expect(agc.speechConfirmed, isTrue);
    expect(agc.gain, greaterThan(1.0), reason: "确认后首帧开始抬增益");
    expect(agc.gain, lessThanOrEqualTo(maxStep + 1e-6));
  });

  test("流式 AGC：短促噪声（点击/磕碰/摩擦）不放大、不确认语音", () {
    final int sr = 16000;
    // 60ms 较响的噪声突发，其余是安静底噪。
    final Float32List clip = Float32List(sr);
    final Float32List burst = _addNoise(Float32List(960), 0.02, 13);
    clip.setRange(sr ~/ 20, sr ~/ 20 + 960, burst);
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    bool anyConfirmed = false;
    bool anyGain = false;
    final int chunk = 320;
    for (int off = 0; off + chunk <= clip.length; off += chunk) {
      final Float32List c = Float32List.sublistView(clip, off, off + chunk);
      final Float32List y = agc.process(c, noiseFloorRms: 0.0005);
      if (agc.speechConfirmed) anyConfirmed = true;
      if (agc.gain > 1.0 + 1e-9) anyGain = true;
      for (int i = 0; i < chunk; i++) {
        expect(y[i], closeTo(c[i], 1e-6), reason: "未确认前输出必须原样");
      }
    }
    expect(anyConfirmed, isFalse);
    expect(anyGain, isFalse);
  });

  test("流式 AGC：说话结束后撤销确认并按 release 速率回落", () {
    final int sr = 16000;
    final Float32List speech = _speechLike(sr * 8 ~/ 10);
    final double scale = 0.008 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    final StreamingVoiceAgc agc = StreamingVoiceAgc();
    _runStreamAgc(agc, speech, noiseFloor: 0.0005);
    expect(agc.speechConfirmed, isTrue);
    final double endedGain = agc.gain;
    expect(endedGain, greaterThan(3.0));

    // 停声 1.2s：150ms 撤销确认，随后 desired=1 按 6dB/s 回落。
    final Float32List silence = Float32List(sr * 12 ~/ 10);
    final Float32List after = _runStreamAgc(agc, silence, noiseFloor: 0.0005);
    expect(agc.speechConfirmed, isFalse);
    expect(agc.gain, lessThan(endedGain * 0.8),
        reason: "不能一直顶着上一句的高增益");
    double peak = 0;
    for (final double v in after) {
      peak = math.max(peak, v.abs());
    }
    expect(peak, lessThan(0.001), reason: "停声期是静音，输出保持静音");
  });

  test("统一配置：门限关系自洽（唯一真源）", () {
    expect(VoiceFrontEndConfig.voiceRms, closeTo(0.010, 1e-9));
    expect(VoiceFrontEndConfig.silenceRms, closeTo(0.003, 1e-9));
    expect(VoiceFrontEndConfig.monitorNoiseCeilingRms, closeTo(0.009, 1e-9),
        reason: "噪声天花板由语音门限派生，不另写字面量");
    expect(VoiceFrontEndConfig.monitorNoiseCeilingRms,
        lessThan(VoiceFrontEndConfig.voiceRms),
        reason: "放大后的底噪天花板必须低于语音门限，不能把 VAD 带敏感");
    expect(VoiceFrontEndConfig.softVoiceRms,
        lessThan(VoiceFrontEndConfig.voiceRms));
  });

  test("统一监测器：正常近讲语音不靠软语音分支即可判段", () {
    final int sr = 16000;
    final Float32List speech = _speechLike(sr);
    final double scale = 0.06 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    final VoiceActivityMonitor monitor = VoiceActivityMonitor();
    const int chunk = 320;
    int voicedChunks = 0;
    bool firstVoiced = false;
    for (int off = 0; off + chunk <= speech.length; off += chunk) {
      final Float32List c = Float32List.sublistView(speech, off, off + chunk);
      final VoiceActivity act = monitor.process(raw: c, clean: c);
      if (off == 0) firstVoiced = act.voiced && !act.softVoiced;
      if (act.voiced) voicedChunks++;
    }
    expect(firstVoiced, isTrue,
        reason: "正常响度首片直接走原门限判语音（不靠软语音分支）");
    expect(voicedChunks, greaterThan(40),
        reason: "正常响度绝大多数片都应判成语音");
  });

  test("统一监测器：短促小声（<160ms）不确认、不放大、不判语音", () {
    final int sr = 16000;
    // 0.4s 安静底噪里夹一个 60ms、RMS≈0.0075 的小声音（高于候选门控
    // 0.006、低于语音门限 0.010）。
    final Float32List clip = _addNoise(Float32List(sr * 2 ~/ 5), 0.0005, 21);
    final Float32List burst = _addNoise(Float32List(960), 0.0075, 22);
    clip.setRange(sr ~/ 20, sr ~/ 20 + 960, burst);
    final VoiceActivityMonitor monitor = VoiceActivityMonitor();
    const int chunk = 320;
    bool anyVoiced = false;
    bool anySoft = false;
    bool anyConfirmed = false;
    for (int off = 0; off + chunk <= clip.length; off += chunk) {
      final Float32List c = Float32List.sublistView(clip, off, off + chunk);
      final VoiceActivity act = monitor.process(raw: c, clean: c);
      if (act.voiced) anyVoiced = true;
      if (act.softVoiced) anySoft = true;
      if (act.speechConfirmed) anyConfirmed = true;
      expect(act.streamAgcGain, closeTo(1.0, 1e-9),
          reason: "未确认的短促小声音不得放大");
    }
    expect(anyConfirmed, isFalse);
    expect(anySoft, isFalse);
    expect(anyVoiced, isFalse, reason: "短促小声音不能把 VAD 判成语音");
  });

  test("统一监测器：安静房里持续小声（0.0065）先确认再放大，软语音判段", () {
    final int sr = 16000;
    final VoiceActivityMonitor monitor = VoiceActivityMonitor();
    const int chunk = 320;
    // 先垫 1.5s 房间安静底噪（真实场景：按下后开口前的那点环境声）。
    final Float32List room = _addNoise(Float32List(sr * 3 ~/ 2), 0.0005, 31);
    for (int off = 0; off + chunk <= room.length; off += chunk) {
      final Float32List c = Float32List.sublistView(room, off, off + chunk);
      monitor.process(raw: c, clean: c);
    }
    final Float32List speech = _speechLike(sr * 2);
    final double scale = 0.0065 / computeRms(speech);
    for (int i = 0; i < speech.length; i++) {
      speech[i] *= scale;
    }
    int voiced = 0;
    int soft = 0;
    int voicedBeforeConfirm = 0;
    double peakLevel = 0;
    for (int off = 0; off + chunk <= speech.length; off += chunk) {
      final Float32List c = Float32List.sublistView(speech, off, off + chunk);
      final VoiceActivity act = monitor.process(raw: c, clean: c);
      if (act.voiced) voiced++;
      if (act.softVoiced) soft++;
      if (!act.speechConfirmed && act.voiced) voicedBeforeConfirm++;
      if (act.levelRms > peakLevel) peakLevel = act.levelRms;
    }
    expect(voicedBeforeConfirm, isZero,
        reason: "连续确认前，0.0065 的小声不能把 VAD 带敏感");
    expect(monitor.agc.speechConfirmed, isTrue,
        reason: "持续小声最终应被确认真语音");
    expect(soft, greaterThan(10),
        reason: "确认后由软语音分支接住 0.0065 的小声（原固定门限 0.010 判不到）");
    expect(voiced, greaterThan(30));
    expect(peakLevel, greaterThan(0.02),
        reason: "电平条吃放大后 RMS，小声也抬到看得见的范围");
    expect(monitor.agc.gain, lessThanOrEqualTo(monitor.agc.maxGain + 1e-6));
  });
}

Float32List _runStreamAgc(
  StreamingVoiceAgc agc,
  Float32List input, {
  double noiseFloor = 0,
  int chunk = 320,
}) {
  final Float32List out = Float32List(input.length);
  int off = 0;
  while (off + chunk <= input.length) {
    final Float32List c = Float32List.sublistView(input, off, off + chunk);
    final Float32List y = agc.process(c, noiseFloorRms: noiseFloor);
    out.setRange(off, off + chunk, y);
    off += chunk;
  }
  return out;
}
